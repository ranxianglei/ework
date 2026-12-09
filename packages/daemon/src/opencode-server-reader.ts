// Read-only OpenCode v2 session accessor via the server HTTP API. Same public
// surface as OpencodeReader (list + export) so server.ts can swap one for the
// other based on cfg.runtime; the web side keeps proxying the same endpoints.
//
// v2 stores sessions/messages server-side (SQLite on the server host) with a
// completely different schema than v1, so local DB reads are impossible —
// everything goes through the HTTP API (basic auth, any username).

import { log } from "./logger";
import { OpencodeReaderError } from "./opencode-reader";

export interface SessionListItem {
  id: string;
  title: string;
  created: number;
  updated: number;
  directory?: string;
  peakTokens?: number;
  msgCount?: number;
  model?: string;
}

const EXPORT_PAGE_LIMIT = 200;
const EXPORT_MAX_MESSAGES = 50_000;

export class ServerOpencodeReader {
  constructor(
    private readonly serverUrl: string,
    private readonly password: string,
  ) {}

  async listSessions(limit: number): Promise<SessionListItem[]> {
    const body = await this.getJson(`/api/session?limit=${Math.max(1, Math.min(limit, 500))}`);
    const rows = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
    const items: SessionListItem[] = [];
    for (const r of rows) {
      if (!r || typeof r !== "object") continue;
      const s = r as Record<string, unknown>;
      const id = typeof s.id === "string" ? s.id : "";
      if (!id) continue;
      // Sub-agent sessions (child rows with a parentID) are internal bookkeeping,
      // not user-facing sessions — v1 had no equivalent rows.
      if (s.parentID) continue;
      const time = (s.time && typeof s.time === "object" ? s.time : {}) as Record<string, unknown>;
      const loc = (s.location && typeof s.location === "object" ? s.location : {}) as Record<string, unknown>;
      const model = (s.model && typeof s.model === "object" ? s.model : null) as Record<string, unknown> | null;
      const modelStr =
        model && typeof model.providerID === "string" && typeof model.id === "string"
          ? `${model.providerID}/${model.id}`
          : undefined;
      items.push({
        id,
        title: typeof s.title === "string" && s.title ? s.title : "(untitled)",
        created: typeof time.created === "number" ? time.created : 0,
        updated: typeof time.updated === "number" ? time.updated : 0,
        directory: typeof loc.directory === "string" ? loc.directory : undefined,
        model: modelStr,
      });
    }
    return items;
  }

  async exportSession(id: string): Promise<unknown> {
    const s = await this.getSession(id);
    if (!s) {
      throw new OpencodeReaderError(`session ${id} not found`, 404);
    }
    const time = (s.time && typeof s.time === "object" ? s.time : {}) as Record<string, unknown>;
    const loc = (s.location && typeof s.location === "object" ? s.location : {}) as Record<string, unknown>;
    const messages = await this.exportMessages(id);
    return {
      info: {
        id,
        title: typeof s.title === "string" && s.title ? s.title : "(untitled)",
        directory: typeof loc.directory === "string" ? loc.directory : "",
        version: "2",
        time: {
          created: typeof time.created === "number" ? time.created : 0,
          updated: typeof time.updated === "number" ? time.updated : 0,
        },
      },
      messages,
    };
  }

  async exportSessionRaw(id: string): Promise<string> {
    const exp = await this.exportSession(id);
    return JSON.stringify(exp, null, 2);
  }

  // Send a user message into a live session. The opencode2 server defaults to
  // delivery="steer" (delivered even mid-work) and starts/resumes the agent, so
  // the conversation reacts in real time; the web side picks up the reply via
  // its existing /api/sessions/:id/since poll. Throws OpencodeReaderError on
  // any failure — unlike getJson, a silent send failure would be worse than a
  // visible one, so callers get the HTTP status + the server's message back.
  async sendPrompt(sessionId: string, text: string): Promise<{ id: string; sessionID: string }> {
    const trimmed = text.trim();
    if (!trimmed) throw new OpencodeReaderError("empty prompt", 400);
    let res: Response;
    try {
      res = await fetch(`${this.serverUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
        method: "POST",
        headers: { ...this.authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`server-reader: prompt POST ${sessionId} failed: ${msg}`);
      throw new OpencodeReaderError("opencode2 server unreachable", 502);
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const detail = body && typeof body.message === "string" && body.message ? `: ${body.message}` : "";
      throw new OpencodeReaderError(`opencode2 prompt failed (HTTP ${res.status})${detail}`, res.status);
    }
    const data = body && typeof body.data === "object" && body.data !== null ? (body.data as Record<string, unknown>) : null;
    return {
      id: data && typeof data.id === "string" ? data.id : "",
      sessionID: data && typeof data.sessionID === "string" ? data.sessionID : sessionId,
    };
  }

  private async getSession(id: string): Promise<Record<string, unknown> | null> {
    const body = await this.getJson(`/api/session/${encodeURIComponent(id)}`);
    const data = body && typeof body === "object" ? (body as Record<string, unknown>).data : null;
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  }

  // Paginate the message list (cursor-based, oldest first) and map each v2
  // message to the {info, parts} shape the web renderer already consumes.
  private async exportMessages(sessionId: string): Promise<unknown[]> {
    const out: unknown[] = [];
    let cursor: string | null = null;
    for (;;) {
      // The cursor already encodes order+direction; combining it with `order`
      // makes the server reject the page (InvalidCursorError → 400).
      const qs = new URLSearchParams({ limit: String(EXPORT_PAGE_LIMIT) });
      if (cursor) qs.set("cursor", cursor);
      else qs.set("order", "asc");
      const body = await this.getJson(`/api/session/${encodeURIComponent(sessionId)}/message?${qs.toString()}`);
      const rows = Array.isArray(body?.data) ? (body.data as unknown[]) : [];
      for (const m of rows) {
        const mapped = this.mapMessage(m);
        if (mapped) out.push(mapped);
      }
      // Short page = last page; saves one doomed follow-up request.
      if (rows.length < EXPORT_PAGE_LIMIT) break;
      const next = body?.cursor && typeof body.cursor === "object" ? (body.cursor as Record<string, unknown>).next : undefined;
      if (typeof next !== "string" || !next) break;
      cursor = next;
      if (out.length >= EXPORT_MAX_MESSAGES) {
        log.warn(`server-reader: export truncated at ${EXPORT_MAX_MESSAGES} messages for ${sessionId}`);
        break;
      }
    }
    return out;
  }

  private mapMessage(m: unknown): unknown | null {
    if (!m || typeof m !== "object") return null;
    const msg = m as Record<string, unknown>;
    const id = typeof msg.id === "string" ? msg.id : "";
    if (!id) return null;
    const type = typeof msg.type === "string" ? msg.type : "";
    const time = (msg.time && typeof msg.time === "object" ? msg.time : {}) as Record<string, unknown>;
    const info: Record<string, unknown> = { id, role: type === "assistant" ? "assistant" : "user" };
    if (typeof msg.agent === "string") info.agent = msg.agent;
    const model = (msg.model && typeof msg.model === "object" ? msg.model : null) as Record<string, unknown> | null;
    if (model && typeof model.providerID === "string" && typeof model.id === "string") {
      info.modelID = `${model.providerID}/${model.id}`;
    }
    if (typeof time.created === "number") info.time = { created: time.created };
    if (msg.tokens && typeof msg.tokens === "object") info.tokens = msg.tokens;

    let parts: unknown[];
    if (type === "assistant") {
      const content = Array.isArray(msg.content) ? (msg.content as unknown[]) : [];
      parts = content.map((p) => this.mapPart(p)).filter((p): p is Record<string, unknown> => p !== null);
    } else {
      // v2 user messages carry the prompt text at the top level.
      parts = typeof msg.text === "string" && msg.text ? [{ type: "text", text: msg.text }] : [];
    }
    return { info, parts };
  }

  private mapPart(p: unknown): Record<string, unknown> | null {
    if (!p || typeof p !== "object") return null;
    const part = p as Record<string, unknown>;
    const type = typeof part.type === "string" ? part.type : "";
    if (!type) return null;
    const out: Record<string, unknown> = { type };
    if (typeof part.text === "string") out.text = part.text;
    if (type === "tool") {
      if (typeof part.name === "string") out.tool = part.name;
      const st = (part.state && typeof part.state === "object" ? part.state : {}) as Record<string, unknown>;
      const state: Record<string, unknown> = {};
      if (st.input !== undefined) state.input = st.input;
      if (st.output !== undefined) state.output = st.output;
      if (typeof st.status === "string") state.status = st.status;
      if (typeof st.title === "string") state.title = st.title;
      out.state = state;
    }
    return out;
  }

  private async getJson(path: string): Promise<{ data?: unknown; cursor?: unknown } | null> {
    try {
      const res = await fetch(`${this.serverUrl}${path}`, {
        headers: this.authHeader(),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as { data?: unknown; cursor?: unknown };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`server-reader: GET ${path} failed: ${msg}`);
      return null;
    }
  }

  private authHeader(): Record<string, string> {
    const token = Buffer.from(`opencode:${this.password}`).toString("base64");
    return { Authorization: `Basic ${token}` };
  }
}
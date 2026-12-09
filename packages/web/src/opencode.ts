import type { Config } from "./config";
import { Database } from "bun:sqlite";
import { openSync, closeSync, readFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// OpenCode session client — READ-ONLY. Transcript detail goes through the
// `opencode export` CLI (stable, no schema coupling); the session LIST reads the
// DB directly (read-only bun:sqlite) because `opencode session list` filters out
// recent sessions by project/version — a global SELECT is the only way to list all.
// Editing (step 2) is deferred to an isolated Docker opencode.
// NOTE: `opencode export` truncates at 64KB when stdout is a pipe, so we redirect
// it to a temp file (same workaround oclog uses).

export class OpencodeError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "OpencodeError";
    this.status = status;
  }
}

export interface SessionListItem {
  id: string;
  title: string;
  created: number;
  updated: number;
  directory?: string;
  peakTokens?: number;
  msgCount?: number;
  model?: string;
  daemon?: { displayName: string; endpoint: string };
}

export interface SessionInfo {
  id: string;
  title: string;
  directory: string;
  version: string;
  time: { created?: number; updated?: number };
}

export interface ToolState {
  input?: unknown;
  output?: unknown;
  status?: string;
  title?: string;
}

export interface MessagePart {
  type: string;
  text?: string;
  tool?: string;
  state?: ToolState;
}

export interface MessageTokens {
  total?: number;
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

export interface MessageInfo {
  role: string;
  id: string;
  agent?: string;
  modelID?: string;
  time?: { created?: number };
  tokens?: MessageTokens;
}

export interface SessionMessage {
  info: MessageInfo;
  parts: MessagePart[];
}

export interface SessionExport {
  info: SessionInfo;
  messages: SessionMessage[];
}

export class OpencodeClient {
  private readonly bin: string;
  private readonly dbPath: string;
  private readonly timeoutMs: number;
  private readonly maxBytes = 100 * 1024 * 1024;
  // exportSession is called on every page view, poll (/since), and load-more
  // (/batch). For huge sessions (7000+ msgs → 50MB+ JSON) re-running the
  // opencode export subprocess per request hammers the server. Cache the parsed
  // result briefly so repeated requests within a viewing session reuse it.
  // Staleness: a poll misses within CACHE_TTL_MS, so new messages appear with
  // at most that delay — acceptable for a session viewer (not real-time-critical).
  private readonly exportCache = new Map<string, { data: SessionExport; expires: number }>();
  private static readonly CACHE_TTL_MS = 30_000;
  private static readonly CACHE_MAX = 2;

  constructor(cfg: Config) {
    this.bin = cfg.opencodeBin;
    this.dbPath = cfg.opencodeDbPath;
    this.timeoutMs = cfg.upstreamTimeoutMs;
  }

  // Global session list via read-only SQLite SELECT. `opencode session list` (CLI)
  // filters out recent sessions by project/version, so only a direct DB read lists
  // all. WAL mode: a read-only connection never blocks opencode's writes.
  async listSessions(limit: number): Promise<SessionListItem[]> {
    let db: Database;
    try {
      db = new Database(this.dbPath, { readonly: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new OpencodeError(`cannot open opencode DB (${this.dbPath}): ${msg}`, 502);
    }
    try {
      const rows = db
        .prepare(
          "SELECT s.id AS id, s.title AS title, s.time_created AS created, s.time_updated AS updated, s.directory AS directory, " +
            "m.peak AS peakTokens, m.calls AS msgCount, " +
            "(SELECT json_extract(m2.data,'$.modelID') FROM message m2 WHERE m2.session_id = s.id AND json_extract(m2.data,'$.modelID') IS NOT NULL AND json_extract(m2.data,'$.modelID') != '' ORDER BY m2.time_created DESC LIMIT 1) AS model " +
            "FROM session s LEFT JOIN (" +
            "SELECT session_id, MAX(CAST(json_extract(data,'$.tokens.input') AS INT) + CAST(json_extract(data,'$.tokens.cache.read') AS INT) + CAST(json_extract(data,'$.tokens.cache.write') AS INT)) AS peak, " +
            "COUNT(*) AS calls FROM message WHERE json_extract(data,'$.tokens.input') > 0 GROUP BY session_id" +
            ") m ON m.session_id = s.id " +
            "WHERE s.time_archived IS NULL ORDER BY s.time_updated DESC LIMIT ?"
        )
        .all(limit) as Array<{ id: unknown; title: unknown; created: unknown; updated: unknown; directory: unknown; peakTokens: unknown; msgCount: unknown; model: unknown }>;
      return rows
        .map((r) => {
          const id = typeof r.id === "string" ? r.id : "";
          if (!id) return null;
          return {
            id,
            title: typeof r.title === "string" && r.title ? r.title : "(untitled)",
            created: typeof r.created === "number" ? r.created : 0,
            updated: typeof r.updated === "number" ? r.updated : 0,
            directory: typeof r.directory === "string" ? r.directory : undefined,
            peakTokens: typeof r.peakTokens === "number" && r.peakTokens > 0 ? r.peakTokens : undefined,
            msgCount: typeof r.msgCount === "number" && r.msgCount > 0 ? r.msgCount : undefined,
            model: typeof r.model === "string" && r.model ? r.model : undefined,
          } as SessionListItem;
        })
        .filter((x): x is SessionListItem => x !== null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new OpencodeError(`session list query failed: ${msg}`, 502);
    } finally {
      db.close();
    }
    }

  async exportSession(id: string): Promise<SessionExport> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new OpencodeError(`bad session id: ${id}`, 400);
    }
    const now = Date.now();
    const hit = this.exportCache.get(id);
    if (hit && hit.expires > now) return hit.data;
    // Prefer a direct read-only DB pass: no subprocess, no 50MB stdout cap, no
    // per-poll re-export cost beyond the SQL + JSON.parse. Fall back to the
    // `opencode export` CLI if the DB path rejects (e.g. schema drift after an
    // opencode upgrade) so the viewer stays robust.
    let exp: SessionExport | null = null;
    try {
      exp = this.exportSessionFromDB(id);
    } catch (e) {
      if (e instanceof OpencodeError && (e.status === 400 || e.status === 404)) throw e;
    }
    if (!exp) {
      const raw = await this.runJSON(["export", id]);
      exp = parseSessionExport(raw);
      if (!exp) throw new OpencodeError(`malformed export for ${id}`, 502);
    }
    if (this.exportCache.size >= OpencodeClient.CACHE_MAX) {
      let oldestKey: string | null = null;
      let oldestExp = Infinity;
      for (const [k, v] of this.exportCache) {
        if (v.expires < oldestExp) { oldestExp = v.expires; oldestKey = k; }
      }
      if (oldestKey) this.exportCache.delete(oldestKey);
    }
    this.exportCache.set(id, { data: exp, expires: now + OpencodeClient.CACHE_TTL_MS });
    return exp;
  }

  async exportSessionRaw(id: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new OpencodeError(`bad session id: ${id}`, 400);
    }
    const { stdout, code } = await this.run(["export", id]);
    if (code !== 0) {
      throw new OpencodeError(`opencode export ${id} → exit ${code}`, 502);
    }
    return stdout;
  }

  async listModels(): Promise<string[]> {
    try {
      const { stdout, code } = await this.run(["models"]);
      if (code !== 0) return [];
      const seen = new Set<string>();
      const out: string[] = [];
      for (const raw of stdout.split(/\r?\n/)) {
        const line = raw.trim();
        // Provider/model shape: non-empty segments on both sides of '/',
        // alphanumeric + ._-. only. Rejects banner lines like "[omo-stable] ..."
        // (which start with '['), "Exporting session:" (no slash), empty lines.
        const m = line.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
        if (!m) continue;
        if (seen.has(line)) continue;
        seen.add(line);
        out.push(line);
      }
      out.sort();
      return out;
    } catch {
      return [];
    }
  }

  // Local mode has no daemon to ask for a pair code — the v2 web UI entry is
  // a daemon-side feature (and v1 has no server to open at all).
  async sendPrompt(_sessionId: string, _text: string): Promise<SendPromptResult> {
    // The local client reads the v1 SQLite DB directly; there is no live
    // session API to push a message into. Live interaction requires the
    // opencode2 runtime reached through a daemon (WORK_OPENCODE_READER_URL).
    throw new OpencodeError("live prompt requires the opencode2 runtime", 404);
  }

  // Direct read-only DB pass producing the same SessionExport shape as the CLI,
  // so the rest of the renderer is unchanged. message.data carries role/agent/
  // time/tokens; part.data carries {type,text/tool/state}. User messages store
  // the model as a bare `model` string, assistant messages as `modelID` — accept
  // either. 404 (no such session) propagates so the caller can return a real
  // not-found; other query errors bubble up to trigger the CLI fallback.
  private exportSessionFromDB(id: string): SessionExport {
    let db: Database;
    try {
      db = new Database(this.dbPath, { readonly: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new OpencodeError(`cannot open opencode DB (${this.dbPath}): ${msg}`, 502);
    }
    try {
      const srow = db
        .prepare("SELECT id, title, directory, version, time_created, time_updated FROM session WHERE id = ?")
        .get(id) as { id: string; title: string; directory: string; version: string; time_created: number; time_updated: number } | null;
      if (!srow) throw new OpencodeError(`session not found: ${id}`, 404);
      const info: SessionInfo = {
        id: srow.id,
        title: srow.title || "(untitled)",
        directory: srow.directory ?? "",
        version: srow.version ?? "",
        time: { created: srow.time_created, updated: srow.time_updated },
      };
      const mrows = db
        .prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id")
        .all(id) as Array<{ id: string; data: string }>;
      const prows = db
        .prepare("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, id")
        .all(id) as Array<{ message_id: string; data: string }>;
      const partsByMsg = new Map<string, MessagePart[]>();
      for (const p of prows) {
        let pd: unknown;
        try { pd = JSON.parse(p.data); } catch { continue; }
        const part = parsePart(pd);
        if (!part) continue;
        const arr = partsByMsg.get(p.message_id);
        if (arr) arr.push(part); else partsByMsg.set(p.message_id, [part]);
      }
      const messages: SessionMessage[] = [];
      for (const m of mrows) {
        let md: unknown;
        try { md = JSON.parse(m.data); } catch { continue; }
        const mi = parseMessageInfoDB(m.id, md);
        if (!mi) continue;
        messages.push({ info: mi, parts: partsByMsg.get(m.id) ?? [] });
      }
      return { info, messages };
    } catch (e) {
      if (e instanceof OpencodeError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new OpencodeError(`session export query failed: ${msg}`, 502);
    } finally {
      db.close();
    }
  }

  // --- subprocess plumbing ---

  private async runJSON(args: string[]): Promise<unknown> {
    const { stdout, code, stderr } = await this.run(args);
    if (code !== 0) {
      const why = stderr.trim() || `exit ${code}`;
      const status = /not found|no such/i.test(why) ? 404 : 502;
      throw new OpencodeError(`opencode ${args.join(" ")} failed: ${why}`, status);
    }
    const text = stdout.trim();
    if (!text) return null;
    const jsonText = stripNonJsonPreamble(text);
    if (jsonText === null) {
      throw new OpencodeError(`opencode ${args.join(" ")}: non-JSON output`, 502);
    }
    try {
      return JSON.parse(jsonText);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new OpencodeError(`opencode ${args.join(" ")}: malformed JSON (${msg})`, 502);
    }
  }

  private async run(args: string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
    // stdout → temp file: `opencode export` truncates at 64KB when stdout is a
    // pipe (kernel pipe buffer). stderr is small (progress lines) so a pipe is fine.
    const tmp = join(tmpdir(), `ocweb-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
    const fd = openSync(tmp, "w");
    const proc = Bun.spawn([this.bin, ...args], {
      stdout: fd,
      stderr: "pipe",
      env: process.env,
    });
    // Kill the process if it runs too long, so a hung CLI can't stall a request.
    const killer = setTimeout(() => {
      try { proc.kill(); } catch { /* already exited */ }
    }, this.timeoutMs);
    let stderr = "";
    let code: number | null = null;
    try {
      stderr = await readCapped(proc.stderr, 64 * 1024);
      code = await proc.exited;
    } finally {
      clearTimeout(killer);
      try { closeSync(fd); } catch { /* already closed */ }
    }
    let stdout = "";
    if (code === 0) {
      try {
        stdout = readFileSync(tmp, "utf-8");
      } catch { /* file vanished — treat as empty */ }
      if (stdout.length > this.maxBytes) {
        try { unlinkSync(tmp); } catch { /* best-effort */ }
        throw new OpencodeError(`opencode output exceeded ${this.maxBytes} bytes`, 413);
      }
    }
    try { unlinkSync(tmp); } catch { /* best-effort */ }
    return { stdout, stderr, code };
  }
}

export interface OpencodeClientInterface {
  listSessions(limit: number): Promise<SessionListItem[]>;
  exportSession(id: string): Promise<SessionExport>;
  exportSessionRaw(id: string): Promise<string>;
  listModels(): Promise<string[]>;
  /** Send a user message into a live v2 session so the conversation reacts in
   *  real time. Throws OpencodeError when the runtime can't do live prompts
   *  (v1/pi, local DB client) or the send fails. */
  sendPrompt(sessionId: string, text: string): Promise<SendPromptResult>;
}

export interface SendPromptResult {
  id: string;
  sessionID: string;
}

export class RemoteOpencodeClient implements OpencodeClientInterface {
  private readonly base: string;

  constructor(endpoint: string) {
    const trimmed = endpoint.replace(/\/$/, "");
    this.base = /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
  }

  async listSessions(limit: number): Promise<SessionListItem[]> {
    const res = await fetch(`${this.base}/api/opencode/sessions?limit=${limit}`);
    if (!res.ok) throw new OpencodeError(`remote listSessions → ${res.status}`, res.status);
    return (await res.json()) as SessionListItem[];
  }

  async exportSession(id: string): Promise<SessionExport> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new OpencodeError(`bad session id: ${id}`, 400);
    const res = await fetch(`${this.base}/api/opencode/sessions/${id}/export`);
    if (!res.ok) throw new OpencodeError(`remote exportSession → ${res.status}`, res.status);
    const raw = await res.json();
    const exp = parseSessionExport(raw);
    if (!exp) throw new OpencodeError(`malformed remote export for ${id}`, 502);
    return exp;
  }

  async exportSessionRaw(id: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new OpencodeError(`bad session id: ${id}`, 400);
    const res = await fetch(`${this.base}/api/opencode/sessions/${id}/raw`);
    if (!res.ok) throw new OpencodeError(`remote exportSessionRaw → ${res.status}`, res.status);
    const data = (await res.json()) as { raw?: string };
    return data.raw ?? "";
  }

  async listModels(): Promise<string[]> {
    return [];
  }

  async sendPrompt(sessionId: string, text: string): Promise<SendPromptResult> {
    if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new OpencodeError(`bad session id: ${sessionId}`, 400);
    const res = await fetch(`${this.base}/api/opencode/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; id?: string; sessionID?: string; error?: string }
      | null;
    if (!res.ok) {
      throw new OpencodeError(data?.error ? String(data.error) : `remote sendPrompt → ${res.status}`, res.status);
    }
    return { id: data?.id ?? "", sessionID: data?.sessionID ?? sessionId };
  }
}

export function isLocalhost(endpoint: string): boolean {
  const host = endpoint.replace(/^https?:\/\//, "").split(":")[0] ?? "";
  return /^(127\.|localhost$|0\.0\.0\.0$|::1$|\[::1\]$)/.test(host);
}

export class MultiDaemonOpencodeClient implements OpencodeClientInterface {
  private readonly clients: RemoteOpencodeClient[];

  constructor(endpoints: string[]) {
    this.clients = endpoints.map((ep) => new RemoteOpencodeClient(ep));
  }

  async listSessions(limit: number): Promise<SessionListItem[]> {
    const results = await Promise.allSettled(
      this.clients.map((c) => c.listSessions(limit)),
    );
    const all: SessionListItem[] = [];
    const seen = new Set<string>();
    for (const r of results) {
      if (r.status === "fulfilled") {
        for (const s of r.value) {
          if (s.id && !seen.has(s.id)) {
            seen.add(s.id);
            all.push(s);
          }
        }
      }
    }
    all.sort((a, b) => b.updated - a.updated);
    return all.slice(0, limit);
  }

  async exportSession(id: string): Promise<SessionExport> {
    try {
      return await Promise.any(this.clients.map((c) => c.exportSession(id)));
    } catch (e) {
      throw pickErrorFromAggregate(e, id);
    }
  }

  async exportSessionRaw(id: string): Promise<string> {
    try {
      return await Promise.any(this.clients.map((c) => c.exportSessionRaw(id)));
    } catch (e) {
      throw pickErrorFromAggregate(e, id);
    }
  }

  async listModels(): Promise<string[]> {
    const results = await Promise.allSettled(
      this.clients.map((c) => c.listModels()),
    );
    const models = new Set<string>();
    for (const r of results) {
      if (r.status === "fulfilled") {
        for (const m of r.value) models.add(m);
      }
    }
    return [...models];
  }

  async sendPrompt(sessionId: string, text: string): Promise<SendPromptResult> {
    // A send is a write — never fan it out to every daemon (double-send risk).
    // Try each in turn; a 404 (session lives elsewhere / daemon isn't v2) moves
    // to the next, any other error stops the chain so we don't resend.
    let lastErr: unknown = null;
    for (const c of this.clients) {
      try {
        return await c.sendPrompt(sessionId, text);
      } catch (e) {
        lastErr = e;
        if (!(e instanceof OpencodeError && e.status === 404)) break;
      }
    }
    throw lastErr instanceof OpencodeError ? lastErr : new OpencodeError("sendPrompt failed", 502);
  }
}

export function createOpencodeClient(cfg: Config, daemonEndpoint?: string): OpencodeClientInterface {
  if (cfg.opencodeReaderUrl) {
    return new RemoteOpencodeClient(cfg.opencodeReaderUrl);
  }
  if (daemonEndpoint && !isLocalhost(daemonEndpoint)) {
    return new RemoteOpencodeClient(daemonEndpoint);
  }
  return new OpencodeClient(cfg);
}

function pickErrorFromAggregate(e: unknown, id: string): OpencodeError {
  if (e instanceof AggregateError) {
    const errors = e.errors as unknown[];
    const non404 = errors.find(
      (err) => err instanceof OpencodeError && err.status !== 404,
    ) as OpencodeError | undefined;
    if (non404) return non404;
  }
  if (e instanceof OpencodeError) return e;
  return new OpencodeError(`session ${id} not found on any daemon`, 404);
}

async function readCapped(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new OpencodeError(`opencode output exceeded ${maxBytes} bytes`, 413);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks).toString("utf-8");
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

// `opencode export` (and other opencode subcommands that emit JSON) write
// status lines to stdout BEFORE the JSON payload:
//   • plugin banners via console.log: "[omo-stable] Downloading comment-checker binary..."
//   • plugin registration via console.log: "[omo-stable] ast-grep binary ready."
//   • CLI status: "Exporting session: ses_..."
//   • any other stdout-side logging from plugins
// These break JSON.parse(). Find the first line that starts a JSON object
// or array and slice from there. Returns null if no JSON-looking content.
//
// We try JSON.parse at each candidate (line starting with '{' or '[') and
// return the first one that parses — necessary because plugin banners like
// "[omo-stable] ..." also start with '[' but aren't JSON.
export function stripNonJsonPreamble(s: string): string | null {
  const lines = s.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
    const candidate = lines.slice(i).join("\n");
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function parseSessionExport(v: unknown): SessionExport | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const infoRaw = o.info;
  const msgsRaw = o.messages;
  if (!infoRaw || typeof infoRaw !== "object") return null;
  const info = parseSessionInfo(infoRaw);
  if (!info) return null;
  const messages = Array.isArray(msgsRaw) ? msgsRaw.map(parseMessage).filter((x): x is SessionMessage => x !== null) : [];
  return { info, messages };
}

function parseSessionInfo(v: unknown): SessionInfo | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : "";
  if (!id) return null;
  const timeRaw = o.time && typeof o.time === "object" ? (o.time as Record<string, unknown>) : {};
  return {
    id,
    title: asString(o.title) || "(untitled)",
    directory: asString(o.directory),
    version: asString(o.version),
    time: {
      created: typeof timeRaw.created === "number" ? timeRaw.created : undefined,
      updated: typeof timeRaw.updated === "number" ? timeRaw.updated : undefined,
    },
  };
}

// DB-direct counterpart of parseMessageInfo: message.data stores the model as a
// bare `model` string (user msgs) or `modelID` string (assistant msgs) — accept
// either so both roles render their model label correctly.
function parseMessageInfoDB(id: string, v: unknown): MessageInfo | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const role = typeof o.role === "string" ? o.role : "";
  if (!role) return null;
  const timeRaw = o.time && typeof o.time === "object" ? (o.time as Record<string, unknown>) : null;
  const modelID = typeof o.modelID === "string" ? o.modelID : (typeof o.model === "string" ? o.model : undefined);
  return {
    role,
    id,
    agent: typeof o.agent === "string" ? o.agent : undefined,
    modelID,
    time: timeRaw && typeof timeRaw.created === "number" ? { created: timeRaw.created } : undefined,
    tokens: parseTokens(o.tokens),
  };
}

function parseMessage(v: unknown): SessionMessage | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const infoRaw = o.info && typeof o.info === "object" ? o.info : null;
  if (!infoRaw) return null;
  const info = parseMessageInfo(infoRaw);
  if (!info) return null;
  const partsRaw = Array.isArray(o.parts) ? o.parts : [];
  const parts = partsRaw.map(parsePart).filter((x): x is MessagePart => x !== null);
  return { info, parts };
}

function parseMessageInfo(v: unknown): MessageInfo | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : "";
  const role = typeof o.role === "string" ? o.role : "";
  if (!id || !role) return null;
  const modelRaw = o.model && typeof o.model === "object" ? (o.model as Record<string, unknown>) : null;
  const timeRaw = o.time && typeof o.time === "object" ? (o.time as Record<string, unknown>) : null;
  return {
    role,
    id,
    agent: typeof o.agent === "string" ? o.agent : undefined,
    modelID: modelRaw && typeof modelRaw.modelID === "string" ? modelRaw.modelID : undefined,
    time: timeRaw && typeof timeRaw.created === "number" ? { created: timeRaw.created } : undefined,
    tokens: parseTokens(o.tokens),
  };
}

function parseTokens(v: unknown): MessageTokens | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const num = (k: string): number | undefined =>
    typeof o[k] === "number" && Number.isFinite(o[k] as number) ? (o[k] as number) : undefined;
  const t: MessageTokens = {};
  if (num("total") !== undefined) t.total = num("total");
  if (num("input") !== undefined) t.input = num("input");
  if (num("output") !== undefined) t.output = num("output");
  if (num("reasoning") !== undefined) t.reasoning = num("reasoning");
  const c = o.cache;
  if (c && typeof c === "object") {
    const co = c as Record<string, unknown>;
    const cr = typeof co.read === "number" && Number.isFinite(co.read as number) ? (co.read as number) : undefined;
    const cw = typeof co.write === "number" && Number.isFinite(co.write as number) ? (co.write as number) : undefined;
    if (cr !== undefined || cw !== undefined) t.cache = { read: cr, write: cw };
  }
  return Object.keys(t).length ? t : undefined;
}

function parsePart(v: unknown): MessagePart | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const type = typeof o.type === "string" ? o.type : "";
  if (!type) return null;
  const part: MessagePart = { type };
  if (typeof o.text === "string") part.text = o.text;
  if (typeof o.tool === "string") part.tool = o.tool;
  if (o.state && typeof o.state === "object") {
    const s = o.state as Record<string, unknown>;
    const state: ToolState = {};
    if (s.input !== undefined) state.input = s.input;
    if (s.output !== undefined) state.output = s.output;
    if (typeof s.status === "string") state.status = s.status;
    if (typeof s.title === "string") state.title = s.title;
    part.state = state;
  }
  return part;
}

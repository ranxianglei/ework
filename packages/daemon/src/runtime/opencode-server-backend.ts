import { spawn } from "bun";
import { log } from "../logger";
import type {
  RuntimeBackend,
  RuntimeSpawnOpts,
  RuntimeSpawnCallbacks,
  RuntimeHandle,
  SessionOutputResult,
  LastModelResult,
} from "./types";
import { stripDeniedEnv } from "./env-deny";

// opencode2 backend — drives a SHARED opencode v2 server.
//
// Unlike v1 (`opencode run` embeds the agent in the CLI process), v2's `run`
// is a thin client that sends the prompt to a long-lived server
// (`opencode serve`). Consequences this backend has to live with:
//   1. Killing the client does NOT stop the server-side run — every kill path
//      must be paired with POST /api/session/{id}/interrupt (see interruptSession
//      and the exit watcher in spawn()).
//   2. Sessions, messages and token counts live server-side (SQLite on the
//      server host), not in a local DB — introspection goes through the HTTP
//      API, not bun:sqlite.
//   3. Project directory = the client's cwd (v2 has no --dir flag; the
//      positional directory argument is not honored by `run`).
//
// The stdout JSON event stream is v1-compatible (lines carry sessionID), so
// the engine's session capture, stuck detection and output accounting are
// unchanged.
export class OpencodeServerBackend implements RuntimeBackend {
  readonly name = "opencode2";

  /** pid of a client process → the server session it is driving (for the exit watcher). */
  private readonly pidToSession = new Map<number, string>();

  constructor(
    private binary: string,
    private serverUrl: string,
    private password: string,
    private childEnvDeny: string[] = [],
  ) {
    const trimmed = serverUrl.replace(/\/$/, "");
    if (!trimmed) {
      throw new Error("WORK_RUNTIME=opencode2 requires OPENCODE_SERVER_URL (the opencode v2 server address)");
    }
    this.serverUrl = trimmed;
  }

  async spawn(opts: RuntimeSpawnOpts, cb: RuntimeSpawnCallbacks): Promise<RuntimeHandle> {
    // Preempt/resume safety: the server keeps generating after a previous
    // client is killed, so the session we are about to resume may still be
    // busy. Interrupt first (no-op when idle) so `run --session` starts clean.
    if (opts.resumeSessionId) {
      await this.interruptSession(opts.resumeSessionId);
    }

    const args: string[] = [this.binary, "run", "--server", this.serverUrl, "--format", "json", "--auto"];
    if (opts.resumeSessionId) {
      args.push("--session", opts.resumeSessionId);
    }
    if (opts.model) {
      args.push("--model", opts.model);
    }
    args.push(opts.prompt);

    const childEnv = stripDeniedEnv(opts.env, this.childEnvDeny);
    if (!opts.model) delete childEnv.OPENCODE_MODEL;
    // The v2 client authenticates to the server with HTTP basic auth; any
    // username works, the password is what matters. Injected here (not into
    // the daemon's own env) so it never leaks to unrelated children.
    childEnv.OPENCODE_PASSWORD = this.password;

    const proc = spawn({
      cmd: args,
      cwd: opts.workdir,
      env: childEnv,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });

    const stderr = proc.stderr;
    let stderrText: Promise<string>;
    let stderrTail = "";
    let stderrReader: import("stream/web").ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
    if (stderr && typeof stderr !== "number") {
      stderrReader = stderr.getReader();
      const dec = new TextDecoder();
      const STDERR_CAP = 64_000;
      stderrText = (async () => {
        try {
          while (true) {
            const { done, value } = await stderrReader!.read();
            if (done) break;
            stderrTail += dec.decode(value, { stream: true });
            if (stderrTail.length > STDERR_CAP) stderrTail = stderrTail.slice(-STDERR_CAP);
          }
        } catch {
          // stream error — keep whatever tail was captured; this promise must never reject
        }
        return stderrTail;
      })();
    } else {
      stderrText = Promise.resolve("");
    }
    const stderrPartial = () => stderrTail;
    const stderrCancel = () => {
      try {
        void stderrReader?.cancel().catch(() => {});
      } catch {
        // already released
      }
    };

    void this.readStdout(proc, proc.pid, cb);

    // Exit watcher: a non-zero client exit means we (or the OS) killed it, or
    // it crashed mid-run — the server-side run is still going. Interrupt it so
    // a dead client never leaves an orphan generation burning tokens.
    void proc.exited.then((code) => {
      const sid = this.pidToSession.get(proc.pid);
      if (sid === undefined) return;
      this.pidToSession.delete(proc.pid);
      if (code === 0) return; // normal completion — the run finished on its own
      log.info(`opencode2: client pid=${proc.pid} exited ${code}; interrupting server-side run ${sid}`);
      void this.interruptSession(sid);
    });

    return { pid: proc.pid, exited: proc.exited, stderrText, stderrPartial, stderrCancel };
  }

  private async readStdout(
    proc: ReturnType<typeof spawn>,
    pid: number,
    cb: RuntimeSpawnCallbacks,
  ): Promise<void> {
    let captured = false;
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let lineBuf = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      cb.onOutput();

      if (!captured) {
        lineBuf += decoder.decode(value, { stream: true });
        const lines = lineBuf.split("\n");
        lineBuf = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.sessionID) {
              this.pidToSession.set(pid, ev.sessionID as string);
              await cb.onSessionId(ev.sessionID as string);
              captured = true;
              break;
            }
          } catch { /* not json */ }
        }
      }
    }
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    const res = await this.getJson(`/api/session/${encodeURIComponent(sessionId)}`);
    return res !== null;
  }

  async lastSessionModel(sessionId: string | undefined): Promise<LastModelResult> {
    if (!sessionId) return { model: "" };
    // Newest messages first; the first assistant message carrying a model wins.
    const res = await this.getJson(
      `/api/session/${encodeURIComponent(sessionId)}/message?order=desc&limit=20`,
    );
    const body = res && typeof res === "object" ? (res as Record<string, unknown>).data : undefined;
    const msgs = Array.isArray(body) ? body : null;
    if (!msgs) return { model: "" };
    for (const m of msgs) {
      if (!m || typeof m !== "object") continue;
      const model = (m as Record<string, unknown>).model;
      if (model && typeof model === "object") {
        const mo = model as Record<string, unknown>;
        const providerID = typeof mo.providerID === "string" ? mo.providerID : "";
        const id = typeof mo.id === "string" ? mo.id : "";
        if (providerID && id) return { model: `${providerID}/${id}` };
      }
    }
    return { model: "" };
  }

  async getSessionOutputTokens(sessionId: string | undefined): Promise<SessionOutputResult> {
    if (!sessionId) return { hasOutput: true, tokenCount: 0 };
    const res = await this.getJson(`/api/session/${encodeURIComponent(sessionId)}`);
    const data = res && typeof res === "object" ? (res as Record<string, unknown>).data : undefined;
    const d = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    const tokens = d && typeof d.tokens === "object" ? (d.tokens as Record<string, unknown>) : null;
    const out = tokens && typeof tokens.output === "number" ? tokens.output : 0;
    return { hasOutput: out > 0, tokenCount: out };
  }

  async interruptSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    try {
      const res = await fetch(`${this.serverUrl}/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
        method: "POST",
        headers: this.authHeader(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        log.warn(`opencode2: interrupt ${sessionId} → HTTP ${res.status}`);
      }
    } catch (e) {
      // Best-effort by contract: a dead/unreachable server must never throw
      // into the kill/preempt paths.
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`opencode2: interrupt ${sessionId} failed: ${msg}`);
    }
  }

  // ─── HTTP plumbing ───

  private getJson(path: string): Promise<unknown | null> {
    return this.requestJson(path);
  }

  private authHeader(): Record<string, string> {
    const token = Buffer.from(`opencode:${this.password}`).toString("base64");
    return { Authorization: `Basic ${token}` };
  }

  private async requestJson(path: string): Promise<unknown | null> {
    try {
      const res = await fetch(`${this.serverUrl}${path}`, {
        headers: this.authHeader(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }
}
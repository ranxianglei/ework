import { spawn } from "bun";
import { Database } from "bun:sqlite";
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

export class OpencodeBackend implements RuntimeBackend {
  readonly name = "opencode";

  constructor(
    private binary: string,
    private dbPath: string,
    private childEnvDeny: string[] = [],
  ) {}

  async spawn(opts: RuntimeSpawnOpts, cb: RuntimeSpawnCallbacks): Promise<RuntimeHandle> {
    const args = [this.binary, "run", "--format", "json", "--dir", opts.workdir];

    if (opts.resumeSessionId) {
      args.push("--session", opts.resumeSessionId);
    }
    if (opts.model) {
      args.push("--model", opts.model);
    }
    args.push(opts.prompt);

    const childEnv = stripDeniedEnv(opts.env, this.childEnvDeny);
    if (!opts.model) delete childEnv.OPENCODE_MODEL;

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
      // Manual reader (not Response.text()): resolves only at EOF otherwise, and
      // orphaned descendants inheriting the fd would park the engine forever.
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

    void this.readStdout(proc, cb);

    return { pid: proc.pid, exited: proc.exited, stderrText, stderrPartial, stderrCancel };
  }

  private async readStdout(
    proc: ReturnType<typeof spawn>,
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
    let db: Database;
    try {
      db = new Database(this.dbPath, { readonly: true });
    } catch {
      return false;
    }
    try {
      const row = db.prepare("SELECT 1 FROM session WHERE id = ? LIMIT 1").get(sessionId);
      return !!row;
    } catch {
      return false;
    } finally {
      db.close();
    }
  }

  async lastSessionModel(sessionId: string | undefined): Promise<LastModelResult> {
    if (!sessionId) return { model: "" };
    let db: Database;
    try {
      db = new Database(this.dbPath, { readonly: true });
    } catch {
      return { model: "" };
    }
    try {
      const row = db.prepare(
        "SELECT json_extract(data,'$.modelID') AS model FROM message " +
        "WHERE session_id = ? AND json_extract(data,'$.modelID') IS NOT NULL AND json_extract(data,'$.modelID') != '' " +
        "ORDER BY time_created DESC LIMIT 1"
      ).get(sessionId) as { model: string | null } | null;
      return { model: row?.model ?? "" };
    } catch {
      return { model: "" };
    } finally {
      db.close();
    }
  }

  async getSessionOutputTokens(sessionId: string | undefined): Promise<SessionOutputResult> {
    if (!sessionId) return { hasOutput: true, tokenCount: 0 };
    let db: Database;
    try {
      db = new Database(this.dbPath, { readonly: true });
    } catch {
      return { hasOutput: true, tokenCount: 0 };
    }
    try {
      const row = db.prepare(
        "SELECT COUNT(*) AS n, COALESCE(SUM(CAST(json_extract(data,'$.tokens.output') AS INT)), 0) AS tokens " +
        "FROM message WHERE session_id = ? AND json_extract(data,'$.role') = 'assistant'"
      ).get(sessionId) as { n: number; tokens: number } | null;
      if (!row) return { hasOutput: true, tokenCount: 0 };
      return { hasOutput: row.n > 0 && row.tokens > 0, tokenCount: row.tokens };
    } catch {
      return { hasOutput: true, tokenCount: 0 };
    } finally {
      db.close();
    }
  }

  // v1 runs in-process with the CLI client: killing the client ends the run,
  // so there is no server-side generation to interrupt.
  async interruptSession(_sessionId: string): Promise<void> {
    // no-op by design
  }
}

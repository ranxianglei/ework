export interface RuntimeSpawnOpts {
  workdir: string;
  prompt: string;
  model?: string;
  resumeSessionId?: string;
  env: Record<string, string | undefined>;
}

export interface RuntimeSpawnCallbacks {
  onOutput: () => void;
  onSessionId: (id: string) => Promise<void> | void;
}

export interface LastModelResult {
  model: string;
}

export interface RuntimeHandle {
  pid: number;
  exited: Promise<number>;
  stderrText: Promise<string>;
  /** Best-effort stderr captured so far (tail-capped); safe to call anytime. */
  stderrPartial(): string;
  /** Release the stderr stream when EOF will never arrive (orphaned descendants). */
  stderrCancel(): void;
}

export interface SessionOutputResult {
  hasOutput: boolean;
  tokenCount: number;
}

export interface RuntimeBackend {
  readonly name: string;

  spawn(opts: RuntimeSpawnOpts, callbacks: RuntimeSpawnCallbacks): Promise<RuntimeHandle>;
  lastSessionModel(sessionId: string | undefined): Promise<LastModelResult>;

  sessionExists(sessionId: string): Promise<boolean>;

  getSessionOutputTokens(sessionId: string | undefined): Promise<SessionOutputResult>;

  /**
   * Best-effort stop of a running server-side session. Implementations must
   * never throw (log and swallow). v1/opencode and pi run in-process with the
   * CLI client, so killing the client ends the run — no-op there. opencode2
   * runs against a shared server that keeps generating after the client dies,
   * so the daemon must interrupt explicitly.
   */
  interruptSession(sessionId: string): Promise<void>;
}

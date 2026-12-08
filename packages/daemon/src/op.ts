import { log } from "./logger";
import { getDB } from "./db";
import type { TrackerRef, Issue, IssueState, OpSession, SessionState, Message } from "./trackers/types";

// ─── Row Types ───

interface IssueRow {
  uid: string;
  tracker_type: string;
  tracker_scope_key: string;
  tracker_scope: string;
  tracker_issue_id: string;
  state: string;
  title: string;
  created_at: string;
  updated_at: string;
  owner_daemon_id: number | null;
}

interface SessionRow {
  uid: string;
  issue_id: string;
  name: string;
  state: string;
  opencode_session_id: string | null;
  opencode_pid: number | null;
  workdir: string | null;
  created_at: string;
  started_at: number | null;
  progress_comment_id: string | null;
  reaction_comment_id: string | null;
  current_prompt: string | null;
  last_output_at: string | null;
  nudge_rounds: number;
  stuck_nudge_rounds: number;
  generation: number;
  expected_heartbeat_at: number | null;
}

interface MessageRow {
  uid: string;
  session_id: string;
  content: string;
  source_comment_id: string | null;
  reaction_comment_id: string | null;
  model: string | null;
  status: string;
  attempts: number;
  infra_attempts: number;
  pending_since: string | null;
  retry_after: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// ─── Row → Domain Mappers ───

function rowToIssue(row: IssueRow): Issue {
  let scope: Record<string, string>;
  try { scope = JSON.parse(row.tracker_scope); } catch { scope = {}; }
  return {
    id: row.uid,
    trackerType: row.tracker_type,
    trackerScope: scope,
    trackerScopeKey: row.tracker_scope_key,
    trackerIssueId: row.tracker_issue_id,
    state: row.state as IssueState,
    title: row.title,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    ownerDaemonId: row.owner_daemon_id ?? null,
  };
}

function rowToSession(row: SessionRow): OpSession {
  return {
    id: row.uid,
    issueId: row.issue_id,
    name: row.name,
    state: row.state as SessionState,
    opencodeSessionId: row.opencode_session_id ?? undefined,
    opencodePid: row.opencode_pid ?? undefined,
    workdir: row.workdir ?? undefined,
    createdAt: new Date(row.created_at),
    startedAt: row.started_at ?? undefined,
    progressCommentId: row.progress_comment_id ?? undefined,
    reactionCommentId: row.reaction_comment_id ?? undefined,
    currentPrompt: row.current_prompt ?? undefined,
    lastOutputAt: row.last_output_at ? new Date(row.last_output_at).getTime() : undefined,
    nudgeRounds: row.nudge_rounds ?? 0,
    stuckNudgeRounds: row.stuck_nudge_rounds ?? 0,
    generation: row.generation ?? 0,
    expectedHeartbeatAt: row.expected_heartbeat_at ?? undefined,
  };
}

function rowToMessage(row: MessageRow): Message {
  return {
    id: row.uid,
    sessionId: row.session_id,
    content: row.content,
    sourceCommentId: row.source_comment_id ?? undefined,
    reactionCommentId: row.reaction_comment_id ?? undefined,
    model: row.model ?? undefined,
    status: row.status as Message["status"],
    attempts: row.attempts,
    infraAttempts: row.infra_attempts ?? 0,
    pendingSince: row.pending_since ? new Date(row.pending_since) : undefined,
    retryAfter: row.retry_after ? new Date(row.retry_after) : undefined,
    error: row.error ?? undefined,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export function sessionToTrackerRef(session: OpSession, issue: Issue): TrackerRef {
  return {
    trackerType: issue.trackerType,
    scope: issue.trackerScope,
    issueId: issue.trackerIssueId,
  };
}

/** True for SQLite/MySQL foreign-key violations (message- or errno-based). */
export function isForeignKeyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { message?: string; errno?: number };
  if (typeof e.message === "string" && /FOREIGN KEY constraint failed/i.test(e.message)) return true;
  return e.errno === 1452; // MySQL ER_NO_REFERENCED_ROW_2
}

// ─── Store (async DAO over the global AsyncDatabase from db.ts) ───

export class Store {
  // No constructor IO: the DB is opened globally by initDB() at boot.
  // Tests rely on tests/setup.ts to call initDB() in beforeAll.
  // projectPriorities (from WORK_PROJECT_PRIORITIES) only steers queue
  // pickup order in getGlobalPendingMessages; default [] = pure FIFO.
  constructor(private readonly projectPriorities: { scope: string; priority: number }[] = []) {}

  // ─── Issues ───

  async getIssue(id: string): Promise<Issue | undefined> {
    const row = await getDB().get<IssueRow>("SELECT * FROM {{issues}} WHERE uid = ?", [id]);
    return row ? rowToIssue(row) : undefined;
  }

  async findIssue(trackerType: string, scopeKey: string, issueId: string): Promise<Issue | undefined> {
    const row = await getDB().get<IssueRow>(
      "SELECT * FROM {{issues}} WHERE tracker_type = ? AND tracker_scope_key = ? AND tracker_issue_id = ?",
      [trackerType, scopeKey, issueId]
    );
    return row ? rowToIssue(row) : undefined;
  }

  /** All issues across trackers/scopes sharing a mirror (tracker) issue id —
   * used by the admin stop-work endpoint, which is told mirror numbers only. */
  async findIssuesByTrackerIssueId(issueId: string): Promise<Issue[]> {
    const rows = await getDB().all<IssueRow>(
      "SELECT * FROM {{issues}} WHERE tracker_issue_id = ?",
      [issueId]
    );
    return rows.map(rowToIssue);
  }

  async findOrCreateIssue(ref: TrackerRef, scopeKey: string, title: string): Promise<Issue> {
    const existing = await this.findIssue(ref.trackerType, scopeKey, ref.issueId);
    if (existing) {
      if (title && existing.title !== title) {
        await getDB().run("UPDATE {{issues}} SET title = ?, updated_at = ? WHERE uid = ?", [
          title,
          new Date().toISOString(),
          existing.id,
        ]);
        existing.title = title;
      }
      return existing;
    }

    const now = new Date();
    const id = crypto.randomUUID();
    await getDB().run(
      "INSERT OR IGNORE INTO {{issues}} (uid, tracker_type, tracker_scope_key, tracker_scope, tracker_issue_id, state, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, ref.trackerType, scopeKey, JSON.stringify(ref.scope), ref.issueId, "created", title, now.toISOString(), now.toISOString()]
    );

    // Re-read in case INSERT OR IGNORE hit a concurrent insert
    const inserted = await this.findIssue(ref.trackerType, scopeKey, ref.issueId);
    if (inserted) return inserted;

    return {
      id, trackerType: ref.trackerType, trackerScope: ref.scope,
      trackerScopeKey: scopeKey, trackerIssueId: ref.issueId,
      state: "created", title, createdAt: now, updatedAt: now,
    };
  }

  async updateIssueState(id: string, state: IssueState): Promise<void> {
    await getDB().run("UPDATE {{issues}} SET state = ?, updated_at = ? WHERE uid = ?", [
      state,
      new Date().toISOString(),
      id,
    ]);
  }

  async listActiveIssues(): Promise<Issue[]> {
    const rows = await getDB().all<IssueRow>("SELECT * FROM {{issues}} WHERE state != 'closed'");
    return rows.map(rowToIssue);
  }

  async listAllIssues(): Promise<Issue[]> {
    const rows = await getDB().all<IssueRow>("SELECT * FROM {{issues}}");
    return rows.map(rowToIssue);
  }

  // ─── OpSessions ───

  async getSession(id: string): Promise<OpSession | undefined> {
    const row = await getDB().get<SessionRow>("SELECT * FROM {{op_sessions}} WHERE uid = ?", [id]);
    return row ? rowToSession(row) : undefined;
  }

  async getSessionByName(issueId: string, name: string): Promise<OpSession | undefined> {
    const row = await getDB().get<SessionRow>(
      "SELECT * FROM {{op_sessions}} WHERE issue_id = ? AND name = ?",
      [issueId, name]
    );
    return row ? rowToSession(row) : undefined;
  }

  async getSessionsForIssue(issueId: string): Promise<OpSession[]> {
    const rows = await getDB().all<SessionRow>(
      "SELECT * FROM {{op_sessions}} WHERE issue_id = ? ORDER BY created_at",
      [issueId]
    );
    return rows.map(rowToSession);
  }

  async createSession(issueId: string, name: string): Promise<OpSession> {
    const existing = await this.getSessionByName(issueId, name);
    if (existing) return existing;

    const session: OpSession = {
      id: crypto.randomUUID(),
      issueId,
      name,
      state: "idle",
      createdAt: new Date(),
    };
    await getDB().run(
      "INSERT OR IGNORE INTO {{op_sessions}} (uid, issue_id, name, state, opencode_session_id, opencode_pid, workdir, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [session.id, session.issueId, session.name, session.state, null, null, null, session.createdAt.toISOString()]
    );
    return session;
  }

  async updateSession(id: string, patch: Partial<OpSession>): Promise<OpSession | undefined> {
    const row = await getDB().get<SessionRow>("SELECT * FROM {{op_sessions}} WHERE uid = ?", [id]);
    if (!row) return undefined;
    const existing = rowToSession(row);
    const updated = { ...existing, ...patch };

    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (updated.state !== undefined) { sets.push("state = ?"); vals.push(updated.state); }
    if (updated.opencodeSessionId !== undefined) { sets.push("opencode_session_id = ?"); vals.push(updated.opencodeSessionId ?? null); }
    if (updated.opencodePid !== undefined) { sets.push("opencode_pid = ?"); vals.push(updated.opencodePid ?? null); }
    if (updated.workdir !== undefined) { sets.push("workdir = ?"); vals.push(updated.workdir ?? null); }
    if (updated.startedAt !== undefined) { sets.push("started_at = ?"); vals.push(updated.startedAt ?? null); }
    if (updated.progressCommentId !== undefined) { sets.push("progress_comment_id = ?"); vals.push(updated.progressCommentId ?? null); }
    if (updated.reactionCommentId !== undefined) { sets.push("reaction_comment_id = ?"); vals.push(updated.reactionCommentId ?? null); }
    if (updated.currentPrompt !== undefined) { sets.push("current_prompt = ?"); vals.push(updated.currentPrompt ?? null); }
    if (updated.lastOutputAt !== undefined) { sets.push("last_output_at = ?"); vals.push(updated.lastOutputAt != null ? new Date(updated.lastOutputAt).toISOString() : null); }
    if (updated.nudgeRounds !== undefined) { sets.push("nudge_rounds = ?"); vals.push(updated.nudgeRounds); }
    if (updated.stuckNudgeRounds !== undefined) { sets.push("stuck_nudge_rounds = ?"); vals.push(updated.stuckNudgeRounds); }
    if (updated.generation !== undefined) { sets.push("generation = ?"); vals.push(updated.generation); }

    if (sets.length === 0) return updated;

    vals.push(id);
    await getDB().run(
      `UPDATE {{op_sessions}} SET ${sets.join(", ")} WHERE uid = ?`,
      vals
    );
    return updated;
  }

  async listAllSessions(): Promise<OpSession[]> {
    const rows = await getDB().all<SessionRow>("SELECT * FROM {{op_sessions}}");
    return rows.map(rowToSession);
  }

  async listSessionsWithPid(daemonId: number): Promise<Array<{ id: string; opencodePid: number; opencodeSessionId?: string }>> {
    const rows = await getDB().all<{ uid: string; opencode_pid: number; opencode_session_id: string | null }>(
      `SELECT s.uid, s.opencode_pid, s.opencode_session_id FROM {{op_sessions}} s
       INNER JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE s.opencode_pid IS NOT NULL AND i.owner_daemon_id = ?`,
      [daemonId]
    );
    return rows.map((r) => ({ id: r.uid, opencodePid: r.opencode_pid, opencodeSessionId: r.opencode_session_id ?? undefined }));
  }

  async listNonIdleSessions(): Promise<OpSession[]> {
    const rows = await getDB().all<SessionRow>("SELECT * FROM {{op_sessions}} WHERE state != 'idle'");
    return rows.map(rowToSession);
  }

  // ─── Messages ───

  async createMessage(
    sessionId: string,
    content: string,
    sourceCommentId?: string,
    reactionCommentId?: string,
    model?: string,
  ): Promise<Message> {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    await getDB().run(
      "INSERT OR IGNORE INTO {{messages}} (uid, session_id, content, source_comment_id, reaction_comment_id, model, status, attempts, infra_attempts, pending_since, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, sessionId, content, sourceCommentId ?? null, reactionCommentId ?? null, model ?? null, "pending", 0, 0, now, null, now, now]
    );
    return {
      id, sessionId, content, sourceCommentId, reactionCommentId,
      status: "pending", attempts: 0, infraAttempts: 0, pendingSince: new Date(now),
      createdAt: new Date(now), updatedAt: new Date(now),
      model,
    };
  }

  async getMessage(id: string): Promise<Message | undefined> {
    const row = await getDB().get<MessageRow>("SELECT * FROM {{messages}} WHERE uid = ?", [id]);
    return row ? rowToMessage(row) : undefined;
  }

  /** Pickup scan must skip messages still inside an infra-retry backoff hold. */
  private static readonly RETRY_HOLD_SQL = "(retry_after IS NULL OR retry_after <= ?)";

  async getNextPendingMessage(sessionId: string): Promise<Message | undefined> {
    const row = await getDB().get<MessageRow>(
      `SELECT * FROM {{messages}} WHERE session_id = ? AND status = 'pending' AND ${Store.RETRY_HOLD_SQL} ORDER BY created_at ASC LIMIT 1`,
      [sessionId, new Date().toISOString()]
    );
    return row ? rowToMessage(row) : undefined;
  }

  async countMessagesByStatus(sessionId: string, status: string): Promise<number> {
    const rows = await getDB().all<{ n?: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} WHERE session_id = ? AND status = ?",
      [sessionId, status],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async countPendingWorkerMessages(names: string[]): Promise<number> {
    // Prefix matching: worker sessions rotate (conflict-worker-N-r1) and are
    // categorized (conflict-worker-E) — exact IN() missed every suffixed
    // generation, skewing the night-boost demand count (owner 2026-10-21).
    // The caller's family list is authoritative (it sizes infra demand);
    // an empty list falls back to the legacy worker families.
    const likes = (
      names.length > 0 ? names : ["conflict-worker", "ci-worker", "ci-master", "release-worker", "ci-engineer", "classifier-worker"]
    ).map((n) => `${n}%`);
    const where = likes.map(() => "s.name LIKE ?").join(" OR ");
    const rows = await getDB().all<{ n?: number }>(
      `SELECT COUNT(*) AS n FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id WHERE m.status = 'pending' AND (${where})`,
      likes,
    );
    return Number((rows[0] as { n?: number } | undefined)?.n ?? 0);
  }

  async getRunningWithPid(): Promise<{ id: string; pid: number | null; updatedAt: Date; key: string }[]> {
    // Compose the session key in JS, not SQL: `AS key` is a reserved word on
    // MySQL and `||` concatenation is sqlite-only — the SQL-composed variant
    // made the reconciler throw on every tick for MySQL-backed daemons
    // (host fleet, 2026-10-24).
    const rows = await getDB().all<{
      id: string; pid: number | null; updated_at: string;
      tracker_type: string; tracker_scope_key: string; tracker_issue_id: string; name: string;
    }>(
      `SELECT m.uid AS id, s.opencode_pid AS pid, m.updated_at AS updated_at,
              i.tracker_type AS tracker_type, i.tracker_scope_key AS tracker_scope_key,
              i.tracker_issue_id AS tracker_issue_id, s.name AS name
       FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id
       JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE m.status = 'running'`,
    );
    return rows.map((r) => ({
      id: r.id,
      pid: r.pid ?? null,
      updatedAt: new Date(r.updated_at),
      key: `${r.tracker_type}:${r.tracker_scope_key}#${r.tracker_issue_id}@${r.name}`,
    }));
  }

  async getGlobalPendingMessages(limit: number): Promise<Message[]> {
    const now = new Date().toISOString();
    const rows = this.projectPriorities.length > 0
      ? await this.priorityOrderedPending(now, limit)
      : await getDB().all<MessageRow>(
          `SELECT m.* FROM {{messages}} m
           JOIN {{op_sessions}} s ON s.uid = m.session_id
           JOIN {{issues}} i ON i.uid = s.issue_id
           WHERE m.status = 'pending' AND (m.retry_after IS NULL OR m.retry_after <= ?)
           ORDER BY COALESCE(i.dispatch_priority, 0) DESC, m.created_at ASC LIMIT ?`,
          [now, limit]
        );
    return rows.map(rowToMessage);
  }

  /**
   * WORK_PROJECT_PRIORITIES pickup, age-first across all lanes (owner
   * 2026-10-30): fresh submissions are protected by issue pins at enqueue
   * time, and saturated lanes are skipped by the drain's per-lane caps —
   * so global age order starves nobody and no claim is ever released for
   * ordering reasons. The former infra-lane-bucket-first ordering plus the
   * yield gate deadlocked the fleet three times (2026-10-27 busy-session
   * freeze, 2026-10-30 cross-bucket mutual starvation, 0.4.136 carousel).
   */
  private async priorityOrderedPending(nowIso: string, limit: number): Promise<MessageRow[]> {
    const whens: string[] = [];
    const caseParams: unknown[] = [];
    for (const { scope, priority } of this.projectPriorities) {
      whens.push("WHEN i.tracker_scope_key = ? THEN ?");
      caseParams.push(scope, priority);
    }
    return getDB().all<MessageRow>(
      `SELECT m.* FROM {{messages}} m
       JOIN {{op_sessions}} s ON s.uid = m.session_id
       JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE m.status = 'pending' AND (m.retry_after IS NULL OR m.retry_after <= ?)
       ORDER BY COALESCE(i.dispatch_priority, 0) DESC, m.created_at ASC,
         CASE ${whens.join(" ")} ELSE 0 END DESC
       LIMIT ?`,
      [nowIso, ...caseParams, limit]
    );
  }

  /** Set the drain-dispatch priority of mirror issues (admin boost endpoint;
   *  the classifier board re-stamps the root-cause aggregation set every
   *  round). Tracker ids only, like stop-work. Returns rows updated. */
  async setIssueDispatchPriority(trackerIssueIds: string[], priority: number): Promise<number> {
    const ids = [...new Set(trackerIssueIds)];
    if (ids.length === 0) return 0;
    const ph = ids.map(() => "?").join(",");
    const res = await getDB().run(
      `UPDATE {{issues}} SET dispatch_priority = ?, updated_at = ? WHERE tracker_issue_id IN (${ph})`,
      [priority, new Date().toISOString(), ...ids]
    );
    return res.changes;
  }

  async bumpMessageAttempts(id: string): Promise<void> {
    await getDB().run("UPDATE {{messages}} SET attempts = attempts + 1, updated_at = ? WHERE uid = ?", [
      new Date().toISOString(),
      id,
    ]);
  }

  /** Infra-failure retries use their own budget; `attempts` stays content-only. */
  async bumpInfraAttempts(id: string): Promise<void> {
    await getDB().run("UPDATE {{messages}} SET infra_attempts = infra_attempts + 1, updated_at = ? WHERE uid = ?", [
      new Date().toISOString(),
      id,
    ]);
  }

  /** Manual retry resets the infra budget so an exhausted row can run again. */
  async resetInfraAttempts(id: string): Promise<void> {
    await getDB().run("UPDATE {{messages}} SET infra_attempts = 0, updated_at = ? WHERE uid = ?", [
      new Date().toISOString(),
      id,
    ]);
  }

  /** Set/clear the backoff hold. ISO-8601 strings compare lexicographically. */
  async setRetryAfter(id: string, untilIso: string | null): Promise<void> {
    await getDB().run(
      "UPDATE {{messages}} SET retry_after = ?, updated_at = ? WHERE uid = ?",
      [untilIso, new Date().toISOString(), id]
    );
  }

  /**
   * Atomic infra-retry requeue: flip the message back to pending AND set the
   * backoff hold in a single write. Two separate statements would leave a
   * window where the message is claimable but its hold is not yet visible
   * (status transitions clear retry_after), letting a racing daemon pull it
   * out before the backoff elapses.
   */
  async requeueWithBackoff(id: string, error: string, retryAfterIso: string): Promise<void> {
    const now = new Date().toISOString();
    await getDB().run(
      "UPDATE {{messages}} SET status = 'pending', pending_since = ?, retry_after = ?, error = ?, updated_at = ? WHERE uid = ?",
      [now, retryAfterIso, error, now, id]
    );
  }

  /**
   * Restart recovery: shift the pending clock of every pending message owned by
   * this daemon to now, so time the engine spent down does not count toward
   * stale-pending age. Scoped to owned issues — other daemons' queues are live.
   */
  async shiftPendingSinceForOwned(daemonId: number): Promise<number> {
    const res = await getDB().run(
      `UPDATE {{messages}} SET pending_since = ?, updated_at = ?
       WHERE status = 'pending' AND session_id IN (
         SELECT s.uid FROM {{op_sessions}} s
         INNER JOIN {{issues}} i ON i.uid = s.issue_id
         WHERE i.owner_daemon_id = ?
       )`,
      [new Date().toISOString(), new Date().toISOString(), daemonId]
    );
    return res.changes;
  }

  async updateMessageStatus(id: string, status: Message["status"], error?: string): Promise<void> {
    const row = await getDB().get<MessageRow>("SELECT * FROM {{messages}} WHERE uid = ?", [id]);
    const attempts = row ? row.attempts + (status === "failed" ? 1 : 0) : 0;
    // Entering pending restarts the staleness clock; any other transition drops
    // it. A normal requeue also clears any lingering backoff hold.
    const now = new Date().toISOString();
    await getDB().run(
      "UPDATE {{messages}} SET status = ?, attempts = ?, pending_since = ?, retry_after = NULL, error = ?, updated_at = ? WHERE uid = ?",
      [status, attempts, status === "pending" ? now : null, error ?? null, now, id]
    );
  }

  /**
   * Warm-session fast path (owner policy 2026-11-12): once a session picks
   * up work it is not sent back to the cold FIFO — pending messages whose
   * session kept traffic within the warm window jump the global queue so the
   * context (prompt cache / KV) stays hot. A session silent longer than the
   * window is cold again and queues normally. `{{...}}` tables + rowToMessage
   * mirror getPendingForIssue (raw rows carry snake_case + INTEGER id).
   */
  async getWarmPendingMessages(warmCutoffIso: string, limit: number): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      `SELECT m.* FROM {{messages}} m
       JOIN {{op_sessions}} s ON s.uid = m.session_id
       WHERE m.status = 'pending' AND (m.retry_after IS NULL OR m.retry_after <= ?)
         AND s.last_output_at IS NOT NULL AND s.last_output_at >= ?
       ORDER BY s.last_output_at DESC, m.created_at ASC
       LIMIT ?`,
      [new Date().toISOString(), warmCutoffIso, limit],
    );
    return rows.map(rowToMessage);
  }

  async getPendingForIssue(issueId: string): Promise<Message[]> {
    const nowIso = new Date().toISOString();
    // Must map through rowToMessage like getGlobalPendingMessages: raw rows
    // carry snake_case + INTEGER id, so callers reading msg.id / msg.sessionId
    // (claimMessage matches WHERE uid; sessionId feeds getSession) would break
    // or crash — handleBoost's diag log surfaced this as "msg.id.slice is not
    // a function" on 2026-10-23.
    const rows = await getDB().all<MessageRow>(
      "SELECT m.* FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id WHERE s.issue_id = ? AND m.status = 'pending' AND (m.retry_after IS NULL OR m.retry_after <= ?) ORDER BY m.created_at ASC",
      [issueId, nowIso],
    );
    return rows.map(rowToMessage);
  }

  async countRunningConflictMessages(excludeUid: string): Promise<number> {
    const res = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} WHERE status = 'running' AND source_comment_id LIKE 'merge-conflict-%' AND uid != ?",
      [excludeUid]
    );
    return res?.n ?? 0;
  }

  async countRunningCiMessages(excludeUid: string): Promise<number> {
    const res = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} WHERE status = 'running' AND source_comment_id LIKE 'ci-fail-%' AND uid != ?",
      [excludeUid]
    );
    return res?.n ?? 0;
  }

  /** Unified CI-engineer pool (owner policy 2026-11-03: one bot owns BOTH
   * ci-fail and merge-conflict) — running messages of both scid families
   * counted together against WORK_CI_MAX_CONCURRENT. */
  async countRunningEngineerMessages(excludeUid: string): Promise<number> {
    const res = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} WHERE status = 'running' AND uid != ? AND (source_comment_id LIKE 'ci-fail-%' OR source_comment_id LIKE 'merge-conflict-%')",
      [excludeUid]
    );
    return res?.n ?? 0;
  }

  /** Shared attempt budget for the unified engineer lane: real attempts across
   * BOTH scid families for one issue within the window. Same infra-kill
   * exclusion as countAutoLaneMessages (interrupted/web-gate rows do not burn
   * the budget — 2026-10-30 postmortem). */
  async countAutoLaneEngineerMessages(issueId: string, issueNumber: string, sinceIso: string): Promise<number> {
    const res = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id WHERE s.issue_id = ? AND (m.source_comment_id LIKE ? OR m.source_comment_id LIKE ?) AND m.created_at >= ? AND m.status IN ('running','done','failed') AND NOT (m.status='failed' AND (m.error LIKE 'infra:%' OR m.error LIKE 'web transient%' OR m.error LIKE 'gate: web%' OR m.error LIKE 'force stopped%' OR m.error LIKE 'engine crash%' OR m.error LIKE 'issue closed%'))",
      [issueId, `ci-fail-${issueNumber}-`, `merge-conflict-${issueNumber}-`, sinceIso]
    );
    return res?.n ?? 0;
  }

  /** Auto-lane (ci-fail/merge-conflict) attempt budget: prior dispatches for
   * an issue within the window, any status — done/failed/interrupted alike,
   * an attempt is an attempt. Backs the retry cap + degradation policy
   * (owner directive 2026-10-24: 失败路径必须有自己的超时/重试/降级策略). */
  /**
   * Active (pending/running) merge-guard messages for one issue.
   * Same-PR wake idempotency (2026-10-26): merge guard re-emits on state
   * transitions while a worker is already in flight; without this check each
   * new wake preempts the running worker — observed 8x interrupts on #4799,
   * zero completed work.
   */
  async countActiveMergeGuardMessages(issueId: string): Promise<number> {
    const row = await getDB().get<{ n: number }>(
      `SELECT COUNT(*) n FROM messages m
       JOIN op_sessions s ON s.uid = m.session_id
       WHERE s.issue_id = ? AND s.name LIKE 'merge-guard%'
         AND m.status IN ('pending','running')`,
      [issueId],
    );
    return row?.n ?? 0;
  }

  /** Active (pending/running) review messages for one issue (same idempotency
   * rationale as countActiveMergeGuardMessages — review wakes repeat on guard
   * re-scans while a reviewer is already in flight). */
  async countActiveReviewMessages(issueId: string): Promise<number> {
    const row = await getDB().get<{ n: number }>(
      `SELECT COUNT(*) n FROM messages m
       JOIN op_sessions s ON s.uid = m.session_id
       WHERE s.issue_id = ? AND s.name LIKE 'review-worker%'
         AND m.status IN ('pending','running')`,
      [issueId],
    );
    return row?.n ?? 0;
  }

  async countAutoLaneMessages(issueId: string, sourcePrefix: string, sinceIso: string): Promise<number> {
    // Count only attempts that actually consumed a worker (running/done/failed
    // rows whose failure is NOT an infra kill). Rows interrupted by web-gate
    // flaps, restarts, operator stops or issue-close must not burn the retry
    // budget (2026-10-30 postmortem: lanes degraded while zero real fix
    // attempts had even run).
    const res = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id WHERE s.issue_id = ? AND m.source_comment_id LIKE ? AND m.created_at >= ? AND m.status IN ('running','done','failed') AND NOT (m.status='failed' AND (m.error LIKE 'infra:%' OR m.error LIKE 'web transient%' OR m.error LIKE 'gate: web%' OR m.error LIKE 'force stopped%' OR m.error LIKE 'engine crash%' OR m.error LIKE 'issue closed%'))",
      [issueId, `${sourcePrefix}%`, sinceIso]
    );
    return res?.n ?? 0;
  }

  /** Audit RC3 (restart rebuild): lane messages that recently reached done,
   * with the owning scope attached so the ci-verify queue can be
   * reconstructed from scratch after a daemon restart. */
  async listRecentLaneDoneMessages(sinceIso: string, limit = 500): Promise<{ sourceCommentId: string; scopeKey: string; doneAtMs: number }[]> {
    const rows = await getDB().all<{ scid: string | null; scope: string; updatedAt: string }>(
      "SELECT m.source_comment_id AS scid, i.tracker_scope_key AS scope, m.updated_at AS updatedAt FROM {{messages}} m JOIN {{op_sessions}} s ON s.uid = m.session_id JOIN {{issues}} i ON i.uid = s.issue_id WHERE m.status = 'done' AND m.source_comment_id IS NOT NULL AND m.updated_at >= ? ORDER BY m.updated_at DESC LIMIT ?",
      [sinceIso, limit],
    );
    return rows.filter((r) => r.scid && r.scope).map((r) => ({ sourceCommentId: r.scid as string, scopeKey: r.scope, doneAtMs: Date.parse(r.updatedAt) || Date.now() }));
  }

  async getMessagesForSession(sessionId: string): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      "SELECT * FROM {{messages}} WHERE session_id = ? ORDER BY created_at DESC",
      [sessionId]
    );
    return rows.map(rowToMessage);
  }

  async getRecentMessages(sessionId: string, limit: number): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      "SELECT * FROM {{messages}} WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
      [sessionId, limit]
    );
    return rows.map(rowToMessage);
  }

  async getPendingOrRunningMessages(): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      "SELECT * FROM {{messages}} WHERE status IN ('pending', 'running') ORDER BY created_at ASC"
    );
    return rows.map(rowToMessage);
  }

  async findMessageByCommentId(commentId: string): Promise<Message | undefined> {
    const row = await getDB().get<MessageRow>(
      "SELECT * FROM {{messages}} WHERE source_comment_id = ?",
      [commentId]
    );
    return row ? rowToMessage(row) : undefined;
  }

  // ─── Multi-machine coordination (Phase 1) ───
  //
  // daemon_id is a DB-allocated logical slot. A restarted daemon ADOPTS the
  // oldest orphan slot (last_heartbeat older than the lease TTL) instead of
  // inserting a new row — so a daemon that crashes + restarts reclaims its
  // previous id (and thus its owned issues) rather than leaving them stuck
  // until releaseDeadOwners runs.

  /** Register this daemon, adopting an orphan slot if available. */
  async registerDaemon(
    displayName: string,
    endpoint: string,
    capacity: number,
    leaseTtlMs: number,
  ): Promise<number> {
    const db = getDB();
    const cutoff = new Date(Date.now() - leaseTtlMs).toISOString();

    // Identity reuse first: a fast restart (previous heartbeat still fresh)
    // must keep the SAME row/id — daemon_id is embedded in web session links,
    // so a fresh insert per boot orphans every historical link.
    const mine = await db.get<{ id: number }>(
      "SELECT id FROM {{daemons}} WHERE display_name = ? AND internal_endpoint = ? LIMIT 1",
      [displayName, endpoint]
    );
    if (mine) {
      const now = new Date().toISOString();
      const res = await db.run(
        "UPDATE {{daemons}} SET last_heartbeat = ?, status = 'active', capacity = ? WHERE id = ?",
        [now, capacity, mine.id]
      );
      if (res.changes === 1) return mine.id;
    }

    const orphan = await db.get<{ id: number }>(
      "SELECT id FROM {{daemons}} WHERE last_heartbeat < ? ORDER BY last_heartbeat LIMIT 1",
      [cutoff]
    );
    if (orphan) {
      const now = new Date().toISOString();
      const res = await db.run(
        "UPDATE {{daemons}} SET display_name = ?, internal_endpoint = ?, last_heartbeat = ?, status = 'active' WHERE id = ? AND last_heartbeat < ?",
        [displayName, endpoint, now, orphan.id, cutoff]
      );
      if (res.changes === 1) return orphan.id;
    }

    const now = new Date().toISOString();
    const ins = await db.run(
      "INSERT INTO {{daemons}} (display_name, internal_endpoint, capacity, last_heartbeat, registered_at, status) VALUES (?, ?, ?, ?, ?, 'active')",
      [displayName, endpoint, capacity, now, now]
    );
    return ins.insertId;
  }

  /**
   * On restart, absorb ownership from a previous incarnation on the same host.
   * Transfers issues + deletes stale daemon rows with matching display_name and
   * endpoint. This fixes the boot-race where a killed daemon's lease hasn't
   * expired yet, blocking the new daemon from claiming its own issues.
   */
  async absorbSameHostDaemons(
    daemonId: number,
    displayName: string,
    endpoint: string,
  ): Promise<number> {
    const db = getDB();
    const transferred = await db.run(
      "UPDATE {{issues}} SET owner_daemon_id = ? WHERE owner_daemon_id IN (" +
        "SELECT id FROM {{daemons}} WHERE display_name = ? AND internal_endpoint = ? AND id != ?" +
        ")",
      [daemonId, displayName, endpoint, daemonId],
    );
    await db.run(
      "DELETE FROM {{daemons}} WHERE display_name = ? AND internal_endpoint = ? AND id != ?",
      [displayName, endpoint, daemonId],
    );
    return transferred.changes;
  }

  async heartbeat(daemonId: number): Promise<void> {
    await getDB().run(
      "UPDATE {{daemons}} SET last_heartbeat = ? WHERE id = ?",
      [new Date().toISOString(), daemonId]
    );
  }

  async getDaemonCapacity(daemonId: number): Promise<number | null> {
    const row = await getDB().get<{ capacity: number }>(
      "SELECT capacity FROM {{daemons}} WHERE id = ?",
      [daemonId]
    );
    return row ? row.capacity : null;
  }

  async updateDaemonCapacity(daemonId: number, capacity: number): Promise<void> {
    await getDB().run(
      "UPDATE {{daemons}} SET capacity = ? WHERE id = ?",
      [capacity, daemonId]
    );
  }

  // reset_at stores the last consumed web reset marker; newer markers clear session pointers.
  async getIssueResetAt(issueUid: string): Promise<number> {
    const row = await getDB().get<{ reset_at: number | null }>(
      "SELECT reset_at FROM {{issues}} WHERE uid = ?",
      [issueUid]
    );
    return row?.reset_at ?? 0;
  }

  async setIssueResetAt(issueUid: string, ms: number): Promise<void> {
    await getDB().run("UPDATE {{issues}} SET reset_at = ? WHERE uid = ?", [ms, issueUid]);
  }

  async clearSessionPointers(issueUid: string): Promise<void> {
    await getDB().run("UPDATE {{op_sessions}} SET opencode_session_id = NULL WHERE issue_id = ?", [issueUid]);
  }

  /** Set or clear the processing-badge heartbeat deadline for a session. */
  async setExpectedHeartbeat(sessionId: string, ms: number | null): Promise<void> {
    await getDB().run("UPDATE {{op_sessions}} SET expected_heartbeat_at = ? WHERE uid = ?", [ms, sessionId]);
  }

  async markDaemonStatus(daemonId: number, status: "active" | "drained" | "dead"): Promise<void> {
    await getDB().run(
      "UPDATE {{daemons}} SET status = ? WHERE id = ?",
      [status, daemonId]
    );
  }

  /** Clear owner_daemon_id on issues whose daemon has missed the lease. */
  async releaseDeadOwners(leaseTtlMs: number): Promise<number> {
    const db = getDB();
    const cutoff = new Date(Date.now() - leaseTtlMs).toISOString();
    const res = await db.run(
      "UPDATE {{issues}} SET owner_daemon_id = NULL WHERE owner_daemon_id IN (SELECT id FROM {{daemons}} WHERE last_heartbeat < ?)",
      [cutoff]
    );
    return res.changes;
  }

  /**
   * Clear owner refs pointing at daemons rows that no longer exist (wiped or
   * deleted). Such refs are permanent deadlocks: claimIssue only accepts
   * owner IS NULL, and releaseDeadOwners only matches existing-but-stale
   * rows. (ranxianglei/ework#7: an emptied daemons table stranded every thread.)
   */
  async releaseDanglingOwners(): Promise<number> {
    const res = await getDB().run(
      "UPDATE {{issues}} SET owner_daemon_id = NULL WHERE owner_daemon_id IS NOT NULL AND owner_daemon_id NOT IN (SELECT id FROM {{daemons}})"
    );
    return res.changes;
  }

  /**
   * Atomic claim: affected_rows decides the winner. Returns true iff this
   * daemon won the race. Re-claiming an issue you already own also returns
   * false (the WHERE requires owner IS NULL) — call sites check ownership
   * first when they need to handle the "already mine" case.
   */
  async claimIssue(issueId: string, daemonId: number): Promise<boolean> {
    const res = await getDB().run(
      "UPDATE {{issues}} SET owner_daemon_id = ? WHERE uid = ? AND owner_daemon_id IS NULL",
      [daemonId, issueId]
    );
    return res.changes === 1;
  }

  /** First-boot migration: claim all pre-existing ownerless issues. */
  async claimAllOwnerless(daemonId: number): Promise<number> {
    const res = await getDB().run(
      "UPDATE {{issues}} SET owner_daemon_id = ? WHERE owner_daemon_id IS NULL",
      [daemonId]
    );
    return res.changes;
  }

  /**
   * Atomic message claim: pending → running. False = lost or already done.
   * Enforces the retry_after backoff hold atomically so racing daemons cannot
   * pull a message out early; a successful claim clears the hold.
   */
  async claimMessage(messageId: string): Promise<boolean> {
    const now = new Date().toISOString();
    const res = await getDB().run(
      `UPDATE {{messages}} SET status = 'running', retry_after = NULL, updated_at = ?
       WHERE uid = ? AND status = 'pending' AND ${Store.RETRY_HOLD_SQL}`,
      [now, messageId, now]
    );
    return res.changes === 1;
  }

  async listOwnedIssues(daemonId: number): Promise<Issue[]> {
    const rows = await getDB().all<IssueRow>(
      "SELECT * FROM {{issues}} WHERE owner_daemon_id = ?",
      [daemonId]
    );
    return rows.map(rowToIssue);
  }

  async listOwnedSessions(daemonId: number): Promise<OpSession[]> {
    const rows = await getDB().all<SessionRow>(
      `SELECT s.* FROM {{op_sessions}} s
       INNER JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE i.owner_daemon_id = ?
       ORDER BY s.created_at`,
      [daemonId]
    );
    return rows.map(rowToSession);
  }

  /** Scoped variant of getPendingOrRunningMessages: only this daemon's issues. */
  async getOwnedPendingOrRunningMessages(daemonId: number): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      `SELECT m.* FROM {{messages}} m
       INNER JOIN {{op_sessions}} s ON s.uid = m.session_id
       INNER JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE i.owner_daemon_id = ? AND m.status IN ('pending', 'running', 'interrupted')
       ORDER BY m.created_at ASC`,
      [daemonId]
    );
    return rows.map(rowToMessage);
  }

  async listInterruptedMessages(daemonId: number): Promise<Message[]> {
    const rows = await getDB().all<MessageRow>(
      `SELECT m.* FROM {{messages}} m
       INNER JOIN {{op_sessions}} s ON s.uid = m.session_id
       INNER JOIN {{issues}} i ON i.uid = s.issue_id
       WHERE i.owner_daemon_id = ? AND m.status = 'interrupted'
       ORDER BY m.created_at ASC`,
      [daemonId]
    );
    return rows.map(rowToMessage);
  }

  /**
   * Reopen revival (dog/ework-aio#6): when an issue that was closed gets
   * reopened, flip back every message handleClosed parked as
   * "issue closed" so queued owner requests are not lost to the flap.
   * Returns the number of revived messages.
   */
  async reviveClosedInterrupted(issueId: string): Promise<number> {
    const rows = await getDB().all<{ uid: string }>(
      `SELECT m.uid FROM {{messages}} m
       JOIN {{op_sessions}} s ON s.uid = m.session_id
       WHERE s.issue_id = ? AND m.status = 'interrupted' AND m.error LIKE 'issue closed%'`,
      [issueId]
    );
    for (const r of rows) await this.updateMessageStatus(r.uid, "pending");
    return rows.length;
  }

  async hasNewerActiveMessage(sessionId: string, createdAt: Date): Promise<boolean> {
    const row = await getDB().get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM {{messages}}
       WHERE session_id = ? AND created_at > ? AND status IN ('pending', 'running')`,
      [sessionId, createdAt.toISOString()]
    );
    return (row?.n ?? 0) > 0;
  }

  async close(): Promise<void> {
    // The DB singleton is owned by db.ts; callers close it via shutdown of the
    // driver there. This method is retained for API compatibility (tests,
    // index.ts shutdown) and is a no-op now.
    log.debug("store.close() is a no-op; DB lifecycle is managed by db.ts");
  }
}

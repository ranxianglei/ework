// Gitea-compatible webhook emitter.
//
// Emits `issues` (opened/closed/reopened) and `issue_comment` (created) events
// to project-scoped webhook URLs. Payload shape + headers mirror Gitea so that
// downstream consumers written against Gitea work
// unchanged. See:
//   - Gitea docs:   https://docs.gitea.com/development/webhooks
//
// Design notes:
// - HMAC-SHA256 signature is computed over the exact bytes we POST (rawBody),
//   hex-encoded lowercase, matching Gitea's `X-Gitea-Signature`.
// - GitHub-compat alias `X-GitHub-Signature-256: sha256=<hex>` is included too.
// - Delivery is fire-and-forget: callers `void emitX(...)` and the HTTP response
//   is not blocked. Failures are retried with exponential backoff, then recorded.
// - One DB row per delivery ATTEMPT (retries append), so the delivery log shows
//   the full retry trail rather than an opaque final status.

import { createHmac, randomUUID } from "node:crypto";
import { getDB, getConfigAll } from "./db";
import { log } from "./logger";
import { loadConfig } from "./config";
import {
  StoreError,
  getIssueById,
  getProjectById,
  getDefaultUpstreamUrl,
  ensureUser,
  resolveModel,
  listLabelsForIssue,
  listLabelsForIssues,
  getUserByLogin,
  markIssueAnnounced,
  type UserRow,
  type IssueRow,
  type ProjectRow,
  type CommentRow,
} from "./store";

export type WebhookEventName = "issues" | "issue_comment" | "status_changed" | "issue_boosted";
export type IssueAction = "opened" | "closed" | "reopened";

export interface WebhookRow {
  id: number;
  project_id: number;
  url: string;
  secret: string;
  content_type: string;
  events: string; // JSON array, e.g. '["issues","issue_comment"]'
  active: number; // 0 | 1
  created_at: string;
  updated_at: string;
}

export interface WebhookDeliveryRow {
  id: number;
  webhook_id: number;
  event: WebhookEventName | string;
  delivery_uuid: string;
  payload: string;
  response_status: number | null;
  response_body: string | null;
  duration_ms: number | null;
  error: string | null;
  created_at: string;
}

const DEFAULT_EVENTS: WebhookEventName[] = ["issues", "issue_comment", "status_changed"];
const MAX_RESPONSE_LOG_BYTES = 8192;
const HTTP_TIMEOUT_MS = 10_000;
const RETRY_DELAYS_MS = [0, 5_000, 30_000, 60_000];

// Global cap on concurrent in-flight webhook HTTP deliveries. Without this, a
// flood of events against dead targets (e.g. daemon down during migration)
// kicks off unbounded concurrent fetches — each waits HTTP_TIMEOUT_MS, so the
// Bun event loop saturates and ework-web stops serving user traffic. The cap
// queues surplus deliveries; releaseSlot() drains the queue FIFO.
const MAX_CONCURRENT_DELIVERIES = clampPositiveInt(
  Number(process.env.WORK_WEBHOOK_MAX_CONCURRENT ?? "6"),
  1,
  64,
  6
);
let inFlightDeliveries = 0;
const deliveryQueue: Array<() => void> = [];

function clampPositiveInt(v: number, lo: number, hi: number, fallback: number): number {
  if (!Number.isFinite(v) || v < lo || v > hi) return fallback;
  return Math.floor(v);
}

function acquireDeliverySlot(): Promise<void> {
  if (inFlightDeliveries < MAX_CONCURRENT_DELIVERIES) {
    inFlightDeliveries++;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    deliveryQueue.push(() => {
      inFlightDeliveries++;
      resolve();
    });
  });
}

function releaseDeliverySlot(): void {
  inFlightDeliveries--;
  const next = deliveryQueue.shift();
  if (next) next();
}

/** Await webhook delivery quiescence (tests/ops); throws after timeoutMs. */
export async function waitForWebhookQueueIdle(timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (inFlightDeliveries > 0 || deliveryQueue.length > 0) {
    if (Date.now() >= deadline) throw new Error("waitForWebhookQueueIdle: timeout");
    await Bun.sleep(10);
  }
}

function now(): string {
  return new Date().toISOString();
}

function parseEvents(events: unknown): WebhookEventName[] {
  if (typeof events !== "string") return DEFAULT_EVENTS;
  try {
    const arr = JSON.parse(events) as unknown[];
    const valid = arr.filter(
      (v): v is WebhookEventName => v === "issues" || v === "issue_comment" || v === "status_changed" || v === "issue_boosted"
    );
    return valid.length > 0 ? valid : DEFAULT_EVENTS;
  } catch {
    return DEFAULT_EVENTS;
  }
}

// ─── CRUD ────────────────────────────────────────────────────

export async function migrateWebhookEvents(): Promise<void> {
  const rows = await getDB().all<WebhookRow>("SELECT * FROM {{webhooks}}");
  for (const wh of rows) {
    const current = parseEvents(wh.events);
    const missing: WebhookEventName[] = [];
    if (!current.includes("status_changed")) missing.push("status_changed");
    // e-work daemon hooks must receive issue_boosted (the ⚡接单 button) even
    // when the row was created before this event existed and never listed it
    // (dog/ework-aio#6: boost clicks were silently dropped by fanOut).
    // Daemon endpoints are identified by their URL path.
    if (!current.includes("issue_boosted") && /\/webhook\/gitea$/.test(String(wh.url ?? ""))) missing.push("issue_boosted");
    if (missing.length > 0) {
      await getDB().run("UPDATE {{webhooks}} SET events = ? WHERE id = ?", [
        JSON.stringify([...current, ...missing]),
        wh.id,
      ]);
    }
  }
}

export async function listWebhooks(projectId: number): Promise<WebhookRow[]> {
  return await getDB().all<WebhookRow>("SELECT * FROM {{webhooks}} WHERE project_id = ? ORDER BY id", [projectId]);
}

export async function getWebhook(id: number): Promise<WebhookRow | null> {
  const row = await getDB().get<WebhookRow>("SELECT * FROM {{webhooks}} WHERE id = ?", [id]);
  return row ?? null;
}

export interface CreateWebhookInput {
  project_id: number;
  url: string;
  secret?: string;
  events?: WebhookEventName[];
  active?: boolean;
}

export async function createWebhook(input: CreateWebhookInput): Promise<WebhookRow> {
  const url = input.url.trim();
  if (!url) throw new StoreError(400, "URL 不能为空");
  if (!/^https?:\/\//i.test(url)) throw new StoreError(400, "URL 必须是 http(s)://");
  if (url.length > 2048) throw new StoreError(400, "URL 过长");
  const secret = (input.secret ?? "").slice(0, 256);
  const events = input.events && input.events.length > 0 ? input.events : DEFAULT_EVENTS;
  const ts = now();
  const info = await getDB().run(
    `INSERT INTO {{webhooks}} (project_id, url, secret, content_type, events, active, created_at, updated_at)
     VALUES (?, ?, ?, 'application/json', ?, ?, ?, ?)`,
    [
      input.project_id,
      url,
      secret,
      JSON.stringify(events),
      input.active === false ? 0 : 1,
      ts,
      ts
    ]
  );
  return (await getWebhook(info.insertId))!;
}

export async function deleteWebhook(id: number): Promise<void> {
  await getDB().run("DELETE FROM {{webhooks}} WHERE id = ?", [id]);
}

export async function setWebhookActive(id: number, active: boolean): Promise<void> {
  await getDB().run("UPDATE {{webhooks}} SET active = ?, updated_at = ? WHERE id = ?", [active ? 1 : 0, now(), id]);
}

export async function listDeliveries(webhookId: number, limit = 50): Promise<WebhookDeliveryRow[]> {
  return await getDB().all<WebhookDeliveryRow>(
    "SELECT * FROM {{webhook_deliveries}} WHERE webhook_id = ? ORDER BY id DESC LIMIT ?",
    [webhookId, limit]
  );
}

export interface DeliveryWithWebhookRow extends WebhookDeliveryRow {
  webhook_url: string;
  project_owner: string;
  project_name: string;
}

export async function listAllRecentDeliveries(limit = 100): Promise<DeliveryWithWebhookRow[]> {
  return await getDB().all<DeliveryWithWebhookRow>(
    `SELECT d.*, w.url AS webhook_url, p.owner AS project_owner, p.name AS project_name
     FROM {{webhook_deliveries}} d
     LEFT JOIN {{webhooks}} w ON w.id = d.webhook_id
     LEFT JOIN {{projects}} p ON p.id = w.project_id
     ORDER BY d.id DESC LIMIT ?`,
    [limit]
  );
}

// ─── Payload builders (Gitea-compatible shape) ───────────────
//
// We populate the fields downstream consumers actually read (see Gitea's
// GiteaTracker.parseWebhookEvent): action, issue.{number,title,body,state,
// user.login,html_url}, comment.{id,body,user.login}, repository.{name,
// owner.login,full_name}, sender.login. We also include the rest of the
// standard Gitea fields (created_at, comments count, id, etc.) populated from
// ework's data so payload-completeness checkers / other Gitea clients work too.

interface PayloadUser {
  id: number;
  login: string;
  login_name: string;
  full_name: string;
  email: string;
  avatar_url: string;
  html_url: string;
  is_admin: boolean;
  language: string;
  kind?: string;
  display_name?: string | null;
  is_active?: boolean;
}

export interface PayloadLabel {
  id: number;
  name: string;
  color: string;
  description: string;
}

interface PayloadRepository {
  id: number;
  owner: PayloadUser;
  name: string;
  full_name: string;
  description: string;
  private: boolean;
  fork: boolean;
  parent: null;
  empty: boolean;
  mirror: boolean;
  size: number;
  html_url: string;
  ssh_url: string;
  clone_url: string;
  website: string;
  stars_count: number;
  forks_count: number;
  watchers_count: number;
  open_issues_count: number;
  default_branch: string;
  created_at: string;
  updated_at: string;
  // Non-Gitea extension. ework-daemon reads this to decide whether to push
  // `--model <X>` on opencode spawn. Empty string = no override (let opencode
  // pick). Gitea-strict consumers ignore unknown fields per JSON POST rules.
  ework_model?: string;
  ework_runtime?: string;
}

interface PayloadIssue {
  id: number;
  url: string;
  html_url: string;
  number: number;
  upstream_issue_number?: number | null;
  kind?: "issue" | "discussion";
  title: string;
  body: string;
  labels: PayloadLabel[];
  milestone: null;
  assignee: null;
  assignees: null;
  state: "open" | "closed";
  is_locked: boolean;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  due_date: null;
  pull_request: null;
  repository: PayloadRepository;
  user: PayloadUser;
  ai_status?: string;
}

interface PayloadComment {
  id: number;
  html_url: string;
  pull_request_url: string;
  issue_url: string;
  body: string;
  created_at: string;
  updated_at: string;
  user: PayloadUser;
  author_kind?: string;
  /** Model that produced this comment (daemon writes it per-reply); mirrors
   * surface it in the agent badge so upstream readers see which model ran. */
  model?: string | null;
  /** Set when this comment was imported from an upstream tracker — receivers
   * must skip echoing it back (defense beyond the body marker). */
  upstream_comment_id?: number | null;
}

interface IssueEventPayload {
  event_id?: string;
  action: IssueAction | "merge_conflict" | "ci_failed" | "master_ci_failed" | "pr_unmergeable" | "pr_review_pending" | "classifier_tick";
  issue: PayloadIssue;
  repository: PayloadRepository;
  sender: PayloadUser;
  commit_id?: string;
  commit_url?: string;
  url?: string;
  dispatch_off?: boolean;
  merge_state?: string;
  sha?: string;
  review?: boolean;
  merge_reason?: string;
  ci?: { sha: string; checks: { name: string; html_url?: string; conclusion: string }[]; branch?: string };
  // Present on classifier_tick events (owner policy 2026-11-11): the batch
  // of MIRROR issue numbers the classifier-worker should analyze this round.
  classifier?: { batch: number[]; firstRound?: boolean };
}

interface CommentEventPayload {
  event_id?: string;
  action: "created" | "edited" | "ci_coord_comment";
  issue: PayloadIssue;
  comment: PayloadComment;
  repository: PayloadRepository;
  sender: PayloadUser;
}

interface StatusChangedPayload {
  event_id: string;
  action: "status_changed";
  issue: PayloadIssue;
  repository: PayloadRepository;
  sender: PayloadUser;
  status: { from: string; to: string };
  detail?: string;
}

function buildUser(login: string, origin: string): PayloadUser {
  return {
    id: 1,
    login,
    login_name: "",
    full_name: login,
    email: `${login}@${new URL(origin).host ?? "localhost"}.noreply.ework`,
    avatar_url: `${origin}/static/favicon.svg`,
    html_url: origin,
    is_admin: false,
    language: "",
  };
}

function buildUserFromRow(user: UserRow, origin: string): PayloadUser {
  return {
    ...buildUser(user.login, origin),
    full_name: user.display_name ?? user.login,
    email: user.email ?? `${user.login}@${new URL(origin).host ?? "localhost"}.noreply.ework`,
    is_admin: user.is_admin === 1,
    kind: user.kind,
    display_name: user.display_name,
    is_active: user.is_active === 1,
  };
}

function buildRepository(
  project: ProjectRow,
  origin: string,
  model?: string,
  runtime?: string,
): PayloadRepository {
  const fullName = `${project.owner}/${project.name}`;
  const htmlUrl = `${origin}/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.name)}`;
  // clone_url must be a real Git remote (ework-web is NOT a Git server). Use the
  // project's default upstream URL when bound; fall back to the synthetic htmlUrl
  // + .git for purely tracker-only projects (recipients that don't attempt git
  // clone will still see a syntactically valid URL).
  const upstream = getDefaultUpstreamUrl(project);
  const repo: PayloadRepository = {
    id: project.id,
    owner: buildUser(project.owner, origin),
    name: project.name,
    full_name: fullName,
    description: project.description ?? "",
    private: false,
    fork: false,
    parent: null,
    empty: false,
    mirror: false,
    size: 0,
    html_url: htmlUrl,
    ssh_url: "",
    clone_url: upstream ?? `${htmlUrl}.git`,
    website: "",
    stars_count: 0,
    forks_count: 0,
    watchers_count: 1,
    open_issues_count: 0,
    default_branch: "main",
    created_at: project.created_at,
    updated_at: project.updated_at,
  };
  // Only attach ework_model when non-empty (keeps payload compact + lets
  // Gitea-strict consumers ignore the field entirely on no-op cases).
  if (model) repo.ework_model = model;
  if (runtime) repo.ework_runtime = runtime;
  return repo;
}

async function toPayloadLabels(issueId: number): Promise<PayloadLabel[]> {
  const rows = await listLabelsForIssue(issueId);
  return rows.map((l) => ({ id: l.id, name: l.name, color: l.color, description: l.description }));
}

// Batch variant for list endpoints (REST shim search) so N issues cost one
// join instead of N queries. Same shape as toPayloadLabels per issue.
async function toPayloadLabelsBatch(issueIds: number[]): Promise<Map<number, PayloadLabel[]>> {
  const result = new Map<number, PayloadLabel[]>();
  if (issueIds.length === 0) return result;
  const rows = await listLabelsForIssues(issueIds);
  for (const [issueId, labels] of rows) {
    result.set(issueId, labels.map((l) => ({ id: l.id, name: l.name, color: l.color, description: l.description })));
  }
  return result;
}

function buildIssue(
  issue: IssueRow,
  project: ProjectRow,
  commentCount: number,
  origin: string,
  model?: string,
  labels: PayloadLabel[] = [],
): PayloadIssue {
  const repoUrl = `${origin}/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.name)}`;
  const issueUrl = `${repoUrl}/issues/${issue.number}`;
  return {
    id: issue.id,
    url: `${origin}/api/v1/repos/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.name)}/issues/${issue.number}`,
    html_url: issueUrl,
    number: issue.number,
    upstream_issue_number: issue.upstream_issue_number ?? null,
    kind: issue.kind ?? "issue",
    title: issue.title,
    body: issue.body ?? "",
    labels,
    milestone: null,
    assignee: null,
    assignees: null,
    state: issue.state,
    is_locked: false,
    comments: commentCount,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
    closed_at: issue.closed_at,
    due_date: null,
    pull_request: null,
    repository: buildRepository(project, origin, model, issue.runtime || undefined),
    user: buildUser(issue.author, origin),
    ai_status: issue.ai_status ?? "",
  };
}

function buildComment(
  issue: IssueRow,
  comment: CommentRow,
  project: ProjectRow,
  origin: string
): PayloadComment {
  const repoUrl = `${origin}/${encodeURIComponent(project.owner)}/${encodeURIComponent(project.name)}`;
  const issueUrl = `${repoUrl}/issues/${issue.number}`;
  return {
    id: comment.id,
    html_url: `${issueUrl}#issuecomment-${comment.id}`,
    pull_request_url: "",
    issue_url: issueUrl,
    body: comment.body,
    created_at: comment.created_at,
    updated_at: comment.updated_at,
    upstream_comment_id: comment.upstream_comment_id ?? null,
    model: comment.model ?? null,
    user: buildUser(comment.author, origin),
  };
}

function buildCommentPayload(
  issue: IssueRow,
  comment: CommentRow,
  project: ProjectRow,
  commentCount: number,
  origin: string,
  model?: string,
  labels: PayloadLabel[] = [],
  action: "created" | "edited" = "created",
): CommentEventPayload {
  return {
    action,
    issue: buildIssue(issue, project, commentCount, origin, model, labels),
    comment: buildComment(issue, comment, project, origin),
    repository: buildRepository(project, origin, model, issue.runtime || undefined),
    sender: buildUser(comment.author, origin),
  };
}

function buildIssuePayload(
  issue: IssueRow,
  project: ProjectRow,
  commentCount: number,
  action: IssueAction,
  origin: string,
  model?: string,
  labels: PayloadLabel[] = [],
): IssueEventPayload {
  return {
    action,
    issue: buildIssue(issue, project, commentCount, origin, model, labels),
    repository: buildRepository(project, origin, model, issue.runtime || undefined),
    sender: buildUser(issue.author, origin),
  };
}

// ─── Delivery ────────────────────────────────────────────────

// Upstream PR conflict wake: shaped like an issues webhook but with the
// dedicated action "merge_conflict" so the daemon routes it to a rebase
// instruction instead of a generic status change. Delivered under the
// existing "issues" subscription so no webhook reconfiguration is needed.
export async function emitMergeConflictEvent(
  projectId: number,
  issueId: number,
  origin: string,
  mergeState: string,
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "merge_conflict";
    (payload as IssueEventPayload).merge_state = mergeState;
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitMergeConflictEvent failed", { err: e as Error, projectId, issueId });
  }
}

// Upstream PR CI-failure wake: same shape as the merge-conflict wake, action
// "ci_failed", carrying the failing head sha + failed check list. Emitted at
// most twice per PR (web-side attempt cap) so the ci-worker cannot loop.
export async function emitCiFailedEvent(
  projectId: number,
  issueId: number,
  origin: string,
  sha: string,
  checks: { name: string; html_url: string; conclusion: string }[],
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "ci_failed";
    (payload as IssueEventPayload).ci = { sha, checks };
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitCiFailedEvent failed", { err: e as Error, projectId, issueId });
  }
}

// Truth-driven mergeability wake (owner directive 2026-10-26): the wake
// criterion is GitHub's ground truth — conflict, red required checks, or a
// non-mergeable state — not head-sha movement or reply events. Emitted by the
// merge-guard poller on state transitions (re-armed every 6h while a bad
// state persists).
export async function emitPrUnmergeableEvent(
  projectId: number,
  issueId: number,
  origin: string,
  mergeState: string,
  reason: string,
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "pr_unmergeable";
    (payload as IssueEventPayload).merge_state = mergeState;
    (payload as IssueEventPayload).merge_reason = reason;
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitPrUnmergeableEvent failed", { err: e as Error, projectId, issueId });
  }
}

export async function emitPrReviewPendingEvent(
  projectId: number,
  issueId: number,
  origin: string,
  sha: string,
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "pr_review_pending";
    (payload as IssueEventPayload).sha = sha;
    (payload as IssueEventPayload).review = true;
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitPrReviewPendingEvent failed", { err: e as Error, projectId, issueId });
  }
}

// Master-branch CI sentinel wake (owner directive 2026-10-24): master redness
// is inherited by every PR stacked on it. Bound to the project's CI
// coordination issue (ciSentinelIssue:<owner>/<repo> config key) so the fix
// and its status report land in one place; the daemon routes a dedicated
// ci-master-sentinel lane at it.
export async function emitMasterCiFailedEvent(
  projectId: number,
  issueId: number,
  origin: string,
  sha: string,
  checks: { name: string; html_url: string; conclusion: string }[],
  branch = "master",
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "master_ci_failed";
    (payload as IssueEventPayload).ci = { sha, checks, branch };
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitMasterCiFailedEvent failed", { err: e as Error, projectId, issueId });
  }
}

/** Issue root-cause classifier (owner policy 2026-11-11): wake the
 * classifier-worker lane on the project's anchor issue (kv
 * classifierAnchor:<owner>/<repo>). The batch carries MIRROR issue numbers —
 * the lane resolves them against the mirror API, never GitHub. */
export async function emitClassifierTickEvent(
  projectId: number,
  anchorIssueId: number,
  origin: string,
  batch: number[],
  firstRound: boolean,
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(anchorIssueId);
    if (!issue) return;
    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    if (globalOff || projectOff || issueOff) return;
    const commentCount = await countCommentsSafe(anchorIssueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const payload = buildIssuePayload(issue, project, commentCount, "opened", origin, model);
    (payload as IssueEventPayload).action = "classifier_tick";
    (payload as IssueEventPayload).classifier = { batch, firstRound };
    (payload as IssueEventPayload).event_id = randomUUID();
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitClassifierTickEvent failed", { err: e as Error, projectId, anchorIssueId });
  }
}

function signBody(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

function buildHeaders(
  event: WebhookEventName,
  deliveryUuid: string,
  rawBody: string,
  secret: string
): Record<string, string> {
  const sig = signBody(secret, rawBody);
  return {
    "Content-Type": "application/json",
    "User-Agent": "eworkServer/0.1",
    "X-Gitea-Delivery": deliveryUuid,
    "X-Gitea-Event": event,
    "X-Gitea-Signature": sig,
    "X-Gitea-Event-Type": event,
    "X-Gogs-Event": event,
    "X-Gogs-Delivery": deliveryUuid,
    "X-Gogs-Signature": sig,
    "X-GitHub-Delivery": deliveryUuid,
    "X-GitHub-Event": event,
    "X-GitHub-Signature-256": `sha256=${sig}`,
  };
}

interface DeliveryAttemptResult {
  status: number | null;
  body: string | null;
  durationMs: number;
  error: string | null;
}

async function postWithTimeout(
  url: string,
  body: string,
  headers: Record<string, string>
): Promise<DeliveryAttemptResult> {
  const start = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: ctrl.signal,
      redirect: "manual",
    });
    const text = await res.text().catch(() => "");
    return {
      status: res.status,
      body: text.slice(0, MAX_RESPONSE_LOG_BYTES) || null,
      durationMs: Date.now() - start,
      error: null,
    };
  } catch (e) {
    return {
      status: null,
      body: null,
      durationMs: Date.now() - start,
      error: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function recordDelivery(
  webhookId: number,
  event: WebhookEventName,
  deliveryUuid: string,
  rawBody: string,
  result: DeliveryAttemptResult
): Promise<void> {
  try {
    await getDB().run(
      `INSERT INTO {{webhook_deliveries}}
        (webhook_id, event, delivery_uuid, payload, response_status, response_body, duration_ms, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        webhookId,
        event,
        deliveryUuid,
        rawBody,
        result.status,
        result.body,
        result.durationMs,
        result.error,
        now()
      ]
    );
  } catch (e) {
    log.error("webhook: failed to record delivery", { err: e as Error });
  }
}

async function deliver(
  webhook: WebhookRow,
  event: WebhookEventName,
  rawBody: string
): Promise<boolean> {
  await acquireDeliverySlot();
  try {
    for (const attempt of RETRY_DELAYS_MS) {
      if (attempt > 0) await Bun.sleep(attempt);
      const deliveryUuid = randomUUID();
      const headers = buildHeaders(event, deliveryUuid, rawBody, webhook.secret);
      const result = await postWithTimeout(webhook.url, rawBody, headers);
      const success = result.status !== null && result.status >= 200 && result.status < 300;
      await recordDelivery(webhook.id, event, deliveryUuid, rawBody, result);
      if (success) return true;
      // 410 Gone: receiver explicitly says "stop sending" — honor it, no retry.
      // Counted as confirmed so the announcement stamp can proceed.
      if (result.status === 410) return true;
    }
    log.warn("webhook: gave up after retries", {
      attempts: RETRY_DELAYS_MS.length,
      webhookId: webhook.id,
      url: webhook.url,
      event,
    });
    return false;
  } finally {
    releaseDeliverySlot();
  }
}

async function fanOut(
  projectId: number,
  event: WebhookEventName,
  rawBody: string
): Promise<boolean> {
  const webhooks = await getDB().all<WebhookRow>(
    "SELECT * FROM {{webhooks}} WHERE project_id = ? AND active = 1",
    [projectId]
  );
  const targets = webhooks.filter((wh) => parseEvents(wh.events).includes(event));
  const results = await Promise.all(targets.map((wh) => deliver(wh, event, rawBody)));
  return results.some(Boolean);
}

// ─── Public emit API ─────────────────────────────────────────

export async function emitIssueEvent(
  projectId: number,
  issueId: number,
  action: IssueAction,
  origin: string
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) { log.warn(`emitIssueEvent: issue ${issueId} not found — silent skip prevented`); return; }

    const cfg = await getConfigAll();
    const scopeKey = `${project.owner}/${project.name}`;
    const globalOff = cfg["dispatchEnabled"] === "false";
    const projectOff = cfg[`dispatchOff:${scopeKey}`] === "1";
    const issueOff = issue.ai_status === "dispatch_off" || issue.ai_status === "halted";
    const dispatchOff = globalOff || projectOff || issueOff;

    const commentCount = await countCommentsSafe(issueId);
    // Resolve model: project override > global default. Empty string = no
    // override (daemon omits --model, lets opencode pick). globalDefault
    // comes from the config table via loadConfig() — cheap DB read.
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const labels = await toPayloadLabels(issueId);
    const payload = buildIssuePayload(issue, project, commentCount, action, origin, model, labels);
    (payload as IssueEventPayload).event_id = randomUUID();
    (payload as IssueEventPayload).dispatch_off = dispatchOff;
    const authorUser = await getUserByLogin(issue.author);
    if (authorUser) {
      payload.sender = buildUserFromRow(authorUser, origin);
      payload.issue.user = buildUserFromRow(authorUser, origin);
    }
    const rawBody = JSON.stringify(payload);
    const delivered = await fanOut(projectId, "issues", rawBody);
    if (delivered) {
      // Confirm-then-stamp: announced_at must mean "a receiver actually got
      // the opened event". Stamping before confirmation left a permanent
      // blind spot (2026-10-31: seven opens were imported while receivers
      // were down/unreachable, stamped at import time, never retried).
      await markIssueAnnounced(issueId);
    } else {
      log.error("webhook: emitIssueEvent reached no receiver — leaving un-announced so the sweep retries", { projectId, issueId, action });
    }
  } catch (e) {
    log.error("webhook: emitIssueEvent failed", {
      err: e as Error,
      projectId,
      issueId,
      action,
    });
  }
}

export async function emitCommentEvent(
  projectId: number,
  issueId: number,
  commentId: number,
  origin: string,
  action: "created" | "edited" = "created"
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) return;
    const comment = await getCommentByIdSafe(commentId);
    if (!comment) return;
    // Web is a dumb message bus — always fan out. Wake policy is enforced
    // downstream (daemon handleEvent checks author_kind, ai_status, env config).
    const authorUser = await getUserByLogin(comment.author);
    const commentCount = await countCommentsSafe(issueId);
    const globalDefault = (await loadConfig()).defaultModel;
    const model = resolveModel(project.model, globalDefault, issue.model);
    const labels = await toPayloadLabels(issueId);
    const payload = buildCommentPayload(issue, comment, project, commentCount, origin, model, labels, action);
    (payload as CommentEventPayload).event_id = randomUUID();
    if (authorUser) {
      payload.sender = buildUserFromRow(authorUser, origin);
      payload.comment.user = buildUserFromRow(authorUser, origin);
      (payload as CommentEventPayload).comment.author_kind = authorUser.kind;
    } else {
      (payload as CommentEventPayload).comment.author_kind = "human";
    }
    const rawBody = JSON.stringify(payload);
    // CI coordination issue (owner strategy 2026-10-25): comments on a
    // project's CI coordination issue carry action "ci_coord_comment" so the
    // daemon routes them to the ci-fixes sentinel (help-merge sweeps) instead
    // of ordinary dispatch.
    const scopeKey = `${project.owner}/${project.name}`;
    const coordCfg = await getConfigAll();
    const coordNumber = Number(coordCfg[`ciSentinelIssue:${scopeKey}`] ?? "");
    const upstreamNumber = (issue as unknown as Record<string, unknown>).upstream_issue_number;
    if (Number.isInteger(coordNumber) && coordNumber > 0 && Number(upstreamNumber) === coordNumber) {
      // Bot-authored comments (sentinel's own replies, [system] markers) are
      // pure echo — re-dispatching the sentinel on them is a self-churn loop
      // (incident: 2026-10-25 sentinel burned cycles on its own echoes).
      // Human/agent reports and master_ci_failed events still wake the lane.
      if ((payload as CommentEventPayload).comment.author_kind === "bot") return;
      (payload as CommentEventPayload).action = "ci_coord_comment";
      await fanOut(projectId, "issue_comment", JSON.stringify(payload));
      return;
    }
    await fanOut(projectId, "issue_comment", rawBody);
  } catch (e) {
    log.error("webhook: emitCommentEvent failed", {
      err: e as Error,
      projectId,
      issueId,
      commentId,
    });
  }
}

export async function emitStatusChanged(
  projectId: number,
  issueId: number,
  from: string,
  to: string,
  actor: string,
  origin: string,
  detail?: string
): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) { log.warn(`emitStatusChanged: issue ${issueId} not found (project=${projectId}) — silent skip prevented`); return; }
    const commentCount = await countCommentsSafe(issueId);
    const actorUser = await getUserByLogin(actor);
    const sender = actorUser ? buildUserFromRow(actorUser, origin) : buildUser(actor, origin);
    const repo = buildRepository(project, origin);
    const issuePayload = buildIssue(issue, project, commentCount, origin);
    const payload: StatusChangedPayload = {
      event_id: randomUUID(),
      action: "status_changed",
      issue: issuePayload,
      repository: repo,
      sender,
      status: { from, to },
      detail,
    };
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "status_changed", rawBody);
  } catch (e) {
    log.error("webhook: emitStatusChanged failed", {
      err: e as Error,
      projectId,
      issueId,
      from,
      to,
    });
  }
}

export async function emitIssueBoost(projectId: number, issueId: number, actor: string, origin: string): Promise<void> {
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const issue = await getIssueById(issueId);
    if (!issue) { log.warn(`emitIssueBoost: issue ${issueId} not found — silent skip prevented`); return; }
    const commentCount = await countCommentsSafe(issueId);
    const actorUser = await getUserByLogin(actor);
    const sender = actorUser ? buildUserFromRow(actorUser, origin) : buildUser(actor, origin);
    const repo = buildRepository(project, origin);
    const issuePayload = buildIssue(issue, project, commentCount, origin);
    const rawBody = JSON.stringify({
      event_id: randomUUID(),
      action: "boosted",
      issue: issuePayload,
      repository: repo,
      sender,
    });
    await fanOut(projectId, "issue_boosted", rawBody);
  } catch (e) {
    log.error("webhook: emitIssueBoost failed", { err: e as Error, projectId, issueId });
  }
}

export async function emitPingEvent(projectId: number, origin: string): Promise<void> {
  // Synthetic ping: send a small `ping` event (no issue context). Useful for
  // verifying webhook configuration without triggering a real write.
  try {
    const project = await getProjectById(projectId);
    if (!project) return;
    const payload = {
      zen: "smoke",
      hook_id: 0,
      hook: { type: "Gitea", id: 0, active: true, events: parseEvents(undefined) },
      repository: buildRepository(project, origin),
      sender: buildUser(project.owner, origin),
    };
    const rawBody = JSON.stringify(payload);
    await fanOut(projectId, "issues", rawBody);
  } catch (e) {
    log.error("webhook: emitPingEvent failed", { err: e as Error, projectId });
  }
}

// ─── Helpers (kept here to avoid widening store.ts surface) ──

async function countCommentsSafe(issueId: number): Promise<number> {
  try {
    const row = await getDB().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM {{comments}} WHERE issue_id = ?",
      [issueId]
    );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

async function getCommentByIdSafe(id: number): Promise<CommentRow | null> {
  try {
    const row = await getDB().get<CommentRow>("SELECT * FROM {{comments}} WHERE id = ?", [id]);
    return row ?? null;
  } catch {
    return null;
  }
}

// Re-exported so callers don't need to import ensureUser separately for tests.
export const _internal = { ensureUser, buildHeaders, signBody, parseEvents };

// Payload builders shared with giteaApi.ts (REST shim). The shim must return
// the exact same shape as the webhook payloads so consumers (daemon, plugins)
// see one consistent Gitea-compatible contract regardless of whether they
// pull via webhook push or REST poll.
export {
  buildUser,
  buildRepository,
  buildIssue as buildIssuePayload,
  buildComment as buildCommentPayload,
  toPayloadLabels,
  toPayloadLabelsBatch,
};

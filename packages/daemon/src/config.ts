import { z } from "zod";
import { join } from "path";
import { tmpdir, homedir } from "os";

export type DaemonEnv = "test" | "production";

export function getEnv(): DaemonEnv {
  const v = process.env.DAEMON_ENV;
  if (v === "production" || v === "prod") return "production";
  return "test"; // default
}

export const configSchema = z.object({
  env: z.enum(["test", "production"]),
  gitea: z.object({
    url: z.string(),
    token: z.string(),
    webhookSecret: z.string().default(""),
  }),
  bot: z.object({
    username: z.string(),
    token: z.string(),
  }),
  daemon: z.object({
    port: z.coerce.number().default(3101),
    host: z.string().default("0.0.0.0"),
    endpoint: z.string().default(""),
    nonWakingAuthors: z.array(z.string()).default([]),
    wakeKinds: z.array(z.string()).default(["human"]),
    wakeLogins: z.array(z.string()).default([]),
    noWakeLogins: z.array(z.string()).default([]),
    externalWakeLimit: z.coerce.number().default(5),
    releaseWake: z.boolean().default(true),
  }),
  opencode: z.object({
    binary: z.string().default("opencode"),
    cloneMode: z.enum(["worktree", "clone"]).default("worktree"),
    nodeModulesTtlDays: z.number().int().min(0).default(7),
    workdirTtlDays: z.number().int().min(0).default(7),
    minFreeMb: z.number().int().min(0).default(1024),
    baseWorkdir: z.string().default(
      `${process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")}/ework-aio/opencode-workdir`
    ),
    dbPath: z.string().default(
      `${process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")}/opencode/opencode.db`
    ),
    // opencode2 (v2 server) runtime: the shared server address + its basic-auth
    // password. Unused by the v1/pi runtimes.
    serverUrl: z.string().default(""),
    password: z.string().default(""),
    // Optional browser-reachable address of the same server (the web UI opens
    // this from the user's browser, which may not share the daemon's network
    // view). Falls back to serverUrl when unset.
    serverPublicUrl: z.string().default(""),
    defaultModel: z.string().default(""),
    modelPool: z.array(z.string()).default([]),
    modelCooldownMs: z.number().int().default(15 * 60_000),
  }),
  pi: z.object({
    binary: z.string().default("pi"),
    provider: z.string().default("bailian"),
    defaultModel: z.string().default(""),
  }).optional(),
  runtime: z.enum(["opencode", "opencode2", "pi"]).default("opencode"),
  work: z.object({
    capacity: z.coerce.number().int().positive().default(4),
    maxConcurrent: z.coerce.number().int().positive().default(4),
    maxConcurrentExplicit: z.boolean().default(false),
    // API-slot accounting (owner policy 2026-10-23): a session silent for longer
    // than this grace no longer occupies an API slot (long tool run); slots track
    // real model concurrency, not process count.
    apiIdleGraceMs: z.coerce.number().int().positive().default(180_000),
    // Warm-session fast path (owner policy 2026-11-12): a session that picked
    // up work is not sent back to the FIFO queue — its pending messages jump
    // the global drain while the session stayed within this traffic window.
    // Only a session silent longer than this counts as cold. 0 disables the
    // fast path (pure FIFO). Default 10 min (owner: "5到10分钟").
    warmSessionMs: z.coerce.number().int().min(0).default(600_000),
    heartbeatMs: z.coerce.number().int().positive().default(10_000),
    leaseTtlMs: z.coerce.number().int().positive().default(60_000),
    // Infra-failure auto-retry budget (web unreachable / ENOSPC / signal-kill).
    // Separate from content failures; 0 disables auto-retry.
    infraRetryMax: z.coerce.number().int().nonnegative().default(3),
    infraRetryBaseMs: z.coerce.number().int().positive().default(15_000),
    recoveryReport: z.boolean().default(true),
    reconcileScopes: z.array(z.string()).default([]),
    // Stuck-badge sweep: how often to re-verify every "processing" badge.
    badgeSweepIntervalMs: z.coerce.number().int().positive().default(60_000),
    // A processing badge older than this with no live signal is stale.
    badgeTtlMs: z.coerce.number().int().positive().default(10 * 60_000),
    // Signal ②: session output must have happened within this window.
    badgeOutputTtlMs: z.coerce.number().int().positive().default(10 * 60_000),
    // Signal ③: model traffic (token delta) within this window.
    badgeModelTtlMs: z.coerce.number().int().positive().default(15 * 60_000),
    // Stuck-badge sweep: how often to re-verify every "processing" badge.
    projectPriorities: z.array(z.object({ scope: z.string().min(1), priority: z.number().int().min(0).max(1000) })).default([]),
    conflictMaxConcurrent: z.coerce.number().int().min(1).max(8).default(1),
    ciMaxConcurrent: z.coerce.number().int().min(1).max(8).default(1),
    infraNightBoost: z.boolean().default(true),
    // Auto-lane retry budget (owner directive 2026-10-24): the ci-fail and
    // merge-conflict auto-repair loops get their own timeout/retry/degrade
    // policy — at most N dispatches per PR within the window; beyond that the
    // lane degrades (one issue comment, no dispatch) until the window expires.
    ciFixMaxAttempts: z.coerce.number().int().min(0).default(3), // raised 2→3 with real-attempt counting (2026-10-30 postmortem); 0 = lane disabled
    // Unified CI-engineer budget (owner policy 2026-11-03: fix 和接冲突由一个机器人干).
    // Key PRESENCE (even =0) switches the daemon into engineer mode: ci-fail and
    // merge-conflict share one bot/session/attempt-budget/concurrency pool; the
    // two legacy per-lane caps are ignored. ABSENT ⇒ legacy per-lane behavior.
    // 0 = both auto-fix lanes fully disabled.
    ciEngineerMaxAttempts: z.coerce.number().int().min(0).optional(),
    // Issue root-cause classifier lane (owner policy 2026-11-11): the standing
    // analysis lane gets at most N dispatches per anchor thread per window.
    // 0 = lane disabled (ticks dropped); env default 3 kept in sync below.
    classifierMaxAttempts: z.coerce.number().int().min(0).optional(),
    // Incorporated-issue suppression file (owner policy 2026-11-12): JSON written
    // by the classifier board script; {issues: {<mirror id>: reason}}. Issues in
    // the set run no bot work (their fix lives in the aggregation thread).
    suppressionFile: z.string().optional(),
    // Transparent-repair coalesce window (owner policy 2026-11-07): while a
    // session for the SAME lane/thread has been running for less than this,
    // a new ci-fail / merge-conflict event must NOT preempt it — it stays
    // pending and runs as a post-exit round (the running session observes
    // live check state; after it exits the queued event re-verifies). 0 =
    // legacy preemptive behavior.
    ciCoalesceMinutes: z.coerce.number().int().min(0).default(5),
    // CI-lane post-fix verification (audit RC3): once a lane message reaches
    // done, wait this long before asking the web mirror whether the checks
    // actually turned green.
    ciVerifyDelayMs: z.coerce.number().int().positive().default(900_000),
    // Still red at verify time → re-check after this interval (one round).
    ciVerifyRetryMs: z.coerce.number().int().positive().default(1_800_000),
  mergeGuardConcurrency: z.coerce.number().int().positive().default(4),
  // Per-PR wake budget for the merge-guard lane; 0 = lane fully disabled
  // (owner kill-switch 2026-10-31 — guard wakeups starved user tasks).
  mergeGuardMaxAttempts: z.coerce.number().int().min(0).default(3),
  reviewConcurrency: z.coerce.number().int().positive().default(4),
    ciMasterFixMaxAttempts: z.coerce.number().int().positive().default(3),
    sentinelRotateMessages: z.coerce.number().int().positive().default(100),
    conflictFixMaxAttempts: z.coerce.number().int().min(0).default(3), // raised 2→3 with real-attempt counting (2026-10-30 postmortem); 0 = lane disabled
    autoLaneWindowMs: z.coerce.number().int().positive().default(86_400_000),
  }),
  db: z.object({
    driver: z.enum(["sqlite", "mysql"]).default("sqlite"),
    host: z.string().default("127.0.0.1"),
    port: z.coerce.number().default(3306),
    user: z.string().default("ework-daemon"),
    password: z.string().default(""),
    name: z.string().default("ework-daemon"),
    path: z.string(),
    prefix: z.string().default(""),
    skipCreate: z.boolean().default(false),
  }),
  completionCheck: z.object({
    apiKey: z.string(),
    baseURL: z.string(),
    model: z.string(),
  }).optional(),
  stuck: z.object({
    thresholdMs: z.coerce.number().positive(),
    maxNudges: z.coerce.number().int().nonnegative(),
    maxRuntimeMs: z.coerce.number().positive(),
  }).optional(),
  replyBurst: z.object({
    max: z.coerce.number().int().positive(),
    windowMs: z.coerce.number().positive(),
  }).optional(),
  file: z.object({
    roots: z.array(z.string()).default([]),
    maxLines: z.coerce.number().int().positive().default(2000),
    maxBytes: z.coerce.number().int().positive().default(524288),
  }).default({ roots: [], maxLines: 2000, maxBytes: 524288 }),
  childEnvDeny: z.array(z.string()).default([]),
});

export type Config = z.infer<typeof configSchema>;

const PRODUCTION_DB_DEFAULT = join(
  process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
  "ework-daemon",
  "ework-daemon.db"
);

const TEST_DEFAULTS = {
  gitea: { url: "http://localhost:9999", token: "test-token", webhookSecret: "" },
  bot: { username: "ework-daemon-test", token: "test-bot-token" },
  daemon: { port: 3111, host: "0.0.0.0", endpoint: "" },
  opencode: { binary: "opencode", baseWorkdir: join(tmpdir(), "ework-daemon-test"), defaultModel: "", cloneMode: "worktree" },
  work: { capacity: 4, heartbeatMs: 10_000, leaseTtlMs: 60_000 },
  db: { path: join(process.cwd(), "test", "ework-daemon-test.db") },
};

function readWorkSection() {
  const capacity = process.env.WORK_DAEMON_CAPACITY ? Number(process.env.WORK_DAEMON_CAPACITY) : 4;
  const maxConcurrentExplicit = process.env.WORK_MAX_CONCURRENT != null;
  const apiIdleGraceMs = process.env.WORK_API_IDLE_GRACE_MS
    ? Number(process.env.WORK_API_IDLE_GRACE_MS)
    : 180_000;
  return {
    capacity,
    maxConcurrent: maxConcurrentExplicit ? Number(process.env.WORK_MAX_CONCURRENT) : capacity,
    maxConcurrentExplicit,
    apiIdleGraceMs,
    warmSessionMs: process.env.WORK_WARM_SESSION_MS != null && process.env.WORK_WARM_SESSION_MS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_WARM_SESSION_MS)))
      : 600_000,
    heartbeatMs: process.env.WORK_DAEMON_HEARTBEAT_MS ? Number(process.env.WORK_DAEMON_HEARTBEAT_MS) : 10_000,
    leaseTtlMs: process.env.WORK_DAEMON_LEASE_TTL_MS ? Number(process.env.WORK_DAEMON_LEASE_TTL_MS) : 60_000,
    infraRetryMax: process.env.WORK_INFRA_RETRY_MAX != null && process.env.WORK_INFRA_RETRY_MAX !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_INFRA_RETRY_MAX)))
      : 3,
    infraRetryBaseMs: process.env.WORK_INFRA_RETRY_BASE_MS ? Math.max(1, Number(process.env.WORK_INFRA_RETRY_BASE_MS)) : 15_000,
    recoveryReport: !(process.env.WORK_RECOVERY_REPORT === "false" || process.env.WORK_RECOVERY_REPORT === "0"),
    reconcileScopes: (process.env.WORK_RECONCILE_SCOPES ?? "").split(",").map((sc) => sc.trim()).filter(Boolean),
    badgeSweepIntervalMs: process.env.WORK_BADGE_SWEEP_MS ? Math.max(1_000, Number(process.env.WORK_BADGE_SWEEP_MS)) : 60_000,
    badgeTtlMs: process.env.WORK_BADGE_TTL_MIN ? Math.max(1, Number(process.env.WORK_BADGE_TTL_MIN)) * 60_000 : 10 * 60_000,
    badgeOutputTtlMs: process.env.WORK_BADGE_OUTPUT_TTL_MIN ? Math.max(1, Number(process.env.WORK_BADGE_OUTPUT_TTL_MIN)) * 60_000 : 10 * 60_000,
    badgeModelTtlMs: process.env.WORK_BADGE_MODEL_TTL_MIN ? Math.max(1, Number(process.env.WORK_BADGE_MODEL_TTL_MIN)) * 60_000 : 15 * 60_000,
    projectPriorities: parseProjectPriorities(process.env.WORK_PROJECT_PRIORITIES),
    infraNightBoost: process.env.WORK_INFRA_NIGHT_BOOST !== "0",
    conflictMaxConcurrent: process.env.WORK_CONFLICT_MAX_CONCURRENT != null && process.env.WORK_CONFLICT_MAX_CONCURRENT !== ""
      ? Math.min(8, Math.max(1, Math.trunc(Number(process.env.WORK_CONFLICT_MAX_CONCURRENT))))
      : 1,
    ciMaxConcurrent: process.env.WORK_CI_MAX_CONCURRENT != null && process.env.WORK_CI_MAX_CONCURRENT !== ""
      ? Math.min(8, Math.max(1, Math.trunc(Number(process.env.WORK_CI_MAX_CONCURRENT))))
      : 1,
    ciFixMaxAttempts: process.env.WORK_CI_FIX_MAX_ATTEMPTS != null && process.env.WORK_CI_FIX_MAX_ATTEMPTS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_CI_FIX_MAX_ATTEMPTS))) // 0 = lane fully disabled (owner kill-switch)
      : 3, // default 3 (2026-10-30 postmortem); zod default kept in sync
    ciEngineerMaxAttempts: process.env.WORK_CI_ENGINEER_MAX_ATTEMPTS != null && process.env.WORK_CI_ENGINEER_MAX_ATTEMPTS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_CI_ENGINEER_MAX_ATTEMPTS))) // presence ⇒ engineer mode; 0 = both lanes off
      : undefined,
    ciCoalesceMinutes: process.env.WORK_CI_COALESCE_MINUTES != null && process.env.WORK_CI_COALESCE_MINUTES !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_CI_COALESCE_MINUTES))) // 0 = legacy preemptive behavior
      : 5, // default window; zod default kept in sync
    classifierMaxAttempts: process.env.WORK_CLASSIFIER_MAX_ATTEMPTS != null && process.env.WORK_CLASSIFIER_MAX_ATTEMPTS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_CLASSIFIER_MAX_ATTEMPTS)))
      : 3, // one attempt per 4h tick with slack; 0 = lane off
    suppressionFile: process.env.WORK_SUPPRESSION_FILE || undefined,
    ciVerifyDelayMs: process.env.WORK_CI_VERIFY_DELAY_MS != null && process.env.WORK_CI_VERIFY_DELAY_MS !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_CI_VERIFY_DELAY_MS)))
      : 900_000,
    ciVerifyRetryMs: process.env.WORK_CI_VERIFY_RETRY_MS != null && process.env.WORK_CI_VERIFY_RETRY_MS !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_CI_VERIFY_RETRY_MS)))
      : 1_800_000,
    ciMasterFixMaxAttempts: process.env.WORK_CI_MASTER_MAX_ATTEMPTS != null && process.env.WORK_CI_MASTER_MAX_ATTEMPTS !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_CI_MASTER_MAX_ATTEMPTS)))
      : 3,
    mergeGuardConcurrency: process.env.WORK_MERGE_GUARD_CONCURRENCY != null && process.env.WORK_MERGE_GUARD_CONCURRENCY !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_MERGE_GUARD_CONCURRENCY)))
      : 4,
    mergeGuardMaxAttempts: process.env.WORK_MERGE_GUARD_MAX_ATTEMPTS != null && process.env.WORK_MERGE_GUARD_MAX_ATTEMPTS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_MERGE_GUARD_MAX_ATTEMPTS))) // 0 = lane fully disabled (owner kill-switch)
      : 3, // default 3; zod default kept in sync
    reviewConcurrency: process.env.WORK_REVIEW_CONCURRENCY != null && process.env.WORK_REVIEW_CONCURRENCY !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_REVIEW_CONCURRENCY)))
      : 4,
    conflictFixMaxAttempts: process.env.WORK_CONFLICT_FIX_MAX_ATTEMPTS != null && process.env.WORK_CONFLICT_FIX_MAX_ATTEMPTS !== ""
      ? Math.max(0, Math.trunc(Number(process.env.WORK_CONFLICT_FIX_MAX_ATTEMPTS))) // 0 = lane fully disabled (owner kill-switch)
      : 3, // default 3 (2026-10-30 postmortem); zod default kept in sync
    autoLaneWindowMs: process.env.WORK_AUTO_LANE_WINDOW_MS != null && process.env.WORK_AUTO_LANE_WINDOW_MS !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_AUTO_LANE_WINDOW_MS)))
      : 86_400_000,
    sentinelRotateMessages: process.env.WORK_SENTINEL_ROTATE_MESSAGES != null && process.env.WORK_SENTINEL_ROTATE_MESSAGES !== ""
      ? Math.max(1, Math.trunc(Number(process.env.WORK_SENTINEL_ROTATE_MESSAGES)))
      : 100,
  };
}

/**
 * WORK_PROJECT_PRIORITIES="owner/repo=100,owner2/repo2=10" — queue pickup
 * order becomes (priority DESC, created_at ASC); unset/empty keeps pure FIFO.
 * Malformed entries throw at boot: a typo silently leaving a project at
 * default priority is worse than a failed start.
 */
export function parseProjectPriorities(raw: string | undefined): { scope: string; priority: number }[] {
  const out: { scope: string; priority: number }[] = [];
  if (!raw || !raw.trim()) return out;
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const eq = entry.lastIndexOf("=");
    const scope = eq > 0 ? entry.slice(0, eq).trim() : "";
    const num = eq > 0 && eq < entry.length - 1 ? Number(entry.slice(eq + 1).trim()) : NaN;
    if (!scope.includes("/") || !Number.isInteger(num) || num < 0 || num > 1000) {
      throw new Error(`WORK_PROJECT_PRIORITIES: invalid entry "${entry}" — expected owner/repo=<integer 0-1000>`);
    }
    out.push({ scope, priority: num });
  }
  return out;
}

function readDbSection(fallbackPath: string) {
  const driver = (process.env.WORK_DB_DRIVER ?? "sqlite").trim().toLowerCase();
  return {
    driver: (driver === "mysql" ? "mysql" : "sqlite") as "sqlite" | "mysql",
    host: process.env.WORK_DB_HOST ?? "127.0.0.1",
    port: process.env.WORK_DB_PORT ? Number(process.env.WORK_DB_PORT) : 3306,
    user: process.env.WORK_DB_USER ?? "ework-daemon",
    password: process.env.WORK_DB_PASSWORD ?? "",
    name: process.env.WORK_DB_NAME ?? "ework-daemon",
    path: process.env.WORK_DB_PATH ?? process.env.DAEMON_DB_PATH ?? fallbackPath,
    prefix: process.env.WORK_DB_PREFIX ?? "",
    skipCreate: process.env.WORK_DB_SKIP_CREATE === "1" || process.env.WORK_DB_SKIP_CREATE === "true",
  };
}

export function loadConfig(): Config {
  const env = getEnv();

  if (env === "test") {
    // Test mode: use .env.test if present, otherwise defaults.
    // Never fall through to .env (production values).
    return configSchema.parse({
      env,
      gitea: {
        url: process.env.GITEA_URL ?? TEST_DEFAULTS.gitea.url,
        token: process.env.GITEA_TOKEN ?? TEST_DEFAULTS.gitea.token,
        webhookSecret: process.env.GITEA_WEBHOOK_SECRET ?? "",
      },
      bot: {
        username: process.env.BOT_USERNAME ?? TEST_DEFAULTS.bot.username,
        token: process.env.BOT_TOKEN ?? TEST_DEFAULTS.bot.token,
      },
      daemon: {
        port: process.env.DAEMON_PORT ?? TEST_DEFAULTS.daemon.port,
        host: process.env.DAEMON_HOST ?? TEST_DEFAULTS.daemon.host,
        endpoint: process.env.DAEMON_ENDPOINT ?? "",
        nonWakingAuthors: (process.env.WORK_NON_WAKING_AUTHORS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        wakeKinds: (process.env.WORK_WAKE_KINDS ?? "human").split(",").map((s) => s.trim()).filter(Boolean),
        wakeLogins: (process.env.WORK_WAKE_LOGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        noWakeLogins: (process.env.WORK_NO_WAKE_LOGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        externalWakeLimit: Number(process.env.WORK_EXTERNAL_WAKE_LIMIT ?? 5),
        releaseWake: (process.env.WORK_RELEASE_WAKE ?? "true") !== "false",
      },
      opencode: {
        binary: process.env.OPENCODE_BINARY ?? TEST_DEFAULTS.opencode.binary,
        baseWorkdir: process.env.OPENCODE_BASE_WORKDIR ?? TEST_DEFAULTS.opencode.baseWorkdir,
        cloneMode: process.env.WORK_CLONE_MODE === "clone" ? "clone" : TEST_DEFAULTS.opencode.cloneMode,
        nodeModulesTtlDays: Number(process.env.WORK_NODE_MODULES_TTL_DAYS ?? 0) || 0,
        workdirTtlDays: Number(process.env.WORK_WORKDIR_TTL_DAYS ?? 0) || 0,
        minFreeMb: Number(process.env.WORK_MIN_FREE_MB ?? 1024) || 0,
        dbPath: process.env.OPENCODE_DB_PATH ?? `${process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")}/opencode/opencode.db`,
        serverUrl: process.env.OPENCODE_SERVER_URL ?? "",
        password: process.env.OPENCODE_PASSWORD ?? "",
        serverPublicUrl: process.env.OPENCODE_SERVER_PUBLIC_URL ?? "",
        defaultModel: process.env.WORK_DEFAULT_MODEL ?? TEST_DEFAULTS.opencode.defaultModel,
        modelPool: (process.env.WORK_MODEL_POOL ?? "").split(",").map((s) => s.trim()).filter(Boolean),
        modelCooldownMs: Math.max(1, Number(process.env.WORK_MODEL_COOLDOWN_MIN ?? 15)) * 60_000,
      },
      pi: {
        binary: process.env.WORK_PI_BINARY ?? "pi",
        provider: process.env.WORK_PI_PROVIDER ?? "bailian",
        defaultModel: process.env.WORK_PI_DEFAULT_MODEL ?? process.env.WORK_DEFAULT_MODEL ?? "",
      },
      runtime: (process.env.WORK_RUNTIME ?? "opencode").trim().toLowerCase() as "opencode" | "opencode2" | "pi",
      work: readWorkSection(),
      db: readDbSection(TEST_DEFAULTS.db.path),
      completionCheck: process.env.COMPLETION_CHECK_API_KEY ? {
        apiKey: process.env.COMPLETION_CHECK_API_KEY,
        baseURL: process.env.COMPLETION_CHECK_BASE_URL ?? "",
        model: process.env.COMPLETION_CHECK_MODEL ?? "",
      } : undefined,
      stuck: process.env.DAEMON_STUCK_THRESHOLD_MS || process.env.DAEMON_MAX_STUCK_NUDGES || process.env.DAEMON_STUCK_MAX_RUNTIME_MS ? {
        thresholdMs: Number(process.env.DAEMON_STUCK_THRESHOLD_MS) || 30 * 60 * 1000,
        maxNudges: Number(process.env.DAEMON_MAX_STUCK_NUDGES) || 1,
        maxRuntimeMs: Number(process.env.DAEMON_STUCK_MAX_RUNTIME_MS) || 3 * 60 * 60 * 1000,
      } : undefined,
      replyBurst: process.env.WORK_REPLY_BURST_MAX || process.env.WORK_REPLY_BURST_WINDOW_MS ? {
        max: Number(process.env.WORK_REPLY_BURST_MAX) || 8,
        windowMs: Number(process.env.WORK_REPLY_BURST_WINDOW_MS) || 5 * 60 * 1000,
      } : undefined,
      childEnvDeny: (process.env.WORK_CHILD_ENV_DENY ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    });
  }

  return configSchema.parse({
    env,
    gitea: {
      url: process.env.GITEA_URL,
      token: process.env.GITEA_TOKEN,
      webhookSecret: process.env.GITEA_WEBHOOK_SECRET ?? "",
    },
    bot: {
      username: process.env.BOT_USERNAME,
      token: process.env.BOT_TOKEN,
    },
    daemon: {
      port: process.env.DAEMON_PORT ?? 3101,
      host: process.env.DAEMON_HOST ?? "0.0.0.0",
      endpoint: process.env.DAEMON_ENDPOINT ?? "",
      nonWakingAuthors: (process.env.WORK_NON_WAKING_AUTHORS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      wakeKinds: (process.env.WORK_WAKE_KINDS ?? "human").split(",").map((s) => s.trim()).filter(Boolean),
      wakeLogins: (process.env.WORK_WAKE_LOGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      noWakeLogins: (process.env.WORK_NO_WAKE_LOGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      externalWakeLimit: Number(process.env.WORK_EXTERNAL_WAKE_LIMIT ?? 5),
    },
    opencode: {
      binary: process.env.OPENCODE_BINARY ?? "opencode",
      baseWorkdir: process.env.OPENCODE_BASE_WORKDIR,
        cloneMode: process.env.WORK_CLONE_MODE === "clone" ? "clone" : "worktree",
        nodeModulesTtlDays: Number(process.env.WORK_NODE_MODULES_TTL_DAYS ?? 0) || 0,
        workdirTtlDays: Number(process.env.WORK_WORKDIR_TTL_DAYS ?? 0) || 0,
        minFreeMb: Number(process.env.WORK_MIN_FREE_MB ?? 1024) || 0,
      dbPath: process.env.OPENCODE_DB_PATH ?? `${process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")}/opencode/opencode.db`,
      serverUrl: process.env.OPENCODE_SERVER_URL ?? "",
      password: process.env.OPENCODE_PASSWORD ?? "",
      serverPublicUrl: process.env.OPENCODE_SERVER_PUBLIC_URL ?? "",
      defaultModel: process.env.WORK_DEFAULT_MODEL ?? "",
      modelPool: (process.env.WORK_MODEL_POOL ?? "").split(",").map((s) => s.trim()).filter(Boolean),
      modelCooldownMs: Math.max(1, Number(process.env.WORK_MODEL_COOLDOWN_MIN ?? 15)) * 60_000,
    },
    pi: {
      binary: process.env.WORK_PI_BINARY ?? "pi",
      provider: process.env.WORK_PI_PROVIDER ?? "bailian",
      defaultModel: process.env.WORK_PI_DEFAULT_MODEL ?? process.env.WORK_DEFAULT_MODEL ?? "",
    },
    runtime: (process.env.WORK_RUNTIME ?? "opencode").trim().toLowerCase() as "opencode" | "opencode2" | "pi",
    work: readWorkSection(),
    db: readDbSection(PRODUCTION_DB_DEFAULT),
    completionCheck: process.env.COMPLETION_CHECK_API_KEY ? {
      apiKey: process.env.COMPLETION_CHECK_API_KEY,
      baseURL: process.env.COMPLETION_CHECK_BASE_URL ?? "",
      model: process.env.COMPLETION_CHECK_MODEL ?? "",
    } : undefined,
    stuck: process.env.DAEMON_STUCK_THRESHOLD_MS || process.env.DAEMON_MAX_STUCK_NUDGES || process.env.DAEMON_STUCK_MAX_RUNTIME_MS ? {
      thresholdMs: Number(process.env.DAEMON_STUCK_THRESHOLD_MS) || 30 * 60 * 1000,
      maxNudges: Number(process.env.DAEMON_MAX_STUCK_NUDGES) || 1,
      maxRuntimeMs: Number(process.env.DAEMON_STUCK_MAX_RUNTIME_MS) || 3 * 60 * 60 * 1000,
    } : undefined,
    replyBurst: process.env.WORK_REPLY_BURST_MAX || process.env.WORK_REPLY_BURST_WINDOW_MS ? {
      max: Number(process.env.WORK_REPLY_BURST_MAX) || 8,
      windowMs: Number(process.env.WORK_REPLY_BURST_WINDOW_MS) || 5 * 60 * 1000,
    } : undefined,
    file: {
      roots: (process.env.WORK_FILE_ROOTS ?? "").split(":").filter(Boolean).length > 0
        ? (process.env.WORK_FILE_ROOTS ?? "").split(":").filter(Boolean)
        : [process.env.OPENCODE_BASE_WORKDIR].filter(Boolean) as string[],
      maxLines: Number(process.env.WORK_FILE_MAX_LINES) || 2000,
      maxBytes: Number(process.env.WORK_FILE_MAX_BYTES) || 524288,
    },
    childEnvDeny: (process.env.WORK_CHILD_ENV_DENY ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  });
}

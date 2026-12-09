import { z } from "zod";
import { getConfigAll } from "./db";

export interface TtsBackend {
  id: string;
  label: string;
  url: string;
  voice: string;
}
export const DEFAULT_TTS_BACKENDS: TtsBackend[] = [
  { id: "kokoro", label: "Kokoro（快）", url: "", voice: "zf_001" },
  { id: "cosyvoice3", label: "CosyVoice3（自然）", url: "", voice: "default" },
];

export function parseTtsBackendsJSON(raw: string): TtsBackend[] | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  const out: TtsBackend[] = [];
  for (const item of v) {
    if (typeof item !== "object" || item === null) return null;
    const { id, label, url, voice } = item as Record<string, unknown>;
    if (
      typeof id !== "string" || typeof label !== "string" ||
      typeof url !== "string" || typeof voice !== "string"
    ) {
      return null;
    }
    out.push({ id, label, url, voice });
  }
  return out;
}

export const configSchema = z.object({
  port: z.coerce.number().default(3002),
  host: z.string().default("127.0.0.1"),
  authToken: z.string().min(8, "WORK_TOKEN must be set (>= 8 chars)"),
  cookieSecret: z.string().min(8, "WORK_COOKIE_SECRET must be set (>= 8 chars)"),
  operatorLogin: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, "WORK_OPERATOR_LOGIN must be a plain login (alphanumeric)")
    .default("op"),
  systemLogin: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, "WORK_SYSTEM_LOGIN must be a plain login (alphanumeric)")
    .default("ework-actions"),
  upstreamTimeoutMs: z.coerce.number().default(15000),
  secureCookie: z.boolean().default(false),
  // Cookies are domain-scoped, NOT port-scoped: two ework webs on the same host
  // (different ports) overwrite/kick each other's login unless names differ.
  cookieName: z
    .string()
    .regex(/^[A-Za-z0-9_-]+$/, "WORK_COOKIE_NAME must be alphanumeric/dash/underscore")
    .default("ework_auth"),
  // ework is human-facing; writes on by default. Flip off to use as a read-only mirror.
  writesEnabled: z.boolean().default(true),
  // Issue-thread comment order: 'desc' = newest first (top), 'asc' = oldest first.
  // Drives both SSR initial render and app.js display order.
  commentSort: z.enum(["desc", "asc"]).default("desc"),
  accessLogPath: z.string().default("/tmp/ework-access.log"),
  opencodeBin: z.string().default("opencode"),
  opencodeDbPath: z.string().default(
    `${process.env.XDG_DATA_HOME || `${process.env.HOME}/.local/share`}/opencode/opencode.db`
  ),
  // When set, the web reads ALL opencode session data (list/export/web-entry)
  // from this daemon's HTTP reader API instead of reading opencode.db directly.
  // Required for the opencode2 runtime: v2 sessions live in the v2 server's DB,
  // which the web cannot (and should not) read with v1 SQL. Example:
  // WORK_OPENCODE_READER_URL=http://127.0.0.1:3101
  opencodeReaderUrl: z.string().default(""),
  // Reverse-proxy the full opencode v2 web UI under e-work's own port + auth, so
  // users get the real OpenCode UI (live chat, file tree, session history) with
  // NO separate port and NO separate credential. The v2 server password is
  // injected server-side by the proxy; the browser never sees it. Empty URL or
  // password = proxy disabled (button hidden, /oc returns 404).
  // WORK_OPENCODE_SERVER_URL=http://127.0.0.1:49375  (the opencode2 v2 server)
  // WORK_OPENCODE_SERVER_PASSWORD=<service.json "password">
  opencodeServerUrl: z.string().default(""),
  opencodeServerPassword: z.string().default(""),
  contextBudget: z.coerce.number().int().positive().default(200000),
  collapseLines: z.coerce.number().int().positive().default(16),
  fileRoots: z
    .string()
    .default("/tmp")
    .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean)),
  fileMaxLines: z.coerce.number().int().positive().default(2000),
  fileMaxBytes: z.coerce.number().int().positive().default(512 * 1024),
  translateUrl: z.string().default(""),
  translateModel: z.string().default("qwen2.5-7b"),
  ttsBackends: z
    .array(z.object({ id: z.string(), label: z.string(), url: z.string(), voice: z.string() }))
    .default(DEFAULT_TTS_BACKENDS),
  ttsDefaultBackend: z.string().default("kokoro"),
  ttsSpeed: z.coerce.number().min(0.25).max(4).default(1.0),
  daemonBotLogin: z.string().default(""),
  daemonWebhookUrl: z.string().default(""),
  daemonWebhookSecret: z.string().default(""),
  routerAdminToken: z.string().default(""),
  internalAuthHook: z.string().default(""),
  userAuthHook: z.string().default(""),
  loginPage: z.string().default(""),
  issueActionsHook: z.string().default(""),
  // Default "provider/model" string passed to `opencode run --model <X>`.
  // Empty = let opencode pick per its own opencode.json + env. ework-daemon
  // pushes this (or the per-project override) on every spawn to defend
  // against env-var-registered providers stealing the model slot.
  defaultModel: z.string().default(""),
  autowireActive: z.coerce.boolean().default(true),
  webhookMaxConcurrent: z.preprocess((v) => {
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n) || n < 1 || n > 64) return 6;
    return Math.floor(n);
  }, z.number().int().min(1).max(64)),
  // Space-separated list of origins (e.g. "https://ework-web.taobao.net http://ework-web.taobao.net")
  // injected into CSP form-action + connect-src. For reverse-proxy/gateway deployments
  // where the browser sees a different scheme/host than the app's 'self'.
  publicOrigins: z
    .string()
    .default("")
    .transform((s) => s.split(/\s+/).filter(Boolean)),
});

export type Config = z.infer<typeof configSchema>;

export type FieldType = "text" | "number" | "backend" | "model";
export interface SettingField {
  key: keyof Config;
  label: string;
  type: FieldType;
}
export interface SettingGroup {
  title: string;
  fields: SettingField[];
}
export const SETTINGS_GROUPS: SettingGroup[] = [
  {
    title: "AI 模型",
    fields: [
      { key: "defaultModel", label: "默认模型（点下方「刷新 opencode 模型列表」更新）", type: "model" },
    ],
  },
  {
    title: "翻译",
    fields: [
      { key: "translateUrl", label: "API 地址", type: "text" },
      { key: "translateModel", label: "模型", type: "text" },
    ],
  },
  {
    title: "朗读 (TTS)",
    fields: [
      { key: "ttsDefaultBackend", label: "默认引擎", type: "backend" },
      { key: "ttsSpeed", label: "语速 (0.25–4)", type: "number" },
    ],
  },
  {
    title: "会话显示",
    fields: [
      { key: "contextBudget", label: "上下文窗口 (tokens)", type: "number" },
      { key: "collapseLines", label: "折叠阈值 (行)", type: "number" },
    ],
  },
  {
    title: "Issue 评论排序",
    fields: [
      { key: "commentSort", label: "默认顺序（desc=最新在上 / asc=最老在上）", type: "text" },
    ],
  },
  {
    title: "文件查看",
    fields: [
      { key: "fileRoots", label: "可浏览根目录（逗号分隔）", type: "text" },
      { key: "fileMaxLines", label: "最大行数", type: "number" },
      { key: "fileMaxBytes", label: "最大字节", type: "number" },
    ],
  },
];
export const DB_OVERRIDABLE: (keyof Config)[] = SETTINGS_GROUPS.flatMap((g) => g.fields.map((f) => f.key));

export async function loadConfig(): Promise<Config> {
  const db = await getConfigAll();
  return configSchema.parse({
    port: process.env.WORK_PORT,
    host: process.env.WORK_HOST,
    authToken: process.env.WORK_TOKEN,
    cookieSecret: process.env.WORK_COOKIE_SECRET,
    cookieName: process.env.WORK_COOKIE_NAME,
    operatorLogin: process.env.WORK_OPERATOR_LOGIN,
    systemLogin: process.env.WORK_SYSTEM_LOGIN,
    upstreamTimeoutMs: process.env.WORK_UPSTREAM_TIMEOUT_MS,
    secureCookie: process.env.WORK_SECURE_COOKIE === "true",
    writesEnabled: (process.env.WORK_WRITES_ENABLED ?? "true") === "true",
    commentSort: (db.commentSort as "desc" | "asc" | undefined) ?? process.env.WORK_COMMENT_SORT,
    accessLogPath: process.env.WORK_ACCESS_LOG ?? "/tmp/ework-access.log",
    opencodeBin: process.env.WORK_OPENCODE_BIN,
    opencodeDbPath: process.env.WORK_OPENCODE_DB,
    opencodeReaderUrl: process.env.WORK_OPENCODE_READER_URL,
    opencodeServerUrl: process.env.WORK_OPENCODE_SERVER_URL,
    opencodeServerPassword: process.env.WORK_OPENCODE_SERVER_PASSWORD,
    contextBudget: db.contextBudget ?? process.env.WORK_CONTEXT_BUDGET,
    collapseLines: db.collapseLines ?? process.env.WORK_COLLAPSE_LINES,
    fileRoots: db.fileRoots ?? process.env.WORK_FILE_ROOTS,
    fileMaxLines: db.fileMaxLines ?? process.env.WORK_FILE_MAX_LINES,
    fileMaxBytes: db.fileMaxBytes ?? process.env.WORK_FILE_MAX_BYTES,
    translateUrl: db.translateUrl ?? process.env.WORK_TRANSLATE_URL,
    translateModel: db.translateModel ?? process.env.WORK_TRANSLATE_MODEL,
    ttsBackends: (db.ttsBackends && parseTtsBackendsJSON(db.ttsBackends)) ?? DEFAULT_TTS_BACKENDS,
    ttsDefaultBackend: db.ttsDefaultBackend ?? process.env.WORK_TTS_DEFAULT_BACKEND,
    ttsSpeed: db.ttsSpeed ?? process.env.WORK_TTS_SPEED,
    daemonBotLogin: process.env.WORK_DAEMON_BOT_LOGIN ?? "",
  daemonWebhookUrl: process.env.WORK_DAEMON_WEBHOOK_URL ?? "",
  daemonWebhookSecret: process.env.WORK_DAEMON_WEBHOOK_SECRET ?? "",
    routerAdminToken: process.env.WORK_ROUTER_ADMIN_TOKEN ?? "",
    internalAuthHook: process.env.WORK_INTERNAL_AUTH_HOOK ?? "",
    userAuthHook: process.env.WORK_USER_AUTH_HOOK ?? "",
    loginPage: process.env.WORK_LOGIN_PAGE ?? "",
  issueActionsHook: process.env.WORK_ISSUE_ACTIONS_HOOK ?? "",
    defaultModel: db.defaultModel ?? process.env.WORK_DEFAULT_MODEL,
    autowireActive: process.env.WORK_AUTOWIRE_ACTIVE !== "false",
    webhookMaxConcurrent: Number(process.env.WORK_WEBHOOK_MAX_CONCURRENT ?? "6"),
    publicOrigins: process.env.WORK_PUBLIC_ORIGINS ?? "",
  });
}

export function resolveTtsBackend(cfg: Config, id?: string): TtsBackend | null {
  const list = cfg.ttsBackends.filter((b) => b.url.trim() !== "");
  if (list.length === 0) return null;
  return list.find((b) => b.id === id) ?? list.find((b) => b.id === cfg.ttsDefaultBackend) ?? list[0] ?? null;
}

export function parseOverride(key: keyof Config, raw: string): unknown | null {
  const shape = configSchema.shape as Record<string, z.ZodTypeAny>;
  const field = shape[key as string];
  if (!field) return null;
  const r = field.safeParse(raw);
  return r.success ? r.data : null;
}

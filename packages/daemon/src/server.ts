import type { Config } from "./config";
import type { Store } from "./op";
import type { Engine } from "./opencode";
import type { GroupConfig } from "./opencode";
import type { IssueTracker, TrackerEvent } from "./trackers/types";
import { OpencodeReader, OpencodeReaderError } from "./opencode-reader";
import { ServerOpencodeReader } from "./opencode-server-reader";
import { listDir, readFile, readFileSince, FileApiError } from "./file-api";
import { log, uptimeSeconds, version } from "./logger";

type TrackerMap = Map<string, IssueTracker>;

export function parseGroupConfigHeader(raw: string | null): GroupConfig | undefined {
  if (!raw) return undefined;
  if (raw.length > 16_384) return undefined;
  try {
    const decoded = Buffer.from(raw, "base64").toString("utf8");
    const parsed = JSON.parse(decoded);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const gc = parsed as Record<string, unknown>;
    if (gc.workdirTemplate !== undefined && typeof gc.workdirTemplate !== "string") return undefined;
    if (gc.initScript !== undefined && typeof gc.initScript !== "string") return undefined;
    if (gc.destroyScript !== undefined && typeof gc.destroyScript !== "string") return undefined;
    if (gc.envInitScript !== undefined && typeof gc.envInitScript !== "string") return undefined;
    return gc as GroupConfig;
  } catch {
  }
  return undefined;
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createServer(
  cfg: Config,
  store: Store,
  engine: Engine,
  trackers: TrackerMap
) {
  // v2 sessions live server-side; the v1 reader reads a local SQLite DB that
  // v2 never writes. Pick the reader that matches the configured runtime.
  const reader =
    cfg.runtime === "opencode2"
      ? new ServerOpencodeReader(cfg.opencode.serverUrl, cfg.opencode.password)
      : new OpencodeReader(cfg.opencode.binary, cfg.opencode.dbPath);
  async function handleWebhook(req: Request, tracker: IssueTracker): Promise<Response> {
    const rawBody = await req.text();
    const headers: Record<string, string | null> = {};
    req.headers.forEach((v, k) => { headers[k] = v; });

    if (!tracker.verifyWebhookSignature(rawBody, headers)) {
      log.warn("webhook: invalid signature");
      return new Response("invalid signature", { status: 403 });
    }

    const event = tracker.parseWebhookEvent(rawBody);
    if (!event) {
      // Unknown shapes are acked and dropped, not 400'd: a 400 makes the web's
      // retry loop burn attempts on events we will never understand (e.g.
      // action=edited), crowding out retries for events that matter.
      log.info("webhook: unrecognized event — acking and ignoring");
      return new Response("ok", { status: 200 });
    }

    log.info(
      `webhook: type=${event.type} ref=${event.ref.trackerType}:${event.ref.scope.owner ?? ""}/${event.ref.scope.repo ?? ""}#${event.ref.issueId}`
    );

    const groupConfig = parseGroupConfigHeader(req.headers.get("x-ework-group-config"));

    engine.handleEvent(event, groupConfig).catch((err) => {
      log.error("webhook: handler error:", err);
    });

    return new Response("ok", { status: 200 });
  }

  async function handleApi(req: Request, pathname: string): Promise<Response> {
    const url = new URL(req.url);
    if (pathname === "/api/status") {
      const status = await engine.getStatus();
      return json({
        env: cfg.env,
        daemon: { host: cfg.daemon.host, port: cfg.daemon.port },
        db: cfg.db.driver === "mysql" ? `${cfg.db.host}:${cfg.db.port}/${cfg.db.name}` : cfg.db.path,
        driver: cfg.db.driver,
        running: status.runningCount,
        pending: status.pendingCount,
        processes: status.processCount,
        maxConcurrent: engine.getMaxConcurrent(),
        paused: engine.isPaused(),
        runningCount: engine.getRunningCount(),
        observedIssues: status.observedIssues,
        issues: (await store.listAllIssues()).length,
        sessions: (await store.listAllSessions()).length,
      });
    }

    if (pathname === "/api/issues") {
      return json(await store.listAllIssues());
    }

    if (pathname === "/api/sessions") {
      return json(await store.listAllSessions());
    }

    const issueIdMatch = pathname.match(/^\/api\/issues\/([0-9a-f-]+)$/);
    if (issueIdMatch) {
      const issue = await store.getIssue(issueIdMatch[1]!);
      if (!issue) return json({ error: "not found" }, 404);
      const sessions = await store.getSessionsForIssue(issue.id);
      return json({ ...issue, sessions });
    }

    const sessionIdMatch = pathname.match(/^\/api\/sessions\/([0-9a-f-]+)$/);
    if (sessionIdMatch) {
      const session = await store.getSession(sessionIdMatch[1]!);
      if (!session) return json({ error: "not found" }, 404);
      return json(session);
    }

    if (pathname === "/api/queue") {
      return json(await engine.getQueue());
    }

    if (pathname === "/api/processes") {
      return json(engine.getProcesses());
    }
    if (pathname === "/api/badges") {
      return json(engine.getBadgeSweepState());
    }

    const sessionMsgsMatch = pathname.match(/^\/api\/sessions\/([0-9a-f-]+)\/messages$/);
    if (sessionMsgsMatch) {
      const session = await store.getSession(sessionMsgsMatch[1]!);
      if (!session) return json({ error: "not found" }, 404);
      return json(await store.getMessagesForSession(session.id));
    }

    const msgRetryMatch = pathname.match(/^\/api\/messages\/([0-9a-f-]+)\/retry$/);
    if (msgRetryMatch && req.method === "PATCH") {
      const result = await engine.retryMessage(msgRetryMatch[1]!);
      if (!result) {
        const msg = await store.getMessage(msgRetryMatch[1]!);
        if (!msg) return json({ error: "not found" }, 404);
        if (msg.status !== "failed") return json({ error: "only failed messages can be retried" }, 400);
      }
      return json({ ok: true, id: msgRetryMatch[1] });
    }

    const forceStopMatch = pathname.match(/^\/api\/processes\/(.+)$/);
    if (forceStopMatch && req.method === "DELETE") {
      const key = decodeURIComponent(forceStopMatch[1]!);
      log.warn(`api: DELETE /api/processes/${key} (force-stop request)`);
      const wasKilled = await engine.forceStop(key);
      return json({ ok: true, stopped: wasKilled });
    }

    if (pathname === "/api/opencode/sessions") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? "50"), 1), 500);
      const sessions = await reader.listSessions(limit);
      return json(sessions);
    }

    // One-shot browser access to the opencode2 server's web UI. The pair code
    // is single-use and expires (~5 min), so it is minted per click — the web
    // side links straight here and the server redirects to the pair URL.
    if (pathname === "/api/opencode/web-entry" && req.method === "GET") {
      if (cfg.runtime !== "opencode2" || !cfg.opencode.serverUrl) {
        return json({ error: "opencode2 runtime not configured" }, 404);
      }
      const publicUrl = (cfg.opencode.serverPublicUrl || cfg.opencode.serverUrl).replace(/\/$/, "");
      try {
        const token = Buffer.from(`opencode:${cfg.opencode.password}`).toString("base64");
        const res = await fetch(`${cfg.opencode.serverUrl}/api/pair`, {
          method: "POST",
          headers: { Authorization: `Basic ${token}` },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return json({ error: `opencode2 server pair failed: HTTP ${res.status}` }, 502);
        const body = (await res.json()) as { code?: string };
        if (!body.code) return json({ error: "opencode2 server pair failed: no code in response" }, 502);
        return json({ serverUrl: publicUrl, pairUrl: `${publicUrl}/auth/connect/${body.code}` });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warn(`api: web-entry pair failed: ${msg}`);
        return json({ error: "opencode2 server unreachable" }, 502);
      }
    }

    const ocExportMatch = pathname.match(/^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/export$/);
    if (ocExportMatch) {
      try {
        const data = await reader.exportSession(ocExportMatch[1]!);
        return json(data);
      } catch (e) {
        if (e instanceof OpencodeReaderError) return json({ error: e.message }, e.status);
        return json({ error: "export failed" }, 502);
      }
    }

    const ocRawMatch = pathname.match(/^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/raw$/);
    if (ocRawMatch) {
      try {
        const raw = await reader.exportSessionRaw(ocRawMatch[1]!);
        return json({ raw });
      } catch (e) {
        if (e instanceof OpencodeReaderError) return json({ error: e.message }, e.status);
        return json({ error: "export failed" }, 502);
      }
    }

    // Send a user message into a live v2 session so the conversation reacts in
    // real time (opencode2 server starts/steers the agent; the web session page
    // picks up the reply via its /since poll). v1 has no live-session API.
    const ocPromptMatch = pathname.match(/^\/api\/opencode\/sessions\/([A-Za-z0-9_-]+)\/prompt$/);
    if (ocPromptMatch && req.method === "POST") {
      if (!(reader instanceof ServerOpencodeReader)) {
        return json({ error: "live prompt requires the opencode2 runtime" }, 404);
      }
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return json({ error: "invalid JSON body" }, 400);
      }
      const text =
        body && typeof body === "object" && typeof (body as Record<string, unknown>).text === "string"
          ? ((body as Record<string, unknown>).text as string)
          : "";
      if (!text.trim()) return json({ error: "empty prompt" }, 400);
      try {
        const result = await reader.sendPrompt(ocPromptMatch[1]!, text);
        return json({ ok: true, ...result });
      } catch (e) {
        if (e instanceof OpencodeReaderError) return json({ error: e.message }, e.status);
        return json({ error: "prompt failed" }, 502);
      }
    }

    if (pathname === "/api/files/list") {
      const filePath = url.searchParams.get("path") ?? "";
      try {
        return json(listDir(cfg, filePath));
      } catch (e) {
        if (e instanceof FileApiError) return json({ error: e.message }, e.status);
        return json({ error: "list failed" }, 500);
      }
    }

    if (pathname === "/api/files/read") {
      const filePath = url.searchParams.get("path") ?? "";
      const mode = (url.searchParams.get("mode") === "head" ? "head" : "tail") as "head" | "tail";
      const order = (url.searchParams.get("order") === "asc" ? "asc" : "desc") as "asc" | "desc";
      try {
        return json(readFile(cfg, filePath, mode, order));
      } catch (e) {
        if (e instanceof FileApiError) return json({ error: e.message }, e.status);
        return json({ error: "read failed" }, 500);
      }
    }

    if (pathname === "/api/files/since") {
      const filePath = url.searchParams.get("path") ?? "";
      const after = Number(url.searchParams.get("after") ?? "0");
      try {
        return json(readFileSince(cfg, filePath, after));
      } catch (e) {
        if (e instanceof FileApiError) return json({ error: e.message }, e.status);
        return json({ error: "read failed" }, 500);
      }
    }

    if (pathname === "/api/admin/pause" && req.method === "POST") {
      await engine.pause();
      return json({ ok: true, paused: true });
    }
    if (pathname === "/api/admin/resume" && req.method === "POST") {
      await engine.resume();
      return json({ ok: true, paused: false });
    }
    if (pathname === "/api/admin/halt-all" && req.method === "POST") {
      const killed = await engine.haltAll();
      return json({ ok: true, killed, paused: true });
    }
    if (pathname === "/api/admin/max-concurrent" && req.method === "POST") {
      const body = await req.json().catch(() => ({} as unknown));
      const value = (body as { value?: unknown })?.value;
      if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
        return json({ error: "value must be a positive number" }, 400);
      }
      engine.setMaxConcurrent(Math.floor(value));
      return json({ ok: true, maxConcurrent: engine.getMaxConcurrent() });
    }
    if (pathname === "/api/admin/stop-work" && req.method === "POST") {
      const body = await req.json().catch(() => ({} as unknown));
      const ids = (body as { issue_ids?: unknown })?.issue_ids;
      if (!Array.isArray(ids) || ids.some((x) => typeof x !== "string" && typeof x !== "number")) {
        return json({ error: "issue_ids must be an array of mirror issue ids" }, 400);
      }
      const report = await engine.stopIssueWork(ids.map(String));
      return json({ ok: true, ...report });
    }
    if (pathname === "/api/admin/boost" && req.method === "POST") {
      const body = await req.json().catch(() => ({} as unknown));
      const ids = (body as { issue_ids?: unknown })?.issue_ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string" && typeof x !== "number")) {
        return json({ error: "issue_ids must be a non-empty array of mirror issue ids" }, 400);
      }
      const report = await engine.boostIssueWork(ids.map(String));
      return json({ ok: true, ...report });
    }

    return json({ error: "not found" }, 404);
  }

  const server = Bun.serve({
    port: cfg.daemon.port,
    hostname: cfg.daemon.host,
    async fetch(req) {
      const url = new URL(req.url);
      const pathname = url.pathname;

      if (pathname === "/healthz") {
        return new Response(
          JSON.stringify({ ok: true, version: version(), uptime: uptimeSeconds() }),
          { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
        );
      }

      if (req.method === "POST") {
        if (pathname === "/webhook/gitea" || pathname === "/webhook") {
          const tracker = trackers.get("gitea");
          if (!tracker) return json({ error: "gitea tracker not configured" }, 500);
          return handleWebhook(req, tracker);
        }
        if (pathname === "/webhook/plane") {
          const tracker = trackers.get("plane");
          if (!tracker) return json({ error: "plane tracker not configured" }, 500);
          return handleWebhook(req, tracker);
        }
      }

      if (pathname.startsWith("/api/")) {
        return handleApi(req, pathname);
      }

      return new Response("not found", { status: 404 });
    },
  });

  return server;
}

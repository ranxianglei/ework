import { afterEach, beforeAll, describe, expect, test } from "bun:test";

import { getDB, initDB } from "../src/db";
import {
  createProject,
  createIssue,
  ensureUser,
  getIssueByUpstreamNumber,
  getCommentByUpstreamId,
  getProject,
  getProjectUpstreamUrls,
  getUpstreamSync,
  listIssues,
  setProjectUpstreamUrls,
  upsertUpstreamSync,
  type UpstreamSyncRow,
} from "../src/store";
import { createWebhook, waitForWebhookQueueIdle } from "../src/webhooks";
import { UpstreamSync, syncOrigin, masterHeadByRepo } from "../src/upstream-sync";
import { parseUpstreamSyncForm } from "../src/views/projectUpstreams";
import type { Config } from "../src/config";

const UPSTREAM = "http://gitea.local";
const HOOK = "http://hook.local/cb";
const originalFetch = globalThis.fetch;

let projectId = 0;
let hookCalls: { url: string; body: any }[] = [];
let issuePages: any[][] = [];
let repoComments: any[] = [];
let issueComments: Record<number, any[]> = {};
let listUrls: string[] = [];

beforeAll(async () => {
  await initDB();
});

afterEach(async () => {
  await Bun.sleep(20);
  await waitForWebhookQueueIdle(15_000).catch(() => {});
  globalThis.fetch = originalFetch;
  hookCalls = [];
  issuePages = [];
  repoComments = [];
  issueComments = {};
  listUrls = [];
  const db = getDB();
  const mysql = db.dialect === "mysql";
  await db.exec(mysql ? "SET FOREIGN_KEY_CHECKS = 0" : "PRAGMA foreign_keys = OFF");
  for (const t of ["comments", "issues", "webhooks", "webhook_deliveries", "upstream_sync", "projects", "users"]) {
    await db.exec(`DELETE FROM {{${t}}}`);
  }
  await db.exec(mysql ? "SET FOREIGN_KEY_CHECKS = 1" : "PRAGMA foreign_keys = ON");
});

function giteaIssue(n: number, over: Partial<any> = {}): any {
  return {
    number: n,
    title: `upstream #${n}`,
    body: `body of ${n}`,
    state: "open",
    user: { login: "alice" },
    created_at: `2026-08-01T00:00:${String(10 + n).padStart(2, "0")}Z`,
    updated_at: `2026-08-01T00:00:${String(10 + n).padStart(2, "0")}Z`,
    ...over,
  };
}

function giteaComment(id: number, issueNumber: number, over: Partial<any> = {}): any {
  const sec = String(10 + (id % 50)).padStart(2, "0");
  return {
    id,
    body: `comment ${id}`,
    user: { login: "bob" },
    created_at: `2026-08-01T01:00:${sec}Z`,
    updated_at: `2026-08-01T01:00:${sec}Z`,
    issue_url: `${UPSTREAM}/api/v1/repos/acme/widget/issues/${issueNumber}`,
    ...over,
  };
}

function freshTs(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

async function settle() {
  await Bun.sleep(20);
  await waitForWebhookQueueIdle(15_000).catch(() => {});
}

function mockFetch() {
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(HOOK)) {
      hookCalls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response("{}", { status: 200 });
    }
    const slicePaged = <T,>(arr: T[]): T[] => {
      const lm = url.match(/[?&](?:limit|per_page)=(\d+)/);
      const limit = lm ? Number(lm[1]) : 100;
      const pm = url.match(/[?&]page=(\d+)/);
      const page = pm ? Number(pm[1]) : 1;
      return arr.slice((page - 1) * limit, page * limit);
    };
    if (url.startsWith(`${UPSTREAM}/api/v1/repos/acme/widget/issues/comments`)) {
      return Response.json(slicePaged(repoComments));
    }
    const perIssue = url.match(/\/issues\/(\d+)\/comments/);
    if (perIssue) {
      return Response.json(slicePaged(issueComments[Number(perIssue[1])] ?? []));
    }
    if (url.startsWith(`${UPSTREAM}/api/v1/repos/acme/widget/issues`)) {
      listUrls.push(url);
      return Response.json(issuePages.shift() ?? []);
    }
    return new Response("not found", { status: 404 });
  }) as any;
}

async function setup(enabled = true): Promise<{ sync: UpstreamSyncRow }> {
  await ensureUser("root");
  const project = await createProject("acme", "widget", "root");
  projectId = project.id;
  await createWebhook({ project_id: project.id, url: HOOK, events: ["issues", "issue_comment"] });
  const sync = await upsertUpstreamSync(project.id, {
    baseUrl: UPSTREAM,
    upstreamOwner: "acme",
    upstreamRepo: "widget",
    enabled,
    pollIntervalMs: 10_000,
  });
  return { sync };
}

function makeSyncer(sync: UpstreamSyncRow): UpstreamSync {
  const project = { id: projectId, owner: "acme", name: "widget" } as any;
  return new UpstreamSync(sync, project, "http://web.local");
}

describe("upsertUpstreamSync", () => {
  test("normalizes trailing slash and /api/v1 suffix", async () => {
    await setup(false);
    const row = await upsertUpstreamSync(projectId, {
      baseUrl: `${UPSTREAM}/api/v1/`,
      upstreamOwner: "acme",
      upstreamRepo: "widget",
    });
    expect(row.base_url).toBe(UPSTREAM);
  });

  test("rejects non-http base url and interval < 10s", async () => {
    await setup(false);
    await expect(
      upsertUpstreamSync(projectId, {
        baseUrl: "git@gitea.local:acme/widget.git",
        upstreamOwner: "acme",
        upstreamRepo: "widget",
      })
    ).rejects.toThrow(/http/);
    await expect(
      upsertUpstreamSync(projectId, {
        baseUrl: UPSTREAM,
        upstreamOwner: "acme",
        upstreamRepo: "widget",
        pollIntervalMs: 5_000,
      })
    ).rejects.toThrow(/10/);
  });

  test("keeps stored token when form leaves it empty", async () => {
    await setup(false);
    await upsertUpstreamSync(projectId, { baseUrl: UPSTREAM, upstreamOwner: "acme", upstreamRepo: "widget", token: "sec" });
    const row = await upsertUpstreamSync(projectId, { baseUrl: UPSTREAM, upstreamOwner: "acme", upstreamRepo: "widget" });
    expect(row.token).toBe("sec");
  });
});

describe("parseUpstreamSyncForm", () => {
  const mk = (fields: Record<string, string>) => ({ get: (n: string) => fields[n] ?? null });

  test("parses fields and clamps interval", () => {
    const out = parseUpstreamSyncForm(mk({ base_url: `${UPSTREAM}/`, upstream_owner: "acme", upstream_repo: "widget", poll_interval: "3", enabled: "1" }));
    expect(out.baseUrl).toBe(`${UPSTREAM}/`);
    expect(out.enabled).toBe(true);
    expect(out.pollIntervalMs).toBe(60_000);
  });

  test("empty token stays undefined", () => {
    const out = parseUpstreamSyncForm(mk({ base_url: UPSTREAM, upstream_owner: "a", upstream_repo: "b", token: "  " }));
    expect(out.token).toBeUndefined();
    expect(out.enabled).toBe(false);
  });
});

describe("backfill (first poll, silent)", () => {
  test("imports open issues + comments without webhooks, sets cursors", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1), giteaIssue(2)]];
    issueComments = { 1: [giteaComment(101, 1)], 2: [] };
    mockFetch();

    const r = await makeSyncer(sync).pollOnce();
    await settle();

    expect(r.issuesImported).toBe(2);
    expect(r.commentsImported).toBe(1);
    expect(hookCalls.length).toBe(0);

    const i1 = await getIssueByUpstreamNumber(projectId, 1);
    const i2 = await getIssueByUpstreamNumber(projectId, 2);
    expect(i1?.title).toBe("upstream #1");
    expect(i1?.author).toBe("alice");
    expect(i2).toBeTruthy();
    expect(await getCommentByUpstreamId(101)).toBeTruthy();

    const after = await getUpstreamSync(projectId);
    expect(after?.issue_cursor).toBe("2026-08-01T00:00:12Z");
    expect(after?.comment_cursor).toBe("2026-08-01T00:00:12Z");
  });

  test("is idempotent on rerun", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();

    issuePages = [[giteaIssue(1)]];
    const r2 = await makeSyncer(sync).pollOnce();
    await settle();
    expect(r2.issuesImported).toBe(0);
    expect((await listIssues(projectId)).length).toBe(1);
  });
});

describe("live poll (emits webhooks)", () => {
  test("new upstream issue emits opened + imports its comments", async () => {
    await setup();
    // advance to live mode by seeding cursors through a backfill
    issuePages = [[]];
    repoComments = [];
    mockFetch();
    await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    hookCalls = [];

    issuePages = [[giteaIssue(5, { created_at: freshTs(), updated_at: freshTs() })]];
    issueComments = { 5: [giteaComment(501, 5, { created_at: freshTs(), updated_at: freshTs() })] };
    repoComments = [giteaComment(501, 5, { created_at: freshTs(), updated_at: freshTs() })];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.issuesImported).toBe(1);
    expect(r.commentsImported).toBeGreaterThanOrEqual(1);
    const actions = hookCalls.map((c) => c.body?.action).sort();
    expect(actions).toContain("opened");
    expect(hookCalls.length).toBeGreaterThanOrEqual(2);
    const i5 = await getIssueByUpstreamNumber(projectId, 5);
    expect(i5).toBeTruthy();
  });

  test("upstream close propagates and emits closed", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    const cursor = (await getUpstreamSync(projectId))!.issue_cursor!;
    issuePages = [[giteaIssue(1, { state: "closed", updated_at: freshTs() })]];
    repoComments = [];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.issuesUpdated).toBe(1);
    expect((await getIssueByUpstreamNumber(projectId, 1))?.state).toBe("closed");
    expect(hookCalls.some((c) => c.body?.action === "closed")).toBe(true);
    expect(cursor).toBeTruthy();
  });

  test("comment on repo-wide feed maps to local issue via issue_url", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    issuePages = [[]];
    repoComments = [giteaComment(777, 1, { created_at: freshTs(), updated_at: freshTs() })];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.commentsImported).toBe(1);
    expect(await getCommentByUpstreamId(777)).toBeTruthy();
    expect(hookCalls.some((c) => c.body?.action === "created")).toBe(true);
  });

  test("imports a listing-lagged issue even when its updated_at is below the cursor (billion-context#1306)", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    const cursor = (await getUpstreamSync(projectId))!.issue_cursor!;
    expect(cursor).toBe("2026-08-01T00:00:11Z");
    hookCalls = [];

    issuePages = [[giteaIssue(2, { created_at: "2026-08-01T00:00:05Z", updated_at: "2026-08-01T00:00:05Z" })]];
    issueComments = { 2: [] };
    repoComments = [];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.issuesImported).toBe(1);
    expect(await getIssueByUpstreamNumber(projectId, 2)).toBeTruthy();
    expect(hookCalls.some((c) => c.body?.action === "opened")).toBe(true);
  });

  test("cursor still dedupes state syncs of already-mirrored rows", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    issuePages = [[giteaIssue(1, { updated_at: "2026-08-01T00:00:11Z" })]];
    repoComments = [];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.issuesImported).toBe(0);
    expect(r.issuesUpdated).toBe(0);
    expect(hookCalls.length).toBe(0);
  });

  test("backfill lists all states, not just open, and imports closed history", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1), giteaIssue(2, { state: "closed" })]];
    issueComments = { 1: [], 2: [] };
    mockFetch();

    const r = await makeSyncer(sync).pollOnce();
    await settle();

    expect(listUrls[0]).toContain("state=all");
    expect(r.issuesImported).toBe(2);
    expect((await getIssueByUpstreamNumber(projectId, 2))?.state).toBe("closed");
  });
});

describe("syncOrigin", () => {
  test("prefers first public origin, falls back to local port", () => {
    const cfg = { publicOrigins: ["http://ex.example/"], port: 3000 } as unknown as Config;
    expect(syncOrigin(cfg)).toBe("http://ex.example");
    expect(syncOrigin({ publicOrigins: [], port: 3002 } as unknown as Config)).toBe("http://127.0.0.1:3002");
  });
});

describe("upstream sync defaults project upstream_urls", () => {
  test("enabled sync on a project without upstream_urls defaults them", async () => {
    const project = await createProject("acme", "jumpless", "root");
    await upsertUpstreamSync(project.id, {
      baseUrl: "http://gitea.local",
      upstreamOwner: "acme",
      upstreamRepo: "widget",
      enabled: true,
    });
    const after = await getProject("acme", "jumpless");
    expect(getProjectUpstreamUrls(after!)).toEqual(["http://gitea.local/acme/widget"]);
  });

  test("api.github.com base is normalized to the github.com web base", async () => {
    const project = await createProject("acme", "apibase", "root");
    await upsertUpstreamSync(project.id, {
      baseUrl: "https://api.github.com",
      upstreamOwner: "ranxianglei",
      upstreamRepo: "ework",
      enabled: true,
    });
    const after = await getProject("acme", "apibase");
    expect(getProjectUpstreamUrls(after!)).toEqual(["https://github.com/ranxianglei/ework"]);
  });

  test("explicitly configured upstream_urls are never overwritten", async () => {
    const project = await createProject("acme", "explicit", "root");
    await setProjectUpstreamUrls(project.id, ["https://example.com/custom"]);
    await upsertUpstreamSync(project.id, {
      baseUrl: "https://github.com",
      upstreamOwner: "acme",
      upstreamRepo: "explicit",
      enabled: true,
    });
    const after = await getProject("acme", "explicit");
    expect(getProjectUpstreamUrls(after!)).toEqual(["https://example.com/custom"]);
  });
});

test("master head movement clears merge-probe bookkeeping (owner incident 2026-10-26 #4801)", async () => {
  // Quiet PRs that turn conflicting via a master merge were never re-probed:
  // probe eligibility keyed on PR-side activity. The invalidation on master
  // head movement is the fix — verified here against the preloaded test DB
  // (setup.ts owns WORK_DB_PATH; tests must never re-point it mid-run or the
  // process-global db singleton poisons every later file).
  const { getDB } = await import("../src/db");
  const db = getDB();
  const { createIssue, createProject } = await import("../src/store");
  const proj = await createProject("mvhead-owner", "billion-context", "");
  const pid = proj.id;
  const quiet = await createIssue(pid, "quiet pr", "", "dog", { upstreamIssueNumber: 4801, state: "open" });
  const plain = await createIssue(pid, "plain issue", "", "dog", { kind: "issue", upstreamIssueNumber: 2, state: "open" });
  const shut = await createIssue(pid, "closed pr", "", "dog", { upstreamIssueNumber: 3, state: "closed" });
  await db.run("UPDATE issues SET upstream_merge_checked_at = '2026-10-26T08:00:00Z' WHERE id IN (?, ?)", [quiet.id, shut.id]);

  const mod: any = await import("../src/upstream-sync");
  const us = Object.create(mod.UpstreamSync.prototype);
  Object.defineProperty(us, "isGithub", { value: true }); // private getter — shadow it per-instance
  us.project = { id: pid, owner: "mvhead-owner", name: "billion-context" };
  mod.masterHeadByRepo.set("mvhead-owner/billion-context", "aaa111222333");
  us.mergeReprobeQueue = [];
  const fetchedUrls: string[] = [];
  us.fetchJson = async (url: string) => {
    fetchedUrls.push(url);
    if (url.startsWith("/pulls?")) return [{ number: 4801 }];
    return { sha: "bbb999888777" };
  };
  await mod.UpstreamSync.prototype.clearMergeProbesIfMasterMoved.call(us);
  const row: any = await db.get("SELECT upstream_merge_checked_at c FROM issues WHERE id = ?", [quiet.id]);
  const closed: any = await db.get("SELECT upstream_merge_checked_at c FROM issues WHERE id = ?", [shut.id]);
  const issue: any = await db.get("SELECT upstream_merge_checked_at c FROM issues WHERE id = ?", [plain.id]);
  expect(fetchedUrls.some((u) => u.startsWith("/commits/master"))).toBe(true);
  expect(us.mergeReprobeQueue).toContain(4801);
  expect(row.c).toBe(null);
  expect(closed.c ?? "untouched").toBe("2026-10-26T08:00:00Z");
  expect(issue.c ?? "untouched").toBe("untouched");
  expect(mod.masterHeadByRepo.get("mvhead-owner/billion-context")).toBe("bbb999888777");
  // second run with the same head must NOT re-clear (no churn)
  await mod.UpstreamSync.prototype.clearMergeProbesIfMasterMoved.call(us);
  expect(mod.masterHeadByRepo.get("mvhead-owner/billion-context")).toBe("bbb999888777");

  // drain: the queued quiet PR reads dirty → row flips + conflict bookkeeping set
  us.fetchJson = async (url: string) =>
    url.startsWith("/pulls/4801") ? { mergeable: false, mergeable_state: "dirty" } : ({} as any);
  us.origin = "http://origin";
  await mod.UpstreamSync.prototype.drainMergeReprobe.call(us, { issuesUpdated: 0 } as any);
  const after: any = await db.get("SELECT upstream_mergeable_state ms, upstream_conflict_state cs FROM issues WHERE id = ?", [quiet.id]);
  expect(after.ms).toBe("dirty");
  expect(after.cs).toContain("lastEmit");
  expect(us.mergeReprobeQueue.length).toBe(0);
});

test("in-flight CI suites park quiet PRs on a re-probe queue until completion (owner incident 2026-10-26 #4794)", async () => {
  // GitHub's PR updated_at does not change when check-runs complete, so a PR
  // whose suite is still running drops out of the changed-item stream and its
  // red would never emit. The suite must be followed to completion directly.
  const { getDB } = await import("../src/db");
  const db = getDB();
  const { createIssue, createProject } = await import("../src/store");
  const proj = await createProject("cireprobe-owner", "billion-context", "");
  const pr = await createIssue(proj.id, "[PR] kernel lockfile churn", "", "dog", { upstreamIssueNumber: 4794, state: "open" });

  const mod: any = await import("../src/upstream-sync");
  const us = Object.create(mod.UpstreamSync.prototype);
  Object.defineProperty(us, "isGithub", { value: true });
  us.project = { id: proj.id, owner: "ranxianglei", name: "billion-context" };
  us.ciReprobeQueue = [];
  us.origin = "http://origin";
  let completed = false;
  us.fetchJson = async (url: string) => {
    if (url.startsWith("/pulls/4794")) return { head: { sha: "sha4794" } };
    if (url.startsWith("/commits/sha4794/check-runs")) {
      return completed
        ? { check_runs: [
            { name: "test", status: "completed", conclusion: "success" },
            { name: "kernel-guard", status: "completed", conclusion: "failure" },
          ] }
        : { check_runs: [
            { name: "test", status: "in_progress", conclusion: null },
            { name: "kernel-guard", status: "completed", conclusion: "failure" },
          ] };
    }
    return {} as any;
  };

  // 1) stream-path probe sees an in-progress suite → parks the PR, decides nothing
  await mod.UpstreamSync.prototype.probeCiState.call(us, { number: 4794 }, pr, { issuesUpdated: 0 } as any);
  expect(us.ciReprobeQueue).toContain(4794);
  let row: any = await db.get("SELECT upstream_ci_state s FROM issues WHERE id = ?", [pr.id]);
  expect(row.s).toBe(null);

  // 2) drain while still in-progress → stays parked, still no premature green/red decision
  await mod.UpstreamSync.prototype.drainCiReprobe.call(us, { issuesUpdated: 0 } as any);
  expect(us.ciReprobeQueue).toContain(4794);

  // 3) suite completes with a failure → drain emits and records attempt bookkeeping
  const { createWebhook } = await import("../src/webhooks");
  await createWebhook({ project_id: proj.id, url: "http://hook.local/x", secret: "s3cret" });
  const posted: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    if (init?.body) posted.push(String(init.body));
    return { ok: true, status: 200, text: async () => "" } as any;
  }) as any;
  try {
    completed = true;
    await mod.UpstreamSync.prototype.drainCiReprobe.call(us, { issuesUpdated: 0 } as any);
    expect(posted.some((b) => b.includes("ci_failed") && b.includes("4794"))).toBe(true);
    // let the webhook queue drain while the stub still answers, so afterEach
    // does not wait on undeliverable posts against the restored real fetch
    const { waitForWebhookQueueIdle } = await import("../src/webhooks");
    await waitForWebhookQueueIdle(4_000).catch(() => {});
  } finally {
    globalThis.fetch = realFetch;
  }
  row = await db.get("SELECT upstream_ci_state s FROM issues WHERE id = ?", [pr.id]);
  expect(row.s).toContain("attempts");
  expect(us.ciReprobeQueue.length).toBe(0);
});

test("merge-guard truth poll emits pr_unmergeable on dirty/behind transitions only (owner directive 2026-10-26)", async () => {
  const { getDB } = await import("../src/db");
  const db = getDB();
  const { createIssue, createProject } = await import("../src/store");
  const proj = await createProject("mguard-owner", "billion-context", "");
  await createIssue(proj.id, "[PR] dirty one", "", "dog", { upstreamIssueNumber: 501, state: "open" });
  await createIssue(proj.id, "[PR] behind one", "", "dog", { upstreamIssueNumber: 502, state: "open" });
  await createIssue(proj.id, "[PR] clean one", "", "dog", { upstreamIssueNumber: 503, state: "open" });
  await createIssue(proj.id, "[PR] blocked red", "", "dog", { upstreamIssueNumber: 504, state: "open" });
  await createIssue(proj.id, "[PR] blocked green", "", "dog", { upstreamIssueNumber: 505, state: "open" });

  const mod: any = await import("../src/upstream-sync");
  const us = Object.create(mod.UpstreamSync.prototype);
  Object.defineProperty(us, "isGithub", { value: true });
  us.project = { id: proj.id, owner: "ranxianglei", name: "billion-context" };
  us.mergeGuardTick = 0;
  us.mergeGuardCursor = 0;
  us.mergeGuardDocs = new Map();
  us.origin = "http://origin";
  let stale = false;
  // Guard reads PR truth via GraphQL pagination (REST fan-out retired for
  // quota — owner directive 2026-10-28); blocked check-runs probes stay REST.
  us.fetchGql = async (_q: string, vars: Record<string, unknown>) => {
    const updated = new Date(Date.now() - (stale ? 100 * 3600_000 : 3600_000)).toISOString();
    if (vars.end) return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } };
    const node = (n: number, ms: string, sha?: string) => ({ number: n, updatedAt: updated, mergeStateStatus: ms, headRefOid: sha });
    return {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: false },
          nodes: [node(501, "DIRTY"), node(502, "BEHIND"), node(503, "CLEAN"), node(504, "BLOCKED", "abc123"), node(505, "BLOCKED", "def456")],
        },
      },
    };
  };
  us.fetchJson = async (url: string) => {
    if (url.includes("/commits/abc123/check-runs"))
      return { total_count: 2, check_runs: [
        { name: "test (u22)", status: "completed", conclusion: "success" },
        { name: "test (u24)", status: "completed", conclusion: "failure", html_url: "http://x" },
      ] };
    if (url.includes("/commits/def456/check-runs"))
      return { total_count: 1, check_runs: [{ name: "test (u22)", status: "completed", conclusion: "success" }] };
    return {} as any;
  };

  const { createWebhook } = await import("../src/webhooks");
  await createWebhook({ project_id: proj.id, url: "http://hook.local/g", secret: "s3cret" });
  const posted: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    if (init?.body) posted.push(String(init.body));
    return { ok: true, status: 200, text: async () => "" } as any;
  }) as any;
  try {
    await mod.UpstreamSync.prototype.pollMergeGuard.call(us);
    const { waitForWebhookQueueIdle } = await import("../src/webhooks");
    await waitForWebhookQueueIdle(4_000).catch(() => {});
    expect(posted.some((b) => b.includes("pr_unmergeable") && b.includes("501") && b.includes("conflict"))).toBe(true);
    expect(posted.some((b) => b.includes("pr_unmergeable") && b.includes("502") && b.includes("behind"))).toBe(true);
    expect(posted.some((b) => b.includes("ci_failed") && b.includes("504") && b.includes("abc123"))).toBe(true);
    expect(posted.some((b) => b.includes("ci_failed") && b.includes("505"))).toBe(false);
    expect(posted.some((b) => b.includes("503"))).toBe(false);

    // same bad states within the 6h re-arm window → no re-emit
    posted.length = 0;
    await mod.UpstreamSync.prototype.pollMergeGuard.call(us);
    expect(posted.length).toBe(0);

    // a PR older than 72h is outside the scan horizon
    posted.length = 0;
    stale = true;
    us.mergeGuardDocs.clear();
    await mod.UpstreamSync.prototype.pollMergeGuard.call(us);
    expect(posted.length).toBe(0);
    await waitForWebhookQueueIdle(4_000).catch(() => {});
  } finally {
    globalThis.fetch = realFetch;
  }
  const row: any = await db.get("SELECT upstream_merge_guard_at g FROM issues i JOIN (SELECT id FROM issues WHERE project_id = ? AND upstream_issue_number = 501) t ON i.id = t.id", [proj.id]);
  expect(row.g).toBeTruthy();
  const gd = JSON.parse(row.g);
  expect(gd.v).toBe(1);
  expect(gd.cells["unmergeable:dirty"]).toBeTruthy();
});

describe("merge-guard wake-once fingerprints (audit RC1)", () => {
  type NodeState = { status: string; head: string; base?: string | null };

  async function mkGuard(prs: Record<number, NodeState>) {
    const { getDB } = await import("../src/db");
    const db = getDB();
    const { createIssue, createProject } = await import("../src/store");
    const proj = await createProject("wonce-owner", "fleet", "");
    for (const n of Object.keys(prs)) {
      await createIssue(proj.id, `[PR] pr ${n}`, "", "dog", { upstreamIssueNumber: Number(n), state: "open" });
    }
    const mod: any = await import("../src/upstream-sync");
    const us = Object.create(mod.UpstreamSync.prototype);
    Object.defineProperty(us, "isGithub", { value: true });
    us.project = { id: proj.id, owner: "ranxianglei", name: "fleet" };
    us.mergeGuardDocs = new Map();
    us.origin = "http://origin";
    // Fresh updatedAt every pass so the 72h horizon never masks the case.
    us.fetchGql = async (_q: string, vars: Record<string, unknown>) => {
      const updated = new Date(Date.now() - 3600_000).toISOString();
      if (vars.end) return { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } };
      return {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false },
            nodes: Object.entries(prs).map(([n, s]) => ({ number: Number(n), updatedAt: updated, mergeStateStatus: s.status, headRefOid: s.head, baseRefOid: s.base ?? null })),
          },
        },
      };
    };
    us.fetchJson = async (_url: string) => ({}) as any;
    const { createWebhook } = await import("../src/webhooks");
    await createWebhook({ project_id: proj.id, url: "http://hook.local/w", secret: "s3cret" });
    const posted: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      if (init?.body) posted.push(String(init.body));
      return { ok: true, status: 200, text: async () => "" } as any;
    }) as any;
    // pollMergeGuardInner directly: each call is exactly one scan pass
    // (pollMergeGuard's odd-tick gate would silently skip alternating ones).
    const scan = async () => {
      await mod.UpstreamSync.prototype.pollMergeGuardInner.call(us);
      const { waitForWebhookQueueIdle } = await import("../src/webhooks");
      await waitForWebhookQueueIdle(4_000).catch(() => {});
    };
    const guardCellFor = async (upNumber: number) => {
      const row: any = await db.get("SELECT id, upstream_merge_guard_at c FROM issues WHERE upstream_issue_number = ?", [upNumber]);
      return { id: row.id, raw: row.c as string | null };
    };
    return { db, proj, mod, us, prs, posted, scan, realFetch, guardCellFor };
  }

  const unmerge = (posted: string[], n: number) =>
    posted.filter((b) => b.includes("pr_unmergeable") && b.includes(String(n)));

  test("same state twice in quick succession → exactly 1 emit", async () => {
    const g = await mkGuard({ 511: { status: "DIRTY", head: "aaa111aa", base: "bbb222bb" } });
    try {
      await g.scan();
      expect(unmerge(g.posted, 511).length).toBe(1);
      g.posted.length = 0;
      await g.scan(); // same sha-shape seconds later → nothing changed, no wake
      expect(unmerge(g.posted, 511).length).toBe(0);
      expect(g.posted.length).toBe(0);
    } finally {
      globalThis.fetch = g.realFetch;
    }
  });

  test("state unchanged after 7h → still 0 extra emits (wall clock no longer re-arms)", async () => {
    const g = await mkGuard({ 512: { status: "BEHIND", head: "ccc333cc", base: "ddd444dd" } });
    try {
      await g.scan();
      expect(unmerge(g.posted, 512).length).toBe(1);
      // Age the PERSISTED fingerprint 7h while keeping its shape — the old
      // 6h re-arm would fire again here; wake-once must stay silent.
      const cell = await g.guardCellFor(512);
      const doc = JSON.parse(cell.raw!);
      doc.cells["unmergeable:behind"].at = Date.now() - 7 * 3600_000;
      await g.db.exec(`UPDATE issues SET upstream_merge_guard_at = '${JSON.stringify(doc).replaceAll("'", "''")}' WHERE id = ${cell.id}`);
      g.us.mergeGuardDocs.clear(); // re-seed from DB, like a web restart
      g.posted.length = 0;
      await g.scan();
      expect(unmerge(g.posted, 512).length).toBe(0);
      expect(g.posted.length).toBe(0);
    } finally {
      globalThis.fetch = g.realFetch;
    }
  });

  test("base tip advances → immediate wake even seconds after the last emit", async () => {
    const g = await mkGuard({ 513: { status: "DIRTY", head: "eee555ee", base: "fff666ff" } });
    try {
      await g.scan();
      expect(unmerge(g.posted, 513).length).toBe(1);
      g.posted.length = 0;
      g.prs[513]!.base = "ggg777gg"; // master merged something → shape changed
      await g.scan();
      expect(unmerge(g.posted, 513).length).toBe(1); // woke immediately
    } finally {
      globalThis.fetch = g.realFetch;
    }
  });

  test("legacy plain-timestamp cell parses without crash and converges to JSON", async () => {
    const g = await mkGuard({ 514: { status: "DIRTY", head: "hhh888hh" } });
    const cell = await g.guardCellFor(514);
    // A pre-fingerprint build left a bare ISO timestamp in the column.
    await g.db.exec(`UPDATE issues SET upstream_merge_guard_at = '2026-11-01T00:00:00.000Z' WHERE id = ${cell.id}`);
    try {
      await expect(g.scan()).resolves.toBeUndefined();
      expect(unmerge(g.posted, 514).length).toBe(1); // unknown fingerprint → one convergence emit
      const upgraded = await g.guardCellFor(514);
      const doc = JSON.parse(upgraded.raw!);
      expect(doc.v).toBe(1);
      expect(doc.cells["unmergeable:dirty"]?.fp).toBe("nb:hhh888hh");
      g.posted.length = 0;
      await g.scan();
      expect(g.posted.length).toBe(0);
    } finally {
      globalThis.fetch = g.realFetch;
    }
    // Direct parser edge cases (no scan involved).
    const mod: any = await import("../src/upstream-sync");
    expect(mod.parseMergeGuardDoc(null).cells).toEqual({});
    expect(mod.parseMergeGuardDoc("").cells).toEqual({});
    expect(mod.parseMergeGuardDoc("2026-11-01T00:00:00.000Z").cells).toEqual({});
    expect(mod.parseMergeGuardDoc("{not json").cells).toEqual({});
    expect(mod.parseMergeGuardDoc("{} ").cells).toEqual({});
    const p = mod.parseMergeGuardDoc(JSON.stringify({ v: 1, cells: { ci: { at: 123, fp: "x" }, junk: { at: "bad", fp: 9 } } }));
    expect(p.cells["ci"]).toEqual({ at: 123, fp: "x" });
    expect(p.cells["junk"]).toBeUndefined();
    expect(mod.guardFingerprint("ci", "abc")).toBe("abc");
    expect(mod.guardFingerprint("unmergeable:behind", "abc", "def")).toBe("def:abc");
    expect(mod.guardFingerprint("unmergeable:dirty", undefined)).toBe("nb:nosha");
  });
});

test("applyCiState persists the global check cache workers read instead of gh-polling (owner directive 2026-10-27)", async () => {
  const { getDB } = await import("../src/db");
  const db = getDB();
  const { createIssue, createProject } = await import("../src/store");
  const proj = await createProject("checkcache-owner", "billion-context", "");
  const pr = await createIssue(proj.id, "[PR] cache me", "", "dog", { upstreamIssueNumber: 5101, state: "open" });

  const mod: any = await import("../src/upstream-sync");
  const us = Object.create(mod.UpstreamSync.prototype);
  Object.defineProperty(us, "isGithub", { value: true });
  us.project = { id: proj.id, owner: "ranxianglei", name: "billion-context" };
  us.ciReprobeQueue = [];
  us.origin = "http://origin";
  let completed = false;
  us.fetchJson = async (url: string) => {
    if (url.startsWith("/pulls/5101")) return { head: { sha: "sha5101" }, mergeable_state: "dirty" };
    if (url.startsWith("/commits/sha5101/check-runs")) {
      return { check_runs: completed
        ? [{ name: "test", status: "completed", conclusion: "success" }]
        : [{ name: "test", status: "in_progress", conclusion: null }] };
    }
    return {} as any;
  };

  // 1) in-progress suite → snapshot cached with live status (workers watch this)
  await mod.UpstreamSync.prototype.applyCiState.call(us, 5101, pr, { issuesUpdated: 0 } as any);
  let row: any = await db.get("SELECT upstream_checks c FROM issues WHERE id = ?", [pr.id]);
  let snap = JSON.parse(row.c);
  expect(snap.sha).toBe("sha5101");
  expect(snap.mergeable_state).toBe("dirty");
  expect(snap.checks[0].status).toBe("in_progress");

  // 2) suite completes → snapshot refreshed with conclusions
  completed = true;
  await mod.UpstreamSync.prototype.applyCiState.call(us, 5101, pr, { issuesUpdated: 0 } as any);
  row = await db.get("SELECT upstream_checks c FROM issues WHERE id = ?", [pr.id]);
  snap = JSON.parse(row.c);
  expect(snap.checks[0].conclusion).toBe("success");
  expect(snap.fetched_at).toBeTruthy();
});

describe("announce sweep (dog/ework-aio#6)", () => {
  test("re-emits opened for imported-but-unannounced issues", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    // Simulate the real loss shape: a RECENT open whose announcement never
    // confirmed (confirm-then-stamp leaves fresh losses <6h un-stamped;
    // the sweep floor keeps ancient rows out, so age the fixture to 2h).
    await getDB().run("UPDATE {{issues}} SET announced_at = NULL, created_at = datetime('now','-2 hours') WHERE upstream_issue_number = 1", []);

    issuePages = [[]];
    repoComments = [];
    await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(hookCalls.some((c) => c.body?.action === "opened" && c.body?.issue?.number === 1)).toBe(true);
    const row = await getIssueByUpstreamNumber(projectId, 1);
    expect(row?.announced_at).toBeTruthy();
  });

});

describe("comment pagination regression (owner fix 2026-11-07, #5808 loss)", () => {
  test("repo comment stream drains a backlog bigger than one full page", async () => {
    const { sync } = await setup();
    // seed local row #7 + enter live mode via an empty backfill
    issuePages = [[giteaIssue(7)]];
    issueComments = { 7: [] };
    repoComments = [];
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    // 150 fresh comments on #7: spans pages of 100 — all must land
    repoComments = Array.from({ length: 150 }, (_, i) =>
      giteaComment(900 + i, 7, { created_at: freshTs(), updated_at: freshTs() })
    );
    issuePages = [[giteaIssue(7, { updated_at: "2020-01-01T00:00:00Z" })]];
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.commentsImported).toBe(150);
    for (const id of [900, 949, 950, 1049]) expect(await getCommentByUpstreamId(id)).toBeTruthy();
    const after = await getUpstreamSync(projectId);
    expect(after?.comment_cursor).toBeTruthy();
  });

  test("backfill walks every per-thread comment page (thread > one page)", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(9)]];
    issueComments = {
      9: Array.from({ length: 120 }, (_, i) => giteaComment(700 + i, 9)),
    };
    repoComments = [];
    mockFetch();

    const r = await makeSyncer(sync).pollOnce();
    await settle();

    expect(r.commentsImported).toBeGreaterThanOrEqual(120);
    for (const id of [700, 799, 800, 819]) expect(await getCommentByUpstreamId(id)).toBeTruthy();
  });
});

describe("sweep-grace continuation", () => {
  test("leaves recently created rows alone (10min grace)", async () => {
    await setup();
    issuePages = [[]];
    repoComments = [];
    mockFetch();
    await createIssue(projectId, "fresh orphan", "b", "alice", { upstreamIssueNumber: 9, number: 9, createdAt: freshTs(), updatedAt: freshTs() });

    await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(hookCalls.length).toBe(0);
  });

});

describe("master head movement across poll instances (2026-11-10 conflict-backlog fix)", () => {
  async function probe(sync: UpstreamSync, sha: string, pulls: unknown[]) {
    (sync as any).fetchJson = async (path: string) =>
      String(path).startsWith("/commits/master") ? { sha } : pulls;
    await (sync as any).clearMergeProbesIfMasterMoved();
  }

  test("a FRESH instance (next poll) detects master movement and queues open PRs for re-probe", async () => {
    const { sync } = await setup();
    masterHeadByRepo.set("acme/widget", "aaaa1111bbbb2222cccc3333dddd4444"); // previous poll's head
    await probe(makeSyncer(sync), "aaaa1111bbbb2222cccc3333dddd4444", []); // same head: no-op
    const s2 = makeSyncer(sync); // fresh instance, like the next poll
    await probe(s2, "eeee5555ffff6666aaaa7777bbbb8888", [{ number: 11 }, { number: 12 }]);
    expect((s2 as any).mergeReprobeQueue).toEqual([11, 12]);
    expect(masterHeadByRepo.get("acme/widget")).toBe("eeee5555ffff6666aaaa7777bbbb8888");
  });

  test("same head on a fresh instance is a no-op (no false reset)", async () => {
    const { sync } = await setup();
    masterHeadByRepo.set("acme/widget", "11112222333344445555666677778888");
    await probe(makeSyncer(sync), "11112222333344445555666677778888", []);
    const s2 = makeSyncer(sync);
    await probe(s2, "11112222333344445555666677778888", [{ number: 99 }]);
    expect((s2 as any).mergeReprobeQueue).toEqual([]);
  });
});

describe("classifier tick (owner policy 2026-11-11, issue 根因归类)", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function clearClassifierTimers(mod: any) {
    for (const t of Array.from(mod.classifierTimers.values()) as ReturnType<typeof setTimeout>[]) clearTimeout(t);
    mod.classifierTimers.clear();
  }

  test("kv anchor arms an immediate full-sweep tick, then incremental batches (≤100, [根因] rows excluded)", async () => {
    const db = getDB();
    const { setConfig } = await import("../src/db");
    const proj = await createProject("cls-owner", "cls-repo", "");
    const anchor = await createIssue(proj.id, "classifier anchor", "", "dog", { upstreamIssueNumber: 1, state: "open" });
    for (let i = 10; i < 130; i++) {
      await createIssue(proj.id, `issue ${i}`, "", "dog", { upstreamIssueNumber: i, state: "open" });
    }
    const agg = await createIssue(proj.id, "[根因] 调度死锁", "", "dog", { upstreamIssueNumber: 200, state: "open" });

    const mod: any = await import("../src/upstream-sync");
    mockFetch();
    clearClassifierTimers(mod);
    await setConfig("classifierAnchor:cls-owner/cls-repo", "1");

    const us: any = Object.create(mod.UpstreamSync.prototype);
    us.project = { id: proj.id, owner: "cls-owner", name: "cls-repo" };
    us.origin = "http://origin";

    await createWebhook({ project_id: proj.id, url: HOOK, secret: "s3cret" });
    hookCalls.length = 0;

    try {
      // first sighting: arms + fires immediately (first round = full sweep)
      await mod.UpstreamSync.prototype.maybeClassifierTick.call(us);
      await Bun.sleep(80);
      await waitForWebhookQueueIdle(4_000).catch(() => {});
      const first = hookCalls.map((c) => c.body).find((b) => b?.action === "classifier_tick");
      expect(first).toBeDefined();
      expect(first.classifier.firstRound).toBe(true);
      // 120 open issues; anchor + [根因] rows excluded
      expect(first.classifier.batch.length).toBe(120);
      expect(first.classifier.batch).not.toContain(anchor.number);
      expect(first.classifier.batch).not.toContain(agg.number);
      // first-round cap 300 respected even with more rows present
      expect(first.classifier.batch.length).toBeLessThanOrEqual(300);

      // second tick = incremental: only rows touched after classifierLastTick
      hookCalls.length = 0;
      const future = new Date(Date.now() + 60_000).toISOString();
      await db.run("UPDATE issues SET updated_at = ? WHERE upstream_issue_number = 50", [future]);
      await mod.UpstreamSync.prototype.classifierTick.call(us, "cls-owner/cls-repo", 1);
      await Bun.sleep(80);
      await waitForWebhookQueueIdle(4_000).catch(() => {});
      const second = hookCalls.map((c) => c.body).find((b) => b?.action === "classifier_tick");
      expect(second).toBeDefined();
      expect(second.classifier.firstRound).toBe(false);
      expect(second.classifier.batch).toHaveLength(1);
      const row50 = await getIssueByUpstreamNumber(proj.id, 50);
      expect(second.classifier.batch[0]).toBe(row50?.number);
    } finally {
      clearClassifierTimers(mod);
    }
  });

  test("no kv anchor → zero cost, nothing emitted, no timer armed", async () => {
    const proj = await createProject("cls-off", "off-repo", "");
    await createIssue(proj.id, "some open issue", "", "dog", { upstreamIssueNumber: 7, state: "open" });

    const mod: any = await import("../src/upstream-sync");
    mockFetch();
    clearClassifierTimers(mod);

    const us: any = Object.create(mod.UpstreamSync.prototype);
    us.project = { id: proj.id, owner: "cls-off", name: "off-repo" };
    us.origin = "http://origin";

    await createWebhook({ project_id: proj.id, url: HOOK, secret: "s3cret" });
    hookCalls.length = 0;

    try {
      await mod.UpstreamSync.prototype.maybeClassifierTick.call(us);
      await Bun.sleep(80);
      await waitForWebhookQueueIdle(2_000).catch(() => {});
      expect(hookCalls.length).toBe(0);
      expect(mod.classifierTimers.has(proj.id)).toBe(false);
    } finally {
      clearClassifierTimers(mod);
    }
  });
});

describe("stage isolation regression (2026-12-01 blind-hour incident)", () => {
  // 90 minutes of comments sat un-imported because one slow upstream request
  // timed out mid-cycle and the comment stage never ran. Every stage must now
  // fail independently, record itself in failedStages, and persist the cursors
  // of the stages that DID succeed.
  test("probe-stage failure does not skip the comment stage; cursors persist per stage", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(1)]];
    issueComments = { 1: [] };
    repoComments = [];
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();
    hookCalls = [];

    const ts = freshTs();
    repoComments = [giteaComment(321, 1, { created_at: ts, updated_at: ts })];
    issuePages = [[giteaIssue(1, { updated_at: ts })]];
    const syncer = makeSyncer((await getUpstreamSync(projectId))!);
    (syncer as any).runProbeStages = async () => {
      throw new Error("simulated: The operation timed out.");
    };
    const r = await syncer.pollOnce();
    await settle();

    expect(r.failedStages).toEqual(["probes: simulated: The operation timed out."]);
    // the comment still landed and its webhook still fired
    expect(r.commentsImported).toBe(1);
    expect(await getCommentByUpstreamId(321)).toBeTruthy();
    expect(hookCalls.some((c) => c.body?.action === "created")).toBe(true);
    // BOTH cursors persisted despite the partial cycle
    const after = await getUpstreamSync(projectId);
    expect(after?.comment_cursor).toBe(ts);
    expect(after?.issue_cursor).toBe(ts);
    expect(after?.last_error).toContain("probes");

    // next healthy poll clears last_error
    issuePages = [[giteaIssue(1, { updated_at: "2020-01-01T00:00:00Z" })]];
    repoComments = [];
    const r2 = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    expect(r2.failedStages).toEqual([]);
    expect((await getUpstreamSync(projectId))?.last_error).toBeNull();
  });

  test("issues-list fetch failure does not skip the comment stage", async () => {
    const { sync } = await setup();
    issuePages = [[giteaIssue(2)]];
    issueComments = { 2: [] };
    repoComments = [];
    mockFetch();
    await makeSyncer(sync).pollOnce();
    await settle();

    const ts = freshTs();
    repoComments = [giteaComment(456, 2, { created_at: ts, updated_at: ts })];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(`${UPSTREAM}/api/v1/repos/acme/widget/issues?`)) {
        throw new Error("simulated: The operation timed out.");
      }
      return inner(input, init);
    }) as any;
    const r = await makeSyncer((await getUpstreamSync(projectId))!).pollOnce();
    await settle();

    expect(r.failedStages).toEqual(["issues-list: simulated: The operation timed out."]);
    expect(r.commentsImported).toBe(1);
    expect(await getCommentByUpstreamId(456)).toBeTruthy();
    expect((await getUpstreamSync(projectId))?.comment_cursor).toBe(ts);
  });
});

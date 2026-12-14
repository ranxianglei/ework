import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { getDB, initDB } from "../src/db";
import {
  createIssue,
  createLabel,
  createProject,
  ensureUser,
  getUserByLogin,
  listLabelsForIssue,
  provisionUser,
  setIssueLabel,
} from "../src/store";
import { handleGiteaApi } from "../src/giteaApi";

// Gitea-shim label surface: repo-level list/create + per-issue list/add.
// The mirror API previously had no issue-label endpoints, which blocked
// fleet pickup labeling ("label on pickup"). PUT is ADD-ONLY by design.
// These tests drive handleGiteaApi directly (no server spawn).

const OWNER = "dog";
const REPO = "labelshim";

beforeAll(async () => {
  await initDB();
});

beforeEach(async () => {
  const db = getDB();
  const mysql = db.dialect === "mysql";
  await db.exec(mysql ? "SET FOREIGN_KEY_CHECKS = 0" : "PRAGMA foreign_keys = OFF");
  for (const t of ["issue_labels", "labels", "issues", "projects", "users", "comments"]) {
    await db.exec(`DELETE FROM {{${t}}}`);
  }
  await db.exec(mysql ? "SET FOREIGN_KEY_CHECKS = 1" : "PRAGMA foreign_keys = ON");
  if (mysql) {
    for (const t of ["issues", "labels", "projects"]) {
      await db.exec(`ALTER TABLE {{${t}}} AUTO_INCREMENT = 1`);
    }
  } else {
    await db.exec("DELETE FROM sqlite_sequence WHERE name IN ('issues','labels','projects')");
  }
});

async function call(method: string, path: string, body?: unknown, userLogin = "dog") {
  const user = (await getUserByLogin(userLogin))!;
  const url = new URL(`http://localhost${path}`);
  const req = new Request(url.toString(), {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await handleGiteaApi(req, url, { user });
  if (!res) return { status: 404, body: null };
  return { status: res.status, body: res.body as any };
}

async function setupAdmin() {
  await provisionUser("dog", { isAdmin: true });
  return createProject(OWNER, REPO, "label shim test");
}

describe("shim repo labels", () => {
  test("GET returns [] when empty, then created labels", async () => {
    const p = await setupAdmin();
    let res = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/labels`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    await createLabel(p.id, { name: "bug", color: "#d73a4a", description: "defect" });
    res = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/labels`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ name: "bug", color: "#d73a4a", description: "defect" });
    expect(typeof res.body[0].id).toBe("number");
  });

  test("POST creates with explicit color, defaults color when omitted", async () => {
    await setupAdmin();
    let res = await call("POST", `/api/v1/repos/${OWNER}/${REPO}/labels`, { name: "p2", color: "#111111", description: "d" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: "p2", color: "#111111", description: "d" });
    res = await call("POST", `/api/v1/repos/${OWNER}/${REPO}/labels`, { name: "p3" });
    expect(res.status).toBe(201);
    expect(res.body.color).toBe("#d9a521");
  });

  test("POST rejects missing name and invalid color", async () => {
    await setupAdmin();
    let res = await call("POST", `/api/v1/repos/${OWNER}/${REPO}/labels`, {});
    expect(res.status).toBe(400);
    res = await call("POST", `/api/v1/repos/${OWNER}/${REPO}/labels`, { name: "x", color: "red" });
    expect(res.status).toBe(400);
  });

  test("POST requires writer role (403 for plain reader on public repo)", async () => {
    await setupAdmin();
    await ensureUser("viewer");
    const res = await call("POST", `/api/v1/repos/${OWNER}/${REPO}/labels`, { name: "x" }, "viewer");
    expect(res.status).toBe(403);
  });

  test("GET on unknown repo → 404", async () => {
    await setupAdmin();
    const res = await call("GET", `/api/v1/repos/${OWNER}/nosuchrepo/labels`);
    expect(res.status).toBe(404);
  });
});

describe("shim issue labels", () => {
  test("GET returns attached labels", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const l = await createLabel(p.id, { name: "bug", color: "#d73a4a" });
    await setIssueLabel(issue.id, l.id, true);
    const res = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].name).toBe("bug");
  });

  test("PUT adds labels by name, auto-creating missing ones", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: ["p2", "scope/kernel"] });
    expect(res.status).toBe(200);
    const names = res.body.map((l: any) => l.name);
    expect(names).toContain("p2");
    expect(names).toContain("scope/kernel");
    expect(res.body.find((l: any) => l.name === "p2").color).toBe("#d9a521");
    const repoLabels = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/labels`);
    expect(repoLabels.body.map((l: any) => l.name)).toEqual(expect.arrayContaining(["p2", "scope/kernel"]));
  });

  test("PUT accepts the Gitea-native bare-array body", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    // Native Gitea clients (and add-label.sh) send a bare JSON array, not a
    // {labels:[...]} wrapper — both shapes must work.
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, ["p2", "scope/kernel"]);
    expect(res.status).toBe(200);
    const names = res.body.map((l: any) => l.name);
    expect(names).toContain("p2");
    expect(names).toContain("scope/kernel");
  });

  test("PUT is ADD-ONLY: existing labels are not detached", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const bug = await createLabel(p.id, { name: "bug", color: "#d73a4a" });
    await setIssueLabel(issue.id, bug.id, true);
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: ["p2"] });
    expect(res.status).toBe(200);
    expect(res.body.map((l: any) => l.name).sort()).toEqual(["bug", "p2"]);
  });

  test("PUT is idempotent: re-adding the same label does not duplicate", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: ["p2"] });
    await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: ["p2"] });
    const labels = await listLabelsForIssue(issue.id);
    expect(labels.filter((l) => l.name === "p2")).toHaveLength(1);
  });

  test("PUT resolves labels by numeric id", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const l = await createLabel(p.id, { name: "bug", color: "#d73a4a" });
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: [l.id] });
    expect(res.status).toBe(200);
    expect(res.body.map((x: any) => x.name)).toContain("bug");
  });

  test("PUT with unknown numeric id → 404", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: [99999] });
    expect(res.status).toBe(404);
  });

  test("PUT with a non-string/non-number entry → 400", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: [{}] });
    expect(res.status).toBe(400);
  });

  test("PUT with empty labels array is a no-op", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: [] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  test("PUT requires writer role (403 for plain reader)", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    await ensureUser("viewer");
    const res = await call("PUT", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`, { labels: ["p2"] }, "viewer");
    expect(res.status).toBe(403);
  });

  test("DELETE has no detach route → 405", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const res = await call("DELETE", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}/labels`);
    expect(res.status).toBe(405);
  });

  test("GET issue labels on unknown issue → 404", async () => {
    await setupAdmin();
    const res = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/issues/99999/labels`);
    expect(res.status).toBe(404);
  });
});

describe("shim issue payloads carry labels", () => {
  test("GET /issues/:n includes attached labels", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "t", "b", "dog");
    const l = await createLabel(p.id, { name: "bug", color: "#d73a4a" });
    await setIssueLabel(issue.id, l.id, true);
    const res = await call("GET", `/api/v1/repos/${OWNER}/${REPO}/issues/${issue.number}`);
    expect(res.status).toBe(200);
    expect(res.body.labels).toHaveLength(1);
    expect(res.body.labels[0].name).toBe("bug");
  });

  test("search results carry labels (batch wiring)", async () => {
    const p = await setupAdmin();
    const issue = await createIssue(p.id, "searchme", "b", "dog");
    const l = await createLabel(p.id, { name: "bug", color: "#d73a4a" });
    await setIssueLabel(issue.id, l.id, true);
    const res = await call("GET", `/api/v1/repos/issues/search?q=searchme&state=open`);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    const found = res.body.find((x: any) => x.number === issue.number);
    expect(found).toBeTruthy();
    expect(found.labels).toHaveLength(1);
    expect(found.labels[0].name).toBe("bug");
  });
});
// Regression tests for ServerOpencodeReader's message pagination.
//
// Bug (found via 400 spam in the opencode server log): the opencode v2
// /api/session/{id}/message endpoint rejects `cursor` combined with `order`
// (InvalidCursorError → 400) because the cursor already encodes both. The old
// loop always sent order=asc, so every page-2+ request 400'd, getJson returned
// null, and exports of sessions longer than one page (200 msgs) were silently
// truncated. Also: the server hands back cursor.next even on short pages, so
// the old loop made one doomed follow-up request per export.
import { describe, expect, test, afterEach } from "bun:test";
import { ServerOpencodeReader } from "../src/opencode-server-reader";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function msgRows(n: number, start = 0) {
  return Array.from({ length: n }, (_, i) =>
    i % 2 === 0
      ? { id: `msg_${start + i}`, type: "user", time: { created: 1000 + start + i }, text: `u${start + i}` }
      : { id: `msg_${start + i}`, type: "assistant", time: { created: 1000 + start + i }, content: [{ type: "text", text: `a${start + i}` }] },
  );
}

function jsonRes(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("ServerOpencodeReader message pagination", () => {
  test("page 2+ sends cursor without order (server rejects the combination)", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (!url.includes("/message")) return jsonRes({ data: { id: "ses_1", time: { created: 1, updated: 2 }, location: { directory: "/wd" } } });
      if (url.includes("cursor=CURSOR1")) return jsonRes({ data: msgRows(37, 200), cursor: { previous: "P", next: null } });
      return jsonRes({ data: msgRows(200), cursor: { previous: null, next: "CURSOR1" } });
    }) as typeof fetch;

    const reader = new ServerOpencodeReader("http://server.test", "pw");
    const exp = (await reader.exportSession("ses_1")) as { messages: unknown[] };
    expect(exp.messages.length).toBe(237);
    expect(urls.length).toBe(3); // session + 2 message pages
    expect(urls[1]!).toContain("order=asc");
    expect(urls[1]!).not.toContain("cursor=");
    expect(urls[2]!).toContain("cursor=CURSOR1");
    expect(urls[2]!).not.toContain("order=");
  });

  test("short page stops immediately even when the server offers a next cursor", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      urls.push(url);
      if (!url.includes("/message")) return jsonRes({ data: { id: "ses_2", time: {}, location: {} } });
      return jsonRes({ data: msgRows(18), cursor: { previous: null, next: "SHOULD_NOT_FOLLOW" } });
    }) as typeof fetch;

    const reader = new ServerOpencodeReader("http://server.test", "pw");
    const exp = (await reader.exportSession("ses_2")) as { messages: unknown[] };
    expect(exp.messages.length).toBe(18);
    expect(urls.length).toBe(2); // session + one message page, no follow-up
  });
});
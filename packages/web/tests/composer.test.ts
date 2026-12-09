// Composer rendering contract: only opencode2 (version "2") sessions get the
// live-chat composer; v1/pi sessions stay read-only viewers. The composer POSTs
// to /sessions/:id/prompt (ework session cookie) — see src/index.ts and
// src/static/session.js.
import { describe, expect, test } from "bun:test";
import { buildSessionViewFromData } from "../src/views/sessionLog";
import type { SessionExport } from "../src/opencode";

function makeExport(version: string): SessionExport {
  return {
    info: {
      id: "ses_composer_test",
      title: "composer test",
      directory: "/tmp/wd",
      version,
      time: { created: 1, updated: 2 },
    },
    messages: [],
  };
}

const opts = { desc: true, collapseLines: 12, limit: 50 } as const;

describe("session composer", () => {
  test("v2 session renders the composer form", () => {
    const { html } = buildSessionViewFromData(makeExport("2"), opts);
    expect(html).toContain("composerForm");
    expect(html).toContain("composerInput");
    expect(html).toContain("composerSend");
    expect(html).toContain("可直接发消息");
    expect(html).not.toContain("只读");
  });

  test("pi session stays read-only", () => {
    const { html } = buildSessionViewFromData(makeExport("pi"), opts);
    expect(html).not.toContain("composerForm");
    expect(html).toContain("只读");
  });

  test("v1 session stays read-only", () => {
    const { html } = buildSessionViewFromData(makeExport("1.0.0"), opts);
    expect(html).not.toContain("composerForm");
    expect(html).toContain("只读");
  });

  test("pair-URL hub is gone", () => {
    const { html } = buildSessionViewFromData(makeExport("2"), opts);
    expect(html).not.toContain("/sessions/web");
    expect(html).not.toContain("OpenCode Web");
  });
});
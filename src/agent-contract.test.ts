import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { inventoryLegacySessions } from "./session-contract.ts";
import { CORE_API_PATHS, formatSseEvent, shouldBroadcastTaskUpdate, SSE_EVENT_NAMES } from "./server.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const roots: string[] = [];
const freshRoot = () => { const r = mkdtempSync(join(tmpdir(), "ownward-contract-")); roots.push(r); return r; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function writeJson(root: string, rel: string, value: unknown) {
  const path = join(root, rel); mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

describe("legacy session disk reconciliation", () => {
  test("scans tasks, both provider metas, orphans and dangling pins", () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "cc", mode: "claude-bg", cwd: "/cc" },
      { id: "cdx", mode: "codex-bg", cwd: "/cdx" },
      { id: "term", mode: "terminal", cwd: "/term", ccSessionId: "external-ok" },
    ]);
    writeJson(root, "tasks/cc.session.json", { toolSessionId: "cc-native", control: "observing" });
    writeJson(root, "tasks/cdx.codex.json", { rolloutId: "00000000-0000-4000-8000-000000000024", cwd: "/wt" });
    writeJson(root, "tasks/orphan.session.json", { toolSessionId: "lost" });
    writeJson(root, "pinned-sessions.json", [
      { kind: "task", ref: "cc" }, { kind: "task", ref: "missing" },
      { kind: "cc", ref: "cdx:codex/external-ok" }, { kind: "cc", ref: "external-missing" },
    ]);
    expect(inventoryLegacySessions(root, new Set(["external-ok"]))).toEqual({
      taskCount: 3, sessionCount: 3, nativeRefCount: 3,
      sessions: [
        { sessionId: "cc", providerId: "claude", nativeRef: "cc-native", control: "observing", cwd: "/cc", recoverable: true, metaFile: "cc.session.json" },
        { sessionId: "cdx", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000024", control: "ownward", cwd: "/wt", recoverable: true, metaFile: "cdx.codex.json" },
        { sessionId: "term", providerId: "claude", nativeRef: "external-ok", control: "ownward", cwd: "/term", recoverable: true, metaFile: null },
      ],
      orphanMeta: ["orphan.session.json"],
      danglingPins: [{ kind: "task", ref: "missing" }, { kind: "cc", ref: "external-missing" }],
      invalidFiles: [],
    });
  });

  test("reports corrupt real locations instead of treating them as empty truth", () => {
    const root = freshRoot();
    writeFileSync(join(root, "tasks.json"), "{");
    writeFileSync(join(root, "pinned-sessions.json"), "[");
    expect(inventoryLegacySessions(root).invalidFiles).toEqual([
      join(root, "pinned-sessions.json"), join(root, "tasks.json"),
    ]);
  });

  test("isolates a corrupt claimed meta without hiding healthy records or misclassifying it as orphan", () => {
    const root = freshRoot();
    writeJson(root, "tasks.json", [
      { id: "bad", mode: "claude-bg", cwd: "/bad" },
      { id: "good", mode: "codex-bg", cwd: "/good" },
    ]);
    writeJson(root, "tasks/bad.session.json", { placeholder: true });
    writeFileSync(join(root, "tasks/bad.session.json"), "{");
    writeJson(root, "tasks/good.codex.json", { rolloutId: "00000000-0000-4000-8000-000000000025", cwd: "/work" });
    const report = inventoryLegacySessions(root);
    expect(report.sessions).toEqual([{
      sessionId: "good", providerId: "codex", nativeRef: "00000000-0000-4000-8000-000000000025", control: "ownward",
      cwd: "/work", recoverable: true, metaFile: "good.codex.json",
    }]);
    expect(report.invalidFiles).toEqual([join(root, "tasks/bad.session.json")]);
    expect(report.orphanMeta).toEqual([]);
  });
});

describe("server API and SSE wire contract", () => {
  test("core route names and event names are frozen", () => {
    expect(CORE_API_PATHS).toEqual(["/api/state", "/api/feed", "/api/tasks", "/api/events"]);
    expect(SSE_EVENT_NAMES).toEqual(["state", "feed", "tasks", "inbox", "work", "decision", "onboarding"]);
  });

  test("SSE frame used by server is valid and client subscribes to every event", () => {
    expect(formatSseEvent("feed", { id: "f1" })).toBe('event: feed\ndata: {"id":"f1"}\n\n');
    // 前端按 web/src/api.ts 的 SSE_EVENTS 逐个 addEventListener：两张表必须一字不差
    const client = readFileSync(join(ROOT, "web", "src", "api.ts"), "utf8");
    const declared = /export const SSE_EVENTS = \[([^\]]*)\]/.exec(client)?.[1].match(/"[a-z]+"/g)?.map((x) => x.slice(1, -1));
    expect(declared).toEqual([...SSE_EVENT_NAMES]);
    expect(client).toContain("for (const name of SSE_EVENTS)");
    expect(client).toContain("es.addEventListener(name,");
    const server = readFileSync(join(ROOT, "src", "server.ts"), "utf8");
    for (const path of CORE_API_PATHS) expect(server).toContain(`"${path}"`);
  });

  test("successful legacy work dispatch refreshes task SSE", () => {
    expect(shouldBroadcastTaskUpdate("POST", "/api/work", new Response("ok"))).toBeTrue();
    expect(shouldBroadcastTaskUpdate("POST", "/api/work", new Response("bad", { status: 500 }))).toBeFalse();
    expect(shouldBroadcastTaskUpdate("POST", "/api/verticals/dev/work", new Response("ok"))).toBeFalse();
  });
});

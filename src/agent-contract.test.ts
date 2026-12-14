import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { CORE_API_PATHS, formatSseEvent, shouldBroadcastTaskUpdate, SSE_EVENT_NAMES } from "./server.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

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

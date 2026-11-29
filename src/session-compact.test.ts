import { describe, expect, test } from "bun:test";
import { compactCandidates, compactConfig, shouldCompact } from "./session-compact.ts";

const conf = compactConfig({ autoCompact: true, compactAtTokens: 200_000 });
describe("长会话按绝对 token 压缩", () => {
  test("配置：缺省 20 万，0 关掉，autoCompact=false 关掉", () => {
    expect(compactConfig(undefined)).toEqual({ enabled: true, atTokens: 200_000 });
    expect(compactConfig({ compactAtTokens: 0 }).atTokens).toBe(0);
    expect(compactConfig({ autoCompact: false }).enabled).toBe(false);
  });
  test("空闲且超过阈值才压；在跑、排队、等审批、不持有输入权、15 分钟内压过都不压", () => {
    const idle = { turn: "idle", queued: [], pending: [], ctxTokens: 250_000, control: "ownward" };
    expect(shouldCompact(idle, {}, conf)).toBe(true);
    expect(shouldCompact({ ...idle, ctxTokens: 150_000 }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, turn: "running" }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, queued: [{}] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, pending: [{}] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, control: "observing" }, {}, conf)).toBe(false);
    const now = Date.parse("2026-11-03T10:00:00Z");
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T09:50:00Z" }, conf, now)).toBe(false);
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T09:40:00Z" }, conf, now)).toBe(true);
    expect(shouldCompact(idle, {}, { enabled: false, atTokens: 200_000 })).toBe(false);
    // 压完之后数字没变（没有新对话）：过了 15 分钟也不再压；有了新对话、数字变了才再看
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 250_000 }, conf, now)).toBe(false);
    expect(shouldCompact({ ...idle, ctxTokens: 260_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 250_000 }, conf, now)).toBe(true);
  });
  test("候选：Claude 后台会话、最近一天动过或是主会话；跑着的流水线和 Codex 不算", () => {
    const now = Date.parse("2026-11-03T10:00:00Z"), t = (o: object) => ({ id: "x", engine: true, mode: "claude-bg", status: "exited", startedAt: "2026-11-03T08:00:00Z", ...o }) as any;
    const ids = compactCandidates([
      t({ id: "recent" }), t({ id: "old", startedAt: "2026-10-01T00:00:00Z" }), t({ id: "main", kind: "role-main", startedAt: "2026-09-01T00:00:00Z" }),
      t({ id: "codex", mode: "codex-bg" }), t({ id: "pipe", pipeline: { status: "running" } }), t({ id: "pipe-done", pipeline: { status: "done" } }),
    ], now).map((x) => x.id);
    expect(ids).toEqual(["recent", "main", "pipe-done"]);
  });
});

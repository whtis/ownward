import { describe, expect, test } from "bun:test";
import { compactCandidates, compactConfig, MAX_COMPACT_PER_SWEEP, shouldCompact } from "./session-compact.ts";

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
    expect(shouldCompact({ ...idle, ctxTokens: 270_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 250_000 }, conf, now)).toBe(true);
    // agy /compact 那一轮又报一次压缩前占用（略大于记下的）：5% 以内当没有新对话；比记下的小 = 压缩后的新读数，照常判
    expect(shouldCompact({ ...idle, ctxTokens: 255_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 250_000 }, conf, now)).toBe(false);
    expect(shouldCompact({ ...idle, ctxTokens: 220_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 450_000 }, conf, now)).toBe(true);
    // agy 仅在宣告支持 compact 斜杠命令时允许自动压缩
    expect(shouldCompact({ ...idle, providerId: "agy" }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "agy", commands: ["clear"] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "agy", commands: ["compact", "clear"] }, {}, conf)).toBe(true);
  });
  test("候选：Claude 与 Antigravity 后台会话、最近一天动过或是主会话；跑着的流水线和 Codex 不算；主会话在前、其余最近的在前", () => {
    const now = Date.parse("2026-11-03T10:00:00Z"), t = (o: object) => ({ id: "x", engine: true, mode: "claude-bg", status: "exited", startedAt: "2026-11-03T08:00:00Z", ...o }) as any;
    const ids = compactCandidates([
      t({ id: "recent" }), t({ id: "agy-recent", mode: "agy-bg", endedAt: "2026-11-03T09:30:00Z" }), t({ id: "old", startedAt: "2026-10-01T00:00:00Z" }), t({ id: "main", kind: "role-main", startedAt: "2026-09-01T00:00:00Z" }),
      t({ id: "codex", mode: "codex-bg" }), t({ id: "pipe", pipeline: { status: "running" } }), t({ id: "pipe-done", pipeline: { status: "done" } }),
    ], now).map((x) => x.id);
    expect(ids).toEqual(["main", "agy-recent", "recent", "pipe-done"]);
    expect(MAX_COMPACT_PER_SWEEP).toBeLessThanOrEqual(2);
  });
});

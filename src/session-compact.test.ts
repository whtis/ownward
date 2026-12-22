import { describe, expect, test } from "bun:test";
import { compactCandidates, compactConfig, compactThresholdFor, MAX_COMPACT_PER_SWEEP, ORG_MAIN_COMPACT_AT_TOKENS, shouldCompact } from "./session-compact.ts";

const conf = compactConfig({
  autoCompact: true,
  compactAtTokens: 180_000,
  compactWindowPercent: 70,
  compactByProvider: { claude: 0, agy: 0, codex: 220_000, codebuddy: 0 },
});
describe("长会话双上限（窗口比例 + 按引擎绝对上限）自动压缩", () => {
  test("配置：缺省 18 万 / 70%，0 关掉，autoCompact=false 关掉，按引擎覆盖解析", () => {
    expect(compactConfig(undefined)).toEqual({ enabled: true, atTokens: 180_000, windowPercent: 70, byProvider: {} });
    expect(compactConfig({ compactAtTokens: 0 }).atTokens).toBe(0);
    expect(compactConfig({ compactWindowPercent: 0 }).windowPercent).toBe(0);
    expect(compactConfig({ compactWindowPercent: 120 }).windowPercent).toBe(70);
    expect(compactConfig({ autoCompact: false }).enabled).toBe(false);
    expect(compactConfig({ compactByProvider: { codex: 220_000, agy: 160_000, claude: 0 } }).byProvider).toEqual({
      codex: 220_000, agy: 160_000, claude: 0,
    });
  });
  test("双上限公式：小窗口按百分比提前压、大窗口按绝对上限封顶、分引擎覆盖与 org-main 10 万封顶", () => {
    // Claude 200k 小窗口：min(200k*70%=140k, 180k) = 140k
    expect(compactThresholdFor({ providerId: "claude", ctxWindow: 200_000 }, conf)).toBe(140_000);
    // Claude 272k（Magpie）：min(272k*70%=190.4k, 180k) = 180k
    expect(compactThresholdFor({ providerId: "claude-code", ctxWindow: 272_000 }, conf)).toBe(180_000);
    // AGY 1M 窗口：min(1048576*70%, 180k) = 180k
    expect(compactThresholdFor({ providerId: "agy", ctxWindow: 1_048_576 }, conf)).toBe(180_000);
    // Codex 默认 220k 覆盖：272k 窗口取 190.4k；872k 扩展窗口封顶 220k；128k 小模型取 89.6k
    expect(compactThresholdFor({ providerId: "codex", ctxWindow: 272_000 }, conf)).toBe(190_400);
    expect(compactThresholdFor({ providerId: "codex", ctxWindow: 872_000 }, conf)).toBe(220_000);
    expect(compactThresholdFor({ providerId: "codex", ctxWindow: 128_000 }, conf)).toBe(89_600);
    expect(compactThresholdFor({ providerId: "codex" }, conf)).toBe(220_000);
    // 窗口比例设 0 时忽略百分比，只看绝对上限
    expect(compactThresholdFor({ providerId: "claude", ctxWindow: 200_000 }, compactConfig({ compactAtTokens: 180_000, compactWindowPercent: 0 }))).toBe(180_000);
    // 全局 atTokens=0 关闭未覆盖引擎；autoCompact=false 强制关闭含覆盖在内的全部引擎
    expect(compactThresholdFor({ providerId: "claude", ctxWindow: 200_000 }, compactConfig({ compactAtTokens: 0, compactByProvider: { codex: 220_000 } }))).toBe(0);
    expect(compactThresholdFor({ providerId: "codex", ctxWindow: 500_000 }, compactConfig({ compactAtTokens: 0, compactByProvider: { codex: 220_000 } }))).toBe(220_000);
    expect(compactThresholdFor({ providerId: "codex", ctxWindow: 500_000 }, compactConfig({ autoCompact: false, compactByProvider: { codex: 220_000 } }))).toBe(0);
    // org-main 主会话统一收紧到最多 10 万（仍尊重更小配置与禁用）
    expect(compactThresholdFor({ kind: "org-main", providerId: "agy", ctxWindow: 1_048_576 }, conf)).toBe(ORG_MAIN_COMPACT_AT_TOKENS);
    expect(compactThresholdFor({ kind: "org-main", providerId: "codex", ctxWindow: 872_000 }, conf)).toBe(ORG_MAIN_COMPACT_AT_TOKENS);
    expect(compactThresholdFor({ kind: "org-main" }, compactConfig({ compactAtTokens: 60_000 }))).toBe(60_000);
    expect(compactThresholdFor({ kind: "org-main" }, compactConfig({ compactAtTokens: 0 }))).toBe(0);
  });
  test("空闲且超过阈值才压；在跑、排队、等审批、不持有输入权、15 分钟内压过、agy/codebuddy 未宣告 compact 都不压", () => {
    const idle = { turn: "idle", queued: [], pending: [], ctxTokens: 200_000, control: "ownward" };
    expect(shouldCompact(idle, {}, conf)).toBe(true);
    expect(shouldCompact({ ...idle, ctxTokens: 150_000 }, {}, conf)).toBe(false);
    // 200k 窗口下 145k >= 140k（70%）立即触发，无需等到 180k
    expect(shouldCompact({ ...idle, providerId: "claude", ctxWindow: 200_000, ctxTokens: 145_000 }, {}, conf)).toBe(true);
    expect(shouldCompact({ ...idle, providerId: "claude", ctxWindow: 200_000, ctxTokens: 135_000 }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, turn: "running" }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, queued: [{}] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, pending: [{}] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, control: "observing" }, {}, conf)).toBe(false);
    const now = Date.parse("2026-11-03T10:00:00Z");
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T09:50:00Z" }, conf, now)).toBe(false);
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T09:40:00Z" }, conf, now)).toBe(true);
    expect(shouldCompact(idle, {}, { enabled: false, atTokens: 180_000, windowPercent: 70, byProvider: {} })).toBe(false);
    // 压完之后数字没变（没有新对话）：过了 15 分钟也不再压；有了新对话、数字变了才再看
    expect(shouldCompact(idle, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 200_000 }, conf, now)).toBe(false);
    expect(shouldCompact({ ...idle, ctxTokens: 220_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 200_000 }, conf, now)).toBe(true);
    // agy /compact 那一轮又报一次压缩前占用（略大于记下的）：5% 以内当没有新对话；比记下的小 = 压缩后的新读数，照常判
    expect(shouldCompact({ ...idle, ctxTokens: 205_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 200_000 }, conf, now)).toBe(false);
    expect(shouldCompact({ ...idle, ctxTokens: 190_000 }, { lastCompactAt: "2026-11-03T08:00:00Z", lastCompactCtx: 450_000 }, conf, now)).toBe(true);
    // agy 与 codebuddy 仅在宣告支持 compact 斜杠命令时允许自动压缩
    expect(shouldCompact({ ...idle, providerId: "agy" }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "agy", commands: ["clear"] }, {}, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "agy", commands: ["compact", "clear"] }, {}, conf)).toBe(true);
    expect(shouldCompact({ ...idle, providerId: "codebuddy" }, { mode: "codebuddy-bg" }, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "codebuddy", commands: ["help"] }, { mode: "codebuddy-bg" }, conf)).toBe(false);
    expect(shouldCompact({ ...idle, providerId: "codebuddy", commands: ["compact"] }, { mode: "codebuddy-bg" }, conf)).toBe(true);
    // org-main 主会话 10 万封顶
    expect(shouldCompact({ ...idle, ctxTokens: 120_000 }, { kind: "org-main" }, conf)).toBe(true);
    expect(shouldCompact({ ...idle, ctxTokens: 90_000 }, { kind: "org-main" }, conf)).toBe(false);
    expect(shouldCompact({ ...idle, ctxTokens: 120_000 }, {}, conf)).toBe(false);
  });
  test("候选：Claude / Antigravity / CodeBuddy 后台会话、最近一天动过或是主会话；Codex 与 pi 不走轮间 /compact；主会话在前、其余最近的在前", () => {
    const now = Date.parse("2026-11-03T10:00:00Z"), t = (o: object) => ({ id: "x", engine: true, mode: "claude-bg", status: "exited", startedAt: "2026-11-03T08:00:00Z", ...o }) as any;
    const ids = compactCandidates([
      t({ id: "recent" }),
      t({ id: "agy-recent", mode: "agy-bg", endedAt: "2026-11-03T09:30:00Z" }),
      t({ id: "cb-recent", mode: "codebuddy-bg", endedAt: "2026-11-03T09:00:00Z" }),
      t({ id: "old", startedAt: "2026-10-01T00:00:00Z" }),
      t({ id: "main", kind: "role-main", startedAt: "2026-09-01T00:00:00Z" }),
      t({ id: "codex", mode: "codex-bg" }),
      t({ id: "pi", mode: "pi-bg" }),
    ], now).map((x) => x.id);
    expect(ids).toEqual(["main", "agy-recent", "cb-recent", "recent"]);
    expect(MAX_COMPACT_PER_SWEEP).toBeLessThanOrEqual(2);
  });
});

import { describe, expect, test } from "bun:test";
import { activeTurnCompactSummary, activeTurnHeadline, activeTurnMeta, compactTokenText, queuedTurnLabel, stepRowVerb } from "./turn-progress.ts";

const NOW = Date.UTC(2026, 11, 8, 12, 36, 0);
const isoAgo = (sec: number) => new Date(NOW - sec * 1000).toISOString();

describe("主助手本轮实时进度纯逻辑", () => {
  test("按阶段输出清晰标题与工具详情，缺失进度字段时退回原默认文案", () => {
    expect(activeTurnHeadline({ commandId: "c1", waiting: false }, false)).toEqual({ title: "本轮正在处理" });
    expect(activeTurnHeadline({ commandId: "c1", waiting: true }, false)).toEqual({ title: "本轮等待你决定" });
    expect(activeTurnHeadline({ commandId: "c1", waiting: false, phase: "thinking" }, true)).toEqual({ title: "正在停止本轮…" });
    expect(activeTurnHeadline({
      commandId: "c1", waiting: false, phase: "tool",
      currentTool: { tool: "Read", detail: "private/roles/domain-toolchain/README.md" },
    }, false)).toEqual({ title: "正在查阅记忆", detail: "private/roles/domain-toolchain/README.md" });
    expect(activeTurnHeadline({
      commandId: "c1", waiting: false, phase: "tool",
      currentTool: { tool: "dispatch_task", detail: "domain-toolchain" },
    }, false)).toEqual({ title: "正在派发任务", detail: "domain-toolchain" });
    expect(activeTurnHeadline({ commandId: "c1", waiting: false, phase: "thinking" }, false)).toEqual({ title: "本轮正在处理" });
    expect(activeTurnHeadline({ commandId: "c1", waiting: false, phase: "responding" }, false)).toEqual({ title: "正在生成回复…" });
    expect(stepRowVerb({ tool: "list_roles" })).toBe("查阅角色");
    expect(stepRowVerb({ tool: "shift_create" })).toBe("定时任务");
  });

  test("静默时间只表示距上次事件的时间，保留出错数和上下文读数", () => {
    const thinking = activeTurnMeta({
      commandId: "c1", waiting: false, phase: "thinking",
      startedAt: isoAgo(195), lastEventAt: isoAgo(72),
      stepCount: 9, errorCount: 2, model: "gemini-4-neon", effort: "xhigh", contextTokens: 172_581,
    }, NOW);
    expect(thinking).toEqual({
      elapsed: "已用 3 分 15 秒",
      steps: "已完成 9 步",
      errors: "2 处出错",
      heartbeat: "已 1 分 12 秒 无新事件",
      heartbeatQuiet: true,
      context: "gemini-4-neon · xhigh · 上下文 173k",
    });

    const fresh = activeTurnMeta({
      commandId: "c1", waiting: false, phase: "tool",
      startedAt: isoAgo(24), lastEventAt: isoAgo(2), stepCount: 3,
    }, NOW);
    expect(fresh.steps).toBe("第 3 步");
    expect(fresh.heartbeat).toBe("刚刚有进展");
    expect(fresh.heartbeatQuiet).toBe(false);

    const quiet = activeTurnMeta({
      commandId: "c1", waiting: false, phase: "tool",
      startedAt: isoAgo(120), lastEventAt: isoAgo(65), stepCount: 4,
    }, NOW);
    expect(quiet.heartbeat).toBe("已 1 分 5 秒 无新事件");
    expect(quiet.heartbeatQuiet).toBe(true);

    expect(compactTokenText(1_250_000)).toBe("1.3M");
    expect(compactTokenText(166_125)).toBe("166k");
  });

  test("真实工具状态优先于上一帧，按并发调用中最早开始的工具计时，审批与停止仍优先", () => {
    const one = {
      commandId: "cmd", waiting: false, phase: "thinking" as const, lastEventAt: isoAgo(100),
      runningTools: [{ tool: "clawd_sessions", startedAt: isoAgo(12) }],
    };
    expect(activeTurnHeadline(one, false)).toEqual({ title: "正在调用 clawd_sessions" });
    expect(activeTurnMeta({ ...one, phase: "tool", stepCount: 7 }, NOW).steps).toBe("");
    expect(activeTurnMeta(one, NOW).heartbeat).toBe("工具已运行 12 秒");
    const many = { ...one, runningTools: [...one.runningTools, { tool: "list_roles", startedAt: isoAgo(17) }, ...one.runningTools] };
    expect(activeTurnHeadline(many, false)).toEqual({ title: "正在并行调用 3 个工具", detail: "clawd_sessions · list_roles" });
    expect(activeTurnMeta(many, NOW).heartbeat).toBe("最长已运行 17 秒");
    expect(activeTurnHeadline(many, true).title).toBe("正在停止本轮…");
    expect(activeTurnHeadline({ ...many, waiting: true }, false).title).toBe("本轮等待你决定");
    expect(activeTurnMeta({ ...many, waiting: true }, NOW).heartbeat).toBe("");
    expect(activeTurnMeta({ ...one, runningTools: [], lastEventAt: isoAgo(18) }, NOW).heartbeat).toBe("已 18 秒 无新事件");
  });

  test("排队时长按每句用户消息独立计时，时间未对齐时只显示排队状态", () => {
    expect(queuedTurnLabel(isoAgo(126), NOW)).toBe("已排队 2 分 6 秒");
    for (const ts of [undefined, "bad-ts", isoAgo(-1), isoAgo(0)]) expect(queuedTurnLabel(ts, NOW)).toBe("消息排队中");
  });

  test("折叠卡片的一行实时摘要拼装紧凑完整", () => {
    const line = activeTurnCompactSummary({
      commandId: "c1", waiting: false, phase: "tool",
      currentTool: { tool: "list_roles" },
      startedAt: isoAgo(18), lastEventAt: isoAgo(3), stepCount: 1,
    }, NOW);
    expect(line).toBe("正在查阅在岗角色 · 第 1 步 · 已用 18 秒 · 刚刚有进展");
  });
});

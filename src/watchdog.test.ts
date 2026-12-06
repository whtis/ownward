import { describe, expect, test } from "bun:test";
import { NUDGE_TEXT, nextMove, stuckTitle, toolInFlight, verdictOf, watchOne, watchdogConfig, type WatchdogIO } from "./watchdog.ts";
import type { WorkTask } from "./dispatch.ts";

const conf = watchdogConfig(undefined), NOW = Date.parse("2026-11-03T10:00:00Z"), ago = (min: number) => NOW - min * 60_000;
describe("看门狗", () => {
  test("缺省：开、8 分钟、命令 30 分钟、单轮长跑 120 分钟（0 关闭）", () => {
    expect(conf).toEqual({ enabled: true, stuckMs: 480_000, toolMs: 1_800_000, maxTurnMs: 7_200_000 });
    expect(watchdogConfig({ maxTurnMinutes: 0 }).maxTurnMs).toBe(0);
    expect(watchdogConfig({ maxTurnMinutes: 45 }).maxTurnMs).toBe(2_700_000);
    expect(watchdogConfig({ maxTurnMinutes: -10 }).maxTurnMs).toBe(7_200_000);
  });
  test("判定：跑着、8 分钟没动作、没在跑命令才算卡；等审批、在跑命令、没跑不算；活跃但单轮超 maxTurnMinutes 判 long-turn", () => {
    const run = (o: object, opts?: { excludeLongTurn?: boolean }, c = conf) =>
      verdictOf({ turn: "running", lastActivityAt: ago(9), pending: [], messages: [{ role: "assistant" }], ...o }, NOW, c, opts);
    expect(run({})).toBe("stuck");
    expect(run({ lastActivityAt: ago(5) })).toBe("ok");
    expect(run({ turn: "idle" })).toBe("ok");
    expect(run({ pending: [{}] })).toBe("ok");
    expect(run({ messages: [{ role: "assistant" }, { role: "tool", name: "Bash" }] })).toBe("ok");
    expect(run({ messages: [{ role: "tool", name: "Bash" }], lastActivityAt: ago(31) })).toBe("long-tool");
    expect(toolInFlight([{ role: "tool", name: "Bash" }, { role: "tool", name: "↳ Bash" }])).toBe(false);
    // 挂着等后台子代理汇报：空闲 9 分钟不算卡，超过命令档（30 分钟）才找人
    expect(run({ awaitingBackground: true })).toBe("ok");
    expect(run({ awaitingBackground: true, lastActivityAt: ago(31) })).toBe("long-tool");
    // 活跃长跑（持续调工具/输出，空闲仅 1 分钟，但本轮已跑超 120 分钟）→ long-turn
    expect(run({ lastActivityAt: ago(1), turnStartedAt: ago(121) })).toBe("long-turn");
    expect(run({ lastActivityAt: ago(2), turnStartedAt: ago(125), messages: [{ role: "tool", name: "Bash" }] })).toBe("long-turn");
    expect(run({ lastActivityAt: ago(1), turnStartedAt: ago(120) })).toBe("ok");
    // 关闭 / 待审批 / 排除主会话 → 不误报 long-turn
    expect(run({ lastActivityAt: ago(1), turnStartedAt: ago(200) }, undefined, watchdogConfig({ maxTurnMinutes: 0 }))).toBe("ok");
    expect(run({ lastActivityAt: ago(1), turnStartedAt: ago(200), pending: [{}] })).toBe("ok");
    expect(run({ lastActivityAt: ago(1), turnStartedAt: ago(200) }, { excludeLongTurn: true })).toBe("ok");
  });
  test("先推一把；一小时内推过还卡就找人，只找一次；隔了一小时再卡重新推；long-turn 直接找人并冷却一小时", () => {
    expect(nextMove("stuck", undefined, NOW)).toBe("nudge");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(10)).toISOString() }, NOW)).toBe("escalate");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(10)).toISOString(), escalatedAt: new Date(ago(1)).toISOString() }, NOW)).toBe("none");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(90)).toISOString() }, NOW)).toBe("nudge");
    expect(nextMove("long-tool", undefined, NOW)).toBe("escalate");
    expect(nextMove("long-turn", undefined, NOW)).toBe("escalate");
    expect(nextMove("long-turn", { escalatedAt: new Date(ago(30)).toISOString() }, NOW)).toBe("none");
    expect(nextMove("long-turn", { escalatedAt: new Date(ago(61)).toISOString() }, NOW)).toBe("escalate");
  });
  function harness(task: Partial<WorkTask>, snap: object) {
    const calls: string[] = [], store: Record<string, any> = { ...task };
    const io: WatchdogIO = { state: async () => ({ turn: "running", lastActivityAt: ago(10), pending: [], messages: [{ role: "assistant" }], ...snap }) as any,
      interrupt: async () => { calls.push("interrupt"); }, send: async (_t, text) => { calls.push(`send:${text.slice(0, 10)}`); },
      escalate: (_t, why) => { calls.push(`escalate:${why}`); }, patch: (_id, p) => Object.assign(store, p),
      now: () => NOW };
    return { io, calls, store };
  }
  test("普通任务：打断并接一句汇报进度", async () => {
    const h = harness({ id: "t1", task: "x" }, {});
    expect(await watchOne(h.store as WorkTask, conf, h.io)).toBe("nudge");
    expect(h.calls).toEqual(["interrupt", `send:${NUDGE_TEXT(10).slice(0, 10)}`]);
    expect(h.store.watchdog.nudgedAt).toBeTruthy();
  });
  test("主会话（org-main / role-main）：只中断这一轮，不接话（接话会多出一轮投影不到主对话的回合）；没在跑的不动", async () => {
    for (const kind of ["org-main", "role-main"] as const) {
      const h = harness({ id: "m1", task: "主会话", kind, status: "exited" } as any, {});
      expect(await watchOne(h.store as WorkTask, conf, h.io)).toBe("nudge");
      expect(h.calls).toEqual(["interrupt"]);
      const idle = harness({ id: "m2", task: "主会话", kind, status: "exited" } as any, { turn: "idle" });
      expect(await watchOne(idle.store as WorkTask, conf, idle.io)).toBe("none");
    }
    // consult_role 在等（工具在跑）：30 分钟内不算卡
    const consult = harness({ id: "m3", task: "主会话", kind: "org-main" } as any, { lastActivityAt: ago(12), messages: [{ role: "tool", name: "mcp__ownward__consult_role" }] });
    expect(await watchOne(consult.store as WorkTask, conf, consult.io)).toBe("none");
  });
  test("卡上的名字：主助手 / 角色主会话 / 普通任务 / 连续运行过久", () => {
    expect(stuckTitle({ kind: "org-main", task: "x" } as any)).toBe("主助手这一轮卡住了");
    expect(stuckTitle({ kind: "role-main", task: "x", roleId: "owner-erp", roleName: "ERP Owner" } as any)).toBe("角色「ERP Owner」的主会话卡住了");
    expect(stuckTitle({ task: "修排序\n细节", title: "" } as any)).toBe("任务卡住了：修排序");
    expect(stuckTitle({ task: "修排序\n细节", title: "" } as any, "long-turn")).toBe("任务连续运行过久：修排序");
  });
  test("推过还卡：找人", async () => {
    const h = harness({ id: "t1", task: "x", watchdog: { nudgedAt: new Date(ago(9)).toISOString() } }, {});
    expect(await watchOne(h.store as WorkTask, conf, h.io)).toBe("escalate");
    expect(h.calls[0]).toContain("推过一把");
  });
  test("活跃长跑（long-turn）：按本轮启动时间触发告警不强杀、冷却期内不刷屏、多轮续跑不误用 startedAt、主会话排除", async () => {
    // 1) 普通后台任务活跃运行 125 分钟 → 仅 escalate，不 interrupt/send，文案含准确运行分钟数
    const h1 = harness(
      { id: "t-long", task: "巡检改版", startedAt: new Date(ago(18 * 60)).toISOString() },
      { lastActivityAt: ago(1), turnStartedAt: ago(125) },
    );
    expect(await watchOne(h1.store as WorkTask, conf, h1.io)).toBe("escalate");
    expect(h1.calls).toEqual(["escalate:本轮已连续运行 125 分钟，疑似陷入长循环"]);
    expect(h1.store.watchdog.escalatedAt).toBe(new Date(NOW).toISOString());

    // 2) 冷却期（1 小时内，仍持续活跃）再次巡检不再打扰；满 1 小时后再次提醒
    h1.calls.length = 0;
    let curNow = NOW + 30 * 60_000;
    const activeIo: WatchdogIO = {
      ...h1.io,
      now: () => curNow,
      state: async () => ({ turn: "running", lastActivityAt: curNow - 60_000, turnStartedAt: ago(125), pending: [], messages: [{ role: "assistant" }] }),
    };
    expect(await watchOne(h1.store as WorkTask, conf, activeIo)).toBe("none");
    expect(h1.calls).toEqual([]);
    curNow = NOW + 61 * 60_000;
    expect(await watchOne(h1.store as WorkTask, conf, activeIo)).toBe("escalate");
    expect(h1.calls).toEqual(["escalate:本轮已连续运行 186 分钟，疑似陷入长循环"]);

    // 3) 多轮续跑老任务：startedAt 是 18 小时前，但本轮刚启动 15 分钟 → 不误报
    const h2 = harness(
      { id: "t-multi", task: "多轮老任务", startedAt: new Date(ago(18 * 60)).toISOString(), launchAcceptedAt: new Date(ago(15)).toISOString() },
      { lastActivityAt: ago(1), turnStartedAt: ago(15) },
    );
    expect(await watchOne(h2.store as WorkTask, conf, h2.io)).toBe("none");

    // 4) 缺失 turnStartedAt 与 launchAcceptedAt 时，绝不退回任务创建时间 startedAt
    const h3 = harness(
      { id: "t-legacy", task: "无本轮起点", startedAt: new Date(ago(18 * 60)).toISOString() },
      { lastActivityAt: ago(1) },
    );
    expect(await watchOne(h3.store as WorkTask, conf, h3.io)).toBe("none");

    // 5) 缺失 turnStartedAt 时可兜底使用 launchAcceptedAt；turnStartedAt 存在时优先于旧 launchAcceptedAt
    const h4 = harness(
      { id: "t-launch", task: "兜底 launchAcceptedAt", startedAt: new Date(ago(18 * 60)).toISOString(), launchAcceptedAt: new Date(ago(130)).toISOString() },
      { lastActivityAt: ago(1) },
    );
    expect(await watchOne(h4.store as WorkTask, conf, h4.io)).toBe("escalate");
    expect(h4.calls).toEqual(["escalate:本轮已连续运行 130 分钟，疑似陷入长循环"]);

    const h5 = harness(
      { id: "t-prefer-snap", task: "优先投影起点", startedAt: new Date(ago(18 * 60)).toISOString(), launchAcceptedAt: new Date(ago(200)).toISOString() },
      { lastActivityAt: ago(1), turnStartedAt: ago(20) },
    );
    expect(await watchOne(h5.store as WorkTask, conf, h5.io)).toBe("none");

    // 6) 常驻主会话（org-main / role-main）不触发 long-turn
    for (const kind of ["org-main", "role-main"] as const) {
      const hm = harness({ id: `m-${kind}`, task: "主会话", kind, status: "exited" } as any, { lastActivityAt: ago(1), turnStartedAt: ago(200) });
      expect(await watchOne(hm.store as WorkTask, conf, hm.io)).toBe("none");
    }
  });
});

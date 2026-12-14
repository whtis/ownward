// 内置选项处理器（choice-handlers.ts）：注入假的 interrupt 等依赖，不真跑
import { describe, expect, test } from "bun:test";
import type { Action } from "./actions.ts";
import type { ChoiceCtx } from "./action-choice.ts";
import { builtinChoiceHandlers, HUMAN_VIA, type ChoiceDeps } from "./choice-handlers.ts";
import { BREAKER_PAUSED, EVOLVE_READY, TASK_FAIL, TASK_STUCK, WAKE_HEALTH, WAKE_STUCK, optionsOf } from "./choice-options.ts";

type Task = { id: string; kind?: string; status?: string; applied?: boolean };
function rig(tasks: Task[], over: Partial<ChoiceDeps> = {}) {
  const calls: string[] = [], logs: string[] = [], notices: unknown[] = [];
  const deps: ChoiceDeps = {
    task: (id) => tasks.find((t) => t.id === id),
    interrupt: async (id) => { calls.push(`interrupt:${id}`); },
    markSeen: async (id) => { calls.push(`seen:${id}`); return { marked: [id] }; },
    recordNotice: (n) => { notices.push(n); },
    log: (m) => { logs.push(m); },
    clock: () => "11-04 17:02",
    resetBreaker: (via, target) => { calls.push(`breaker:reset:${via}:${JSON.stringify(target)}`); return { ok: true, msg: "已恢复" }; },
    ...over,
  };
  const hs = builtinChoiceHandlers(deps);
  let settled = 0;
  const ctx = (via: ChoiceCtx["via"] = "web"): ChoiceCtx => ({ via, settle: () => { settled++; } });
  const run = (a: Action, option: string, via: ChoiceCtx["via"] = "web") => {
    const h = hs.find((x) => x.match(a));
    if (!h) throw new Error(`no handler for ${a.id}`);
    return h.handle(a, option, ctx(via));
  };
  const owns = (a: Action, option: string) => !!hs.find((x) => x.match(a))?.ownsNotice?.(a, option);
  return { hs, calls, logs, notices, run, owns, settled: () => settled };
}
const act = (id: string, source: string, options: string[]): Action => ({ id, kind: "decide", source, title: "t", reason: "r", state: "open", createdAt: "", updatedAt: "", ref: { task_id: id.slice(id.indexOf(":") + 1) }, options });

describe("选项文案", () => {
  test("每组 2–4 个、≤ 20 字、不重复（与扩展开卡同一条限制）", () => {
    for (const g of [EVOLVE_READY, TASK_STUCK, WAKE_STUCK, BREAKER_PAUSED]) {
      const o = optionsOf(g);
      expect(o.length).toBeGreaterThanOrEqual(2); expect(o.length).toBeLessThanOrEqual(4);
      expect(new Set(o).size).toBe(o.length);
      for (const x of o) expect(x.length).toBeLessThanOrEqual(20);
    }
  });
  test("只认 Kernel 自己的来源：同前缀的扩展卡不认", () => {
    const r = rig([]);
    expect(r.hs.some((h) => h.match(act("evolve:t1", "dispatch", ["a", "b"])))).toBe(false);
    expect(r.hs.some((h) => h.match(act("task-fail:t1", "some-vertical", ["a"])))).toBe(false);
  });
});

describe("evolve 上线门（红线 4）", () => {
  const a = act("evolve:e1", "evolve", optionsOf(EVOLVE_READY)), ev = { id: "e1", kind: "evolve" };
  test("人的入口只有 web / lark / mobile", () => { expect([...HUMAN_VIA].sort()).toEqual(["lark", "mobile", "web"]); });
  test("api / vertical 来源一律拒绝（403）；不上线也不行", async () => {
    const r = rig([ev]);
    for (const via of ["api", "vertical"] as const) {
      expect(await r.run(a, EVOLVE_READY.apply, via)).toMatchObject({ ok: false, status: 403 });
      expect(await r.run(a, EVOLVE_READY.skip, via)).toMatchObject({ ok: false, status: 403 });
    }
    expect(r.calls).toEqual([]);
    expect(r.notices).toEqual([]);
  });
  test("人点上线：V4 显式拒绝且卡不关", async () => {
    const r = rig([ev]);
    expect(await r.run(a, EVOLVE_READY.apply, "web")).toEqual({ ok: false, msg: "没能上线：V4 已移除自演进快照上线，请在源码分支直接提交", status: 409 });
    expect(r.settled()).toBe(0);
  });
  test("已上线过 / 不是演进任务：显式拒绝", async () => {
    const r = rig([{ ...ev, applied: true }, { id: "x1", kind: undefined }]);
    expect(await r.run(a, EVOLVE_READY.apply)).toMatchObject({ ok: false });
    expect(await r.run(act("evolve:x1", "evolve", optionsOf(EVOLVE_READY)), EVOLVE_READY.apply)).toMatchObject({ ok: false, status: 400 });
    expect(r.calls).toEqual([]);
  });
  test("不上线：关卡 + 任务上记一条 notice「决定不上线」（自己记，不再记 choice）", async () => {
    const r = rig([ev]);
    expect(await r.run(a, EVOLVE_READY.skip, "lark")).toMatchObject({ ok: true });
    expect(r.notices).toEqual([{ taskId: "e1", kind: "note", source: "lark", text: "用户在 11-04 17:02 决定这次演进不上线" }]);
    expect(r.owns(a, EVOLVE_READY.skip)).toBe(true);
    expect(r.owns(a, EVOLVE_READY.apply)).toBe(false);
  });
});

describe("任务失败 / 卡住", () => {
  test("失败·知道了：标看过；标不上也算知道了", async () => {
    const r = rig([{ id: "f1" }]);
    expect(await r.run(act("task-fail:f1", "dispatch", optionsOf(TASK_FAIL)), TASK_FAIL.ack)).toMatchObject({ ok: true });
    expect(r.calls).toEqual(["seen:f1"]);
    const bad = rig([{ id: "f1" }], { markSeen: async () => { throw new Error("看板读不到"); } });
    expect(await bad.run(act("task-fail:f1", "dispatch", optionsOf(TASK_FAIL)), TASK_FAIL.ack)).toMatchObject({ ok: true });
    expect(bad.logs.join("\n")).toContain("标看过没成");
  });
  test("卡住·中断本轮：只对还在跑的任务 interrupt；中断出错 502", async () => {
    const a = act("watchdog:w1", "dispatch", optionsOf(TASK_STUCK));
    const r = rig([{ id: "w1", status: "running" }]);
    expect(await r.run(a, TASK_STUCK.interrupt)).toEqual({ ok: true, msg: "已请求中断" });
    expect(r.calls).toEqual(["interrupt:w1"]);
    expect(await rig([{ id: "w1", status: "exited" }]).run(a, TASK_STUCK.interrupt)).toMatchObject({ ok: false, status: 409 });
    // 主会话状态一直是 exited：照样能中断这一轮
    const m = rig([{ id: "w1", status: "exited", kind: "org-main" }]);
    expect(await m.run(a, TASK_STUCK.interrupt)).toEqual({ ok: true, msg: "已请求中断" });
    expect(m.calls).toEqual(["interrupt:w1"]);
    expect(await rig([{ id: "w1", status: "running" }], { interrupt: async () => { throw new Error("会话不在了"); } }).run(a, TASK_STUCK.interrupt)).toMatchObject({ ok: false, status: 502, msg: "没能中断：会话不在了" });
  });
  test("存量巡检健康卡：重启 daemon 显式拒绝；知道了只关卡", async () => {
    const card = act("wake:health:req:1", "dispatch", optionsOf(WAKE_HEALTH));
    const r = rig([]);
    expect(await r.run(card, WAKE_HEALTH.restart)).toEqual({ ok: false, msg: "没能重启：请使用 launchctl kickstart 重启进程", status: 409 });
    const k = rig([]);
    expect(await k.run(card, WAKE_HEALTH.ack)).toMatchObject({ ok: true });
    expect(k.calls).toEqual([]);
  });
  test("卡住·再等等：只关卡并刷新看门狗冷却，不碰会话", async () => {
    const r = rig([{ id: "w1", status: "running" }]);
    expect(await r.run(act("watchdog:w1", "dispatch", optionsOf(TASK_STUCK)), TASK_STUCK.wait)).toMatchObject({ ok: true });
    expect(r.calls).toEqual([]);

    const snoozed: string[] = [];
    const r2 = rig([{ id: "w1", status: "running" }], { snoozeWatchdog: (id) => { snoozed.push(id); } });
    expect(await r2.run(act("watchdog:w1", "dispatch", optionsOf(TASK_STUCK)), TASK_STUCK.wait)).toMatchObject({ ok: true });
    expect(snoozed).toEqual(["w1"]);
    expect(r2.calls).toEqual([]);
  });
});

describe("结论送达兜底（wake:<对象>）", () => {
  const a = act("wake:req:mreq-1", "dispatch", optionsOf(WAKE_STUCK));
  test("重新送一次：V4 显式拒绝回 409、卡留着", async () => {
    const r = rig([]);
    expect(await r.run(a, WAKE_STUCK.resend)).toEqual({ ok: false, msg: "V4 已升级通知链路，无需手动重送", status: 409 });
  });
  test("知道了：只关卡；不认识的选项 400；两个选项都不记 notice（不是给任务 agent 的决定）；扩展开的同前缀卡不认", async () => {
    const r = rig([]);
    expect(await r.run(a, WAKE_STUCK.ack)).toMatchObject({ ok: true });
    expect(await r.run(a, "别的")).toMatchObject({ ok: false, status: 400 });
    expect(r.calls).toEqual([]);
    expect(r.owns(a, WAKE_STUCK.resend) && r.owns(a, WAKE_STUCK.ack)).toBe(true);
    expect(r.hs.some((h) => h.match(act("wake:req:x", "some-vertical", ["a", "b"])))).toBe(false);
  });
});

describe("后台 AI 熔断卡", () => {
  const a = act("heartbeat:breaker:paused", "system", optionsOf(BREAKER_PAUSED));
  test("恢复指定暂停；先放着不动 breaker", async () => {
    const r = rig([]);
    const id = "11111111-bbbb-cccc-dddd-eeeeeeeeeeee";
    const current = act(`${a.id}:${id}`, "system", optionsOf(BREAKER_PAUSED));
    expect(await r.run(current, BREAKER_PAUSED.resume, "lark")).toMatchObject({ ok: true });
    expect(await r.run({ ...a, updatedAt: "legacy-time" }, BREAKER_PAUSED.resume)).toMatchObject({ ok: true });
    expect(r.calls).toEqual([
      `breaker:reset:lark:${JSON.stringify({ incidentId: id })}`,
      `breaker:reset:web:${JSON.stringify({ legacyActionUpdatedAt: "legacy-time" })}`,
    ]);
    r.calls.length = 0;
    expect(await r.run(a, BREAKER_PAUSED.later)).toMatchObject({ ok: true });
    expect(r.calls).toEqual([]);
    expect(await r.run(a, "别的")).toMatchObject({ ok: false, status: 400 });
  });
  test("只认这张固定 id 的卡，别的卡不会被 breaker 处理器接管", () => {
    const r = rig([]);
    const breakerHandlers = r.hs.filter((h) => h.name === "breaker");
    expect(breakerHandlers).toHaveLength(1);
    expect(breakerHandlers[0].match(a)).toBe(true);
    expect(breakerHandlers[0].match(act("heartbeat:breaker:other", "system", optionsOf(BREAKER_PAUSED)))).toBe(false);
  });
});

// 内置选项处理器（choice-handlers.ts）：注入假的 markReleased / retryPipeline / applyEvolve / interrupt，不真跑
import { describe, expect, test } from "bun:test";
import type { Action } from "./actions.ts";
import type { ChoiceCtx } from "./action-choice.ts";
import { builtinChoiceHandlers, HUMAN_VIA, type ChoiceDeps } from "./choice-handlers.ts";
import { BREAKER_PAUSED, EVOLVE_READY, PIPELINE_DONE, PIPELINE_HALT, TASK_FAIL, TASK_STUCK, WAKE_HEALTH, WAKE_STUCK, optionsOf } from "./choice-options.ts";

type Task = { id: string; kind?: string; status?: string; pipeline?: { status?: string } | null; applied?: boolean };
function rig(tasks: Task[], over: Partial<ChoiceDeps> = {}) {
  const calls: string[] = [], logs: string[] = [], notices: unknown[] = [];
  const deps: ChoiceDeps = {
    task: (id) => tasks.find((t) => t.id === id),
    markReleased: (id, by, source) => { calls.push(`released:${id}:${by}:${source}`); return { ok: true, msg: "已标记上线" }; },
    retryPipeline: (id, o) => { calls.push(`retry:${id}:${o.source}`); return { ok: true, msg: "从「实现」重来" }; },
    applyEvolve: async (id) => { calls.push(`apply:${id}`); return "已合并并进入发布事务"; },
    interrupt: async (id) => { calls.push(`interrupt:${id}`); },
    markSeen: async (id) => { calls.push(`seen:${id}`); return { marked: [id] }; },
    resendWake: async (id) => { calls.push(`resend:${id}`); return { ok: true, msg: "送到了" }; },
    restartDaemon: async () => { calls.push("restart"); return "helper 已接手"; },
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
    for (const g of [PIPELINE_DONE, PIPELINE_HALT, EVOLVE_READY, TASK_FAIL, TASK_STUCK, WAKE_STUCK, BREAKER_PAUSED]) {
      const o = optionsOf(g);
      expect(o.length).toBeGreaterThanOrEqual(2); expect(o.length).toBeLessThanOrEqual(4);
      expect(new Set(o).size).toBe(o.length);
      for (const x of o) expect(x.length).toBeLessThanOrEqual(20);
    }
  });
  test("只认 Kernel 自己的来源：同前缀的扩展卡不认", () => {
    const r = rig([]);
    expect(r.hs.some((h) => h.match(act("pipeline:t1", "some-vertical", ["a", "b"])))).toBe(false);
    expect(r.hs.some((h) => h.match(act("evolve:t1", "dispatch", ["a", "b"])))).toBe(false);
  });
});

describe("流水线", () => {
  const a = act("pipeline:t1", "dispatch", optionsOf(PIPELINE_DONE));
  test("标记已上线 = markReleased(user, via)，先按人选的关卡；notice 由 markReleased 记", async () => {
    const r = rig([{ id: "t1", pipeline: { status: "done" } }]);
    expect(await r.run(a, PIPELINE_DONE.release, "lark")).toEqual({ ok: true, msg: "已标记上线" });
    expect(r.calls).toEqual(["released:t1:user:lark"]);
    expect(r.settled()).toBe(1);
    expect(r.owns(a, PIPELINE_DONE.release)).toBe(true);
    expect(r.owns(a, PIPELINE_DONE.later)).toBe(false);
    expect(r.logs.join("\n")).toContain("标记已上线");
  });
  test("markReleased 没成：如实回 409，不关卡", async () => {
    const r = rig([{ id: "t1" }], { markReleased: () => ({ ok: false, msg: "流水线还没走到待上线" }) });
    expect(await r.run(a, PIPELINE_DONE.release)).toEqual({ ok: false, msg: "流水线还没走到待上线", status: 409 });
    expect(r.settled()).toBe(0);
  });
  test("从这一段重来 = retryPipeline(source)；先放着什么都不做", async () => {
    const r = rig([{ id: "t1", pipeline: { status: "stopped" } }]), h = act("pipeline:t1", "dispatch", optionsOf(PIPELINE_HALT));
    expect(await r.run(h, PIPELINE_HALT.retry, "mobile")).toMatchObject({ ok: true });
    expect(await r.run(h, PIPELINE_HALT.later)).toMatchObject({ ok: true });
    expect(r.calls).toEqual(["retry:t1:mobile"]);
  });
  test("任务不在了：404，不动", async () => {
    const r = rig([]);
    expect(await r.run(a, PIPELINE_DONE.release)).toMatchObject({ ok: false, status: 404 });
    expect(r.calls).toEqual([]);
  });
});

describe("evolve 上线门（红线 4）", () => {
  const a = act("evolve:e1", "evolve", optionsOf(EVOLVE_READY)), ev = { id: "e1", kind: "evolve" };
  test("人的入口只有 web / lark / mobile", () => { expect([...HUMAN_VIA].sort()).toEqual(["lark", "mobile", "web"]); });
  test("api / vertical 来源一律拒绝（403），applyEvolve 不被调用；不上线也不行", async () => {
    const r = rig([ev]);
    for (const via of ["api", "vertical"] as const) {
      expect(await r.run(a, EVOLVE_READY.apply, via)).toMatchObject({ ok: false, status: 403 });
      expect(await r.run(a, EVOLVE_READY.skip, via)).toMatchObject({ ok: false, status: 403 });
    }
    expect(r.calls).toEqual([]);
    expect(r.notices).toEqual([]);
  });
  test("人点上线 = applyEvolve（/api/evolve/apply 同一个函数）", async () => {
    const r = rig([ev]);
    expect(await r.run(a, EVOLVE_READY.apply, "web")).toEqual({ ok: true, msg: "已合并并进入发布事务" });
    expect(r.calls).toEqual(["apply:e1"]);
  });
  test("applyEvolve 抛错：如实回，卡不关", async () => {
    const r = rig([ev], { applyEvolve: async () => { throw new Error("verify 状态为 fail，不能上线"); } });
    expect(await r.run(a, EVOLVE_READY.apply)).toEqual({ ok: false, msg: "没能上线：verify 状态为 fail，不能上线", status: 409 });
    expect(r.settled()).toBe(0);
  });
  test("已上线过 / 不是演进任务：不调 applyEvolve", async () => {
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
  test("失败·重试：流水线任务走 retryPipeline；不是流水线的 400", async () => {
    const r = rig([{ id: "f1", pipeline: { status: "stopped" } }, { id: "f2" }]);
    expect(await r.run(act("task-fail:f1", "dispatch", optionsOf(TASK_FAIL)), TASK_FAIL.retry)).toMatchObject({ ok: true });
    expect(await r.run(act("task-fail:f2", "dispatch", optionsOf(TASK_FAIL)), TASK_FAIL.retry)).toMatchObject({ ok: false, status: 400 });
    expect(r.calls).toEqual(["retry:f1:web"]);
  });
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
  test("常规巡检可能卡住了：重启 daemon 走 restart；重启出错 502；知道了只关卡（不当成重送）", async () => {
    const card = act("wake:health:req:1", "dispatch", optionsOf(WAKE_HEALTH));
    const r = rig([]);
    expect(await r.run(card, WAKE_HEALTH.restart)).toMatchObject({ ok: true });
    expect(r.calls).toEqual(["restart"]);
    expect(await rig([], { restartDaemon: async () => { throw new Error("helper 不在"); } }).run(card, WAKE_HEALTH.restart)).toMatchObject({ ok: false, status: 502 });
    const k = rig([]);
    expect(await k.run(card, WAKE_HEALTH.ack)).toMatchObject({ ok: true });
    expect(k.calls).toEqual([]);
  });
  test("卡住·再等等：只关卡，不碰会话", async () => {
    const r = rig([{ id: "w1", status: "running" }]);
    expect(await r.run(act("watchdog:w1", "dispatch", optionsOf(TASK_STUCK)), TASK_STUCK.wait)).toMatchObject({ ok: true });
    expect(r.calls).toEqual([]);
  });
});

describe("结论送达兜底（wake:<对象>）", () => {
  const a = act("wake:req:mreq-1", "dispatch", optionsOf(WAKE_STUCK));
  test("重新送一次 = resendWake；送到了 ok（卡由 chooseActionOption 关），没到原话回 409、卡留着", async () => {
    const r = rig([]);
    expect(await r.run(a, WAKE_STUCK.resend)).toEqual({ ok: true, msg: "送到了" });
    expect(r.calls).toEqual(["resend:wake:req:mreq-1"]);
    const miss = rig([], { resendWake: async () => ({ ok: false, msg: "又送了一次还是没到，卡在：结论没投影到主对话。去任务里看看。" }) });
    expect(await miss.run(a, WAKE_STUCK.resend)).toEqual({ ok: false, msg: "又送了一次还是没到，卡在：结论没投影到主对话。去任务里看看。", status: 409 });
    const boom = rig([], { resendWake: async () => { throw new Error("台账读不出来"); } });
    expect(await boom.run(a, WAKE_STUCK.resend)).toMatchObject({ ok: false, status: 409, msg: "没送成：台账读不出来" });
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

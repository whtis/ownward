import { describe, expect, test } from "bun:test";
import { NUDGE_TEXT, nextMove, stuckTitle, toolInFlight, verdictOf, watchOne, watchdogConfig, type WatchdogIO } from "./watchdog.ts";
import type { WorkTask } from "./dispatch.ts";

const conf = watchdogConfig(undefined), NOW = Date.parse("2026-11-03T10:00:00Z"), ago = (min: number) => NOW - min * 60_000;
describe("看门狗", () => {
  test("缺省：开、8 分钟、命令 30 分钟", () => expect(conf).toEqual({ enabled: true, stuckMs: 480_000, toolMs: 1_800_000 }));
  test("判定：跑着、8 分钟没动作、没在跑命令才算卡；等审批、在跑命令、没跑不算", () => {
    const run = (o: object) => verdictOf({ turn: "running", lastActivityAt: ago(9), pending: [], messages: [{ role: "assistant" }], ...o }, NOW, conf);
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
  });
  test("先推一把；一小时内推过还卡就找人，只找一次；隔了一小时再卡重新推", () => {
    expect(nextMove("stuck", undefined, NOW)).toBe("nudge");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(10)).toISOString() }, NOW)).toBe("escalate");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(10)).toISOString(), escalatedAt: new Date(ago(1)).toISOString() }, NOW)).toBe("none");
    expect(nextMove("stuck", { nudgedAt: new Date(ago(90)).toISOString() }, NOW)).toBe("nudge");
    expect(nextMove("long-tool", undefined, NOW)).toBe("escalate");
  });
  function harness(task: Partial<WorkTask>, snap: object) {
    const calls: string[] = [], store: Record<string, any> = { ...task };
    const io: WatchdogIO = { state: async () => ({ turn: "running", lastActivityAt: ago(10), pending: [], messages: [{ role: "assistant" }], ...snap }) as any,
      interrupt: async () => { calls.push("interrupt"); }, send: async (_t, text) => { calls.push(`send:${text.slice(0, 10)}`); },
      escalate: (_t, why) => { calls.push(`escalate:${why}`); }, patch: (_id, p) => Object.assign(store, p),
      markRetry: () => { const cur = store.pipeline?.runs?.at(-1); if (store.pipeline?.status !== "running" || !cur || cur.endedAt) return false; cur.watchdogRetry = true; return true; }, now: () => NOW };
    return { io, calls, store };
  }
  test("普通任务：打断并接一句汇报进度", async () => {
    const h = harness({ id: "t1", task: "x" }, {});
    expect(await watchOne(h.store as WorkTask, conf, h.io)).toBe("nudge");
    expect(h.calls).toEqual(["interrupt", `send:${NUDGE_TEXT(10).slice(0, 10)}`]);
    expect(h.store.watchdog.nudgedAt).toBeTruthy();
  });
  test("流水线任务：标记这一段由看门狗打断，不另外发话（推进器重跑这一段）", async () => {
    const h = harness({ id: "t1", task: "x", pipeline: { kind: "coding", status: "running", runs: [{ stage: "implement", n: 1, startedAt: "t" }] } as any }, {});
    await watchOne(h.store as WorkTask, conf, h.io);
    expect(h.calls).toEqual(["interrupt"]);
    expect(h.store.pipeline.runs[0].watchdogRetry).toBe(true);
  });
  test("流水线这一段在扫描途中已被推进器收尾：不打断、不记 nudge（不拿旧快照覆盖进度）", async () => {
    const h = harness({ id: "t1", task: "x", pipeline: { kind: "coding", status: "running", runs: [{ stage: "implement", n: 1, startedAt: "t" }] } as any }, {});
    const snapshot = structuredClone(h.store) as WorkTask;
    h.store.pipeline.runs[0].endedAt = "t2";
    expect(await watchOne(snapshot, conf, h.io)).toBe("none");
    expect(h.calls).toEqual([]);
    expect(h.store.watchdog).toBeUndefined();
    expect(h.store.pipeline.runs[0].watchdogRetry).toBeUndefined();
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
  test("卡上的名字：主助手 / 角色主会话 / 普通任务", () => {
    expect(stuckTitle({ kind: "org-main", task: "x" } as any)).toBe("主助手这一轮卡住了");
    expect(stuckTitle({ kind: "role-main", task: "x", roleId: "owner-erp", roleName: "ERP Owner" } as any)).toBe("角色「ERP Owner」的主会话卡住了");
    expect(stuckTitle({ task: "修排序\n细节", title: "" } as any)).toBe("任务卡住了：修排序");
  });
  test("推过还卡：找人", async () => {
    const h = harness({ id: "t1", task: "x", watchdog: { nudgedAt: new Date(ago(9)).toISOString() } }, {});
    expect(await watchOne(h.store as WorkTask, conf, h.io)).toBe("escalate");
    expect(h.calls[0]).toContain("推过一把");
  });
});

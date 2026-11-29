// 选项处理器注册表（action-choice.ts）：处理器做成才关卡、没做成卡留着原因原样回、同一选项重复提交不重复执行、
// 拍板 Decision 作答走同一条路。真的 actions.ts（OWNWARD_DATA_ROOT，verify 给临时根），不加载内置处理器（builtins:false）
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { chooseActionOption, registerChoiceHandler, resetChoiceMemo, type ChoiceResult } from "./action-choice.ts";
import { listActions, openAction, setActionState } from "./actions.ts";
import { noticeService } from "./kernel/approval/notices.ts";
import { ApprovalService, type SignoffActionPort } from "./kernel/approval/service.ts";
import { DATA } from "./util.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); resetChoiceMemo(); });
let n = 0;
const uid = () => `${Date.now().toString(36)}-${++n}`;
const NO = { builtins: false, isVertical: () => false } as const;

/** 开一张 Kernel 卡并注册一个只认它的处理器 */
function card(opts: { result?: () => ChoiceResult | Promise<ChoiceResult>; owns?: boolean; options?: string[] } = {}) {
  const id = `ctest:${uid()}`, taskId = `ctask-${uid()}`, calls: { option: string; via: string }[] = [];
  openAction({ id, kind: "decide", source: "dispatch", title: "要不要上线", reason: "x", ref: { task_id: taskId }, options: opts.options ?? ["做", "不做"] });
  cleanups.push(() => { setActionState(id, "dismissed"); });
  cleanups.push(registerChoiceHandler((a) => a.id === id, async (_a, option, ctx) => { calls.push({ option, via: ctx.via }); return (opts.result ?? (() => ({ ok: true, msg: `做了「${option}」` })))(); }, opts.owns ? { ownsNotice: () => true } : {}));
  const state = () => listActions(true).find((a) => a.id === id);
  return { id, taskId, calls, state };
}

describe("注册表", () => {
  test("处理器做成：记 notice → 处理器 → 关卡（option:<选项>），msg 用处理器的", async () => {
    const c = card();
    const r = await chooseActionOption({ id: c.id, option: "做", source: "lark" }, NO);
    expect(r).toEqual({ status: 200, body: { ok: true, msg: "做了「做」", noticeId: `choice:${c.id}:做` } });
    expect(c.calls).toEqual([{ option: "做", via: "lark" }]);
    expect(c.state()).toMatchObject({ state: "resolved", resolution: "option:做" });
    expect(noticeService(DATA).list({ taskId: c.taskId })).toEqual([expect.objectContaining({ kind: "choice", source: "lark" })]);
  });
  test("处理器没做成：卡不关，状态码用处理器给的（缺省 409），再点会再执行", async () => {
    let fail = true;
    const c = card({ result: () => (fail ? { ok: false, msg: "流水线没有停着" } : { ok: true, msg: "好了" }) });
    expect(await chooseActionOption({ id: c.id, option: "做" }, NO)).toMatchObject({ status: 409, body: { ok: false, msg: "流水线没有停着" } });
    expect(c.state()?.state).toBe("open");
    const c2 = card({ result: () => ({ ok: false, msg: "不让", status: 403 }) });
    expect((await chooseActionOption({ id: c2.id, option: "做" }, NO)).status).toBe(403);
    fail = false;
    expect(await chooseActionOption({ id: c.id, option: "做" }, NO)).toMatchObject({ status: 200 });
    expect(c.calls).toHaveLength(2);
  });
  test("处理器抛错：当成没做成（409），卡留着", async () => {
    const c = card({ result: () => { throw new Error("炸了"); } });
    expect(await chooseActionOption({ id: c.id, option: "做" }, NO)).toMatchObject({ status: 409, body: { ok: false, msg: "没做成：炸了" } });
    expect(c.state()?.state).toBe("open");
  });
  test("ownsNotice：副作用函数自己记 notice，这里不记 choice", async () => {
    const c = card({ owns: true });
    const r = await chooseActionOption({ id: c.id, option: "做" }, NO);
    expect(r.status).toBe(200);
    expect(r.body.noticeId).toBeUndefined();
    expect(noticeService(DATA).list({ taskId: c.taskId })).toEqual([]);
  });
  test("幂等：同一选项第二次直接回第一次的结果；并发双击只执行一次", async () => {
    const c = card();
    const first = await chooseActionOption({ id: c.id, option: "做" }, NO);
    expect(await chooseActionOption({ id: c.id, option: "做" }, NO)).toEqual(first);
    expect(c.calls).toHaveLength(1);
    // 换个选项：卡已经关了，409
    expect((await chooseActionOption({ id: c.id, option: "不做" }, NO)).status).toBe(409);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const d = card({ result: async () => { await gate; return { ok: true, msg: "慢" }; } });
    const p1 = chooseActionOption({ id: d.id, option: "做" }, NO), p2 = chooseActionOption({ id: d.id, option: "做" }, NO);
    release();
    expect(await p1).toEqual(await p2);
    expect(d.calls).toHaveLength(1);
  });
  test("幂等只管同一轮：卡被来源复活（流水线又停下）后同一选项要真做", async () => {
    const c = card();
    await chooseActionOption({ id: c.id, option: "做" }, NO);
    openAction({ id: c.id, kind: "decide", source: "dispatch", title: "要不要上线", reason: "又停了", ref: { task_id: c.taskId }, options: ["做", "不做"] }, { revive: true });
    expect(await chooseActionOption({ id: c.id, option: "做" }, NO)).toMatchObject({ status: 200 });
    expect(c.calls).toHaveLength(2);
  });
  test("没有处理器、也不是扩展的卡：只关卡，msg 写明已记录你的选择", async () => {
    const id = `ctest:${uid()}`;
    cleanups.push(() => { setActionState(id, "dismissed"); });
    openAction({ id, kind: "decide", source: "dispatch", title: "x", reason: "x", ref: { task_id: `t-${uid()}` }, options: ["甲", "乙"] });
    expect(await chooseActionOption({ id, option: "乙" }, NO)).toMatchObject({ status: 200, body: { ok: true, msg: "已记录你的选择「乙」" } });
    expect(listActions(true).find((a) => a.id === id)).toMatchObject({ state: "resolved", resolution: "option:乙" });
  });
  test("openAction 重开同一张卡带了新选项：选项跟着换（停下 → 待上线）", () => {
    const id = `ctest:${uid()}`, base = { id, kind: "decide" as const, source: "dispatch", title: "x", reason: "x", ref: { task_id: "t" } };
    cleanups.push(() => { setActionState(id, "dismissed"); });
    openAction({ ...base, options: ["从这一段重来", "先放着"] });
    openAction({ ...base, options: ["标记已上线", "先放着"] }, { revive: true });
    expect(listActions(true).find((a) => a.id === id)?.options).toEqual(["标记已上线", "先放着"]);
    openAction(base, { revive: true });
    expect(listActions(true).find((a) => a.id === id)?.options).toEqual(["标记已上线", "先放着"]);
  });
});

describe("拍板 Decision 作答走同一条路", () => {
  function svcFor() {
    const root = mkdtempSync(join(tmpdir(), "ownward-choice-signoff-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const port: SignoffActionPort = {
      list: () => listActions(true),
      choose: (id, option, via) => chooseActionOption({ id, option, source: via }, NO),
      shelve: (id) => setActionState(id, "dismissed"),
    };
    return new ApprovalService(root, { actions: port, sessionOfTask: (id) => id, onPending: () => {}, phone: { async send() { return { ok: false }; } } });
  }
  test("处理器做成 → Decision decided(answer)；Action resolved option:<选项>", async () => {
    const c = card(), svc = svcFor();
    await svc.syncAction(c.state()!);
    const d = await svc.decide(`${c.taskId}:action:${c.id}`, { choice: "answer", answer: "做" }, "web");
    expect(d).toMatchObject({ state: "decided", outcome: { choice: "answer", answer: "做", via: "web" } });
    expect(c.calls).toEqual([{ option: "做", via: "web" }]);
    expect(c.state()).toMatchObject({ state: "resolved", resolution: "option:做" });
  });
  test("处理器没做成 → Decision 留 pending，原因与状态码原样回", async () => {
    const c = card({ result: () => ({ ok: false, msg: "演进上线只能由人拍板", status: 403 }) }), svc = svcFor();
    await svc.syncAction(c.state()!);
    const id = `${c.taskId}:action:${c.id}`;
    await expect(svc.decide(id, { choice: "answer", answer: "做" }, "api")).rejects.toMatchObject({ status: 403, code: "SIGNOFF_CHOOSE_FAILED", message: "演进上线只能由人拍板" });
    expect(svc.get(id)!.state).toBe("pending");
    expect(c.state()?.state).toBe("open");
  });
  test("处理器没做成且用缺省 409：卡还开着就不是「别处收掉了」，Decision 仍留 pending", async () => {
    const c = card({ result: () => ({ ok: false, msg: "流水线没有停着，不用继续" }) }), svc = svcFor();
    await svc.syncAction(c.state()!);
    const id = `${c.taskId}:action:${c.id}`;
    await expect(svc.decide(id, { choice: "answer", answer: "做" }, "web")).rejects.toMatchObject({ status: 409, code: "SIGNOFF_CHOOSE_FAILED", message: "流水线没有停着，不用继续" });
    expect(svc.get(id)!.state).toBe("pending");
  });
});

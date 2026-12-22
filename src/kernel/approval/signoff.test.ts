// 拍板类 Decision（kind = signoff）：带选项的决策卡（Action）桥进请求坞。假的 Action 端口 + 临时数据根，不碰 actions.json
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ApprovalService, DecisionError, type SignoffActionPort } from "./service.ts";
import { noticeService } from "./notices.ts";
import { foldDecisions, judge, rememberLimitOf, validateDecide } from "./decision.ts";
import { bridgeable, gateOf, settleFromAction, signoffFromAction, signoffId, actionIdOf, type SignoffAction } from "./signoff.ts";
import { withSignoffs, type WorkItem } from "../../work-items.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function action(over: Partial<SignoffAction> = {}): SignoffAction {
  return { id: "dev:pick:1", kind: "decide", source: "dev", title: "选一个发布方式", reason: "两个方案各有代价", state: "open", createdAt: "2026-11-04T08:00:00.000Z", updatedAt: "2026-11-04T08:00:00.000Z", ref: { task_id: "t1" }, options: ["灰度", "全量"], ...over };
}
function rig(actions: SignoffAction[], opts: { chooseStatus?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ownward-signoff-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const chosen: { actionId: string; option: string; via: string }[] = [], shelved: string[] = [];
  const port: SignoffActionPort = {
    list: () => actions,
    async choose(actionId, option, via) {
      chosen.push({ actionId, option, via });
      const status = opts.chooseStatus ?? 200;
      if (status === 200) { const a = actions.find((x) => x.id === actionId)!; a.state = "resolved"; a.resolution = `option:${option}`; }
      return { status, body: { ok: status === 200, msg: status === 502 ? "扩展 dev 没收下" : "已选" } };
    },
    shelve(actionId) { const a = actions.find((x) => x.id === actionId); if (!a) return false; a.state = "dismissed"; shelved.push(actionId); return true; },
  };
  let t = Date.parse("2026-11-04T09:00:00Z");
  const svc = new ApprovalService(root, { actions: port, sessionOfTask: (id) => `sess-${id}`, now: () => (t += 1000), onPending: () => {}, phone: { async send() { return { ok: false }; } } });
  return { svc, chosen, shelved, actions, root };
}

describe("拍板：范围与形状", () => {
  test("只桥接 kind=decide 且 options 非空且有 ref.task_id 的", () => {
    expect(bridgeable(action())).toBe(true);
    expect(bridgeable(action({ options: [] }))).toBe(false);
    expect(bridgeable(action({ options: undefined }))).toBe(false);
    expect(bridgeable(action({ ref: {} }))).toBe(false);
    expect(bridgeable(action({ kind: "approve" }))).toBe(false);
  });
  test("signoffFromAction：id 稳定可逆、toolName=拍板、brief=title、question=reason、options、gate", () => {
    const d = signoffFromAction(action() as any, "sess-t1", "2026-11-04T08:00:00.000Z");
    expect(d).toMatchObject({ id: "t1:action:dev:pick:1", taskId: "t1", sessionId: "sess-t1", requestId: "action:dev:pick:1", kind: "signoff", origin: "action", actionId: "dev:pick:1", gate: "other",
      subject: { toolName: "拍板", brief: "选一个发布方式", question: "两个方案各有代价", options: [{ label: "灰度" }, { label: "全量" }] }, policy: null, rememberLimit: "none", state: "pending" });
    expect(signoffId("t1", "dev:pick:1")).toBe(d.id);
    expect(actionIdOf({ requestId: d.requestId })).toBe("dev:pick:1");
    expect([gateOf({ id: "evolve:x", source: "evolve" }), gateOf({ id: "routine:a:2026", source: "dispatch" }), gateOf({ id: "memory:candidates", source: "dispatch" }), gateOf({ id: "vet:1", source: "vet" })]).toEqual(["evolve", "routine", "memory", "vet"]);
  });
  test("判定链：signoff 永远问人、没有策略；rememberLimit none；老行 fold 补 origin=runner", () => {
    expect(judge({ kind: "signoff", toolName: "拍板", mode: "all-access", verdict: { decision: "allow", why: "x" } as any, rule: { id: "r", scope: "global" } as any })).toEqual({ auto: null, policy: null });
    expect(rememberLimitOf({ kind: "signoff", subject: { toolName: "Bash", command: "ls", brief: "" }, policy: null })).toBe("none");
    const old = { id: "a:r", taskId: "a", sessionId: "s", requestId: "r", runId: "x", kind: "bash", subject: { toolName: "Bash", command: "ls", brief: "" }, policy: null, state: "pending", requestedAt: "2026-11-04T00:00:00Z" };
    expect(foldDecisions([JSON.stringify(old)]).decisions.get("a:r")!.origin).toBe("runner");
  });
  test("validateDecide：只接受 answer（必须是选项之一）或 deny；allow / remember 400", () => {
    const d = signoffFromAction(action() as any, "s", "2026-11-04T08:00:00.000Z");
    expect(validateDecide(d, { choice: "answer", answer: "灰度" })).toMatchObject({ choice: "answer", answer: "灰度", remember: null });
    expect(validateDecide(d, { choice: "deny" })).toMatchObject({ choice: "deny" });
    const code = (raw: any) => { try { validateDecide(d, raw); return "ok"; } catch (e) { return `${(e as DecisionError).status} ${(e as DecisionError).code}`; } };
    expect(code({ choice: "allow" })).toBe("400 DECISION_CHOICE_INVALID");
    expect(code({ choice: "answer", answer: "随便" })).toBe("400 DECISION_ANSWER_INVALID");
    expect(code({ choice: "answer", answer: "灰度", remember: "session" })).toBe("400 DECISION_REMEMBER_INVALID");
    expect(code({ choice: "deny", remember: "global" })).toBe("400 DECISION_REMEMBER_INVALID");
  });
  test("settleFromAction：option → answered-outside；dismissed → deny；来源收尾 → expired；snoozed 不动", () => {
    const d = signoffFromAction(action() as any, "s", "2026-11-04T08:00:00.000Z"), at = "2026-11-04T10:00:00.000Z";
    expect(settleFromAction(d, { state: "resolved", resolution: "option:全量" }, at)).toMatchObject({ state: "decided", outcome: { by: "human", choice: "answer", answer: "全量", note: "answered-outside" } });
    expect(settleFromAction(d, { state: "dismissed" }, at)).toMatchObject({ state: "decided", outcome: { choice: "deny", note: "answered-outside" } });
    expect(settleFromAction(d, { state: "resolved", resolution: "expired" }, at)).toMatchObject({ state: "expired", outcome: { note: "action-expired" } });
    expect(settleFromAction(d, { state: "snoozed" }, at)).toBeNull();
    expect(settleFromAction(d, null, at)).toMatchObject({ state: "expired", outcome: { note: "action-gone" } });
  });
});

describe("拍板：桥接、作答、两边不打架", () => {
  test("syncAction 建 pending（会话按 task→session 解析）；内容变了更新；不可桥接的不建", async () => {
    const r = rig([action(), action({ id: "memory:candidates", ref: {} })]);
    for (const a of r.actions) await r.svc.syncAction(a);
    const list = r.svc.list({ state: "pending" });
    expect(list.map((d) => d.id)).toEqual(["t1:action:dev:pick:1"]);
    expect(list[0]).toMatchObject({ sessionId: "sess-t1", kind: "signoff" });
    r.actions[0]!.title = "选一个发布方式（改）";
    await r.svc.syncAction(r.actions[0]!);
    expect(r.svc.get("t1:action:dev:pick:1")!.subject.brief).toBe("选一个发布方式（改）");
  });
  test("坞里 answer：走 choose（同 /api/actions/choose），Decision decided(by human, via)；Action 收掉后监听回调不改写结果", async () => {
    const r = rig([action()]);
    await r.svc.syncAction(r.actions[0]!);
    const d = await r.svc.decide("t1:action:dev:pick:1", { choice: "answer", answer: "灰度" }, "web");
    expect(r.chosen).toEqual([{ actionId: "dev:pick:1", option: "灰度", via: "web" }]);
    expect(d).toMatchObject({ state: "decided", outcome: { by: "human", choice: "answer", answer: "灰度", via: "web" } });
    expect(d.outcome!.note).toBeUndefined();
    await r.svc.syncAction(r.actions[0]!);   // 监听器迟到：已收敛的不再动
    expect(r.svc.get(d.id)!.outcome!.note).toBeUndefined();
    await expect(r.svc.decide(d.id, { choice: "answer", answer: "全量" })).rejects.toMatchObject({ status: 409, code: "DECISION_ALREADY_SETTLED" });
  });
  test("deny = 搁置：Action 置 dismissed，Decision decided(deny)；可选理由记进 outcome 与 notice", async () => {
    const r = rig([action()]);
    await r.svc.syncAction(r.actions[0]!);
    const d = await r.svc.decide("t1:action:dev:pick:1", { choice: "deny" }, "web");
    expect(r.shelved).toEqual(["dev:pick:1"]);
    expect(d).toMatchObject({ state: "decided", outcome: { choice: "deny", by: "human" } });
    expect(d.outcome?.answer).toBeUndefined();

    const r2 = rig([action({ id: "deliver:t1", source: "delivery", title: "可交付放行：修复故障" })]);
    await r2.svc.syncAction(r2.actions[0]!);
    const d2 = await r2.svc.decide("t1:action:deliver:t1", { choice: "deny", answer: "  先等 CI 变绿  " }, "mobile");
    expect(r2.shelved).toEqual(["deliver:t1"]);
    expect(d2).toMatchObject({ state: "decided", outcome: { choice: "deny", by: "human", via: "mobile", answer: "先等 CI 变绿" } });
    const notices = noticeService(r2.root).list({ taskId: "t1" });
    expect(notices.some((n) => n.kind === "deny-reason" && n.text.includes("先等 CI 变绿"))).toBe(true);
  });
  test("扩展没收下（502）：Decision 留 pending，错误原样回", async () => {
    const r = rig([action()], { chooseStatus: 502 });
    await r.svc.syncAction(r.actions[0]!);
    await expect(r.svc.decide("t1:action:dev:pick:1", { choice: "answer", answer: "灰度" })).rejects.toMatchObject({ status: 502, code: "SIGNOFF_CHOOSE_FAILED" });
    expect(r.svc.get("t1:action:dev:pick:1")!.state).toBe("pending");
  });
  test("今日页先选了：Decision 收敛 answered-outside；坞再答 409", async () => {
    const r = rig([action()]);
    await r.svc.syncAction(r.actions[0]!);
    Object.assign(r.actions[0]!, { state: "resolved", resolution: "option:全量" });
    await r.svc.syncAction(r.actions[0]!);
    expect(r.svc.get("t1:action:dev:pick:1")).toMatchObject({ state: "decided", outcome: { answer: "全量", note: "answered-outside" } });
  });
  test("坞里答时卡已在别处收掉（监听器还没到）：如实 409 并收敛", async () => {
    const r = rig([action()]);
    await r.svc.syncAction(r.actions[0]!);
    Object.assign(r.actions[0]!, { state: "dismissed" });
    await expect(r.svc.decide("t1:action:dev:pick:1", { choice: "answer", answer: "灰度" })).rejects.toMatchObject({ status: 409 });
    expect(r.chosen).toEqual([]);
    expect(r.svc.get("t1:action:dev:pick:1")).toMatchObject({ state: "decided", outcome: { choice: "deny", note: "answered-outside" } });
  });
  test("sweep 对账：Action 不见了 → expired；被来源复活（updatedAt 晚于收敛）→ 新一轮 pending", async () => {
    const acts = [action()], r = rig(acts);
    await r.svc.sweep();
    expect(r.svc.get("t1:action:dev:pick:1")!.state).toBe("pending");
    await r.svc.decide("t1:action:dev:pick:1", { choice: "deny" });
    Object.assign(acts[0]!, { state: "open", updatedAt: "2026-11-05T00:00:00.000Z" });
    await r.svc.sweep();
    expect(r.svc.get("t1:action:dev:pick:1")).toMatchObject({ state: "pending", requestedAt: "2026-11-05T00:00:00.000Z" });
    acts.length = 0;
    await r.svc.sweep();
    expect(r.svc.get("t1:action:dev:pick:1")).toMatchObject({ state: "expired", outcome: { note: "action-gone" } });
  });

  test("交付放行卡：人不在工作台前立即推飞书卡，在电脑前与非交付拍板仍留给 10 分钟提醒", async () => {
    const sent: { id: string; reminder: boolean }[] = [];
    const makeSvc = (active: boolean) => {
      const root = mkdtempSync(join(tmpdir(), "ownward-signoff-push-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      return new ApprovalService(root, {
        sessionOfTask: (id) => `sess-${id}`,
        onPending: () => {},
        isWorkbenchActive: () => active,
        phone: { async send(d, { reminder }) { sent.push({ id: d.id, reminder }); return { ok: true }; } },
      });
    };

    const deliverAct = action({ id: "deliver:t1", source: "delivery", title: "可交付放行：测试", options: ["预发布并上线", "暂不发布"] });
    const otherAct = action({ id: "room-plan:rm1", source: "room", title: "方案待确认", options: ["批准"] });

    // 人不在电脑前：交付放行立推，普通拍板仍不立推
    const away = makeSvc(false);
    await away.syncAction(deliverAct);
    await away.syncAction(otherAct);
    await Bun.sleep(10);
    expect(sent).toEqual([{ id: "t1:action:deliver:t1", reminder: false }]);

    // 人正在工作台前：交付放行也不立推，留给 10 分钟提醒
    sent.length = 0;
    const atDesk = makeSvc(true);
    await atDesk.syncAction(deliverAct);
    await Bun.sleep(10);
    expect(sent).toEqual([]);
  });
});

describe("看板钩子 withSignoffs", () => {
  const card = (over: Partial<WorkItem>): WorkItem => ({ id: "t1", kind: "task", title: "x", headline: "x", who: { roleName: "", project: "p" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, links: { sessionId: "t1" }, seen: true, fresh: false, acts: ["seen"], ...over });
  test("有 pending 拍板 → needs-you、reason、pending 计入、decisionIds；别的卡不动", () => {
    const out = withSignoffs([card({}), card({ id: "t2" })], [{ id: "t1:action:a", taskId: "t1", brief: "选发布方式", requestedAt: "2026-11-04T00:00:00Z" }]);
    expect(out[0]).toMatchObject({ column: "needs-you", reason: "等你拍板：选发布方式", pending: 1, decisionIds: ["t1:action:a"], seen: false, acts: ["open", "seen"] });
    expect(out[1]).toEqual(card({ id: "t2" }));
  });
  test("切成线程的任务：只认最后一条线程", () => {
    const out = withSignoffs([card({ id: "t1#1", kind: "thread" }), card({ id: "t1#2", kind: "thread" })], [{ id: "t1:action:a", taskId: "t1", brief: "b", requestedAt: "2026-11-04T00:00:00Z" }]);
    expect(out.map((x) => x.column)).toEqual(["done", "needs-you"]);
  });
});

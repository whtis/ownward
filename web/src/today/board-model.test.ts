import { expect, test } from "bun:test";
import type { DecisionView, WorkItem } from "../types.ts";
import { boardMatches, sessionBoard } from "./board-model.ts";
import { doneToday, needsYou } from "./model.ts";
import { prFollowup } from "../work/pr-tracking.ts";

const now = Date.parse("2026-12-22T10:00:00Z");
const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id, title: id, who: { project: "采购", roleName: "项目 Owner" }, kind: "task", column: "done", lastAt: now, nodes: [],
  links: { sessionId: id }, pending: 0, seen: false, fresh: false, acts: ["open"], reason: "", conclusion: "", ...patch,
});
const decision = (taskId: string, id: string, patch: Partial<DecisionView> = {}): DecisionView => ({
  id, requestId: id, sessionId: taskId, taskId, kind: "question", subject: { toolName: "", brief: id }, state: "pending",
  policy: null, requestedAt: new Date(now - 90_000).toISOString(), ...patch,
});
const collaboration = { rootTaskId: "as:灰度", total: 3, running: 0, needsAttention: 2, reported: 0 };

test("A 待答、B 有报告、C 已读等检查；后到的 C 提问立即优先，未跟踪不会冒充等待", () => {
  const pr = { repo: "org/repo", number: "18", state: "ci" as const, checkedAt: now };
  const old = { ...pr, number: "17", state: "failed" as const, staleAt: now - 1000 };
  expect(prFollowup([old, pr], now)).toEqual(pr);
  const cards = [item("A"), item("B", { conclusion: "已核对" }), item("C", { prTracking: [pr], seen: true }),
    item("D", { column: "running", prTracking: [pr] }), item("E", { seen: true, prTracking: [{ ...pr, state: "untracked" }] })];
  const board = sessionBoard(cards, [decision("A", "q1")]);
  expect(board.waiting).toBe(1);
  expect(board.counts).toMatchObject({ external: 1, waiting: 1, review: 1, running: 1, read: 1 });
  const changed = sessionBoard(cards, [decision("A", "q1"), decision("C", "q2")]);
  expect(changed.counts).toMatchObject({ external: 0, waiting: 2 });
});

test("三项目七件事八个会话，两个角色的请求都能看到，跨日 / 已看过均不代替处理", () => {
  const items = [
    item("as:灰度", { kind: "ask", column: "needs-you", collaboration: { ...collaboration, ownColumn: "done", ownSeen: false } }),
    item("上线", { who: { project: "客户端", roleName: "开发" }, collaboration, column: "needs-you", pending: 1 }),
    item("缺设备", { who: { project: "客户端", roleName: "测试" }, collaboration, column: "needs-you", pending: 2 }),
    item("等退货", { column: "running", lastAt: now - 86_400_000 }),
    item("新报价"), item("对账", { failed: true, aged: "failure" }),
    item("采购进度", { column: "running" }), item("运费进度", { column: "running" }),
    item("翻译待验收", { who: { project: "海外", roleName: "翻译" }, seen: true }),
  ];
  const pending = [
    decision("缺设备", "系统版本"), decision("上线", "批准", { kind: "signoff" }), decision("翻译待验收", "验收", { kind: "signoff" }),
    decision("缺设备", "设备型号", { requestedAt: new Date(now - 86_400_000).toISOString() }),
  ];
  const { groups, counts, waiting } = sessionBoard(items, pending);
  expect(groups).toHaveLength(7);
  expect(counts).toEqual({ active: 8, waiting: 3, review: 1, failed: 1, running: 3, external: 0, pinned: 0, read: 0 });
  expect(waiting).toBe(4);
  expect(groups[0].parent?.id).toBe("as:灰度");
  expect(groups[0].rows.map((r) => r.id)).toEqual(["缺设备", "上线"]);
  expect(groups[0].rows[0].requests.map((d) => d.id)).toEqual(["设备型号", "系统版本"]);
  const inline = needsYou(items, pending, []);
  expect(inline[0]).toMatchObject({ kind: "decision", item: { id: "缺设备" } });
});

test("多派发不重复转述，只压掉纯汇总；话题自己待答、未读标记和缺失子项均有入口", () => {
  const root = item("as:灰度", { kind: "ask", collaboration: { ...collaboration, ownColumn: "done" } });
  const child = item("上线", { collaboration });
  expect(sessionBoard([root, child], []).counts.review).toBe(1);
  expect(sessionBoard([{ ...root, manualUnread: true }, child], []).counts.review).toBe(2);
  expect(sessionBoard([{ ...root, column: "needs-you" }], []).counts.waiting).toBe(1);
  const own = { ...root, column: "needs-you" as const, collaboration: { ...collaboration, ownColumn: "needs-you" as const } };
  expect(sessionBoard([own, { ...child, column: "needs-you" }], []).counts.waiting).toBe(2);
  expect(doneToday([root, child, item("失败", { failed: true })], now, String).map((r) => r.id)).toEqual(["上线"]);
});

test("过期决策不计，缺失任务仍有入口，一会话多轮只给目标轮，一请求只算一次", () => {
  const thread = (index: number) => item("t#" + index, { kind: "thread", links: { sessionId: "t", threadIndex: index } });
  const old = decision("t", "审批"), orphan = decision("任务过窗", "签收");
  const { groups, waiting } = sessionBoard([thread(2), thread(1)], [old, orphan, old, decision("x", "取消", { state: "expired" })]);
  expect(waiting).toBe(2);
  expect(groups.flatMap((g) => g.rows).filter((r) => r.waiting).map((r) => r.id)).toEqual(["t#2", "任务过窗"]);
});

test("置顶在滑出窗口后保留入口，未判列时不虚构结果；已读不掩盖失败节点，定时例行与 PR 留在原处", () => {
  const { counts, groups } = sessionBoard([
    item("已看", { seen: true }), item("已看异常", { seen: true, nodes: [{ state: "failed", label: "办理" }] }),
    item("定时", { automated: true }), item("任务定时受阻", { automated: true, pending: 2 }), item("PR", { kind: "pr" }),
    item("置顶执行中", { column: "running" }), item("room:closed"),
  ], [decision("room:closed", "q")], [
    { kind: "task", ref: "长线", pinnedAt: now - 5 * 86_400_000 }, { kind: "task", ref: "置顶执行中", pinnedAt: now },
  ]);
  expect(counts).toEqual({ active: 4, waiting: 1, review: 0, failed: 1, running: 1, external: 0, pinned: 2, read: 1 });
  const rows = groups.flatMap((g) => g.rows);
  expect(rows.filter((r) => boardMatches(r, "active")).map((r) => r.id)).toEqual(["任务定时受阻", "已看异常", "置顶执行中", "长线"]);
  expect(rows.find((r) => r.id === "长线")?.at).toBe(0);
});

test("助手与协作室待审批归属可见会话，不展示内部执行号；同会话的多条独立请求均保留", () => {
  const items = [
    item("as:plan", { kind: "ask", links: { sessionId: "" }, column: "needs-you" }),
    item("room:review", { links: { sessionId: "dev" }, column: "needs-you", pending: 1 }),
  ];
  const ds = [
    decision("org-hidden", "d1", { workItemId: "as:plan", sessionId: "s1" }),
    decision("org-hidden", "d2", { workItemId: "as:plan", sessionId: "s1" }),
    decision("qa-seat", "qa", { workItemId: "room:review", sessionId: "s-qa" }),
  ];
  const board = sessionBoard(items, ds, [], true);
  expect(board.counts.waiting).toBe(2);
  expect(board.waiting).toBe(3);
  expect(board.groups.map((g) => g.id)).toEqual(["as:plan", "room:review"]);
  expect(board.groups[0].rows[0].requests).toEqual(ds.slice(0, 2));
  const inline = needsYou(items, ds, []);
  expect(inline).toHaveLength(2);
  expect(inline[0]).toMatchObject({ kind: "decision", d: ds[0], item: { id: "as:plan" } });
  expect(inline[1]).toMatchObject({ kind: "decision", d: ds[2], item: { id: "room:review" } });
  expect(sessionBoard([], ds).groups.map((g) => g.id)).toEqual(["as:plan"]);
});

test("共享 Runner 的归属不明请求不挂入当前话题，旧协议仍能按 session 归属", () => {
  const current = item("as:current", { links: { sessionId: "shared" }, column: "running" });
  const pending = decision("runner", "old", { sessionId: "shared", workItemId: null });
  const board = sessionBoard([current], [pending]);
  expect(board.waiting).toBe(1);
  expect(board.groups[0].rows[0].item).toBeUndefined();
  expect(board.groups[1].rows[0]).toMatchObject({ id: current.id, state: "running" });
  expect(needsYou([current], [pending], [])[0]).toMatchObject({ kind: "decision", item: null });
  expect(sessionBoard([current], [{ ...pending, workItemId: undefined }]).groups[0].id).toBe(current.id);
});

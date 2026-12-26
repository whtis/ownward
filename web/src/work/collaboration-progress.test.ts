import { expect, test } from "bun:test";
import type { AssistantMsg, CollaborationView, DecisionView, WorkItem } from "../types.ts";
import { assistantProgress, childRequests, sameRequest } from "./collaboration-progress.ts";

function card(id: string, column: WorkItem["column"], extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id, kind: "task", title: id, who: { roleName: "Owner " + id, project: "" }, pending: 0, column,
    lastAt: 1, seen: false, fresh: false, nodes: [], conclusion: "", links: { sessionId: id }, acts: [], reason: "", ...extra,
  };
}
const report: AssistantMsg = { id: "m", role: "assistant", text: "核验成功", report: { taskId: "B", outcome: "done" }, ts: "" };
const root = "as:t";
const collab = { rootTaskId: root, total: 4, running: 1, needsAttention: 1, reported: 1 };

test("一事多派只汇总同一父会话，按任务去重，区分执行、等待、异常与回报", () => {
  expect(assistantProgress(root, ["A", "A"], [], [])).toBeNull();
  const view = assistantProgress(root, ["A", "B", "B", "X"], [report], [
    card("A", "needs-you"), card("C", "needs-you", { collaboration: { ...collab, ownColumn: "running" } }),
    card("D", "done", { collaboration: collab, nodes: [{ state: "failed", label: "失败" }] }),
    card("X", "needs-you", { collaboration: { ...collab, rootTaskId: "as:else" } }), card("Y", "running"),
  ]);
  expect(view?.nodes.map((n) => [n.taskId, n.state])).toEqual([["A", "waiting"], ["B", "reported"], ["C", "running"], ["D", "failed"]]);
  expect(view?.nodes[1].summary).toBe("核验成功");
  expect(view).toMatchObject({ needsAttention: 2, reported: 1, running: 1 });
});

test("重派、补充后旧回报不当新结论，执行记录缺失不推测成功", () => {
  const view = assistantProgress(root, ["B", "C"], [report, { ...report, report: undefined, dispatch: { taskId: "B", mode: "follow" } }], [card("C", "done")]);
  expect(view?.nodes.map((n) => n.state)).toEqual(["unknown", "ended"]);
  expect(view?.nodes[0].summary).toBe("");
});

const d: DecisionView = {
  id: "B:q7", taskId: "B", requestId: "q7", sessionId: "shared", requestedAt: "2026-12-25T07:01:00Z",
  kind: "question", subject: { toolName: "AskUserQuestion", brief: "确认", question: "原题" }, policy: null, state: "pending",
};

test("只给所选节点的后代作答，排除共享会话、不可证归属、兄弟与已失效请求", () => {
  const view = { nodes: [
    { depth: 0, taskId: "R" }, { depth: 2, taskId: "B", parentTaskId: "A" },
    { depth: 1, taskId: "A", parentTaskId: "R" }, { depth: 1, taskId: "C", parentTaskId: "R" },
  ] } as CollaborationView;
  const pending = [d, d, { ...d, taskId: "C" }, { ...d, taskId: "A" }, { ...d, id: "old", state: "expired" as const },
    { ...d, id: "not-ours", workItemId: "as:else" }, { ...d, id: "missing", workItemId: null }];
  expect([...childRequests(view, "A", pending)]).toEqual([["B", [d]]]);
  expect(childRequests(view, "C", pending).size).toBe(0);
  expect(childRequests(view, "A#2", pending).size).toBe(0);
  expect(childRequests(view, "A", [{ ...d, workItemId: "B#3" }]).size).toBe(0);
  expect(childRequests(view, "else", pending).size).toBe(0);
});

test("核对请求内容和归属，允许通知刷新，不允许换题、换设备后重复答", () => {
  expect(sameRequest(d, { ...d, workItemId: "B" })).toBe(true);
  for (const patch of [{ taskId: "C" }, { sessionId: "new" }, { runId: "next-run" }, { workItemId: null }, { id: "B:q8" }, { requestId: "q8" },
    { state: "decided" as const }, { requestedAt: "later" }, { subject: { ...d.subject, question: "换题" } }, { risky: true }]) {
    expect(sameRequest(d, { ...d, ...patch })).toBe(false);
  }
});

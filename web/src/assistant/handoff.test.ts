import { expect, test } from "bun:test";
import type { AssistantMsg, AssistantState } from "../types.ts";
import { asThreads } from "./model.ts";
import { singleHandoffTarget } from "./handoff.ts";

const user: AssistantMsg = { id: "u1", role: "user", text: "帮我查", ts: "2026-12-22T01:00:00Z" };
const answer: AssistantMsg = { id: "a1", role: "assistant", text: "收到", replyTo: "u1", ts: "2026-12-22T01:00:02Z" };
const dispatched: AssistantMsg = { ...answer, dispatch: { mode: "new", taskId: "task-1" } };
function target(items: AssistantMsg[], id = "u1", state: Partial<AssistantState> = {}) {
  const st = { messages: [user, ...items], ...state };
  return singleHandoffTarget(asThreads(st)[0], st, id);
}

test("只认当次动作和已结束的编排轮，忽略其他话题的忙碌状态", () => {
  expect(target([answer])).toBeUndefined();
  expect(target([dispatched], "other")).toBeUndefined();
  expect(target([dispatched], "u1", { busy: ["u1"] })).toBeUndefined();
  expect(target([dispatched], "u1", { busy: ["other"] })).toBe("task-1");
  expect(target([dispatched], "u1", { control: { queued: [{ messageId: "u1", queueId: "q" }] } })).toBeUndefined();
  expect(target([dispatched, { ...answer, id: "err", error: true }])).toBeUndefined();
  expect(target([dispatched, { ...answer, id: "ask", ask: { instruction: "请选", options: [] } }])).toBeUndefined();
  expect(target([dispatched, { ...answer, id: "issue", askUser: { id: "issue", questions: [] } }])).toBeUndefined();
  expect(target([{ ...dispatched, resolves: "pick" }], "pick")).toBe("task-1");
});

test("同一目标跨轮追加仍是单派，任意一轮另派其他任务都保留父会话", () => {
  const turn: AssistantMsg = { ...user, id: "u2", threadId: "u1" };
  const added: AssistantMsg = { ...answer, id: "a2", replyTo: "u2", dispatch: { taskId: "task-1", mode: "follow" } };
  expect(target([dispatched, turn, added], "u2")).toBe("task-1");
  expect(target([dispatched, turn, added], "u1")).toBeUndefined();
  expect(target([dispatched, turn, { ...added, dispatch: { taskId: "task-2", mode: "new" } }], "u2")).toBeUndefined();
});

test("角色建议等本人确认且执行任务已建立，才具备交接条件", () => {
  const proposal: AssistantMsg = { ...answer, roleProposal: {
    id: "proposal", kind: "domain", name: "财务", description: "账务", scopes: ["private"], dispatch: true, status: "pending",
  } };
  expect(target([proposal], "proposal")).toBeUndefined();
  const done: AssistantMsg = { ...proposal, roleProposal: { ...proposal.roleProposal!, status: "dispatched", taskId: "task-2" } };
  expect(target([done], "proposal")).toBe("task-2");
  expect(target([dispatched, done], "proposal")).toBeUndefined();
});

test("引用与重发引用即使只有一条派发也留在原话题", () => {
  const quoted: AssistantMsg = { ...user, id: "u2", threadId: "u1", quote: { messageId: answer.id, role: "assistant", text: answer.text } };
  const sent: AssistantMsg = { ...dispatched, id: "d2", replyTo: "u2" };
  expect(target([answer, quoted, sent], "u2")).toBeUndefined();
  expect(target([answer, { ...quoted, resendOf: "failed" }, sent], "u2")).toBeUndefined();
  expect(target([answer, { ...quoted, quote: undefined }, sent], "u2")).toBe("task-1");
});

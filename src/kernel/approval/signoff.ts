// 拍板类 Decision（kind = "signoff"）：把「带选项的决策卡」（Action{kind:"decide", options}）桥进请求坞（DESIGN.md §9.1：
// 批准、回答、拍板、放行长一个样）。这里只放纯函数；IO（监听 Action、作答、对账）在 service.ts。
//
// 范围（这一轮）：kind = "decide" 且 options 非空 且 ref.task_id 存在的 Action 才桥接——绑到那件事（taskId = ref.task_id）。
// 没有 task_id 的（记忆候选、周目标……）不进坞，仍是今日页的行动卡。
//
// 依赖方向：kernel/approval/service.ts 订阅 actions.ts 的 onActionChanged（actions.ts 是叶子，不 import 内核）；
// 作答时 service 懒加载 action-choice.ts 的 chooseActionOption（与 /api/actions/choose 同一条路：记 notice → 回调扩展 → 关卡）。
// 本文件对 actions.ts 只有 type import，没有运行时依赖。
import type { Action } from "../../actions.ts";
import { decisionId, withRememberLimit, type Decision, type DecisionOutcome, type SignoffGate } from "./decision.ts";

/** 老移动端把 kind 当字符串、未知 kind 按工具卡画，会直接显示 toolName：给一个谁都看得懂的词 */
export const SIGNOFF_TOOL_NAME = "拍板";

export type SignoffAction = Pick<Action, "id" | "kind" | "source" | "title" | "reason" | "state" | "createdAt" | "updatedAt" | "ref" | "options" | "resolution">;

export function bridgeable(a: Pick<Action, "kind" | "options" | "ref">): a is Pick<Action, "kind" | "options" | "ref"> & { options: string[]; ref: { task_id: string } } {
  return a.kind === "decide" && Array.isArray(a.options) && a.options.length > 0 && typeof a.ref?.task_id === "string" && !!a.ref.task_id;
}

/** requestId 就是 `action:<actionId>`：decisionId = `${taskId}:action:${actionId}`，稳定、可逆（actionIdOf） */
export const signoffRequestId = (actionId: string) => `action:${actionId}`;
export const signoffId = (taskId: string, actionId: string) => decisionId(taskId, signoffRequestId(actionId));
export function actionIdOf(d: Pick<Decision, "requestId" | "actionId">): string | null {
  if (d.actionId) return d.actionId;
  return d.requestId.startsWith("action:") ? d.requestId.slice("action:".length) : null;
}

/** 是哪道门：看 Action 的来源 / id 前缀（四道人工门 + vet），其余（外接扩展开的卡等）算 other */
export function gateOf(a: Pick<Action, "id" | "source">): SignoffGate {
  const id = a.id || "";
  if (a.source === "evolve" || id.startsWith("evolve:")) return "evolve";
  if (id.startsWith("routine:")) return "routine";
  if (id.startsWith("memory:")) return "memory";
  if (a.source === "vet" || id.startsWith("vet:")) return "vet";
  return "other";
}

/** Action → 一条 pending 的拍板 Decision。brief = 标题、question = 为什么问你（reason）、options = 选项 */
export function signoffFromAction(a: SignoffAction & { options: string[]; ref: { task_id: string } }, sessionId: string, requestedAt: string): Decision {
  const taskId = a.ref.task_id;
  return withRememberLimit({
    id: signoffId(taskId, a.id), taskId, sessionId: sessionId || taskId, requestId: signoffRequestId(a.id), runId: "",
    kind: "signoff", origin: "action", actionId: a.id, gate: gateOf(a),
    subject: { toolName: SIGNOFF_TOOL_NAME, brief: a.title, question: a.reason, options: a.options.map((label) => ({ label })) },
    policy: null, state: "pending", requestedAt,
  });
}

/** 内容变了没有（标题 / 理由 / 选项）：变了就重写一行 pending 快照 */
export function signoffSubjectChanged(d: Decision, a: SignoffAction): boolean {
  const opts = (a.options ?? []).join("\u0000"), cur = (d.subject.options ?? []).map((o) => o.label).join("\u0000");
  return d.subject.brief !== a.title || (d.subject.question ?? "") !== a.reason || opts !== cur;
}

/**
 * Action 在坞外被收掉（今日页 /api/actions/choose、setActionState、来源 resolveAction、到期）→ Decision 怎么收敛：
 *  - resolution = option:<X>（有人在今日页 / 扩展里选了）→ decided，answer = X，note = answered-outside
 *  - dismissed / resolution = manual（人手动忽略 / 完成）→ decided，choice = deny，note = answered-outside
 *  - 其余（来源自己收尾：expired / applied / recovered …）→ expired，note = action-<resolution>
 * snoozed 不算收敛：Decision 继续挂在坞里（稍后提醒只是今日页把卡藏两小时）。还 open 的返回 null
 */
export function settleFromAction(d: Decision, a: Pick<Action, "state" | "resolution"> | null, at: string): Decision | null {
  if (d.state !== "pending") return null;
  if (!a) return { ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at, note: "action-gone" } };
  if (a.state === "open" || a.state === "snoozed" || a.state === "processing") return null;
  const r = a.resolution || "";
  let outcome: DecisionOutcome;
  if (r.startsWith("option:")) outcome = { by: "human", choice: "answer", answer: r.slice("option:".length), at, note: "answered-outside" };
  else if (a.state === "dismissed" || r === "manual") outcome = { by: "human", choice: "deny", at, note: "answered-outside" };
  else return { ...d, state: "expired", outcome: { by: "timeout", choice: "deny", at, note: `action-${r || "resolved"}` } };
  return { ...d, state: "decided", outcome };
}

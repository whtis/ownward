// 作答只走 POST /api/decisions/:id（规则 13），成功和 409 都以服务端回包为准。
import { ApiError, mutationId, postJSON } from "../api.ts";
import type { DecisionChoice, DecisionView } from "../types.ts";
import { mutationFor, nextPhase, type CardPhase, type RememberValue, decideBody } from "../work/decision-phase.ts";
import { cardPhases, pendingDecisions, syncAfterSubmit } from "./decision-sync.ts";
export { cardPhases, pendingDecisions, refreshPending, onDecisionEvent, registerDecisionSessionSync } from "./decision-sync.ts";

export const phaseOf = (id: string): CardPhase => cardPhases.value[id] || { k: "idle" };
function setPhase(id: string, p: CardPhase) { cardPhases.value = { ...cardPhases.value, [id]: p }; }

/** 作答。clientMutationId 让重试可辨认；via=web。返回最终阶段（测试用） */
export async function submitDecision(id: string, choice: DecisionChoice, opts: { answer?: string; remember?: RememberValue } = {}, beforeSubmit?: (id: string) => Promise<void>): Promise<CardPhase> {
  const cur = phaseOf(id);
  const body = decideBody(choice, opts), sig = JSON.stringify(body);
  const cmid = mutationFor(cur, sig, mutationId());
  const sub = nextPhase(cur, { t: "submit", choice, retry: { cmid, sig } });
  if (sub === cur) return cur;
  setPhase(id, sub);
  const at = new Date().toISOString();
  let next: CardPhase;
  try {
    // 父会话的额外核对也在同一把提交锁内，避免连击绕过或并发答复。
    if (beforeSubmit) await beforeSubmit(id);
    const r = await postJSON<{ ok?: boolean; msg?: string; errorCode?: string; decision?: DecisionView }>(`/api/decisions/${encodeURIComponent(id)}`, { ...body, via: "web", clientMutationId: cmid });
    next = r?.ok === false
      ? nextPhase(sub, { t: "fail", status: 200, errorCode: r.errorCode, msg: r.msg || "没答上", decision: r.decision, at })
      : nextPhase(sub, { t: "ok", decision: r?.decision, at });
  } catch (e) {
    const err = e as ApiError;
    let env: { msg?: string; errorCode?: string; decision?: DecisionView } = {};
    try { env = JSON.parse(err.body || "{}"); } catch { /* 纯文本错误（invalid host / 503 文本） */ }
    next = nextPhase(sub, { t: "fail", status: err.status || 0, errorCode: env.errorCode, msg: env.msg || err.message || "没答上", decision: env.decision, at });
  }
  setPhase(id, next);
  syncAfterSubmit(id, next);
  return next;
}
/** 错误提示看过了、人想再试：回到 idle */
export function resetPhase(id: string) { const p = phaseOf(id); if (p.k === "error") setPhase(id, { k: "idle", ...(p.retry ? { retry: p.retry } : {}) }); }

/** 某件事（会话 id）的 pending 拍板（kind=signoff）：它们不在会话 DTO 的 pending[] 里（不是 Runner 审批），坞从这里补进来 */
export function signoffsFor(sessionId: string): DecisionView[] {
  return pendingDecisions.value.filter((d) => d.kind === "signoff" && (d.sessionId === sessionId || d.taskId === sessionId));
}
/** 助手旧会话可串行执行多个话题。优先使用请求自身的归属，仅老服务没有该字段时才查本话题的活跃会话。 */
export function assistantDecisionsFor(threadKey: string, activeSessions: readonly string[]): DecisionView[] {
  return pendingDecisions.value.filter((d) => d.state === "pending" && (d.workItemId !== undefined
    ? d.workItemId === `as:${threadKey}`
    : activeSessions.includes(d.sessionId) || activeSessions.includes(d.taskId)));
}
/** 某件事（会话 id）最早那条 pending Decision；按 requestedAt 升序取第一条 = 卡片顺序 */
export function firstPendingFor(sessionId: string, workItemId?: string): DecisionView | null {
  let best: DecisionView | null = null;
  for (const d of pendingDecisions.value) {
    const match = workItemId && d.workItemId !== undefined
      ? d.workItemId === workItemId
      : d.sessionId === sessionId || d.taskId === sessionId || d.taskId === workItemId;
    if (match && d.state === "pending" && (!best || d.requestedAt < best.requestedAt)) best = d;
  }
  return best;
}

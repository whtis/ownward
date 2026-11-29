// 审批 / 提问卡的状态机与作答 body（从 decision-model.ts 拆出，decision-model 原样转导出，调用方不用改）。
// 单独一个文件是为了分块：全局状态 state/decisions.ts（随 main.js）只要这几样；审批文案、档位、按键这些展示逻辑留在 decision-model.ts，
// 跟着用它的「工作」页 / 设置页 chunk 走。
import type { DecisionChoice, DecisionView } from "../types.ts";

/* ---------------- 卡片状态机 ---------------- */
/** idle：等你点；submitting：请求在路上（按钮锁住）；settled：答过了，灰着等会话轮询把它收走；error：没答上，原因摆出来、可以再点 */
/** retry：上一次没答上的那一答（clientMutationId + 内容签名）。同样的内容再点一次复用同一个 id——
 *  回包丢了但服务端其实收到了的那种失败，重试不会被当成第二次作答（评审 M2）；换了答案就是新的一次，换新 id */
export type RetryKey = { cmid: string; sig: string };
export type CardPhase =
  | { k: "idle"; retry?: RetryKey }
  | { k: "submitting"; choice: DecisionChoice; retry?: RetryKey }
  | { k: "settled"; choice: DecisionChoice; by: "you" | "elsewhere"; at: string; via?: string; answer?: string }
  | { k: "error"; msg: string; retry?: RetryKey };
/** 这一答的 clientMutationId：上一次失败的同一答复用它，否则用调用方新生成的 fresh */
export function mutationFor(cur: CardPhase, sig: string, fresh: string): string {
  const r = cur.k === "idle" || cur.k === "error" ? cur.retry : undefined;
  return r && r.sig === sig ? r.cmid : fresh;
}
export type CardEvent =
  | { t: "submit"; choice: DecisionChoice; retry?: RetryKey }
  /** 2xx：服务端确认这一答落到了 Decision 上 */
  | { t: "ok"; decision?: DecisionView | null; at: string }
  /** 失败：status + errorCode + 服务端 msg；409 DECISION_ALREADY_SETTLED 带当时那条 decision */
  | { t: "fail"; status: number; errorCode?: string; msg: string; decision?: DecisionView | null; at: string };

export function nextPhase(cur: CardPhase, ev: CardEvent): CardPhase {
  if (ev.t === "submit") return cur.k === "submitting" || cur.k === "settled" ? cur : { k: "submitting", choice: ev.choice, ...(ev.retry ? { retry: ev.retry } : {}) };
  if (cur.k !== "submitting") return cur;   // 迟到的回包（已经 settled / 人又点了别的）不改状态
  if (ev.t === "ok") {
    const o = ev.decision?.outcome;
    return { k: "settled", choice: o?.choice || cur.choice, by: "you", at: o?.at || ev.at, ...(o?.answer ? { answer: o.answer } : {}) };
  }
  // 已在别处答过（飞书 / 手机 / 策略 / 超时）：不是错误，照那条 decision 显示
  if (ev.status === 409 && ev.errorCode === "DECISION_ALREADY_SETTLED") {
    const o = ev.decision?.outcome;
    return { k: "settled", choice: o?.choice || "deny", by: "elsewhere", at: o?.at || ev.at, ...(o?.via ? { via: o.via } : {}), ...(o?.answer ? { answer: o.answer } : {}) };
  }
  return { k: "error", msg: ev.msg || (ev.status ? `${ev.status}` : "没答上"), ...(cur.retry ? { retry: cur.retry } : {}) };
}

/** 「记住」的四档：只这一次 / 本任务 / 2 小时内 / 总是（下拉的文案与可选范围见 decision-model.ts rememberOptions） */
export type RememberValue = "" | "session" | "window" | "global";

/** POST /api/decisions/:id 的 body。remember 只跟 allow；deny 的理由放 answer（会作为拒绝理由回给 agent） */
export function decideBody(choice: DecisionChoice, opts: { answer?: string; remember?: RememberValue } = {}): { choice: DecisionChoice; answer?: string; remember?: Exclude<RememberValue, ""> | null } {
  const answer = (opts.answer || "").trim();
  if (choice === "allow") return { choice, remember: opts.remember ? opts.remember : null };
  return answer ? { choice, answer } : { choice };
}

// 审批的前端状态：每张卡的作答阶段（按 decisionId，跨重渲染留着）、列表「等你」行要的 pending Decision、SSE decision 的去向。
// 作答只走 POST /api/decisions/:id（规则 13）；成功 / 409 都以服务端回来的 decision 为准，不自己编结果（规则 9）。
import { effect, signal } from "@preact/signals";
import { ApiError, getJSON, mutationId, postJSON } from "../api.ts";
import type { DecisionChoice, DecisionView } from "../types.ts";
import { mutationFor, nextPhase, type CardPhase, type RememberValue, decideBody } from "../work/decision-phase.ts";
import { session } from "./session-signal.ts";
import { refreshWork, workItems } from "./work.ts";

let onSessionSync: (() => void) | null = null;
/** 由 state/session.ts 挂载：决策作答或 SSE decision 到达时，通知正在查看的会话立即刷新（未进入工作页前为空操作） */
export function registerDecisionSessionSync(fn: (() => void) | null) { onSessionSync = fn; }

export const cardPhases = signal<Record<string, CardPhase>>({});
export const phaseOf = (id: string): CardPhase => cardPhases.value[id] || { k: "idle" };
function setPhase(id: string, p: CardPhase) { cardPhases.value = { ...cardPhases.value, [id]: p }; }

/** 作答。clientMutationId 让重试可辨认；via=web。返回最终阶段（测试用） */
export async function submitDecision(id: string, choice: DecisionChoice, opts: { answer?: string; remember?: RememberValue } = {}): Promise<CardPhase> {
  const cur = phaseOf(id);
  const body = decideBody(choice, opts), sig = JSON.stringify(body);
  const cmid = mutationFor(cur, sig, mutationId());
  const sub = nextPhase(cur, { t: "submit", choice, retry: { cmid, sig } });
  if (sub === cur) return cur;
  setPhase(id, sub);
  const at = new Date().toISOString();
  let next: CardPhase;
  try {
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
  // 回包回来前会话轮询 / SSE 已经把卡收走了：下面那个 effect 不会再跑，settled 会一直留着（评审 L8）
  if (next.k === "settled" && phaseStale(id)) dropPhase(id);
  onSessionSync?.();
  void refreshPending();
  return next;
}
/** 错误提示看过了、人想再试：回到 idle */
export function resetPhase(id: string) { const p = phaseOf(id); if (p.k === "error") setPhase(id, { k: "idle", ...(p.retry ? { retry: p.retry } : {}) }); }

/* ---------------- 列表「等你」行：每件事第一条 pending Decision ---------------- */
export const pendingDecisions = signal<DecisionView[]>([]);
let pendInflight: Promise<void> | null = null, pendAgain = false;
export function refreshPending(): Promise<void> {
  if (pendInflight) { pendAgain = true; return pendInflight; }
  pendInflight = getJSON<DecisionView[]>("/api/decisions?state=pending")
    .then((r) => { if (Array.isArray(r)) pendingDecisions.value = r; }, () => { /* 拉不到就退回服务端的 reason（「待批准」），不算错误 */ })
    .finally(() => { pendInflight = null; if (pendAgain) { pendAgain = false; void refreshPending(); } });
  return pendInflight;
}
/** 某件事（会话 id）的 pending 拍板（kind=signoff）：它们不在会话 DTO 的 pending[] 里（不是 Runner 审批），坞从这里补进来 */
export function signoffsFor(sessionId: string): DecisionView[] {
  return pendingDecisions.value.filter((d) => d.kind === "signoff" && (d.sessionId === sessionId || d.taskId === sessionId));
}
/** 某件事（会话 id）的全部 pending Decision（含 Runner 审批 / 提问 / 拍板）：供不挂载会话 DTO 的视图（如主助手 TIS.ME）复用请求坞 */
export function decisionsFor(sessionId: string): DecisionView[] {
  return pendingDecisions.value.filter((d) => d.sessionId === sessionId || d.taskId === sessionId);
}
/** 某件事（会话 id）最早那条 pending Decision；按 requestedAt 升序取第一条 = 卡片顺序 */
export function firstPendingFor(sessionId: string): DecisionView | null {
  let best: DecisionView | null = null;
  for (const d of pendingDecisions.value) if (d.sessionId === sessionId || d.taskId === sessionId) if (!best || d.requestedAt < best.requestedAt) best = d;
  return best;
}

// 看板的 pending 计数变了（SSE work 推来的）就重拉一次 pending Decision——不轮询
let lastSig = "";
if (typeof window !== "undefined") effect(() => {
  const w = workItems.value;
  if (!w) return;
  const sig = w.items.filter((x) => x.pending).map((x) => `${x.id}:${x.pending}`).join(",");
  if (sig === lastSig) return;
  lastSig = sig;
  if (sig || pendingDecisions.value.length) void refreshPending();
});

const livePendingIds = () => new Set([...(session.peek()?.dev?.pending || []).map((p) => p.decisionId), ...pendingDecisions.peek().filter((d) => d.kind === "signoff").map((d) => d.id)].filter(Boolean) as string[]);
/** 这张卡的阶段还有没有用：会话还没载入（不知道）就当有用；载入的是它那个任务（decisionId = 任务号:requestId）而 pending 里没它了、
 *  或者载入的根本是别的任务（卡不在屏幕上），就没用了。卡还在 pending 里时留着，等会话刷新自然收走，不让按钮闪回可点 */
function phaseStale(id: string): boolean {
  const s = session.peek();
  if (!s?.dev) return false;
  // 拍板的 id 是 `${taskId}:action:${actionId}`，按最后一个冒号切不出任务号：只看它还在不在 pending 里
  if (id.includes(":action:")) return !livePendingIds().has(id);
  const task = id.slice(0, Math.max(0, id.lastIndexOf(":")));
  return s.id !== task || !livePendingIds().has(id);
}
/** 清掉一张卡的阶段；提交中的不动（回包还要落） */
function dropPhase(id: string) {
  const cur = cardPhases.peek();
  if (!(id in cur) || cur[id].k === "submitting") return;
  const { [id]: _gone, ...rest } = cur;
  cardPhases.value = rest;
}

// 会话里已经不在 pending 的卡，阶段留着没用：清掉（提交中的留着，回包还要落）
if (typeof window !== "undefined") effect(() => {
  // 拍板不在会话 pending[] 里：还挂在 pendingDecisions 的那些阶段也留着（出错的提示不能 2s 后就被会话轮询冲掉）。
  // peek 不订阅：这个 effect 只该跟着会话变（订阅 pendingDecisions 会在每次 refreshPending 后把今日页刚答完的「已允许」冲掉）
  const ids = new Set([...(session.value?.dev?.pending || []).map((p) => p.decisionId), ...pendingDecisions.peek().filter((d) => d.kind === "signoff").map((d) => d.id)].filter(Boolean) as string[]);
  const cur = cardPhases.peek(), keep: Record<string, CardPhase> = {};
  let changed = false;
  for (const [id, p] of Object.entries(cur)) { if (ids.has(id) || p.k === "submitting") keep[id] = p; else changed = true; }
  if (changed) cardPhases.value = keep;
});

/* ---------------- SSE `decision`：一条 Decision 变了（新的要问人 / 答了 / 过期） ---------------- */
let workTimer: ReturnType<typeof setTimeout> | undefined;
export function onDecisionEvent(data: unknown) {
  const d = data as Partial<DecisionView> | null;
  if (!d || typeof d.id !== "string") return;
  // 这一条已经不是 pending（答了 / 过期）：它的卡阶段没用了（评审 L8；提交中的由回包自己收尾）
  if (d.state && d.state !== "pending" && phaseStale(d.id)) dropPhase(d.id);
  // 当前看着的会话：立刻拉一次，不等 2s 轮询（卡该出现 / 该消失）
  const cur = session.value?.id;
  if (cur && (d.sessionId === cur || d.taskId === cur)) onSessionSync?.();
  void refreshPending();
  // 列表的 pending 计数：看板 SSE 也会推，这里合并成 300ms 一次兜底，免得一串决定连打十次
  clearTimeout(workTimer);
  workTimer = setTimeout(() => void refreshWork(), 300);
}

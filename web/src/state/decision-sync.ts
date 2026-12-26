// 壳常驻审批同步与卡片状态，作答逻辑随页面加载。重连时补拉，避免依赖断线期间未收到的 SSE。
import { effect, signal } from "@preact/signals";
import { getJSON } from "../api.ts";
import type { DecisionView } from "../types.ts";
import type { CardPhase } from "../work/decision-phase.ts";
import { session } from "./session-signal.ts";
import { refreshWork, workItems } from "./work.ts";

let onSessionSync: (() => void) | null = null;
/** 由 state/session.ts 挂载：决策作答或 SSE decision 到达时，通知正在查看的会话立即刷新（未进入工作页前为空操作） */
export function registerDecisionSessionSync(fn: (() => void) | null) { onSessionSync = fn; }

export const cardPhases = signal<Record<string, CardPhase>>({});

/* ---------------- 列表「等你」行：每件事第一条 pending Decision ---------------- */
export const pendingDecisions = signal<DecisionView[]>([]);
let pendInflight: Promise<void> | null = null, pendAgain = false;
let pendingCtrl: AbortController | null = null;
export function refreshPending(): Promise<void> {
  if (pendInflight) { pendAgain = true; return pendInflight; }
  const ctrl = pendingCtrl = new AbortController();
  pendInflight = getJSON<DecisionView[]>("/api/decisions?state=pending", { signal: ctrl.signal })
    .then((r) => { if (!ctrl.signal.aborted && Array.isArray(r)) pendingDecisions.value = r; }, () => { /* 拉不到就退回服务端的 reason（「待批准」），不算错误 */ })
    .finally(() => {
      if (pendingCtrl !== ctrl) return;
      pendingCtrl = null;
      pendInflight = null;
      if (pendAgain) { pendAgain = false; void refreshPending(); }
    });
  return pendInflight;
}
/** 断线时任务的待审数可以不变、单子却换了。断开旧请求，重拉列表与当前会话里的审批坞。 */
export function reconnectDecisions() {
  pendingCtrl?.abort();
  pendInflight = null;
  pendAgain = false;
  void refreshPending();
  if (session.peek()?.id) onSessionSync?.();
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

// 父会话也能展示子任务的审批坞。按确切请求 ID 保留仍挂在任一队列的错误与已提交状态。
const livePendingIds = () => new Set([...(session.value?.dev?.pending || []).map((p) => p.decisionId), ...pendingDecisions.peek().map((d) => d.id)].filter(Boolean) as string[]);
function phaseStale(id: string): boolean {
  return !!session.peek()?.dev && !livePendingIds().has(id);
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
  // peek 不订阅：这个 effect 只该跟着会话变（订阅 pendingDecisions 会在每次 refreshPending 后把今日页刚答完的「已允许」冲掉）
  const ids = livePendingIds();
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

/** 作答回包前会话轮询 / SSE 可能已经把卡收走；别留下失效的 settled 阶段。 */
export function syncAfterSubmit(id: string, phase: CardPhase) {
  if (phase.k === "settled" && phaseStale(id)) dropPhase(id);
  onSessionSync?.();
  void refreshPending();
}

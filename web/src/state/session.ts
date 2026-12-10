// 选中会话的数据：轮询 /api/dev/messages（在跑 / 有审批在判 2s，空闲 10s）。会话本身没有 SSE；审批变化有 SSE decision，到了立刻拉一次（state/decisions.ts）。
// 三条省力的规矩（都是旧 web 撞出来的）：
// ① 响应 JSON 串没变就不动 signal——长会话一次几 MB，每轮重渲染会把页面拖死；
// ② 输入法组字期间不换数据（未上屏的拼音不在 value 里，重渲染会吃掉组字），组字结束再补上；
// ③ 只要最后 tail 条（默认 1000），「显示更早」不够了再多要一页；omitted 用来把下标还原成全量里的绝对位置。
import { signal } from "@preact/signals";
import { getJSON, type ApiError } from "../api.ts";
import type { DevMessages } from "../types.ts";

export const MSG_PAGE = 1000;
export const SEG_PAGE = 60;
const SESSION_CACHE_LIMIT = 12;

export type SessionState = { id: string; dev: DevMessages | null; error: string; loadedAt: number };
export const session = signal<SessionState | null>(null);
/** 主对话铺最后几段（「显示更早」每次加一页）；换会话归位 */
export const segLimit = signal(SEG_PAGE);

type CachedSession = { dev: DevMessages; sig: string; loadedAt: number };
const sessionCache = new Map<string, CachedSession>();
function cacheSession(id: string, entry: CachedSession) {
  sessionCache.delete(id);
  sessionCache.set(id, entry);
  while (sessionCache.size > SESSION_CACHE_LIMIT) sessionCache.delete(sessionCache.keys().next().value!);
}

let curId = "", tail = MSG_PAGE, lastSig = "", timer: ReturnType<typeof setTimeout> | undefined, inflight = false, stash: DevMessages | null = null;
let inFlightCtrl: AbortController | null = null, pollSeq = 0;
let composing = false;

if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("compositionstart", () => { composing = true; }, true);
  document.addEventListener("compositionend", () => {
    composing = false;
    if (stash && curId) { const d = stash; stash = null; session.value = { id: curId, dev: d, error: "", loadedAt: Date.now() }; }
  }, true);
}

export function hasActiveDeliveryReceipt(dev: DevMessages | null | undefined): boolean {
  return (dev?.messages || []).some((m) =>
    m.role === "system" && m.name === "delivery-receipt" && (m.receipt?.status === "running" || m.receipt?.status === "waiting_idle"),
  );
}

function schedule() {
  clearTimeout(timer);
  if (!curId) return;
  const dev = session.value?.dev, running = dev?.turn === "running";
  // 有一条还没判完的审批（decisionId 还是空的）或交付流水线正在执行：每 2s 跟一次，及时刷新终态
  const judging = (dev?.pending || []).some((p) => !p.decisionId);
  const delivering = hasActiveDeliveryReceipt(dev);
  timer = setTimeout(() => void poll(false), running || judging || delivering ? 2_000 : (typeof document !== "undefined" && document.hidden) ? 30_000 : 10_000);
}

async function poll(force: boolean) {
  const id = curId;
  if (!id) return;
  if (inflight) {
    if (!force) return;
    inFlightCtrl?.abort();
    inFlightCtrl = null;
    inflight = false;
  }
  const mine = ++pollSeq;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  inFlightCtrl = ctrl;
  inflight = true;
  try {
    const dev = await getJSON<DevMessages>(`/api/dev/messages?id=${encodeURIComponent(id)}&tail=${tail}`, ctrl ? { signal: ctrl.signal } : {});
    if (mine !== pollSeq || id !== curId) return;
    const sig = JSON.stringify(dev);
    const now = Date.now();
    cacheSession(id, { dev, sig, loadedAt: now });
    if (!force && sig === lastSig && !session.value?.error) return;
    if (sig === lastSig && session.value?.id === id && session.value.dev && !session.value.error) return;
    lastSig = sig;
    if (composing) { stash = dev; return; }
    session.value = { id, dev, error: "", loadedAt: now };
  } catch (e) {
    if (mine !== pollSeq || id !== curId || (e as ApiError)?.kind === "aborted") return;
    // 拉不到但手里已经有这个会话：别把整页换成错误，挂一句「下面是上一次拿到的内容」
    const prev = session.value?.id === id ? session.value.dev : null;
    session.value = { id, dev: prev, error: (e as ApiError).message || "会话详情暂时无法载入", loadedAt: session.value?.loadedAt || 0 };
  } finally {
    if (mine === pollSeq) {
      inflight = false;
      if (inFlightCtrl === ctrl) inFlightCtrl = null;
      if (id === curId) schedule();
    }
  }
}

/** 换会话（"" = 不看任何会话，停轮询）。同一个会话重复调用不重置 */
export function watchSession(id: string) {
  if (id === curId) return;
  curId = id; tail = MSG_PAGE; stash = null; segLimit.value = SEG_PAGE;
  clearTimeout(timer);
  inFlightCtrl?.abort();
  inFlightCtrl = null;
  inflight = false;
  ++pollSeq;
  const cached = id ? sessionCache.get(id) : undefined;
  lastSig = cached?.sig || "";
  session.value = id ? { id, dev: cached?.dev ?? null, error: "", loadedAt: cached?.loadedAt ?? 0 } : null;
  if (id) void poll(true);
}

/** 自己刚做完一个动作（发送 / 撤回 / 中断 / 接管 / 作答），或 SSE decision 说这个会话的审批变了：立刻拉一次，不等下一轮 */
export function refreshSession() { if (curId) void poll(true); }

/** SSE work 到达时，若当前会话有正在进行的交付回执，立刻拉取最新终态 */
export function refreshSessionIfDelivering() {
  if (curId && hasActiveDeliveryReceipt(session.peek()?.dev)) void poll(true);
}

/** 主对话往前翻：先铺手里已有但没铺的段，不够了再向服务端多要一页消息 */
export function showEarlier(totalSegs: number) {
  if (totalSegs > segLimit.value) { segLimit.value += SEG_PAGE; return; }
  if ((session.value?.dev?.omitted || 0) > 0) { tail += MSG_PAGE; void poll(true); }
}

if (typeof addEventListener === "function") {
  addEventListener("visibilitychange", () => { if (typeof document !== "undefined" && !document.hidden && curId) void poll(false); });
}

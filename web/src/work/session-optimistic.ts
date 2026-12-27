// 空闲 / 归档会话发送时的轻量乐观叠加与 SSE work 唤醒：
// ① 回车即在主区显示刚发出的话，服务端确认接单后立刻切到 running 态并保持 2s 快轮询；
// ② 发送失败或服务端改为入队时立刻撤销还原，服务端真实消息到达后自动收敛为服务端真相（绝不制造假成功）；
// ③ SSE work 推送发现当前会话运行态/活动时刻或交付回执变化时立刻唤醒拉取，避免掉进 10s 空闲轮询。
import type { Msg } from "../conversation/fold.ts";
import { hasActiveDeliveryReceipt, refreshSession, session, sessionCtl } from "../state/session.ts";
import type { DevMessages, WorkItemsPayload } from "../types.ts";

type OptimisticSend = { id: string; cmid: string; msg?: Msg; accepted: boolean; baseCount: number; expiresAt: number };
let pending: OptimisticSend | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let boost: { id: string; until: number } | null = null;
let lastWorkSig = "";
let lastWorkId = "";

const totalMsgCount = (dev: DevMessages | null | undefined) => (dev?.omitted || 0) + (dev?.messages?.length || 0);

function armExpiry(id: string, cmid: string, ms: number) {
  clearTimeout(expiryTimer);
  expiryTimer = setTimeout(() => clearOptimisticSend(id, cmid), ms);
}

function applyOptimistic(id: string, base: DevMessages): DevMessages {
  if (!pending || pending.id !== id) return base;
  if (Date.now() > pending.expiresAt) { clearTimeout(expiryTimer); pending = null; return base; }
  const count = totalMsgCount(base);
  if (count > pending.baseCount) {
    const msgs = base.messages || [];
    const added = msgs.slice(Math.max(0, msgs.length - (count - pending.baseCount)));
    if (!pending.accepted || base.turn === "running" || added.some((m) => m.role !== "user")) {
      clearTimeout(expiryTimer);
      pending = null;
      return base;
    }
    return { ...base, turn: "running" };
  }
  return {
    ...base,
    ...(pending.accepted ? { turn: "running" } : {}),
    ...(pending.msg ? { messages: [...(base.messages || []), pending.msg] } : {}),
  };
}

sessionCtl.setOverlay({
  apply: applyOptimistic,
  fast: (id, now) => !!boost && boost.id === id && now < boost.until,
  onSwitch: (id) => {
    if (pending && pending.id !== id) { clearTimeout(expiryTimer); pending = null; }
    if (boost && boost.id !== id) boost = null;
    if (lastWorkId !== id) { lastWorkId = id; lastWorkSig = ""; }
  },
});

export function boostSessionPoll(id?: string, ms = 15_000) {
  const target = id || session.peek()?.id || "";
  if (!target) return;
  boost = { id: target, until: Date.now() + ms };
  sessionCtl.reapply(target);
}

export function beginOptimisticSend(id: string, cmid: string, text: string, quote?: Msg["quote"]): boolean {
  const base = sessionCtl.raw(id);
  if (!id || !base || base.turn === "running") return false;
  pending = {
    id,
    cmid,
    ...(text ? { msg: { role: "user", text, quote, ts: new Date().toISOString() } } : {}),
    accepted: false,
    baseCount: totalMsgCount(base),
    expiresAt: Date.now() + 20_000,
  };
  armExpiry(id, cmid, 20_000);
  sessionCtl.reapply(id);
  return true;
}

export function acceptOptimisticSend(id: string, cmid: string) {
  if (pending && pending.id === id && pending.cmid === cmid) {
    pending = { ...pending, accepted: true, expiresAt: Date.now() + 15_000 };
    armExpiry(id, cmid, 15_000);
    sessionCtl.reapply(id);
  }
  boostSessionPoll(id, 15_000);
}

export function clearOptimisticSend(id: string, cmid: string) {
  if (!pending || pending.id !== id || pending.cmid !== cmid) return;
  clearTimeout(expiryTimer);
  pending = null;
  sessionCtl.reapply(id);
}

/** 看板（SSE work / refreshWork）更新时，同步唤醒当前正在查看的会话，避免卡在 10s 空闲轮询 */
export function syncSessionFromWork(payload: WorkItemsPayload | null | undefined) {
  const curState = session.peek();
  const id = curState?.id;
  if (!id) return;
  const cur = curState.dev;
  if (hasActiveDeliveryReceipt(cur)) { refreshSession(); return; }
  const it = payload?.items?.find((x) => x.id === id || x.links?.sessionId === id);
  if (!it) return;
  if (lastWorkId !== id) { lastWorkId = id; lastWorkSig = ""; }
  const wSig = `${it.column || ""}|${it.lastAt || 0}|${it.pending || 0}|${it.reason || ""}`;
  const prev = lastWorkSig;
  lastWorkSig = wSig;
  if (!cur) return;
  const boardRunning = it.column === "running";
  const localRunning = cur.turn === "running";
  const hasOptimistic = !!pending && pending.id === id && Date.now() <= pending.expiresAt;
  const changed = !!prev && prev !== wSig;
  const mismatch = boardRunning !== localRunning && !(hasOptimistic && !boardRunning);
  if (changed) {
    refreshSession(false);
    return;
  }
  if (mismatch) {
    // 首屏地址先到、看板紧随其后（<1s 内刚拉过 /api/dev/messages）：不重发首屏会话请求，切 2s 快轮询跟进即可
    if (!prev && curState.loadedAt > 0 && Date.now() - curState.loadedAt < 1_000) {
      if (boardRunning) boostSessionPoll(id, 4_000);
      return;
    }
    refreshSession(false);
  }
}

export function resetOptimisticSendForTests() { clearTimeout(expiryTimer); pending = null; boost = null; lastWorkSig = ""; lastWorkId = ""; }

// 对话：Linear 式评论流（DESIGN.md §6），不用气泡。只放输入与输出（splitConversation 的 main）——你的话、每段结论、截图、真错误。
// 22px 方头像（我 = 墨底反色字；角色 = 角色色淡底色字）；名字 12.5/600 + mono 时间；我说的话整块 --accent-soft 底；
// 每轮回复下一行 mono 11「n 步 · 用时 · 过程 ›」点开面板过程页定位到那一轮；失败行 --danger-soft 底 + 重试 / 开为新任务（规则 9：失败不折没）。
// 审批 / 提问卡不在这里（DESIGN.md §9：对话与输入框之间的请求坞，work/Dock.tsx）。头卡（汇报卡 / 进行中卡）由调用方作 head 传进来，和对话同一个滚动。
import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import type { Msg } from "../conversation/fold.ts";
import { formatVerifySummary, isDeliveryReceiptMsg, segmentSummary, splitMainForProc, type Segment } from "../conversation/split.ts";
import type { ConvModel } from "../conversation/view-model.ts";
import { mutationId } from "../api.ts";
import { t } from "../i18n.ts";
import { formatImportError } from "../lazy.tsx";
import { navigate } from "../router.ts";
import { openTurn } from "../state/drawer.ts";
import { SEG_PAGE, segLimit, showEarlier } from "../state/session.ts";
import { durationText, formatTime } from "../time.ts";
import type { AssistantAskUser, DevMessages, WorkItem, WorkItemDetail } from "../types.ts";
import { newTaskFrom, sendToSession } from "./actions.ts";
import { QuoteButton, QuotePreview } from "./ReplyQuote.tsx";
import { Md, MsgImages, Sq, UserText } from "./bits.tsx";
import { nowDoing } from "./card-model.ts";
import { DeliveryReceiptCard, isActiveReceiptStatus } from "./DeliveryReceiptCard.tsx";
import { roleColor } from "./list-model.ts";
import { JumpLatest, replyAnchor, useFollow } from "./follow.tsx";
import { SelectionShare } from "../share/selection-entry.ts";
import type { ScrollMemory } from "./scroll-memory.ts";
import { focusFor } from "../palette/focus.ts";
import { useLocate } from "../palette/locate.ts";
import { useSearchWindow } from "./search-window.ts";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

/** 长会话段落级窗口虚拟化：仅在真实视口（clientHeight > 0）且已展开段数 > VIRT_THRESHOLD 时启用；
 *  首屏默认 SEG_PAGE=60 与 happy-dom 零高度环境保持全量直出，上翻展开数百轮时 DOM 恒定收敛在 ~34 段以内。 */
const VIRT_THRESHOLD = 64;
const VIRT_WIN = 34;
const VIRT_OVERSCAN = 15;
const VIRT_HYSTERESIS = 6;
const VIRT_GAP = 14;      // .nx-main-col flex gap: 14px
const VIRT_SEG_RULE = 15; // .nx-seg + .nx-seg / [data-continued="true"] 的 1px border-top + 14px padding-top
const VIRT_DEFAULT_BASE_H = 220;

type VirtWin = { key: string; active: boolean; start: number; end: number; pinnedBottom: boolean };

const hhmm = (ts?: string) => formatTime(ts, "time");

// ---- 会话内结构化提问卡（按需载入，保持首屏 main.js / WorkPage preload 预算） ----
type SessionAskComp = typeof import("../assistant/AskUserCard.tsx").SessionAskCard;
const sessionAskCard = signal<SessionAskComp | null>(null), sessionAskErr = signal("");
let sessionAskLoading = false;
function loadSessionAskCard() {
  if (sessionAskCard.value || sessionAskLoading || sessionAskErr.value) return;
  sessionAskLoading = true;
  import("../assistant/AskUserCard.tsx")
    .then((mod) => { sessionAskCard.value = mod.SessionAskCard; }, (e) => { sessionAskErr.value = formatImportError(e); })
    .finally(() => { sessionAskLoading = false; });
}
const sessionAskMutationIds = new Map<string, string>();

type Fail = { retry?: () => void; newTask?: () => void };

function SessionAskBody({ card, fallbackText, msgs, askIndex, readOnly, onSubmit }: {
  card: AssistantAskUser;
  fallbackText?: string;
  msgs: Msg[];
  askIndex: number;
  readOnly: boolean;
  onSubmit: (askId: string, text: string) => Promise<boolean>;
}) {
  const C = sessionAskCard.value;
  if (C) return <C key={card.id} card={card} msgs={msgs} askIndex={askIndex} readOnly={readOnly} onSubmit={readOnly ? undefined : (text) => onSubmit(card.id, text)} />;
  if (!sessionAskErr.value) queueMicrotask(loadSessionAskCard);
  return (
    <>
      <div class="nx-msg-text">{fallbackText || ""}</div>
      {sessionAskErr.value && <div class="nx-dim">{t("卡片没载进来，直接在下面打字回答也行：{0}", sessionAskErr.value)}</div>}
    </>
  );
}

function MainMsg({ m, mi, selected, localIdx, msgs, prevRole, agent, color, fail, readOnlyAsk, onAskSubmit }: {
  m: Msg; mi: number; selected?: boolean; localIdx: number; msgs: Msg[]; prevRole?: string; agent: string; color: string; fail: Fail;
  readOnlyAsk: boolean; onAskSubmit: (askId: string, text: string) => Promise<boolean>;
}) {
  if (m.role === "user") return (
    <div class="nx-msg" data-role="user" data-mi={mi} data-search-hit={selected || undefined}>
      <Sq me name={t("我")} color="" />
      <div class="nx-cv-body nx-cv-mine">
        <div class="nx-cv-who"><b>{t("我")}</b><span class="mono">{hhmm(m.ts)}</span><QuoteButton messageId={m.quoteId} role="user" text={m.text} /></div>
        {m.quote && <QuotePreview quote={m.quote} />}
        <UserText text={m.text} />
        <MsgImages urls={m.images} />
      </div>
    </div>
  );
  if (m.role === "tool") {
    if (m.name === "AskUserQuestion" || m.name === "ask_question") {
      const card = m.askUser as AssistantAskUser | undefined;
      const cont = prevRole === "assistant";
      const inner = card?.questions?.length
        ? <SessionAskBody card={card} fallbackText={m.text} msgs={msgs} askIndex={localIdx} readOnly={readOnlyAsk} onSubmit={onAskSubmit} />
        : <div class="nx-msg-text">{m.text}</div>;
      if (cont) return <div class="nx-msg" data-role="ask" data-cont="true" data-mi={mi}><div class="nx-cv-body">{inner}</div></div>;
      return (
        <div class="nx-msg" data-role="ask" data-mi={mi}>
          <Sq name={agent} color={color} />
          <div class="nx-cv-body">
            <div class="nx-cv-who"><b>{agent}</b><span class="mono">{hhmm(m.ts)}</span></div>
            {inner}
          </div>
        </div>
      );
    }
    return <div class="nx-msg" data-role="image"><MsgImages urls={m.images} /></div>;
  }
  if (m.role === "system") {
    if (m.name === "handoff" || m.name === "fork" || m.name === "compact") return <div class="nx-divider" data-kind={m.name}><span>{m.text || t(m.name === "fork" ? "已从原会话分叉" : m.name === "compact" ? "系统自动压缩上下文" : "已切换引擎，旧会话历史保留")}</span></div>;
    if (m.name === "role-report") {
      const r = (m.report || {}) as { outcome?: string; title?: string; truncated?: boolean };
      const label = { done: "做完了", failed: "没办成", interrupted: "被停掉了", unknown: "结果未知", cancelled: "没有下发" }[r.outcome || ""] || "";
      return <div class="nx-role-report" data-share-report="" data-outcome={r.outcome || ""}><div class="nx-rr-head"><b>{t("任务")}</b><span>{r.title || ""}</span>{label && <span class="nx-rr-st">{t(label)}</span>}</div><Md outputFiles text={m.text || ""} />{r.truncated && <div class="nx-dim">{t("太长了，只显示开头，完整内容在任务里")}</div>}</div>;
    }
    if (m.name === "role-dirty" || m.name === "warning") return <div class="nx-alert" data-kind="warning">{m.text}</div>;
    if (m.name === "delivery-receipt") return <DeliveryReceiptCard receipt={m.receipt} fallbackText={m.text} ts={m.ts} />;
    // 真错误：危险色淡底 + 1px 危险边，带重试 / 开为新任务（规则 9）
    return (
      <div class="nx-fail" role="alert">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5 5 15" /></svg>
        <span class="nx-fail-text">{m.text}</span>
        {fail.retry && <button type="button" class="nx-btn sm" data-act="retry" onClick={fail.retry}>{t("重试")}</button>}
        {fail.newTask && <button type="button" class="nx-btn sm ghost nx-fail-new" data-act="new-task" onClick={fail.newTask}>{t("开为新任务")}</button>}
      </div>
    );
  }
  return (
    <div class="nx-msg" data-role="assistant" data-mi={mi} data-search-hit={selected || undefined}>
      <Sq name={agent} color={color} />
      <div class="nx-cv-body">
        <div class="nx-cv-who"><b>{agent}</b><span class="mono">{hhmm(m.ts)}</span><QuoteButton messageId={m.quoteId} role="assistant" text={m.text} /></div>
        <Md outputFiles text={m.text || ""} class="nx-doc" />
        <MsgImages urls={m.images} />
      </div>
    </div>
  );
}

/** 过程入口：一行 mono 11「N 次调用（或工具记录 N 条） · 改 M 个文件 · 用时 · verify · ⚠ 出错 · 过程 ›」（规则 12） */
function ProcEntry({ s, msgs, turnKey, active }: { s: Segment; msgs: Msg[]; turnKey: number; active: boolean }) {
  const sum = segmentSummary(s, msgs);
  const countPart = sum.tools
    ? (sum.hasCallIds ? t("{0} 次调用", sum.toolCalls) : t("工具记录 {0} 条", sum.tools))
    : sum.thinking ? t("思考 {0} 次", sum.thinking) : "";
  const editPart = sum.edits ? (sum.editsProven ? t("改 {0} 个文件", sum.edits) : t("涉及 {0} 个文件", sum.edits)) : "";
  const parts = [countPart, editPart, durationText(sum.durationMs, t)].filter(Boolean);
  const verify = formatVerifySummary(sum.verifications, t);
  return (
    <button type="button" class="nx-proc-entry" data-active={active ? "true" : undefined} onClick={() => openTurn(turnKey)} title={t("这一段的思考、工具调用与系统消息")}>
      <span class="nx-proc-sum">{(parts.length ? parts : [t("过程 {0} 条", sum.processCount)]).join(" · ")}</span>
      {verify && <span class="nx-proc-ver" data-tone={verify.tone}>{verify.text}</span>}
      {sum.errors > 0 && <span class="nx-err">⚠ {t("{0} 出错", sum.errors)}</span>}
      <span class="nx-proc-go">{t("过程")} ›</span>
    </button>
  );
}

/** 正在跑的那段的尾巴：在跑的点（唯一脉冲）+ 调用数/记录数 · 现在在做什么 · 过程 ›；流式输出只露最后一点 */
function LiveEntry({ model, dev, turnKey }: { model: ConvModel; dev: DevMessages; turnKey: number }) {
  const s = model.segs[model.segs.length - 1];
  const waiting = (dev.pending || []).length > 0;
  const lastI = s?.process.length ? s.process[s.process.length - 1] : -1, last = lastI >= 0 ? model.msgs[lastI] : null;
  const now = nowDoing({ plan: dev.plan, lastTool: last?.role === "tool" ? last : null, thinking: last?.role === "thinking", partial: "" });
  const partial = String(dev.partial || "").trim();
  const state = waiting ? "ask" : model.bgWaiting ? "wait" : "run";
  const liveCount = s?.tools ? (s.hasCallIds ? t("第 {0} 次调用", s.toolCalls) : t("工具记录 {0} 条", s.tools)) : "";
  return (
    <button type="button" class="nx-proc-entry nx-live" data-state={state} onClick={() => openTurn(turnKey)} title={t("打开过程")}>
      <span class="nx-live-dot" aria-hidden="true" />
      <span class="nx-proc-sum">{[liveCount, t(waiting ? "已暂停，等你处理" : model.bgWaiting ? "等后台任务汇报" : "进行中"), now].filter(Boolean).join(" · ")}</span>
      {s?.errors ? <span class="nx-err">⚠ {t("{0} 出错", s.errors)}</span> : null}
      <span class="nx-proc-go">{t("过程")} ›</span>
      {partial && <span class="nx-live-partial">{partial.slice(-240)}</span>}
    </button>
  );
}

export function ChatView({ model, dev, agent, item, task, sessionId, activeTurn, error, head, memory }: {
  model: ConvModel; dev: DevMessages; agent: string; item?: WorkItem | null; task?: WorkItemDetail | null; sessionId: string; activeTurn: number | null; error: string; head?: ComponentChildren;
  memory?: ScrollMemory;
}) {
  // W8-F2：从最新消息开始；W18：打开时已经做完的事停在最后一条答复的开头（汇报卡同屏就停汇报卡），在跑 / 等你的照旧贴底。
  // 「做完没」只看打开那一刻：看着它跑完不会突然把人拽上去。已经收口的线程（角色主会话里问完的那一问，!live）一律算做完——会话此刻在跑别的问不算它在跑
  const resetKey = item?.id || sessionId;
  const hasActiveReceipt = model.msgs.some((m) => isDeliveryReceiptMsg(m) && isActiveReceiptStatus(m.receipt?.status));
  const receiptSig = model.msgs
    .filter((m) => isDeliveryReceiptMsg(m))
    .map((m) => `${m.receipt?.id || m.ts}:${m.receipt?.status || ""}:${m.receipt?.phase || ""}:${m.receipt?.endedAt || ""}`)
    .join("|");
  const opened = useRef<{ key: string; done: boolean } | null>(null);
  if (opened.current?.key !== resetKey) opened.current = { key: resetKey, done: !model.live || (!model.running && !model.bgWaiting && !hasActiveReceipt && dev.turn !== "running" && !(dev.pending || []).length) };
  const follow = useFollow(`${model.base}|${model.msgs.length}|${dev.turn}|${(dev.pending || []).length}|${dev.partial?.length || 0}|${receiptSig}`, resetKey, opened.current.done ? replyAnchor : undefined, "start", memory);
  const { ref, onScroll } = follow;
  const segs = model.segs, from = Math.max(0, segs.length - segLimit.value);
  const activeSegs = segs.slice(from), activeCount = activeSegs.length;
  const prependAnchorRef = useRef<{ turn: number; top: number; prevFirst: number } | null>(null);
  const readAnchorRef = useRef<{ key: string; turn: number; top: number } | null>(null);
  const snapToBottomRef = useRef(false);
  const locatedFocusRef = useRef<unknown>(null);
  const heightCacheRef = useRef<{ key: string; map: Map<number, number>; est: number; headTop: number }>({
    key: resetKey,
    map: new Map(),
    est: VIRT_DEFAULT_BASE_H,
    headTop: 80,
  });
  if (heightCacheRef.current.key !== resetKey) {
    heightCacheRef.current = { key: resetKey, map: new Map(), est: VIRT_DEFAULT_BASE_H, headTop: 80 };
  }
  const cache = heightCacheRef.current;
  const initWin = (key: string, count: number): VirtWin => ({
    key,
    active: false,
    start: Math.max(0, count - VIRT_WIN),
    end: count,
    pinnedBottom: true,
  });
  const [virtWin, setVirtWin] = useState<VirtWin>(() => initWin(resetKey, activeCount));
  const winRef = useRef<VirtWin>(virtWin);
  if (winRef.current.key !== resetKey) winRef.current = initWin(resetKey, activeCount);
  const curWin = virtWin.key === resetKey ? virtWin : winRef.current;

  const firstTurnKey = segs.length > from ? segs[from]!.start + model.base : -1;
  const focus = focusFor(sessionId);
  const match = useSearchWindow(focus, model, firstTurnKey);
  const found = match.earlier || match.mi === undefined ? -1 : match.mi - model.base;
  const hitIdx = found >= 0 ? activeSegs.findIndex((s) => s.main.includes(found) || s.process.includes(found)) : -1;
  const pendingSearchLocate = !match.pending && hitIdx >= 0 && focus?.hit.field === "message" && Boolean(focus.query) && locatedFocusRef.current !== focus;

  const segHeightAt = (localIdx: number): number => {
    const s = activeSegs[localIdx];
    const baseH = s ? (cache.map.get(s.start + model.base) ?? cache.est) : cache.est;
    return baseH + (localIdx > 0 ? VIRT_SEG_RULE : 0);
  };

  const computeWindowForScroll = (scrollTop: number, vh: number) => {
    const viewTop = Math.max(0, scrollTop), viewBottom = viewTop + vh;
    let y = cache.headTop, firstVis = -1, lastVis = -1;
    for (let i = 0; i < activeCount; i++) {
      const h = segHeightAt(i);
      if (firstVis < 0 && y + h >= viewTop) firstVis = i;
      if (y <= viewBottom) lastVis = i;
      else if (firstVis >= 0) break;
      y += h + VIRT_GAP;
    }
    if (firstVis < 0) firstVis = Math.max(0, activeCount - 1);
    if (lastVis < firstVis) lastVis = firstVis;
    const visCount = lastVis - firstVis + 1;
    const winLen = Math.min(activeCount, Math.max(VIRT_WIN, visCount + VIRT_OVERSCAN * 2));
    let start = Math.max(0, firstVis - VIRT_OVERSCAN);
    let end = start + winLen;
    if (end > activeCount) {
      end = activeCount;
      start = Math.max(0, end - winLen);
    }
    return { start, end, firstVis, lastVis };
  };

  const viewportH = ref.current?.clientHeight || 0;
  const canVirtualize = activeCount > VIRT_THRESHOLD && (viewportH > 0 || curWin.active);
  let effStart = 0;
  let effEnd = activeCount;
  if (canVirtualize) {
    const snap = prependAnchorRef.current;
    if (snap && firstTurnKey >= 0 && firstTurnKey !== snap.prevFirst) {
      const snapIdx = activeSegs.findIndex((s) => s.start + model.base === snap.turn);
      effStart = 0;
      effEnd = Math.min(activeCount, Math.max(VIRT_WIN, (snapIdx >= 0 ? snapIdx : SEG_PAGE) + 8));
    } else if (pendingSearchLocate) {
      effStart = Math.max(0, Math.min(activeCount - VIRT_WIN, hitIdx - (VIRT_WIN >> 1)));
      effEnd = Math.min(activeCount, effStart + VIRT_WIN);
    } else if (!curWin.active && ref.current && viewportH > 0) {
      const init = computeWindowForScroll(ref.current.scrollTop, viewportH);
      effStart = init.start;
      effEnd = init.end;
    } else if (curWin.pinnedBottom) {
      effEnd = activeCount;
      effStart = Math.max(0, activeCount - VIRT_WIN);
    } else {
      effStart = Math.max(0, Math.min(curWin.start, activeCount - VIRT_WIN));
      effEnd = Math.min(activeCount, Math.max(curWin.end, effStart + VIRT_WIN));
    }
  }
  const renderedRangeRef = useRef<{ start: number; end: number; virtualized: boolean }>({ start: 0, end: activeCount, virtualized: false });
  renderedRangeRef.current = { start: effStart, end: effEnd, virtualized: canVirtualize };

  let topPad = 0;
  if (effStart > 0) {
    topPad = (effStart - 1) * VIRT_GAP;
    for (let i = 0; i < effStart; i++) topPad += segHeightAt(i);
  }
  let bottomPad = 0;
  if (effEnd < activeCount) {
    bottomPad = (activeCount - effEnd - 1) * VIRT_GAP;
    for (let i = effEnd; i < activeCount; i++) bottomPad += segHeightAt(i);
  }

  const measureMountedHeights = (el: HTMLDivElement) => {
    if (el.clientHeight <= 0) return;
    const segEls = el.querySelectorAll<HTMLElement>(".nx-seg[data-turn]");
    if (!segEls.length) return;
    if (segEls[0]!.offsetHeight > 0) {
      const topAnchor = el.querySelector<HTMLElement>('.nx-virt-pad[data-pos="top"]') || segEls[0]!;
      const elRect = el.getBoundingClientRect();
      const nextHeadTop = topAnchor.getBoundingClientRect().top - elRect.top + el.scrollTop;
      if (Number.isFinite(nextHeadTop) && nextHeadTop >= 0) cache.headTop = nextHeadTop;
    }
    let cnt = 0;
    for (let idx = 0; idx < segEls.length; idx++) {
      const node = segEls[idx]!;
      const h = node.offsetHeight;
      if (h <= 0) continue;
      const turn = Number(node.getAttribute("data-turn"));
      if (!Number.isFinite(turn)) continue;
      const hasRule = idx > 0 || node.hasAttribute("data-continued");
      cache.map.set(turn, Math.max(1, h - (hasRule ? VIRT_SEG_RULE : 0)));
      cnt++;
    }
    if (cnt > 0 && cache.map.size <= VIRT_THRESHOLD) {
      let total = 0;
      for (const v of cache.map.values()) total += v;
      cache.est = Math.round(total / cache.map.size);
    }
  };

  const syncWindow = (el: HTMLDivElement, force: boolean) => {
    const vh = el.clientHeight;
    if (vh <= 0 || activeCount <= VIRT_THRESHOLD) {
      if (winRef.current.active) {
        const next = initWin(resetKey, activeCount);
        winRef.current = next;
        setVirtWin(next);
      }
      return;
    }
    const gap = el.scrollHeight - el.scrollTop - vh;
    const atBottomEdge = gap < 80;
    const computed = computeWindowForScroll(el.scrollTop, vh);
    const start = atBottomEdge ? Math.max(0, activeCount - VIRT_WIN) : el.scrollTop <= 4 ? 0 : computed.start;
    const end = atBottomEdge ? activeCount : el.scrollTop <= 4 ? Math.min(activeCount, VIRT_WIN) : computed.end;
    const firstVis = atBottomEdge ? Math.max(0, activeCount - 1) : computed.firstVis;
    const lastVis = atBottomEdge ? Math.max(0, activeCount - 1) : computed.lastVis;
    const pinnedBottom = atBottomEdge;
    const cur = winRef.current;
    const rendered = renderedRangeRef.current;
    const domMismatch = !rendered.virtualized || rendered.start !== start || rendered.end !== end;
    if (!domMismatch && cur.active && cur.key === resetKey && start === cur.start && end === cur.end && pinnedBottom === cur.pinnedBottom) {
      return;
    }
    const needUpdate =
      (force && domMismatch) ||
      !cur.active ||
      cur.key !== resetKey ||
      (start === 0 && cur.start !== 0) ||
      (end === activeCount && cur.end !== activeCount) ||
      (pinnedBottom !== cur.pinnedBottom && (pinnedBottom || end < activeCount)) ||
      (cur.start > 0 && firstVis < cur.start + 4) ||
      (cur.end < activeCount && lastVis >= cur.end - 4) ||
      Math.abs(start - cur.start) >= VIRT_HYSTERESIS ||
      Math.abs(end - cur.end) >= VIRT_HYSTERESIS;
    if (!pinnedBottom) snapToBottomRef.current = false;
    if (needUpdate) {
      if (pinnedBottom && rendered.end < activeCount) {
        snapToBottomRef.current = true;
      }
      const next: VirtWin = { key: resetKey, active: true, start, end, pinnedBottom };
      winRef.current = next;
      setVirtWin(next);
    }
  };

  const measureTopSeg = (el: HTMLDivElement): { key: string; turn: number; top: number } | null => {
    if (el.scrollTop <= 12) return null;
    const elRect = el.getBoundingClientRect();
    const elTop = elRect.top, elBottom = elRect.bottom;
    for (const seg of el.querySelectorAll<HTMLElement>(".nx-seg[data-turn]")) {
      const r = seg.getBoundingClientRect();
      if (r.height > 0 && r.bottom > elTop + 8 && (elBottom <= elTop || r.top < elBottom)) {
        const turn = Number(seg.getAttribute("data-turn"));
        if (Number.isFinite(turn)) return { key: resetKey, turn, top: r.top - elTop };
      }
    }
    return null;
  };
  const prevLayoutRef = useRef<{ key: string; activeCount: number }>({ key: resetKey, activeCount });
  // 顶部插入更早历史或顶部进行中卡高度变化时，主动补偿 scrollTop（兼容无 CSS overflow-anchor 的 iOS Safari；Chrome 若已原生锚定则 delta≈0 自动跳过）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    measureMountedHeights(el);
    if (snapToBottomRef.current && effEnd === activeCount) {
      snapToBottomRef.current = false;
      follow.toBottom();
      readAnchorRef.current = measureTopSeg(el);
      prevLayoutRef.current = { key: resetKey, activeCount };
      return;
    }
    const snap = prependAnchorRef.current;
    if (snap && firstTurnKey >= 0 && firstTurnKey !== snap.prevFirst) {
      prependAnchorRef.current = null;
      const target = el.querySelector<HTMLElement>(`.nx-seg[data-turn="${snap.turn}"]`);
      if (target) {
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - snap.top;
        if (Math.abs(delta) >= 1) el.scrollTop = Math.max(0, el.scrollTop + delta);
      }
      readAnchorRef.current = measureTopSeg(el);
      prevLayoutRef.current = { key: resetKey, activeCount };
      syncWindow(el, true);
      return;
    }
    const anchor = readAnchorRef.current;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (anchor && anchor.key === resetKey && gap > 80) {
      const target = el.querySelector<HTMLElement>(`.nx-seg[data-turn="${anchor.turn}"]`);
      if (target) {
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) >= 1 && Math.abs(delta) < 1200) {
          el.scrollTop = Math.max(0, el.scrollTop + delta);
        }
      }
    }
    readAnchorRef.current = measureTopSeg(el);
    const layoutChanged = prevLayoutRef.current.key !== resetKey || prevLayoutRef.current.activeCount !== activeCount;
    prevLayoutRef.current = { key: resetKey, activeCount };
    if (pendingSearchLocate) return;
    syncWindow(el, layoutChanged && !winRef.current.active);
  }, [resetKey, firstTurnKey, from, activeCount, effStart, effEnd, model.base, model.msgs.length, dev.partial?.length || 0, dev.turn]);
  useLocate(ref, focus, !match.pending, (target) => {
    locatedFocusRef.current = focus;
    if (canVirtualize) {
      const next: VirtWin = { key: resetKey, active: true, start: effStart, end: effEnd, pinnedBottom: effEnd === activeCount };
      winRef.current = next;
      setVirtWin(next);
    }
    follow.locate(target);
    readAnchorRef.current = ref.current ? measureTopSeg(ref.current) : null;
  });
  const loadEarlierWithAnchor = () => {
    const el = ref.current;
    if (el && firstTurnKey >= 0) {
      const anchorSeg = el.querySelector<HTMLElement>(`.nx-seg[data-turn="${firstTurnKey}"]`)
        || el.querySelector<HTMLElement>(".nx-seg[data-turn]");
      if (anchorSeg) {
        const turn = Number(anchorSeg.getAttribute("data-turn"));
        if (Number.isFinite(turn)) {
          prependAnchorRef.current = {
            turn,
            top: anchorSeg.getBoundingClientRect().top - el.getBoundingClientRect().top,
            prevFirst: firstTurnKey,
          };
        }
      }
    }
    showEarlier(segs.length);
  };
  const lastKey = segs.length ? segs[segs.length - 1].start + model.base : model.base;
  const color = item?.who?.color && /^#[0-9a-f]{6}$/i.test(item.who.color) ? item.who.color : roleColor(item?.who?.roleName, item?.who?.project);
  const readOnlyAsk = !model.live || !sessionId || dev.operability === "read-only" || (dev.control ?? "ownward") !== "ownward";
  const dockHandlingQuestion = model.live && dev.turn === "running" && (dev.pending || []).some((p) => p.kind === "question" || p.toolName === "AskUserQuestion");
  const submitAsk = async (askId: string, text: string): Promise<boolean> => {
    if (!sessionId) return false;
    const key = `${sessionId}:${askId}`;
    const cmid = sessionAskMutationIds.get(key) || mutationId();
    sessionAskMutationIds.set(key, cmid);
    const r = await sendToSession(sessionId, text, [], cmid);
    if (r.ok) {
      sessionAskMutationIds.delete(key);
      follow.toBottom();
    }
    return r.ok;
  };
  /** 失败行的两个键：重试 = 把这一段的原话再发一遍；开为新任务 = 原话另起一件 */
  const failOf = (s: Segment): Fail => {
    const first = s.main.map((i) => model.msgs[i]).find((m) => m.role === "user");
    const ask = first?.text?.trim() || "";
    const retry = ask && sessionId ? () => void sendToSession(sessionId, ask, [], undefined, undefined, first?.quote) : undefined;
    const newTask = ask ? async () => { const id = await newTaskFrom({ roleId: task?.roleId || undefined, projectDir: task?.projectDir }, ask); if (id) navigate({ item: id }); } : undefined;
    return { ...(retry ? { retry } : {}), ...(newTask ? { newTask: () => void newTask() } : {}) };
  };
  return (
    <div
      class="nx-chat nx-main"
      ref={ref}
      onScroll={() => {
        onScroll();
        const el = ref.current;
        if (el) {
          readAnchorRef.current = measureTopSeg(el);
          syncWindow(el, false);
        }
      }}
      data-follow=""
    ><div
      class="nx-chat-col nx-main-col"
      onClickCapture={(e) => {
        if (!canVirtualize || effEnd >= activeCount) return;
        if (!(e.target as HTMLElement | null)?.closest?.(".nx-report-full")) return;
        const next: VirtWin = { key: resetKey, active: true, start: Math.max(0, activeCount - VIRT_WIN), end: activeCount, pinnedBottom: true };
        winRef.current = next;
        setVirtWin(next);
        requestAnimationFrame(() => {
          const el = ref.current;
          if (!el) return;
          const target = replyAnchor(el);
          if (target && !target.classList.contains("nx-report")) follow.locate(target);
          else follow.toBottom();
        });
      }}
    >
      {head}
      {match.pending && <div class="nx-more" role="status">{t("正在载入命中消息…")}</div>}
      {match.earlier && <>
        <div class="nx-divider"><span>{t("搜索命中附近的对话")}</span></div>
        {match.earlier.map(({ m, index }) => (
          <MainMsg key={index} m={m} mi={index} selected={index === match.mi} localIdx={0} msgs={[]}
            agent={agent} color={color} fail={{}} readOnlyAsk onAskSubmit={submitAsk} />
        ))}
        <div class="nx-divider"><span>{t("以下为当前会话窗口")}</span></div>
      </>}
      {error && <div class="nx-stale">{t("会话详情暂时无法载入，正在重试；下面是上一次拿到的内容")}</div>}
      {(from > 0 || (dev.omitted || 0) > 0 || model.truncated) && (
        <div class="nx-more"><button type="button" class="nx-btn sm ghost" onClick={loadEarlierWithAnchor}>{from ? t("显示更早的 {0} 段", from) : t("载入更早的消息")}</button></div>
      )}
      {!segs.length && <div class="nx-state">{t("这件事还没有对话")}</div>}
      {effStart > 0 && <div class="nx-virt-pad" key="virt-top" data-pos="top" style={{ height: `${topPad}px` }} aria-hidden="true" />}
      {activeSegs.slice(effStart, effEnd).map((s, idx) => {
        const j = effStart + idx, k = from + j, key = s.start + model.base;
        const continued = effStart > 0 && idx === 0;
        const fail = s.errors ? failOf(s) : {};
        // 过程里的中间答复默认折起，搜索选中时在原轮次显出这一条。
        const main = s.process.includes(found) ? [...s.main, found].sort((a, b) => a - b) : s.main;
        const visibleMain = dockHandlingQuestion && k === segs.length - 1
          ? main.filter((i, mIdx) => !(mIdx === main.length - 1 && model.msgs[i]?.role === "tool" && (model.msgs[i]?.name === "AskUserQuestion" || model.msgs[i]?.name === "ask_question")))
          : main;
        const { beforeProc, afterProc } = splitMainForProc(visibleMain, model.msgs);
        return (
          <div class="nx-seg" key={key} data-turn={key} data-continued={continued ? "true" : undefined}>
            {beforeProc.map((i, bIdx) => (
              <MainMsg
                key={i + model.base}
                mi={i + model.base}
                selected={i === found}
                localIdx={i}
                msgs={model.msgs}
                prevRole={bIdx > 0 ? model.msgs[beforeProc[bIdx - 1]!]?.role : undefined}
                m={model.msgs[i]!}
                agent={agent}
                color={color}
                fail={fail}
                readOnlyAsk={readOnlyAsk}
                onAskSubmit={submitAsk}
              />
            ))}
            {!s.running && s.process.length > 0 && <ProcEntry s={s} msgs={model.msgs} turnKey={key} active={activeTurn === key} />}
            {afterProc.map((i) => (
              <MainMsg
                key={i + model.base}
                mi={i + model.base}
                selected={i === found}
                localIdx={i}
                msgs={model.msgs}
                prevRole={undefined}
                m={model.msgs[i]!}
                agent={agent}
                color={color}
                fail={fail}
                readOnlyAsk={readOnlyAsk}
                onAskSubmit={submitAsk}
              />
            ))}
            {s.running && k === segs.length - 1 && <LiveEntry model={model} dev={dev} turnKey={lastKey} />}
          </div>
        );
      })}
      {effEnd < activeCount && <div class="nx-virt-pad" key="virt-bottom" data-pos="bottom" style={{ height: `${bottomPad}px` }} aria-hidden="true" />}
    </div><JumpLatest f={follow} />
      <SelectionShare key={resetKey} scroll={ref} context={() => ({
        project: item?.who?.project || task?.project || "",
        provider: [dev.backend || dev.providerId, dev.model].filter(Boolean).join(" · "),
        messages: model.msgs, omitted: model.base,
      })} />
    </div>
  );
}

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
import { segLimit, showEarlier } from "../state/session.ts";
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
import { useLayoutEffect, useRef } from "preact/hooks";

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
  const prependAnchorRef = useRef<{ turn: number; top: number; prevFirst: number } | null>(null);
  const readAnchorRef = useRef<{ key: string; turn: number; top: number } | null>(null);
  const firstTurnKey = segs.length > from ? segs[from]!.start + model.base : -1;
  const measureTopSeg = (el: HTMLDivElement): { key: string; turn: number; top: number } | null => {
    if (el.scrollTop <= 12) return null;
    const elTop = el.getBoundingClientRect().top;
    for (const seg of el.querySelectorAll<HTMLElement>(".nx-seg[data-turn]")) {
      const r = seg.getBoundingClientRect();
      if (r.height > 0 && r.bottom > elTop + 8) {
        const turn = Number(seg.getAttribute("data-turn"));
        if (Number.isFinite(turn)) return { key: resetKey, turn, top: r.top - elTop };
      }
    }
    return null;
  };
  // 顶部插入更早历史或顶部进行中卡高度变化时，主动补偿 scrollTop（兼容无 CSS overflow-anchor 的 iOS Safari；Chrome 若已原生锚定则 delta≈0 自动跳过）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const snap = prependAnchorRef.current;
    if (snap && firstTurnKey >= 0 && firstTurnKey !== snap.prevFirst) {
      prependAnchorRef.current = null;
      const target = el.querySelector<HTMLElement>(`.nx-seg[data-turn="${snap.turn}"]`);
      if (target) {
        const delta = target.getBoundingClientRect().top - el.getBoundingClientRect().top - snap.top;
        if (Math.abs(delta) >= 1) el.scrollTop = Math.max(0, el.scrollTop + delta);
      }
      readAnchorRef.current = measureTopSeg(el);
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
  }, [resetKey, firstTurnKey, from, model.base, model.msgs.length, dev.partial?.length || 0, dev.turn]);
  const focus = focusFor(sessionId);
  const match = useSearchWindow(focus, model, firstTurnKey);
  useLocate(ref, focus, !match.pending, (target) => {
    follow.locate(target);
    readAnchorRef.current = ref.current ? measureTopSeg(ref.current) : null;
  });
  const loadEarlierWithAnchor = () => {
    const el = ref.current;
    if (el && firstTurnKey >= 0) {
      const firstSeg = el.querySelector<HTMLElement>(`.nx-seg[data-turn="${firstTurnKey}"]`);
      if (firstSeg) {
        prependAnchorRef.current = {
          turn: firstTurnKey,
          top: firstSeg.getBoundingClientRect().top - el.getBoundingClientRect().top,
          prevFirst: firstTurnKey,
        };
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
    <div class="nx-chat nx-main" ref={ref} onScroll={() => { onScroll(); readAnchorRef.current = ref.current ? measureTopSeg(ref.current) : null; }} data-follow=""><div class="nx-chat-col nx-main-col">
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
      {segs.slice(from).map((s, j) => {
        const k = from + j, key = s.start + model.base;
        const fail = s.errors ? failOf(s) : {};
        // 过程里的中间答复默认折起，搜索选中时在原轮次显出这一条。
        const found = match.earlier || match.mi === undefined ? -1 : match.mi - model.base;
        const main = s.process.includes(found) ? [...s.main, found].sort((a, b) => a - b) : s.main;
        const visibleMain = dockHandlingQuestion && k === segs.length - 1
          ? main.filter((i, idx) => !(idx === main.length - 1 && model.msgs[i]?.role === "tool" && (model.msgs[i]?.name === "AskUserQuestion" || model.msgs[i]?.name === "ask_question")))
          : main;
        const { beforeProc, afterProc } = splitMainForProc(visibleMain, model.msgs);
        return (
          <div class="nx-seg" key={key} data-turn={key}>
            {beforeProc.map((i, idx) => (
              <MainMsg
                key={i + model.base}
                mi={i + model.base}
                selected={i === found}
                localIdx={i}
                msgs={model.msgs}
                prevRole={idx > 0 ? model.msgs[beforeProc[idx - 1]!]?.role : undefined}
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
    </div><JumpLatest f={follow} />
      <SelectionShare key={resetKey} scroll={ref} context={() => ({
        project: item?.who?.project || task?.project || "",
        provider: [dev.backend || dev.providerId, dev.model].filter(Boolean).join(" · "),
        messages: model.msgs, omitted: model.base,
      })} />
    </div>
  );
}

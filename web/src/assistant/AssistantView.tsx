// 主助手「主对话 · 双栏 Bento 卡片墙」（地址 item=assistant，或看板 ask 卡 item=as:<那一问的 id> → 定位并展开那一张卡）：
// - 取消页面底部常驻聊天输入框，改为顶部「掌柜迎宾头牌」+「＋ 新开事卡」按钮在网格首格展开编辑器；
// - 桌面主区采用双栏 Bento 卡片墙（手机端 ≤640px 自动回落单栏）：待拍板 / 异常卡跨两列置顶展开，
//   在办与未读新结论双列纵览，点任意卡片原地跨两列展开详情，点「追问 / 接着说」就在该卡底部原地展开输入框；
// - 已收口委托在存在活跃事项时折为一行「已收口委托（N）」，点开以双栏展示；请求坞 Dock 仅在主会话需要审批时停靠底部。
import { Fragment } from "preact";
import { signal, useComputed } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusFor, type SearchFocus } from "../palette/focus.ts";
import { useLocate } from "../palette/locate.ts";
import { getJSON, mutationId, postResult } from "../api.ts";
import { assistant, assistantError, pollAssistant, refreshAssistant, watchAssistant } from "./store.ts";
import { TurnControls } from "./TurnControls.tsx";
import { activeTurnCompactSummary } from "./turn-progress.ts";
import { lang, t } from "../i18n.ts";
import { formatImportError, toastImportError } from "../lazy.tsx";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate } from "../router.ts";
import { refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { markSeen, recentLoaded, refreshRecent, refreshWork, workItems } from "../state/work.ts";
import { ageText, formatTime } from "../time.ts";
import type { AskPick, AssistantActivity, AssistantMsg, AssistantState } from "../types.ts";
import {
  applySyncedArchiveState,
  archivedRecentLoaded,
  archiveMatters,
  archiveTargetId,
  canArchiveItem,
  isArchivedNow,
  loadArchivedIndex,
  refreshArchivedRecent,
  reloadRoleViews,
} from "../role-workspace/store.ts";
import { FileAttachmentCards, Md, Sq, uploadFileCards, UserText } from "../work/bits.tsx";
import { JumpLatest, useFollow } from "../work/follow.tsx";
import { formatRoomProgress, roomStatusLabel } from "../rooms/progress.ts";
import { BackButton } from "../work/BackButton.tsx";
import { BreakerNotice } from "../work/BreakerNotice.tsx";
import { Composer, focusComposer, type ComposerSend } from "../work/Composer.tsx";
import { Dock } from "../work/Dock.tsx";
import { SelectionShare } from "../share/selection-entry.ts";
import { bucketOf, headlineOf, isRep, roleColor, type WorkItemX } from "../work/list-model.ts";
import { RoleAv } from "../roles/bits.tsx";
import { pseudoItem } from "../new/Draft.tsx";
import { kb } from "../new/uploads.ts";
import { sendToAssistant } from "../work/actions.ts";
import {
  activityByThread,
  activityForTurn,
  asCounts,
  asFiltered,
  asIsUnreadNew,
  asThreads,
  asThreadState,
  askKeyOf,
  canContinueThread,
  consultAnswerIsMd,
  consultElapsed,
  consultRoles,
  consultStatus,
  consultTally,
  dispatchCardStatus,
  elapsedText,
  isRealErrorMsg,
  isShiftAlertMsg,
  isThreadArchived,
  questionHead,
  reportFold,
  runningRoles,
  shiftMessageBody,
  splitBentoThreads,
  stabilizeBentoOrder,
  threadBriefTitle,
  threadDispatches,
  threadFollowUpPrompt,
  threadPrimaryRole,
  threadRoles,
  threadShiftTaskId,
  threadSummaryText,
  threadTaskIds,
  turnAutoFoldable,
  turnFoldSummary,
  visibleTurnControls,
  type AsFilter,
  type TaskLookup,
  type Thread,
  type ThreadTurn,
} from "./model.ts";
import { assistantName, setAssistantName } from "../state/assistant-name.ts";
import { botForAssistant, ensureLarkBotsLoaded, larkBots } from "../lark/bots-store.ts";
import { LazyLarkBotModal } from "../lark/LarkBotModalHost.tsx";
import { roomsLabEnabled, visibleWorkItems } from "../state/labs.ts";
import { daemonState } from "../state.ts";
import { WelcomeCard } from "./WelcomeCard.tsx";

type DeskScope = "all" | "assistant";
const DESK_SCOPE_KEY = "ownward-v4-desk-scope";
function readDeskScope(): DeskScope {
  try {
    return localStorage.getItem(DESK_SCOPE_KEY) === "assistant" ? "assistant" : "all";
  } catch {
    return "all";
  }
}
function saveDeskScope(scope: DeskScope) {
  try { localStorage.setItem(DESK_SCOPE_KEY, scope); } catch { /* ignore */ }
}

function DeskArchiveIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.2" y="2.8" width="11.6" height="2.6" rx="0.8" />
      <path d="M3.2 5.4v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.4M6.3 8.6h3.4" />
    </svg>
  );
}

const SEEN_KEY = "ownward-assistant-seen"; // 与旧 web 共用：哪边看过都算看过
function takeSeen(): string {
  let prev = "";
  try { prev = localStorage.getItem(SEEN_KEY) || ""; localStorage.setItem(SEEN_KEY, new Date().toISOString()); } catch { /* 存不住：不标新 */ }
  return prev;
}

/** 派出去的任务现在怎样：看板上那张卡说了算（等你 + 有待批准 = pending） */
const taskLookup: TaskLookup = (id) => {
  const it = workItems.value?.items.find((x) => x.id === id || x.links?.sessionId === id);
  if (!it) return "";
  return it.column === "needs-you" ? (it.pending ? "pending" : "failed") : it.column === "running" ? "running" : "done";
};
const hhmm = (ts: string) => formatTime(ts, "short");

/** 找到这张卡在看板上仍处于「有结果（未读）」的关联事项 id，便于在主页卡片直接一键标为已读 */
function unreadWorkIdsFor(g: Thread): string[] {
  const ids = threadTaskIds(g);
  if (!ids.length) return [];
  const board = workItems.value?.items || [];
  return board
    .filter((it) => (ids.includes(it.id) || (!!it.links?.sessionId && ids.includes(it.links.sessionId))) && bucketOf(it) === "review" && !it.failed && !it.seen && it.acts.includes("seen"))
    .map((it) => it.id);
}

/** 判断主对话事卡是否关联了仍在运行或有待处理请求（非失败）的子任务/协作室，避免卡片侧误归档导致双侧失步 */
function hasActiveLinkedWork(g: Thread): boolean {
  const ids = new Set(threadTaskIds(g));
  for (const m of g.items) if (m.roleProposal?.taskId) ids.add(m.roleProposal.taskId);
  if (!ids.size) return false;
  const board = workItems.value?.items || [];
  for (const it of board) {
    const sid = it.links?.sessionId || it.id;
    const roomDev = it.room?.devTaskId;
    if (!ids.has(it.id) && !ids.has(sid) && !(roomDev && ids.has(roomDev))) continue;
    if (!canArchiveItem(it)) return true;
  }
  return false;
}

function DispatchCard({ d, go }: { d: NonNullable<AssistantMsg["dispatch"]>; go: (taskId: string) => void }) {
  const it = workItems.value?.items.find((x) => x.id === d.taskId || x.links?.sessionId === d.taskId);
  const st = it ? dispatchCardStatus(it) : null;
  const name = d.roleName || d.project || t("任务");
  const title = it?.headline || it?.title || d.taskId;
  return (
    <button type="button" class="nx-as-card" title={t("打开这个会话")} onClick={() => go(d.taskId)}>
      <RoleAv name={name} color={roleColor(d.roleName, d.project)} size={30} />
      <span class="nx-as-card-t">
        <span class="nx-as-card-l1"><b>{name}</b><span class="nx-dim">{t(d.mode === "follow" ? "追加到已有会话" : "新任务")}</span></span>
        <span class="nx-as-card-l2">{st && <span class="nx-row-l3" data-tone={st.tone}><span class="nx-row-dot" aria-hidden="true" />{t(st.text)}</span>}<span class="nx-dim" title={title}>{title}</span></span>
      </span>
      <span class="nx-chev" aria-hidden="true">›</span>
    </button>
  );
}

function AskCard({ m, resolved, onChoose }: { m: AssistantMsg; resolved: boolean; onChoose: (askId: string, roleId: string) => void }) {
  return (
    <div class="nx-as-ask" data-resolved={resolved ? "true" : undefined}>
      <div class="nx-as-ask-q">{m.ask!.instruction}</div>
      <div class="nx-as-opts">
        {m.ask!.options.map((o) => <button key={o.roleId} type="button" class="nx-btn sm" disabled={resolved} title={o.why || ""} onClick={() => onChoose(m.id, o.roleId)}>{o.name}</button>)}
        <button type="button" class="nx-btn sm ghost" disabled={resolved} onClick={() => navigate({ item: "new:dir" })}>{t("我自己派…")}</button>
      </div>
      {resolved && <div class="nx-dim">{t("已处理")}</div>}
    </div>
  );
}

/** 每次点命中都重新展开，之后仍允许手工收起；不重挂整张卡或未提交的表单。 */
function useSearchExpand(focus?: SearchFocus) {
  const [manual, setManual] = useState<{ focus?: SearchFocus; open: boolean }>({ open: false });
  return [focus && manual.focus !== focus ? true : manual.open,
    (open: boolean) => setManual({ focus, open })] as const;
}

function Report({ m, go, selected }: { m: AssistantMsg; selected?: SearchFocus; go: (taskId: string) => void }) {
  const [open, setOpen] = useSearchExpand(selected);
  const r = m.report!, f = reportFold(m.text);
  const tail = ({ interrupted: " · 被停掉了", unknown: " · 结果未知", cancelled: " · 没有下发" } as Record<string, string>)[r.outcome] || "";
  return (
    <div class="nx-role-report" data-search-hit={!!selected || undefined} data-share-report="" data-outcome={r.outcome}>
      <div class="nx-rr-head"><b>{t("{0} 的结论", r.roleName || r.project || t("角色"))}</b><span class="nx-rr-st mono">{hhmm(m.ts)}{t(tail)}</span></div>
      <Md outputFiles text={f.folded && !open ? f.short : m.text} />
      <div class="nx-as-foot">
        {(f.folded || open) && <button type="button" class="nx-btn sm ghost" onClick={() => setOpen(!open)}>{t(open ? "收起" : "展开全文")}</button>}
        {r.truncated && <span class="nx-dim">{t("内容较长，这里只有前面一部分")}</span>}
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" onClick={() => go(r.taskId)}>{t("打开完整会话 ›")}</button>
      </div>
    </div>
  );
}

// ---- ask_user 卡（按需载入） ----
let shareRange: Range | null = null;
const currentRange = () => { const sel = getSelection(); return sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null; };
type AskCardComp = typeof import("./AskUserCard.tsx").AskUserCard;
type OnAnswer = (askId: string, text: string, picks: AskPick[]) => Promise<boolean>;
const askCard = signal<AskCardComp | null>(null), askCardErr = signal("");
let askLoading = false;
function loadAskCard() {
  if (askCard.value || askLoading || askCardErr.value) return;
  askLoading = true;
  import("./AskUserCard.tsx").then((m) => { askCard.value = m.AskUserCard; }, (e) => { askCardErr.value = formatImportError(e); }).finally(() => { askLoading = false; });
}
function AskUser({ m, onAnswer }: { m: AssistantMsg; onAnswer: OnAnswer }) {
  const C = askCard.value;
  if (C) return <C card={m.askUser!} hint="也可以点「接着这件事说」补充回答" onSubmit={(text, picks) => onAnswer(m.askUser!.id, text, picks)} />;
  if (!askCardErr.value) queueMicrotask(loadAskCard);
  return (
    <>
      <Md text={m.text} class="nx-doc" />
      {askCardErr.value && <div class="nx-dim">{t("卡片没载进来，直接在下面打字回答也行：{0}", askCardErr.value)}</div>}
    </>
  );
}

type ProposalCardComp = typeof import("./RoleProposalCard.tsx").RoleProposalCard;
const proposalCard = signal<ProposalCardComp | null>(null), proposalCardError = signal("");
let proposalLoading = false;
function RoleProposal({ m, go }: { m: AssistantMsg; go: (itemId: string) => void }) {
  const C = proposalCard.value;
  if (C) return <C key={m.roleProposal!.id} proposal={m.roleProposal!} go={go} />;
  if (!proposalLoading && !proposalCardError.value) {
    proposalLoading = true;
    import("./RoleProposalCard.tsx").then((mod) => { proposalCard.value = mod.RoleProposalCard; },
      (e) => { proposalCardError.value = formatImportError(e); }).finally(() => { proposalLoading = false; });
  }
  return <>
    <Md text={m.text} class="nx-doc" />
    {proposalCardError.value && <div class="nx-alert" data-kind="error" role="alert">{t("角色提案卡未载入，请刷新页面：{0}", proposalCardError.value)}</div>}
  </>;
}

// ---- 了解情况 ----
const tick = signal(Date.now());
let tickers = 0, tickTimer: ReturnType<typeof setInterval> | undefined;
function Elapsed({ a }: { a: AssistantActivity }) {
  useEffect(() => {
    if (!tickers++) { tick.value = Date.now(); tickTimer = setInterval(() => { tick.value = Date.now(); }, 1000); }
    return () => { if (!--tickers) clearInterval(tickTimer); };
  }, []);
  const text = useComputed(() => elapsedText(consultElapsed(a, tick.value), t));
  return <span class="mono">{text}</span>;
}

const SIMPLE_WHY = "长期会话不可用，正在用一次性分派";
const joinNames = (names: string[]) => names.join(lang === "en" ? ", " : "、");

function ConsultRow({ a }: { a: AssistantActivity }) {
  const [open, setOpen] = useState(false);
  const s = consultStatus(a), name = a.roleName || a.roleId;
  return (
    <li class="nx-as-cons-row">
      <button type="button" class="nx-as-cons-rb" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="nx-as-cons-sw" style={`--c:${roleColor(name)}`} aria-hidden="true" />
        <b class="nx-as-cons-name">{name}</b>
        <span class="nx-as-cons-q">{questionHead(a.question)}</span>
        <span class="nx-as-cons-st" data-tone={s.tone}>{t(s.label)}{a.state === "running" && <> · <Elapsed a={a} /></>}</span>
      </button>
      {open && (
        <div class="nx-as-cons-d">
          <div class="nx-as-cons-full"><span class="nx-dim">{t("问：")}</span>{a.question}</div>
          {a.answer ? (consultAnswerIsMd(a) ? <Md text={a.answer} /> : <div class="nx-as-cons-why" data-tone={s.tone}>{a.answer}</div>)
            : a.state === "running" && <div class="nx-dim">{t("还没答")}</div>}
        </div>
      )}
    </li>
  );
}

function ConsultCard({ list, other }: { list: AssistantActivity[]; other?: boolean }) {
  const running = list.some((a) => a.state === "running");
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? running;
  const { bad: failed, timeout } = consultTally(list);
  return (
    <div class="nx-as-cons" data-open={open ? "true" : undefined} data-kind={other ? "other" : undefined}>
      <button type="button" class="nx-as-cons-h" aria-expanded={open} onClick={() => setManual(!open)}>
        <span class="nx-as-cons-chev" aria-hidden="true">›</span>
        {other && <span class="nx-as-cons-k">{t("其他了解情况")}</span>}
        <span class="nx-as-cons-t">{running ? t("正在了解情况") : t("问了 {0}", joinNames(consultRoles(list)))}</span>
        {!running && failed > 0 && <span class="nx-as-cons-n" data-tone="bad">{t("{0} 条失败", failed)}</span>}
        {!running && timeout > 0 && <span class="nx-as-cons-n">{t("{0} 条超时", timeout)}</span>}
      </button>
      {open && <ul class="nx-as-cons-list">{list.map((a) => <ConsultRow key={a.id} a={a} />)}</ul>}
    </div>
  );
}

function TurnBody({ turn, st, consults, resolved, go, onChoose, onResend, onAnswer, match }: {
  match?: SearchFocus;
  turn: ThreadTurn; st: AssistantState; consults: AssistantActivity[]; resolved: ReadonlySet<string>;
  go: (taskId: string) => void;
  onChoose: (a: string, r: string) => void; onResend: (id: string) => void; onAnswer: OnAnswer;
}) {
  const matchId = match?.hit.messageId;
  const [qOpen, setQOpen] = useSearchExpand(turn.user?.id === matchId ? match : undefined);
  const u = turn.user, long = !!u && (u.text.length > 300 || u.text.split("\n").length > 6);
  const canRetry = !!u && !u.answers && !st.messages.some((m) => m.resendOf === u.id);
  return (
    <>
      {u ? (
        <div class="nx-msg" data-role="user" data-search-hit={u.id === matchId || undefined}>
          <Sq me name={t("我")} />
          <div class="nx-cv-body nx-cv-mine">
            <div class="nx-cv-who"><b>{t("我")}</b><span class="mono">{hhmm(u.ts)}</span></div>
            <UserText text={u.text} clamp={long && !qOpen} />
            {(u.images || []).length > 0 && <div class="nx-imgs">{(u.images || []).map((_, k) => <a key={k} class="nx-img" href={`/api/assistant/image?msg=${encodeURIComponent(u.id)}&i=${k}`} target="_blank" rel="noopener"><img src={`/api/assistant/image?msg=${encodeURIComponent(u.id)}&i=${k}`} alt={t("附图")} loading="lazy" /></a>)}</div>}
            {(u.uploads || []).length > 0 && (
              <FileAttachmentCards
                files={uploadFileCards(u.uploads || [], kb)}
                containerClass="nx-file-cards nx-as-files"
                itemClass="nx-file-card nx-file-chip"
                afterBody={u.text.trim().length > 0}
              />
            )}
            {long && <button type="button" class="nx-link" onClick={() => setQOpen(!qOpen)}>{t(qOpen ? "收起" : "展开问题")}</button>}
            {(st.orphans || []).includes(u.id) && <div class="nx-as-orphan">{t("这句没处理完（daemon 重启了）")} <button type="button" class="nx-btn sm ghost" onClick={() => onResend(u.id)}>{t("重发")}</button></div>}
          </div>
        </div>
      ) : turn.items.some((m) => !!m.replyTo) ? <div class="nx-dim">{t("较早的一问（已不在最近的记录里）")}</div> : null}
      {consults.length > 0 && <ConsultCard list={consults} />}
      {turn.items.map((m) => {
        const bodyText = m.shift ? shiftMessageBody(m) : m.text;
        return isRealErrorMsg(m) && !m.roleProposal ? <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-alert" data-kind="error" role="alert">{bodyText}
          {(m.delivery === "breaker-rejected" || m.delivery === "engine-rejected") && u && canRetry && <button type="button" class="nx-btn sm ghost" disabled={!!st.breaker} onClick={() => onResend(u.id)}>{t("重发")}</button>}
        </div>
        : isShiftAlertMsg(m) && !m.roleProposal ? <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-alert nx-as-shift-alert" data-kind="warning" role="status"><Md text={bodyText} class="nx-doc" /></div>
        : m.report ? <Report key={m.id} selected={m.id === matchId ? match : undefined} m={m} go={go} />
        : (
          <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-msg" data-role="assistant">
            <Sq assistant name={assistantName()} />
            <div class="nx-cv-body">
              <div class="nx-cv-who"><b>{assistantName()}</b><span class="mono">{hhmm(m.ts)}</span>{m.mode === "simple" && <span class="nx-as-simple" title={t(SIMPLE_WHY)}>{t("简化模式")}</span>}</div>
              {m.roleProposal ? <RoleProposal m={m} go={go} /> : m.askUser ? <AskUser m={m} onAnswer={onAnswer} /> : <Md outputFiles text={bodyText} class="nx-doc" />}
              {m.dispatch && <DispatchCard d={m.dispatch} go={go} />}
              {m.ask && <AskCard m={m} resolved={resolved.has(m.id)} onChoose={onChoose} />}
            </div>
          </div>
        );
      })}
    </>
  );
}

/** 单张委托卡：默认待拍板/异常/聚焦/续聊跨双列展开，其余在双栏 Bento 墙中呈紧凑瓷砖，点击原地跨双列展开并在卡内追问 */
function BentoCard({
  g, st, seenAt, localSeenKeys, focus, expanded, continuing, consults,
  onToggleExpand, onContinue, onCancelContinue, onSendReply, onChoose, onResend, onAnswer, onArchive,
}: {
  g: Thread; st: AssistantState; seenAt: string; localSeenKeys: ReadonlySet<string>; focus: boolean; expanded: boolean; continuing: boolean;
  consults?: AssistantActivity[];
  onToggleExpand: (key: string, pinOpen?: boolean) => void;
  onContinue: (g: Thread) => void;
  onCancelContinue: () => void;
  onSendReply: (threadKey: string, ...message: Parameters<ComposerSend>) => Promise<boolean>;
  onChoose: (a: string, r: string) => void;
  onResend: (id: string) => void;
  onAnswer: OnAnswer;
  onArchive: (g: Thread, archived: boolean) => void;
}) {
  const [openTurns, setOpenTurns] = useState<Record<string, boolean>>({});
  const unreadIds = unreadWorkIdsFor(g);
  const archived = isThreadArchived(g, st);
  const s = asThreadState(g, st, taskLookup);
  const canContinue = canContinueThread(g);
  const canArchive = !archived && (s.key === "done" || s.key === "bad" || s.key === "warn") && !hasActiveLinkedWork(g);
  const fresh = asIsUnreadNew(g, seenAt, unreadIds.length ? new Set(threadTaskIds(g)) : undefined, st, localSeenKeys);
  const resolved = new Set(st.resolvedAsks || []);
  const turns = g.turns?.length ? g.turns : [{ key: g.key, user: g.user, items: g.items, lastTs: g.lastTs }];
  const turnKeys = new Set(turns.map((x) => x.key));
  const activeTurn = visibleTurnControls(st, turnKeys).find((c) => c.active)?.active;
  const activeLine = activeTurn ? activeTurnCompactSummary(activeTurn, Date.now(), t) : "";
  const go = (taskId: string) => { navigate({ item: `as:${g.key}` }, { replace: true }); navigate({ item: taskId, turn: null }); };
  const title = threadBriefTitle(g);
  const followUpPrompt = threadFollowUpPrompt(g);
  const roles = threadRoles(g);
  const roleInfo = roles[0] ?? threadPrimaryRole(g);
  const summary = threadSummaryText(g);
  const dispatches = threadDispatches(g);
  const primaryTaskId = threadTaskIds(g).at(-1) || "";
  const openTaskId = primaryTaskId || threadShiftTaskId(g);
  const age = g.lastTs ? ageText(Date.parse(g.lastTs), Date.now(), t) : "";

  if (!expanded) {
    return (
      <section class="nx-as-block nx-bento-tile" data-key={g.key} data-state={s.key} data-expanded="false" data-focus={focus ? "true" : undefined}>
        <div class="nx-as-head">
          <span class="nx-as-st" data-state={s.key}>{t(s.label)}</span>
          {fresh && <span class="nx-new">{t("新结论")}</span>}
          {turns.length > 1 && <span class="nx-as-rounds mono">{t("{0} 轮", turns.length)}</span>}
          <span class="nx-spacer" />
          <span class="mono nx-dim">{age}</span>
        </div>
        <button type="button" class="nx-bento-tile-title" data-act="expand-card" onClick={() => onToggleExpand(g.key)}>{title || t("无标题委托")}</button>
        {followUpPrompt && (
          <div class="nx-bento-tile-ask" title={followUpPrompt} onClick={() => onToggleExpand(g.key)}>
            {t("追问：")}{followUpPrompt}
          </div>
        )}
        {(roles.length > 0 || (consults && consults.length > 0)) && (
          <div class="nx-bento-tile-meta">
            {roles.map((rInfo) => (
              <span key={`${rInfo.project}:${rInfo.name}`} class="nx-chip">
                {rInfo.project && <i class="nx-sw" style={`--c:${roleColor(rInfo.name, rInfo.project)}`} aria-hidden="true" />}
                {rInfo.project && rInfo.name && rInfo.name !== rInfo.project ? `${rInfo.project} · ${rInfo.name}` : (rInfo.project || rInfo.name)}
              </span>
            ))}
            {consults && consults.some((a) => a.state === "running") && <span class="nx-chip">{t("正在了解情况")}</span>}
          </div>
        )}
        {activeLine && <div class="nx-bento-tile-live" role="status" onClick={() => onToggleExpand(g.key)}>{activeLine}</div>}
        {summary && <div class="nx-bento-tile-sum" onClick={() => onToggleExpand(g.key)}>{summary}</div>}
        {dispatches.length > 0 && (
          <div class="nx-bento-dispatches">
            {dispatches.map((d) => <DispatchCard key={d.taskId} d={d} go={go} />)}
          </div>
        )}
        <div class="nx-bento-tile-ft">
          <button type="button" class="nx-btn sm ghost" data-act="expand-card" onClick={() => onToggleExpand(g.key)}>{t("展开详情")}</button>
          {canContinue && <button type="button" class="nx-btn sm ghost nx-as-cont" data-act="continue-thread" onClick={() => onContinue(g)}>{t("追问")}</button>}
          <span class="nx-spacer" />
          {openTaskId && dispatches.length === 0 && <button type="button" class="nx-link" onClick={() => go(openTaskId)}>{t("打开会话 ›")}</button>}
          {canArchive && (
            <button type="button" class="nx-btn sm nx-head-done nx-head-archive" data-act="card-archive" title={t("归档此会话，移出工作中（仍可搜回）")} onClick={() => onArchive(g, true)}>
              <DeskArchiveIcon />
              <span>{t("归档")}</span>
            </button>
          )}
          {archived && (
            <button type="button" class="nx-btn sm primary" data-act="card-unarchive" title={t("恢复到工作中")} onClick={() => onArchive(g, false)}>
              <span>{t("恢复到工作中")}</span>
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      class="nx-as-block nx-bento-tile"
      data-key={g.key}
      data-state={s.key}
      data-expanded="true"
      data-span="2"
      data-focus={focus ? "true" : undefined}
      data-continuing={continuing ? "true" : undefined}
      onClickCapture={(e) => {
        const el = e.target as HTMLElement | null;
        if (el?.closest?.(".nx-as-q button, .nx-as-proposal button, .nx-as-ask button")) {
          onToggleExpand(g.key, true);
        }
      }}
    >
      <div class="nx-as-head">
        <span class="nx-as-st" data-state={s.key}>{t(s.label)}</span>
        {fresh && <span class="nx-new">{t("新结论")}</span>}
        {turns.length > 1 && <span class="nx-as-rounds mono">{t("{0} 轮", turns.length)}</span>}
        {roleInfo?.project && <span class="nx-chip"><i class="nx-sw" style={`--c:${roleColor(roleInfo.name, roleInfo.project)}`} aria-hidden="true" />{roleInfo.project}</span>}
        {roleInfo?.name && roleInfo.name !== roleInfo.project && <span class="nx-chip">{roleInfo.name}</span>}
        <span class="nx-spacer" />
        <span class="mono nx-dim">{age}</span>
        <button type="button" class="nx-btn sm ghost" data-act="collapse-card" onClick={() => onToggleExpand(g.key)}>{t("收起")}</button>
      </div>
      {!g.user && g.items.some((m) => !!m.shift) && title && (
        <div class="nx-as-shift-title">{title}</div>
      )}
      {turns.map((turn, idx) => {
        const hasLaterReply = turns.slice(idx + 1).some((x) => x.items.length > 0);
        const foldable = turns.length > 1 && turnAutoFoldable(turn, st, hasLaterReply, taskLookup);
        const turnOpen = openTurns[turn.key] ?? !foldable;
        const firstLabel = !turn.user && turn.items.some((m) => !m.divider && !m.replyTo) ? t("主动提醒") : t("初问");
        if (!turnOpen) {
          const sum = turnFoldSummary(turn);
          return (
            <button key={turn.key} type="button" class="nx-as-turn-fold" data-turn={turn.key} aria-expanded="false" onClick={() => setOpenTurns((p) => ({ ...p, [turn.key]: true }))}>
              <span class="nx-as-cons-chev" aria-hidden="true">›</span>
              <span class="nx-as-turn-tag">{idx === 0 ? firstLabel : t("第 {0} 轮", idx + 1)}</span>
              <span class="nx-as-turn-q">{sum.prompt || t("较早的一问（已不在最近的记录里）")}</span>
              <span class="nx-as-turn-st">{t(sum.status)}</span>
            </button>
          );
        }
        return (
          <Fragment key={turn.key}>
            {(idx > 0 || foldable) && (
              <div class="nx-as-turn-sep">
                <span>{idx === 0 ? firstLabel : t("第 {0} 轮", idx + 1)}</span>
                {foldable && <button type="button" class="nx-link" onClick={() => setOpenTurns((p) => ({ ...p, [turn.key]: false }))}>{t("收起这轮")}</button>}
              </div>
            )}
            <TurnBody turn={turn} st={st} consults={activityForTurn(consults, turn.key, idx === 0, turnKeys)} resolved={resolved} go={go} onChoose={onChoose} onResend={onResend} onAnswer={onAnswer} />
          </Fragment>
        );
      })}
      {continuing && (
        <div class="nx-bento-inline-reply" data-inline-reply={g.key}>
          <Composer
            item={pseudoItem(`assistant:${g.key}`, assistantName())}
            target={{ kind: "assistant" }}
            dev={null}
            breaker={st.breaker}
            onBreakerReset={() => { void refreshAssistant(); void refreshWork(); }}
            above={
              <div class="nx-as-replying" role="status">
                <span class="nx-as-replying-k">{t("正在续")}</span>
                <span class="nx-as-replying-t">{title}</span>
                <button type="button" class="nx-btn sm ghost nx-as-replying-x" data-act="cancel-continue" aria-label={t("取消续聊")} onClick={onCancelContinue}>{t("取消")}</button>
              </div>
            }
            placeholder={t("接着「{0}」说，不用重复前文（Enter 发送，Esc 取消）", title)}
            onSend={(...message) => onSendReply(g.key, ...message)}
          />
        </div>
      )}
      <div class="nx-as-foot nx-as-tail">
        {canContinue && !continuing && (
          <button type="button" class="nx-btn sm ghost nx-as-cont" data-act="continue-thread" onClick={() => onContinue(g)}>{t("接着这件事说")}</button>
        )}
        {openTaskId && <button type="button" class="nx-link" onClick={() => go(openTaskId)}>{t("打开完整会话 ›")}</button>}
        <span class="nx-spacer" />
        {canArchive && (
          <button type="button" class="nx-btn sm nx-head-done nx-head-archive" data-act="card-archive" title={t("归档此会话，移出工作中（仍可搜回）")} onClick={() => onArchive(g, true)}>
            <DeskArchiveIcon />
            <span>{t("归档")}</span>
          </button>
        )}
        {archived && (
          <button type="button" class="nx-btn sm primary" data-act="card-unarchive" title={t("恢复到工作中")} onClick={() => onArchive(g, false)}>
            <span>{t("恢复到工作中")}</span>
          </button>
        )}
      </div>
    </section>
  );
}

function WorkBentoCard({
  item, expanded, onToggleExpand, onArchive,
}: {
  item: WorkItemX;
  expanded: boolean;
  onToggleExpand: (id: string) => void;
  onArchive: (item: WorkItemX) => void;
}) {
  const sid = item.links?.sessionId || item.id;
  const failed = item.failed === true && !item.seen;
  const isPending = item.column === "needs-you" || item.pending > 0;
  const isRunning = item.column === "running";
  const stateKey = failed ? "bad" : isPending ? "ask" : isRunning ? "run" : "done";
  const st = dispatchCardStatus(item);
  const unread = item.column === "done" && !item.seen && !failed && item.acts.includes("seen");
  const archivable = canArchiveItem(item);
  const title = headlineOf(item);
  const roleLabel = item.who?.roleName || item.who?.project || t("角色会话");
  const color = item.who?.color && /^#[0-9a-f]{6}$/i.test(item.who.color) ? item.who.color : roleColor(item.who?.roleName, item.who?.project);
  const age = item.lastAt ? ageText(item.lastAt, Date.now(), t) : "";
  const openSession = () => navigate({ tab: "work", item: item.id, drawer: null, turn: null });

  if (!expanded) {
    return (
      <section class="nx-as-block nx-bento-tile" data-work-card={item.id} data-state={stateKey} data-expanded="false">
        <div class="nx-as-head">
          <span class="nx-as-st" data-state={stateKey}>{t(st.text)}</span>
          {unread && <span class="nx-new">{t("新结论")}</span>}
          <span class="nx-spacer" />
          <span class="mono nx-dim">{age}</span>
        </div>
        <button type="button" class="nx-bento-tile-title" data-act="expand-role-card" onClick={() => onToggleExpand(item.id)}>
          {title || item.id}
        </button>
        <div class="nx-bento-tile-meta">
          <span class="nx-chip">{t("角色直派")}</span>
          <span class="nx-chip"><i class="nx-sw" style={`--c:${color}`} aria-hidden="true" />{roleLabel}</span>
          {item.who?.project && item.who.project !== roleLabel && <span class="nx-chip">{item.who.project}</span>}
        </div>
        {item.conclusion && <div class="nx-bento-tile-sum" onClick={() => onToggleExpand(item.id)}>{item.conclusion}</div>}
        <div class="nx-bento-tile-ft">
          <button type="button" class="nx-btn sm ghost" data-act="expand-role-card" onClick={() => onToggleExpand(item.id)}>{t("展开详情")}</button>
          <button type="button" class="nx-link" data-act="open-role-card" onClick={openSession}>{t("进入会话 ›")}</button>
          <span class="nx-spacer" />
          {unread && (
            <button type="button" class="nx-btn sm ghost" data-act="role-card-seen" onClick={() => void markSeen([item.id])}>{t("标为已读")}</button>
          )}
          {archivable && (
            <button type="button" class="nx-btn sm nx-head-archive" data-act="role-card-archive" title={t("归档此会话，移出工作中（仍可搜回）")} onClick={() => onArchive(item)}>
              <DeskArchiveIcon />
              <span>{t("归档")}</span>
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section class="nx-as-block nx-bento-tile" data-work-card={item.id} data-state={stateKey} data-expanded="true" data-span="2">
      <div class="nx-as-head">
        <span class="nx-as-st" data-state={stateKey}>{t(st.text)}</span>
        {unread && <span class="nx-new">{t("新结论")}</span>}
        <span class="nx-chip">{t("角色直派")}</span>
        <span class="nx-chip"><i class="nx-sw" style={`--c:${color}`} aria-hidden="true" />{roleLabel}</span>
        {item.who?.project && item.who.project !== roleLabel && <span class="nx-chip">{item.who.project}</span>}
        <span class="nx-spacer" />
        <span class="mono nx-dim">{age}</span>
        <button type="button" class="nx-btn sm ghost" data-act="collapse-role-card" onClick={() => onToggleExpand(item.id)}>{t("收起")}</button>
      </div>
      <div class="nx-as-shift-title">{title || item.id}</div>
      {item.title && item.title !== title && <div class="nx-dim">{item.title}</div>}
      {item.conclusion && <div class="nx-bento-role-body">{item.conclusion}</div>}
      {item.pending > 0 && sid && (
        <div class="nx-bento-inline-dock">
          <Dock sessionId={sid} includeDecisions onDecided={() => { void refreshWork(); }} />
        </div>
      )}
      <div class="nx-as-foot nx-as-tail">
        <button type="button" class="nx-link" data-act="open-role-card" onClick={openSession}>{t("打开完整会话 ›")}</button>
        <span class="nx-spacer" />
        {unread && (
          <button type="button" class="nx-btn sm ghost" data-act="role-card-seen" onClick={() => void markSeen([item.id])}>{t("标为已读")}</button>
        )}
        {archivable && (
          <button type="button" class="nx-btn sm nx-head-archive" data-act="role-card-archive" title={t("归档此会话，移出工作中（仍可搜回）")} onClick={() => onArchive(item)}>
            <DeskArchiveIcon />
            <span>{t("归档")}</span>
          </button>
        )}
      </div>
    </section>
  );
}

function FocusedCardView({
  g, st, seenAt, localSeenKeys, consults, asking,
  onSendReply, onChoose, onResend, onAnswer, onArchive, onShare,
}: {
  g: Thread; st: AssistantState; seenAt: string; localSeenKeys: ReadonlySet<string>;
  consults?: AssistantActivity[];
  asking: string[];
  onSendReply: (threadKey: string, ...message: Parameters<ComposerSend>) => Promise<boolean>;
  onChoose: (a: string, r: string) => void;
  onResend: (id: string) => void;
  onAnswer: OnAnswer;
  onArchive: (g: Thread, archived: boolean) => void;
  onShare: (msgs: AssistantMsg[]) => void;
}) {
  const [openTurns, setOpenTurns] = useState<Record<string, boolean>>({});
  const unreadIds = unreadWorkIdsFor(g);
  const boardAskItem = workItems.value?.items.find((x) => x.id === `as:${g.key}`);
  // 读态与归档彻底解耦：仅依据服务端 archivedThreads 判断是否已归档，看过了绝不等于已归档
  const archived = isThreadArchived(g, st);
  const s = asThreadState(g, st, taskLookup);
  const canArchive = !archived && (s.key === "done" || s.key === "bad" || s.key === "warn") && !hasActiveLinkedWork(g);
  const fresh = asIsUnreadNew(g, seenAt, unreadIds.length ? new Set(threadTaskIds(g)) : undefined, st, localSeenKeys)
    || (!!boardAskItem && boardAskItem.column === "done" && !boardAskItem.seen && !boardAskItem.failed);
  const resolved = new Set(st.resolvedAsks || []);
  const turns = g.turns?.length ? g.turns : [{ key: g.key, user: g.user, items: g.items, lastTs: g.lastTs }];
  const turnKeys = new Set(turns.map((x) => x.key));
  const controls = visibleTurnControls(st, turnKeys);
  const hasTurn = controls.length > 0;
  const go = (taskId: string) => { navigate({ item: `as:${g.key}` }, { replace: true }); navigate({ item: taskId, turn: null }); };
  const title = boardAskItem?.headline || threadBriefTitle(g);
  const rawPrompt = String(g.user?.text || "").replace(/\s+/g, " ").trim();
  const followUpPrompt = threadFollowUpPrompt(g);
  const roles = threadRoles(g);
  const roleInfo = roles[0] ?? threadPrimaryRole(g);
  const shiftTaskId = threadShiftTaskId(g);
  const firstMessage = g.user ?? g.items[0];
  const allCardMsgs = turns.flatMap(({ user, items }) => (user ? [user, ...items] : items));
  const follow = useFollow(`${turns.length}|${allCardMsgs.length}|${g.lastTs}|${hasTurn ? 1 : 0}`, `as:${g.key}`);
  const focusScrollRef = follow.ref;
  const focus = focusFor(`as:${g.key}`);
  const [foldedFor, setFoldedFor] = useState<SearchFocus | null>(null);
  const matchId = focus?.hit.messageId;
  useLocate(focusScrollRef, focus, true, follow.locate);

  return (
    <section class="nx-item nx-assistant nx-as-focus" aria-labelledby="nx-item-title">
      <header class="nx-item-head nx-as-focus-head">
        <BackButton />
        <div class="nx-head-main nx-as-focus-main">
          <h1 id="nx-item-title" class="nx-head-title" title={rawPrompt || followUpPrompt || title}>{title || t("无标题委托")}</h1>
          {rawPrompt && rawPrompt !== title
            ? <div class="nx-head-sub" title={rawPrompt}>{t("原话：")}{rawPrompt}</div>
            : followUpPrompt && <div class="nx-head-sub" title={followUpPrompt}>{t("追问：")}{followUpPrompt}</div>}
          <div class="nx-head-chips">
            <span class="nx-as-st" data-state={s.key}>{t(s.label)}</span>
            {fresh && <span class="nx-new">{t("新结论")}</span>}
            {turns.length > 1 && <span class="nx-chip mono">{t("{0} 轮", turns.length)}</span>}
            {roles.length > 1
              ? roles.map((rInfo) => (
                  <span key={`${rInfo.project}:${rInfo.name}`} class="nx-chip">
                    {rInfo.project && <i class="nx-sw" style={`--c:${roleColor(rInfo.name, rInfo.project)}`} aria-hidden="true" />}
                    {rInfo.project && rInfo.name && rInfo.name !== rInfo.project ? `${rInfo.project} · ${rInfo.name}` : (rInfo.project || rInfo.name)}
                  </span>
                ))
              : (
                <>
                  {roleInfo?.project && <span class="nx-chip"><i class="nx-sw" style={`--c:${roleColor(roleInfo.name, roleInfo.project)}`} aria-hidden="true" />{roleInfo.project}</span>}
                  {roleInfo?.name && roleInfo.name !== roleInfo.project && <span class="nx-chip">{roleInfo.name}</span>}
                </>
              )}
            {firstMessage?.ts && <span class="nx-head-time mono">{t(firstMessage.shift ? "{0} 收到" : "{0} 起", hhmm(firstMessage.ts))}</span>}
          </div>
        </div>
        <div class="nx-head-tools">
          {shiftTaskId && (
            <button type="button" class="nx-btn sm ghost" onClick={() => go(shiftTaskId)}>{t("打开完整会话 ›")}</button>
          )}
          {!archived && (
            <button
              type="button"
              class="nx-btn sm ghost nx-head-archive"
              data-act="card-archive"
              disabled={!canArchive}
              title={canArchive ? t("归档此会话，移出工作中（仍可搜回）") : t("进行中或有待处理请求时不可归档")}
              onClick={() => { if (canArchive) onArchive(g, true); }}
            >
              <DeskArchiveIcon />
              <span>{t("归档")}</span>
            </button>
          )}
          {archived && (
            <button type="button" class="nx-btn sm primary" data-act="card-unarchive" title={t("恢复到工作中")} onClick={() => onArchive(g, false)}>
              <span>{t("恢复到工作中")}</span>
            </button>
          )}
          <button type="button" class="nx-btn sm ghost" onMouseDown={() => { shareRange = currentRange(); }} onClick={() => onShare(allCardMsgs)}>{t("分享")}</button>
        </div>
      </header>
      <div class="nx-chat nx-main" ref={focusScrollRef} onScroll={follow.onScroll} data-follow="">
        <div class="nx-chat-col nx-main-col nx-as-focus-col">
          {(st.breaker || hasTurn || asking.length > 0) && (
            <div class="nx-as-notices">
              {st.breaker && <BreakerNotice key={st.breaker.incidentId} incident={st.breaker} refresh={() => { void refreshAssistant(); void refreshWork(); }} />}
              {controls.map(c => <TurnControls key={c.active?.commandId || c.stalled?.commandId || c.queued[0]?.queueId} state={st} control={c} />)}
              {asking.length > 0 && <div class="nx-as-asking" role="status">{t("正在问 {0}…", joinNames(asking))}</div>}
            </div>
          )}
          <div class="nx-as-block nx-as-focus-block" data-key={g.key} data-state={s.key} data-focus="true">
            {turns.map((turn, idx) => {
              const hasLaterReply = turns.slice(idx + 1).some((x) => x.items.length > 0);
              const foldable = turns.length > 1 && turnAutoFoldable(turn, st, hasLaterReply, taskLookup);
              const matched = !!matchId && (turn.user?.id === matchId || turn.items.some((m) => m.id === matchId));
              const turnOpen = (matched && foldedFor !== focus) || (openTurns[turn.key] ?? !foldable);
              const firstLabel = !turn.user && turn.items.some((m) => !m.divider && !m.replyTo) ? t("主动提醒") : t("初问");
              if (!turnOpen) {
                const sum = turnFoldSummary(turn);
                return (
                  <button key={turn.key} type="button" class="nx-as-turn-fold" data-turn={turn.key} aria-expanded="false" onClick={() => setOpenTurns((p) => ({ ...p, [turn.key]: true }))}>
                    <span class="nx-as-cons-chev" aria-hidden="true">›</span>
                    <span class="nx-as-turn-tag">{idx === 0 ? firstLabel : t("第 {0} 轮", idx + 1)}</span>
                    <span class="nx-as-turn-q">{sum.prompt || t("较早的一问（已不在最近的记录里）")}</span>
                    <span class="nx-as-turn-st">{t(sum.status)}</span>
                  </button>
                );
              }
              return (
                <Fragment key={turn.key}>
                  {(idx > 0 || foldable) && (
                    <div class="nx-as-turn-sep">
                      <span>{idx === 0 ? firstLabel : t("第 {0} 轮", idx + 1)}</span>
                      {foldable && <button type="button" class="nx-link" onClick={() => { if (matched) setFoldedFor(focus); setOpenTurns((p) => ({ ...p, [turn.key]: false })); }}>{t("收起这轮")}</button>}
                    </div>
                  )}
                  <TurnBody turn={turn} match={matched ? focus! : undefined} st={st} consults={activityForTurn(consults, turn.key, idx === 0, turnKeys)} resolved={resolved} go={go} onChoose={onChoose} onResend={onResend} onAnswer={onAnswer} />
                </Fragment>
              );
            })}
          </div>
          {assistantError.value && <div class="nx-stale">{t("刷新失败，下面是上一次拿到的内容：{0}", assistantError.value)}</div>}
        </div>
        <JumpLatest f={follow} />
        <SelectionShare key={`focus:${g.key}`} scroll={focusScrollRef} context={() => ({ messages: allCardMsgs.map((x) => ({ role: x.role, text: x.text, ts: x.ts, images: (x.images || []).map((i) => i.file) })) })} />
      </div>
      {controls.map(c => c.active?.sessionId && <Dock key={c.active.sessionId} sessionId={c.active.sessionId} includeDecisions onDecided={() => { void refreshAssistant(); }} />)}
      <Composer
        key={`as-focus:${g.key}`}
        item={pseudoItem(`assistant:${g.key}`, assistantName())}
        target={{ kind: "assistant" }}
        dev={null}
        breaker={st.breaker}
        onBreakerReset={() => { void refreshAssistant(); void refreshWork(); }}
        above={archived ? (
          <div class="nx-rw-archived" role="status">
            <span>{t("这个会话已归档：对话保留，有新活动会自动回到工作中")}</span>
            <button type="button" class="nx-btn sm" data-act="focus-restore" onClick={() => onArchive(g, false)}>{t("恢复会话")}</button>
          </div>
        ) : undefined}
        placeholder={t("接着这件事跟 {0} 说（Enter 发送，Shift+Enter 换行）", assistantName())}
        onSend={async (...message) => {
          const ok = await onSendReply(g.key, ...message);
          if (ok) follow.toBottom();
          return ok;
        }}
      />
    </section>
  );
}

const resendIds = new Map<string, string>();
const answerIds = new Map<string, string>();

/** 按卡片根 key、任意轮次 key、消息 id 或 askUser id 定位对应主助手事卡（兼容通知携带子轮/消息 ID 跳入） */
function findFocusedThread(threads: readonly Thread[], focusKey: string): Thread | null {
  if (!focusKey) return null;
  return threads.find((x) => x.key === focusKey)
    || threads.find((x) => x.turns.some((turn) => turn.key === focusKey || turn.user?.id === focusKey || turn.items.some((m) => m.id === focusKey || m.askUser?.id === focusKey)))
    || null;
}

const escapeAttr = (k: string) => (typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(k) : k.replace(/["\\]/g, "\\$&"));

export function AssistantView({ itemId }: { itemId: string }) {
  const focusKey = askKeyOf(itemId);
  const [filter, setFilter] = useState<AsFilter>("all");
  const [deskScope, setDeskScope] = useState<DeskScope>(readDeskScope);
  const [showSettled, setShowSettled] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [roleExpandedKeys, setRoleExpandedKeys] = useState<Record<string, boolean>>({});
  const [continuing, setContinuing] = useState<{ key: string; title: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [larkBindOpen, setLarkBindOpen] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [seenAt] = useState(takeSeen);
  const [localSeenKeys, setLocalSeenKeys] = useState<Set<string>>(() => new Set());
  const [focusRefreshing, setFocusRefreshing] = useState(false);
  const [, setOrderVersion] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const focusedOnce = useRef("");
  const refreshedFocusKey = useRef("");
  // 停留期锁定卡片顺序与初始展开态：避免后台轮询 / 标已读 / 任务状态变化把正在阅读或点击的卡片原地踢走或自动折叠
  const orderMetaRef = useRef<{ filter: AsFilter; active: string[]; settled: string[]; hadWork: boolean; interacted: boolean }>({
    filter: "all", active: [], settled: [], hadWork: false, interacted: false,
  });
  const seededExpandedRef = useRef<Record<string, boolean>>({});
  const pendingAnchorRef = useRef<{ key: string; top: number } | null>(null);
  const readingAnchorRef = useRef<{ key: string; top: number } | null>(null);

  const measureVisibleAnchor = (excludeKey?: string): { key: string; top: number } | null => {
    const el = scrollRef.current;
    if (!el || el.scrollTop <= 12) return null;
    const elTop = el.getBoundingClientRect().top;
    const cards = el.querySelectorAll<HTMLElement>(".nx-as-block[data-key]");
    for (const card of cards) {
      const k = card.getAttribute("data-key") || "";
      if (!k || k === excludeKey) continue;
      const rect = card.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > elTop + 8) {
        return { key: k, top: rect.top - elTop };
      }
    }
    return null;
  };

  const captureCardAnchor = (key?: string, excludeKey?: string) => {
    orderMetaRef.current.interacted = true;
    const el = scrollRef.current;
    if (!el) return;
    if (key) {
      const card = el.querySelector<HTMLElement>(`.nx-as-block[data-key="${escapeAttr(key)}"]`);
      if (card) {
        const rect = card.getBoundingClientRect();
        if (rect.height > 0) {
          pendingAnchorRef.current = { key, top: rect.top - el.getBoundingClientRect().top };
          return;
        }
      }
    }
    pendingAnchorRef.current = measureVisibleAnchor(excludeKey);
  };

  const resetCardOrder = (clearSeeded = false) => {
    orderMetaRef.current = { filter, active: [], settled: [], hadWork: workItems.value !== null, interacted: false };
    if (clearSeeded) seededExpandedRef.current = {};
    pendingAnchorRef.current = null;
    readingAnchorRef.current = null;
    setOrderVersion((v) => v + 1);
  };

  useEffect(() => watchAssistant(), []);
  useEffect(() => {
    const onRefocus = () => {
      void refreshAssistant();
      void refreshPending();
    };
    addEventListener("nx-route-refocus", onRefocus);
    return () => removeEventListener("nx-route-refocus", onRefocus);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLTextAreaElement && e.target.value.trim())) {
        if (continuing) { e.preventDefault(); captureCardAnchor(continuing.key); setContinuing(null); return; }
        if (composerOpen) { e.preventDefault(); setComposerOpen(false); }
      }
    };
    const onHome = () => {
      setComposerOpen(false);
      setContinuing(null);
      setFilter("all");
      setShowSettled(false);
      setExpandedKeys({});
      setRenaming(false);
      orderMetaRef.current = { filter: "all", active: [], settled: [], hadWork: workItems.value !== null, interacted: false };
      seededExpandedRef.current = {};
      pendingAnchorRef.current = null;
      readingAnchorRef.current = null;
      setOrderVersion((v) => v + 1);
      scrollRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
    };
    addEventListener("keydown", onKey);
    addEventListener("nx-assistant-home", onHome);
    return () => {
      removeEventListener("keydown", onKey);
      removeEventListener("nx-assistant-home", onHome);
    };
  }, [continuing, composerOpen]);

  // 最近 200 条可能只含话题根或裁短的长正文。搜索进入时单取完整话题，不覆盖全局卡片墙。
  const focus = focusFor(itemId);
  const recentState = assistant.value;
  const [thread, setThread] = useState<{ key: string; state: AssistantState | null } | null>(null);
  const [threadRetry, retryThread] = useState(0);
  const threadKey = focus ? focusKey : "";
  useEffect(() => {
    if (!threadKey) { setThread(null); return; }
    // 重试时清掉旧错误，刷新时保留已加载的完整话题及输入状态。
    setThread((old) => old?.key === threadKey && old.state ? old : null);
    const ctrl = new AbortController();
    void getJSON<AssistantState>(`/api/assistant?threadId=${encodeURIComponent(threadKey)}`, { signal: ctrl.signal })
      .then((state) => {
        if (!ctrl.signal.aborted) setThread({ key: threadKey, state });
      }, () => {
        if (ctrl.signal.aborted) return;
        setThread((old) => old?.key === threadKey ? old : { key: threadKey, state: null });
        if (thread?.key === threadKey && thread.state) toast(t("话题加载失败，请重试"), "bad");
      });
    return () => ctrl.abort();
  }, [threadKey, recentState, focus, threadRetry]);
  const threadFailed = thread?.key === threadKey && thread.state === null;
  const st = threadKey ? (thread?.key === threadKey ? thread.state : null) : recentState;
  // 主对话 Bento 卡片墙始终完整呈现全部事项卡片（与 iOS / Android 同口径），不被历史 /new 分隔线清空首页
  const threads = st ? asThreads(st) : [];
  const consults = activityByThread(st), asking = runningRoles(st);

  useEffect(() => {
    if (continuing && st && !threads.some((g) => g.key === continuing.key)) setContinuing(null);
  }, [st, continuing, threads.length]);

  const unreadTaskIds = new Set<string>();
  for (const it of workItems.value?.items || []) {
    if (it.column === "done" && !it.seen && !it.failed && it.acts.includes("seen")) {
      unreadTaskIds.add(it.id);
      if (it.links?.sessionId) unreadTaskIds.add(it.links.sessionId);
    }
  }
  const shown = st ? asFiltered(threads, st, filter, seenAt, taskLookup, unreadTaskIds, localSeenKeys) : [];
  const freshSplit = st
    ? splitBentoThreads(shown, st, seenAt, taskLookup, unreadTaskIds, localSeenKeys)
    : { active: [], settled: [] };

  const hasWorkNow = workItems.value !== null;
  if (orderMetaRef.current.filter !== filter) {
    orderMetaRef.current = { filter, active: [], settled: [], hadWork: hasWorkNow, interacted: false };
  } else if (
    hasWorkNow
    && !orderMetaRef.current.hadWork
    && !orderMetaRef.current.interacted
    && (scrollRef.current?.scrollTop ?? 0) <= 4
  ) {
    // 首屏 assistant 先于 workItems 到达时，在用户未滚动/未交互前允许补齐一次完整看板优先序与默认展开态
    orderMetaRef.current = { filter, active: [], settled: [], hadWork: true, interacted: false };
    seededExpandedRef.current = {};
  }
  const stabilized = st
    ? stabilizeBentoOrder(freshSplit, orderMetaRef.current.active, orderMetaRef.current.settled)
    : { active: [], settled: [], activeOrder: [], settledOrder: [], orderDrifted: false };
  if (st) {
    orderMetaRef.current.active = stabilized.activeOrder;
    orderMetaRef.current.settled = stabilized.settledOrder;
    if (hasWorkNow) orderMetaRef.current.hadWork = true;
  }
  const activeThreads = stabilized.active;
  const settledThreads = stabilized.settled;
  const orderDrifted = filter === "all" && stabilized.orderDrifted;

  const focusInSettled = !!focusKey && settledThreads.some((g) => g.key === focusKey);
  const continuingInSettled = !!continuing && settledThreads.some((g) => g.key === continuing.key);
  const settledVisible = filter !== "all" || showSettled || focusInSettled || continuingInSettled;

  // 展开/收起/归档/后台提示条或新卡插入后，锚定目标卡或视口顶部可见卡的相对 Y 偏移，防止整墙跳屏
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || focusKey) return;
    const anchor = pendingAnchorRef.current || readingAnchorRef.current;
    pendingAnchorRef.current = null;
    if (anchor) {
      const card = el.querySelector<HTMLElement>(`.nx-as-block[data-key="${escapeAttr(anchor.key)}"]`);
      if (card) {
        const rect = card.getBoundingClientRect();
        if (rect.height > 0) {
          const newTop = rect.top - el.getBoundingClientRect().top;
          const delta = newTop - anchor.top;
          if (Math.abs(delta) >= 1 && (el.scrollTop > 0 || delta > 0)) {
            el.scrollTop = Math.max(0, el.scrollTop + delta);
          }
        }
      }
    }
    readingAnchorRef.current = measureVisibleAnchor();
  });

  // 从别处（看板 ask 卡 / 回退）跳到具体某一张卡时，自动展开并滚到视野内
  useEffect(() => {
    if (!focusKey || focusedOnce.current === focusKey || !st) return;
    const el = scrollRef.current?.querySelector<HTMLElement>(`[data-key="${escapeAttr(focusKey)}"]`);
    if (el) {
      focusedOnce.current = focusKey;
      el.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [focusKey, st, settledVisible]);

  const isCardExpanded = (g: Thread): boolean => {
    if (g.key === focusKey || continuing?.key === g.key) return true;
    const manual = expandedKeys[g.key];
    if (manual !== undefined) return manual;
    if (Object.prototype.hasOwnProperty.call(seededExpandedRef.current, g.key)) {
      return seededExpandedRef.current[g.key]!;
    }
    const def = (consults.byThread.get(g.key)?.some((c) => c.state === "running") ?? false)
      || (() => {
        const k = st ? asThreadState(g, st, taskLookup).key : "done";
        return k === "ask" || k === "bad" || k === "warn";
      })();
    seededExpandedRef.current[g.key] = def;
    return def;
  };

  const markLocalCardSeen = (g: Thread) => {
    setLocalSeenKeys((prev) => {
      if (prev.has(g.key)) return prev;
      const next = new Set(prev);
      next.add(g.key);
      return next;
    });
  };

  const archiveThread = async (g: Thread, archived: boolean, undoScope?: { taskIds?: string[]; roomIds?: string[] }) => {
    captureCardAnchor(undefined, g.key);
    const prevAs = assistant.value;
    const prevWork = workItems.value;
    const unreadIdsToMark = archived ? unreadWorkIdsFor(g) : [];
    const cur = assistant.value;
    if (cur) {
      const nextMap = { ...(cur.archivedThreads || {}) };
      if (archived) {
        const nowIso = new Date().toISOString();
        nextMap[g.key] = g.lastTs && g.lastTs > nowIso ? g.lastTs : nowIso;
      } else {
        delete nextMap[g.key];
      }
      assistant.value = { ...cur, archivedThreads: nextMap };
    }
    const curWork = workItems.value;
    if (curWork) {
      const askId = `as:${g.key}`;
      workItems.value = {
        ...curWork,
        items: curWork.items.map((it) => (it.id === askId ? { ...it, seen: archived, fresh: !archived } : it)),
      };
    }
    const optimisticWork = workItems.peek(), optimisticAs = assistant.peek();
    const body: Record<string, unknown> = { threadId: g.key, archived };
    if (!archived && undoScope) {
      if (undoScope.taskIds) body.taskIds = undoScope.taskIds;
      if (undoScope.roomIds) body.roomIds = undoScope.roomIds;
    }
    const r = await postResult<{ msg?: string; syncedTaskIds?: string[]; syncedRoomIds?: string[] }>("/api/assistant/archive", body);
    if (!r.ok) {
      // 归档期间收到新看板或新对话时，失败只能撤销仍是本次乐观更新的那一份。
      if (prevAs && assistant.peek() === optimisticAs) assistant.value = prevAs;
      if (prevWork && workItems.peek() === optimisticWork) workItems.value = prevWork;
      toast(t(r.msg || "操作失败"), "bad");
      await Promise.all([refreshAssistant(), refreshWork()]);
      return;
    }
    if (archived) {
      markLocalCardSeen(g);
      if (unreadIdsToMark.length > 0) void markSeen(unreadIdsToMark);
      setExpandedKeys((p) => (p[g.key] ? { ...p, [g.key]: false } : p));
      if (continuing?.key === g.key) setContinuing(null);
    }
    const syncedTasks = Array.isArray(r.syncedTaskIds) ? r.syncedTaskIds : [];
    const syncedRooms = Array.isArray(r.syncedRoomIds) ? r.syncedRoomIds : [];
    if (syncedTasks.length || syncedRooms.length) {
      applySyncedArchiveState(syncedTasks, syncedRooms, !archived);
      void loadArchivedIndex(true);
    }
    if (archived) {
      toast(t("已归档「{0}」", (threadBriefTitle(g) || g.key).slice(0, 16)), "info", {
        label: t("撤销"),
        run: () => void archiveThread(g, false, { taskIds: syncedTasks, roomIds: syncedRooms }),
      });
    } else {
      toast(t("已恢复到工作中"));
    }
    reloadRoleViews();
    const jobs: Promise<unknown>[] = [refreshAssistant(), refreshWork()];
    if (recentLoaded.value) jobs.push(refreshRecent(true));
    if (archivedRecentLoaded.value) jobs.push(refreshArchivedRecent(true));
    await Promise.all(jobs);
  };

  const archiveRoleCard = async (it: WorkItemX) => {
    const sid = archiveTargetId(it);
    const r = await archiveMatters([sid], false);
    if (!r.ok) { toast(t(r.msg || "没归档成"), "bad"); return; }
    reloadRoleViews();
    void Promise.all([refreshWork(), refreshRecent(true)]);
    toast(t("已归档「{0}」", (headlineOf(it) || it.id).slice(0, 16)), "info", {
      label: t("撤销"),
      run: () => void archiveMatters([sid], true).then(() => { reloadRoleViews(); void Promise.all([refreshWork(), refreshRecent(true)]); }),
    });
  };

  const toggleExpand = (key: string, pinOpen?: boolean) => {
    const target = threads.find((x) => x.key === key);
    if (pinOpen) {
      orderMetaRef.current.interacted = true;
      if (target) markLocalCardSeen(target);
      setExpandedKeys((p) => (p[key] ? p : { ...p, [key]: true }));
      return;
    }
    if (!target) return;
    captureCardAnchor(key);
    const cur = isCardExpanded(target);
    if (!cur) markLocalCardSeen(target);
    if (cur && continuing?.key === key) setContinuing(null);
    setExpandedKeys((p) => ({ ...p, [key]: !cur }));
  };

  const startContinue = (g: Thread) => {
    captureCardAnchor(g.key);
    setComposerOpen(false);
    setExpandedKeys((p) => ({ ...p, [g.key]: true }));
    setContinuing({ key: g.key, title: threadBriefTitle(g) });
    requestAnimationFrame(() => {
      const box = scrollRef.current?.querySelector<HTMLElement>(`[data-inline-reply="${escapeAttr(g.key)}"]`);
      const ta = box?.querySelector<HTMLTextAreaElement>("textarea");
      if (ta) {
        ta.focus({ preventScroll: true });
        const sc = scrollRef.current;
        if (sc && box) {
          const sr = sc.getBoundingClientRect(), br = box.getBoundingClientRect();
          if (br.bottom > sr.bottom - 8 || br.top < sr.top + 8) box.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
        }
      } else {
        focusComposer();
      }
    });
  };

  const openNewCard = (sample?: string) => {
    pendingAnchorRef.current = null;
    readingAnchorRef.current = null;
    setContinuing(null);
    setComposerOpen(true);
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
      const ta = scrollRef.current?.querySelector<HTMLTextAreaElement>(".nx-bento-composer textarea");
      if (ta) {
        if (sample) { ta.value = sample; ta.dispatchEvent(new Event("input", { bubbles: true })); }
        ta.focus();
      } else {
        focusComposer();
      }
    });
  };

  const renderedTaskIds = new Set(threads.flatMap((g) => threadTaskIds(g)));
  // 主对话「全部工作中」视图：纳入未被主助手事卡覆盖的活跃角色直派会话（排除 PR / 静默例行 / 协作室 / 子任务 / 已归档）
  const directRoleItems = visibleWorkItems(workItems.value?.items as WorkItemX[] | undefined).filter((it) => {
    if (it.kind === "pr" || it.kind === "ask" || it.room) return false;
    if (it.automated && it.column !== "needs-you") return false;
    if (!isRep(it)) return false;
    if (it.collaboration && it.collaboration.rootTaskId !== it.id) return false;
    const sid = it.links?.sessionId || it.id;
    if (renderedTaskIds.has(it.id) || renderedTaskIds.has(sid)) return false;
    if (isArchivedNow(sid, it.lastAt)) return false;
    return true;
  });
  const roleIsPending = (it: WorkItemX) => it.column === "needs-you" || it.pending > 0;
  const roleIsRunning = (it: WorkItemX) => it.column === "running";
  const roleIsUnread = (it: WorkItemX) => it.column === "done" && !it.seen && !it.failed && it.acts.includes("seen");
  const filteredRoleItems = deskScope !== "all"
    ? []
    : directRoleItems
      .filter((it) => {
        if (filter === "ask") return roleIsPending(it);
        if (filter === "run") return roleIsRunning(it);
        if (filter === "new") return roleIsUnread(it);
        return true;
      })
      .sort((a, b) => {
        const pa = roleIsPending(a) ? 0 : roleIsRunning(a) ? 1 : roleIsUnread(a) ? 2 : 3;
        const pb = roleIsPending(b) ? 0 : roleIsRunning(b) ? 1 : roleIsUnread(b) ? 2 : 3;
        return pa - pb || (b.lastAt || 0) - (a.lastAt || 0);
      });
  const isRoleCardExpanded = (it: WorkItemX) => {
    const manual = roleExpandedKeys[it.id];
    if (manual !== undefined) return manual;
    return roleIsPending(it);
  };
  const toggleRoleCardExpand = (id: string) => {
    const it = directRoleItems.find((x) => x.id === id);
    if (!it) return;
    const cur = isRoleCardExpanded(it);
    setRoleExpandedKeys((prev) => ({ ...prev, [id]: !cur }));
  };

  const asN = st ? asCounts(threads, st, seenAt, taskLookup, unreadTaskIds, localSeenKeys) : { all: 0, run: 0, ask: 0, new: 0 };
  const activeAsCount = activeThreads.length;
  const allWorkingScopeCount = activeAsCount + directRoleItems.length;
  const n = deskScope === "all"
    ? {
        all: asN.all + directRoleItems.length,
        ask: asN.ask + directRoleItems.filter(roleIsPending).length,
        run: asN.run + directRoleItems.filter(roleIsRunning).length,
        new: asN.new + directRoleItems.filter(roleIsUnread).length,
      }
    : asN;
  const hasAnyDeskCards = threads.length > 0 || (deskScope === "all" && directRoleItems.length > 0);
  const hasAnyFilteredCards = shown.length > 0 || filteredRoleItems.length > 0;

  const choose = async (askId: string, roleId: string) => {
    const r = await postResult<{ msg?: string }>("/api/assistant/choose", { askId, roleId });
    toast(t(r.msg || (r.ok ? "已派出" : "没派出去")), r.ok ? "info" : "bad");
    await Promise.all([pollAssistant(), refreshWork()]);
  };
  const resend = async (id: string) => {
    const m = st?.messages.find((x) => x.id === id); if (!m) return;
    const cmid = resendIds.get(id) || mutationId();
    resendIds.set(id, cmid);
    const r = await postResult<{ msg?: string }>("/api/assistant/send", { text: m.text, clientMutationId: cmid, resendOf: id });
    if (r.ok) resendIds.delete(id);
    toast(r.ok ? t("已重发") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await pollAssistant();
  };
  const answer: OnAnswer = async (askId, text, picks) => {
    const cmid = answerIds.get(askId) || mutationId();
    answerIds.set(askId, cmid);
    const ownerCard = threads.find((g) => g.items.some((m) => m.askUser?.id === askId));
    if (ownerCard) setExpandedKeys((p) => ({ ...p, [ownerCard.key]: true }));
    const r = await postResult<{ msg?: string }>("/api/assistant/send", { text, clientMutationId: cmid, answers: { askId, picks } });
    if (r.ok) { answerIds.delete(askId); setFilter("all"); }
    toast(r.ok ? t(r.msg === "这张卡已经答过了" ? r.msg : "已提交") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await pollAssistant();
    return r.ok;
  };

  const controls = visibleTurnControls(st);
  const waiting = controls.filter(c => c.active?.waiting).map(c => c.active!.commandId).join("|");
  useEffect(() => { if (waiting) void refreshPending(); }, [waiting]);
  const hasTurn = controls.length > 0;
  const busy = hasTurn || (st?.busy || []).length > 0;

  const shareContext = (messages = st?.messages || []) => ({
    messages: messages.map((x) => ({ role: x.role, text: x.text, ts: x.ts, images: (x.images || []).map((i) => i.file) })),
  });
  const share = async (customMsgs?: AssistantMsg[]) => {
    const range = shareRange || currentRange(); shareRange = null;
    try {
      const m = await import("../share/ShareSheet.tsx");
      m.openShare({ ...shareContext(customMsgs), range });
    } catch (e) { toastImportError("分享没载进来：{0}", e); }
  };
  const saveRename = async () => {
    const next = draftName.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!next) { setRenaming(false); return; }
    setRenamingBusy(true);
    const r = await postResult<{ assistantName?: string; msg?: string }>("/api/assistant/name", { name: next });
    setRenamingBusy(false);
    if (!r.ok) { toast(t(r.msg || "改名失败"), "bad"); return; }
    const finalName = r.assistantName || next;
    setAssistantName(finalName);
    if (daemonState.value) daemonState.value = { ...daemonState.value, assistantName: finalName };
    setRenaming(false);
    toast(t("已改名为「{0}」", finalName));
  };

  const asBot = botForAssistant();
  const larkEnabled = larkBots.value?.enabled === true;
  useEffect(() => { ensureLarkBotsLoaded(); }, []);

  const showNewCardEditor = composerOpen || (!!st && !hasAnyDeskCards) || (!!st?.breaker && !continuing);

  const sendReplyToThread = async (threadKey: string, ...[text, imgs, cmid, engine, uploadScope]: Parameters<ComposerSend>) => {
    const res = await sendToAssistant(text, cmid, imgs, threadKey, engine, uploadScope);
    if (res.ok) {
      setContinuing(null);
      setFilter("all");
      setExpandedKeys((p) => ({ ...p, [threadKey]: true }));
    }
    await Promise.all([refreshAssistant(), refreshWork()]);
    if (res.ok) {
      resetCardOrder(false);
      requestAnimationFrame(() => {
        const card = scrollRef.current?.querySelector<HTMLElement>(`.nx-as-block[data-key="${escapeAttr(threadKey)}"]`);
        card?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
      });
    }
    return res.ok;
  };

  const focusedThread = focusKey ? findFocusedThread(threads, focusKey) : null;

  // 从通知刚跳入一张新事卡时，本地缓存的 assistant 可能尚未轮询到最新一条：先补拉一次，避免误报「找不到这张事卡」
  useEffect(() => {
    if (!focusKey || threadKey) { refreshedFocusKey.current = ""; setFocusRefreshing(false); return; }
    if (focusedThread) { setFocusRefreshing(false); return; }
    if (!st || refreshedFocusKey.current === focusKey) return;
    refreshedFocusKey.current = focusKey;
    let alive = true;
    setFocusRefreshing(true);
    void refreshAssistant().finally(() => { if (alive) setFocusRefreshing(false); });
    return () => { alive = false; };
  }, [focusKey, threadKey, st, !!focusedThread]);

  if (focusKey) {
    const focused = focusedThread;
    if (!st || (focusRefreshing && !focused)) {
      return (
        <section class="nx-item nx-assistant nx-as-focus" aria-label={assistantName()}>
          <div class="nx-main nx-scroll"><div class="nx-main-col">
            {threadFailed ? <div class="nx-state" data-state="error" role="alert">
              {t("话题加载失败，请重试")} <button type="button" class="nx-link" onClick={() => retryThread((n) => n + 1)}>{t("重试")}</button>
            </div> : assistantError.value
              ? <div class="nx-state" data-state="error">{t("主助手暂时无法载入：{0}", assistantError.value)}</div>
              : <ListSkeleton rows={4} variant="two" label={t("正在载入…")} />}
          </div></div>
        </section>
      );
    }
    if (!focused) {
      return (
        <section class="nx-item nx-assistant nx-as-focus" aria-label={assistantName()}>
          <div class="nx-main nx-scroll"><div class="nx-main-col">
            <div class="nx-state">
              <div>{t("找不到这张事卡，可能已被清理")}</div>
              <div style="margin-top:10px">
                <button type="button" class="nx-btn sm" onClick={() => navigate({ item: "assistant", turn: null, drawer: null })}>{t("返回 {0}", assistantName())}</button>
              </div>
            </div>
          </div></div>
        </section>
      );
    }
    return (
      <FocusedCardView
        key={focused.key}
        g={focused}
        st={st}
        seenAt={seenAt}
        localSeenKeys={localSeenKeys}
        consults={consults.byThread.get(focused.key)}
        asking={asking}
        onSendReply={sendReplyToThread}
        onChoose={(a, r) => void choose(a, r)}
        onResend={(id) => void resend(id)}
        onAnswer={answer}
        onArchive={(th, arch) => void archiveThread(th, arch)}
        onShare={(msgs) => void share(msgs)}
      />
    );
  }

  const renderCard = (g: Thread) => (
    <BentoCard
      key={g.key}
      g={g}
      st={st!}
      seenAt={seenAt}
      localSeenKeys={localSeenKeys}
      focus={false}
      expanded={isCardExpanded(g)}
      continuing={continuing?.key === g.key}
      consults={consults.byThread.get(g.key)}
      onToggleExpand={toggleExpand}
      onContinue={startContinue}
      onCancelContinue={() => { captureCardAnchor(g.key); setContinuing(null); }}
      onSendReply={sendReplyToThread}
      onChoose={(a, r) => void choose(a, r)}
      onResend={(id) => void resend(id)}
      onAnswer={answer}
      onArchive={(th, arch) => void archiveThread(th, arch)}
    />
  );

  return (
    <section class="nx-item nx-assistant nx-as-bento" aria-labelledby="nx-item-title">
      <div
        class="nx-chat nx-main"
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (!el) return;
          if (el.scrollTop > 4) orderMetaRef.current.interacted = true;
          readingAnchorRef.current = measureVisibleAnchor();
        }}
      >
        <div class="nx-bento-shell">
          {/* 掌柜迎宾头牌（方案 B） */}
          <header class="nx-item-head nx-as-hero">
            <div class="nx-as-hero-top">
              <div class="nx-as-hero-id">
                <BackButton />
                <div class="nx-as-shiba-av">
                  <img src="/achai.png" alt="" width="46" height="46" />
                  {n.ask > 0 && <span class="nx-as-shiba-badge mono" aria-label={t("{0} 件等你拍板", n.ask)}>{n.ask}</span>}
                </div>
                <div class="nx-as-hero-copy">
                  <div class="nx-as-hero-title-row">
                    {renaming ? (
                      <form class="nx-rename-inline" onSubmit={(e) => { e.preventDefault(); void saveRename(); }}>
                        <input
                          type="text"
                          class="nx-rename-input"
                          maxLength={40}
                          value={draftName}
                          placeholder={t("输入管家称呼")}
                          aria-label={t("管家称呼")}
                          disabled={renamingBusy}
                          autoFocus
                          onInput={(e) => setDraftName((e.currentTarget as HTMLInputElement).value)}
                          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setRenaming(false); } }}
                        />
                        <button type="submit" class="nx-btn sm primary" disabled={renamingBusy}>{t("保存")}</button>
                        <button type="button" class="nx-btn sm ghost" disabled={renamingBusy} onClick={() => setRenaming(false)}>{t("取消")}</button>
                      </form>
                    ) : (
                      <h1 id="nx-item-title" class="nx-as-hero-title">{t("{0} 主对话", assistantName())}</h1>
                    )}
                    <span class="nx-chip">{deskScope === "all" ? t("全部工作中总览") : t("仅主对话事卡")}</span>
                    {st?.mode === "simple" && <span class="nx-chip nx-as-mode" title={t(SIMPLE_WHY)} aria-label={t("简化模式：{0}", t(SIMPLE_WHY))}>{t("简化模式")}</span>}
                  </div>
                  {hasAnyDeskCards ? (
                    <div class="nx-as-hero-stats" role="group" aria-label={t("按状态筛")}>
                      <button type="button" class="nx-as-stat-btn" data-tone="ask" data-on={filter === "ask" ? "true" : undefined} disabled={!n.ask && filter !== "ask"}
                        onClick={() => setFilter(filter === "ask" ? "all" : "ask")}><b class="mono">{n.ask}</b> {t("件待处理")}</button>
                      <button type="button" class="nx-as-stat-btn" data-tone="run" data-on={filter === "run" ? "true" : undefined} disabled={!n.run && filter !== "run"}
                        onClick={() => setFilter(filter === "run" ? "all" : "run")}><b class="mono">{n.run}</b> {t("件进行中")}</button>
                      <button type="button" class="nx-as-stat-btn" data-tone="new" data-on={filter === "new" ? "true" : undefined} disabled={!n.new && filter !== "new"}
                        onClick={() => setFilter(filter === "new" ? "all" : "new")}><b class="mono">{n.new}</b> {t("件未读新结论")}</button>
                      {filter !== "all" && (
                        <button type="button" class="nx-link" onClick={() => setFilter("all")}>{t("看全部")}</button>
                      )}
                      {orderDrifted && (
                        <button type="button" class="nx-link nx-as-reorder" data-act="reorder-cards" title={t("按最新状态重新排序卡片")} onClick={() => resetCardOrder(false)}>
                          {t("按状态重排")}
                        </button>
                      )}
                    </div>
                  ) : (
                    <div class="nx-as-hero-sub">{t("主助手 · 你说事，它派给合适的角色；拿不准找谁才问你")}</div>
                  )}
                </div>
              </div>
              <div class="nx-as-hero-acts">
                <div class="nx-scope-seg" role="group" aria-label={t("主对话范围")}>
                  <button
                    type="button"
                    data-desk-scope="all"
                    data-on={deskScope === "all" ? "true" : undefined}
                    aria-pressed={deskScope === "all"}
                    onClick={() => { setDeskScope("all"); saveDeskScope("all"); }}
                  >
                    {t("全部工作中 ({0})", allWorkingScopeCount)}
                  </button>
                  <button
                    type="button"
                    data-desk-scope="assistant"
                    data-on={deskScope === "assistant" ? "true" : undefined}
                    aria-pressed={deskScope === "assistant"}
                    onClick={() => { setDeskScope("assistant"); saveDeskScope("assistant"); }}
                  >
                    {t("仅主对话 ({0})", activeAsCount)}
                  </button>
                </div>
                {!renaming && (
                  <button type="button" class="nx-btn sm ghost" data-act="rename-assistant" title={t("自定义管家称呼")}
                    onClick={() => { setDraftName(assistantName()); setRenaming(true); }}>{t("改名")}</button>
                )}
                <button
                  type="button"
                  class="nx-btn sm ghost nx-lb-btn"
                  data-act="assistant-lark-bind"
                  title={asBot ? t("管理主助手绑定的飞书机器人") : t("为主助手快捷绑定飞书机器人")}
                  onClick={() => setLarkBindOpen(true)}
                >
                  {asBot && <span class="nx-lb-dot" data-on={asBot.enabled && larkEnabled ? "true" : undefined} aria-hidden="true" />}
                  <span>{asBot ? t("飞书 · {0}", asBot.label || asBot.profile) : t("绑定飞书")}</span>
                </button>
                {threads.length > 0 && (
                  <button type="button" class="nx-btn sm ghost" title={t("点选几条消息（或先在对话里划选一段），生成一张分享图片")}
                    onMouseDown={() => { shareRange = currentRange(); }} onClick={() => void share()}>{t("分享")}</button>
                )}
                {roomsLabEnabled() && (
                  <button
                    type="button"
                    class="nx-btn sm"
                    data-act="new-room"
                    title={t("新建多角色协作室（需求 → 研发 → 独立验收 → 一键交付）")}
                    onClick={() => navigate({ item: "new:room", turn: null })}
                  >
                    <span>{t("协作室")}</span>
                  </button>
                )}
                <button
                  type="button"
                  class="nx-btn nx-as-newcard"
                  data-act="new-card"
                  aria-expanded={showNewCardEditor}
                  onClick={() => {
                    if (composerOpen && hasAnyDeskCards && !st?.breaker) setComposerOpen(false);
                    else openNewCard();
                  }}
                >
                  <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" /></svg>
                  <span>{t("新开事卡")}</span>
                </button>
              </div>
            </div>
          </header>

          {/* 全局运行态提示（熔断、排队/停止控制、正在问某角色） */}
          {(st?.breaker || hasTurn || asking.length > 0) && (
            <div class="nx-as-notices">
              {st?.breaker && !showNewCardEditor && !continuing && <BreakerNotice key={st.breaker.incidentId} incident={st.breaker} refresh={() => { void refreshAssistant(); void refreshWork(); }} />}
              {st && controls.map(c => <TurnControls key={c.active?.commandId || c.stalled?.commandId || c.queued[0]?.queueId} state={st} control={c} />)}
              {asking.length > 0 && <div class="nx-as-asking" role="status">{t("正在问 {0}…", joinNames(asking))}</div>}
            </div>
          )}

          {/* 桌面双栏 Bento 卡片墙（手机端自动单栏） */}
          <div class="nx-bento-grid">
            {showNewCardEditor && (
              <div class="nx-bento-composer" data-span="2">
                <div class="nx-bento-composer-hd">
                  <b>{t("新开一张事卡")}</b>
                  <span class="nx-dim">{t("交给 {0} 判断派发，支持粘贴或拖入图片和文件", assistantName())}</span>
                  <span class="nx-spacer" />
                  {threads.length > 0 && !st?.breaker && (
                    <button type="button" class="nx-btn sm ghost" data-act="close-new-card" onClick={() => setComposerOpen(false)}>{t("收起")}</button>
                  )}
                </div>
                <Composer
                  item={pseudoItem("assistant", assistantName())}
                  target={{ kind: "assistant" }}
                  dev={null}
                  breaker={st?.breaker}
                  onBreakerReset={() => { setComposerOpen(true); void refreshAssistant(); void refreshWork(); }}
                  placeholder={t("跟 {0} 说要办的事（Enter 发送，Shift+Enter 换行）", assistantName())}
                  onSend={async (text, imgs, cmid, engine, uploadScope) => {
                    const res = await sendToAssistant(text, cmid, imgs, undefined, engine, uploadScope);
                    if (res.ok) {
                      pendingAnchorRef.current = null;
                      readingAnchorRef.current = null;
                      setComposerOpen(false);
                      setFilter("all");
                      scrollRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
                    }
                    await refreshAssistant();
                    return res.ok;
                  }}
                />
              </div>
            )}

            {!st ? (
              <div data-span="2">
                {assistantError.value
                  ? <div class="nx-state" data-state="error">{t("主助手暂时无法载入：{0}", assistantError.value)}</div>
                  : <ListSkeleton rows={5} variant="two" label={t("正在载入…")} />}
              </div>
            ) : !hasAnyDeskCards ? (
              <div data-span="2" class="nx-bento-empty">
                <WelcomeCard breaker={st.breaker} />
              </div>
            ) : !hasAnyFilteredCards ? (
              <div data-span="2" class="nx-state">{t("这一类现在没有")}</div>
            ) : (
              <>
                {activeThreads.length > 0 || filteredRoleItems.length > 0 ? (
                  <>
                    {activeThreads.map(renderCard)}
                    {filteredRoleItems.map((it) => (
                      <WorkBentoCard
                        key={`work:${it.id}`}
                        item={it}
                        expanded={isRoleCardExpanded(it)}
                        onToggleExpand={toggleRoleCardExpand}
                        onArchive={(item) => void archiveRoleCard(item)}
                      />
                    ))}
                  </>
                ) : (
                  settledThreads.length > 0 && filter === "all" && (
                    <div data-span="2" class="nx-state">{t("主对话已清空，需要时点「新开事卡」或展开下方已归档记录")}</div>
                  )
                )}
                {settledThreads.length > 0 && filter === "all" && (
                  <button
                    type="button"
                    class="nx-bento-settled-toggle"
                    data-span="2"
                    data-act="toggle-settled"
                    aria-expanded={settledVisible}
                    onClick={() => setShowSettled((v) => !v)}
                  >
                    <span class="nx-sb-chev" data-open={settledVisible ? "true" : undefined} aria-hidden="true">
                      <svg viewBox="0 0 12 12"><path d="M4.25 2.5 7.75 6l-3.5 3.5" /></svg>
                    </span>
                    <span>{t("已归档事卡（{0}）", settledThreads.length)}</span>
                    <span class="nx-bento-settled-line" aria-hidden="true" />
                  </button>
                )}
                {settledVisible && settledThreads.map(renderCard)}
              </>
            )}

            {roomsLabEnabled() && (workItems.value?.items || []).filter((it) => !!it.room).map((rm) => {
              const info = rm.room!;
              const prog = formatRoomProgress({
                status: info.status,
                participantCount: info.participantCount,
                autoHops: info.autoHops,
                maxAutoHops: info.maxAutoHops,
              }, t);
              const stateText = rm.reason ? t(rm.reason) : roomStatusLabel(info.status, t);
              return (
                <div key={rm.id} data-span="2">
                  <button
                    type="button"
                    class="nx-rm-wall-card"
                    data-needs={rm.column === "needs-you" ? "true" : undefined}
                    onClick={() => navigate({ item: rm.id, turn: null })}
                  >
                    <div class="nx-rm-wall-hd">
                      <span class="nx-chip">{t("协作室")}</span>
                      {rm.who.project && <span class="nx-chip">{rm.who.project}</span>}
                      <span>{stateText}</span>
                      <span class="nx-spacer" />
                      {prog.autoHopBadge
                        ? <span class="mono nx-rm-hops" data-warn={prog.autoHopBadge.warn ? "true" : undefined} title={prog.autoHopBadge.title}>{prog.autoHopBadge.text}</span>
                        : <span class="mono">{prog.seatsText}</span>}
                    </div>
                    <div class="nx-rm-wall-title">{rm.headline || rm.title}</div>
                    {rm.conclusion && <div class="nx-rm-wall-sum">{rm.conclusion}</div>}
                  </button>
                </div>
              );
            })}
            {st && assistantError.value && <div data-span="2" class="nx-stale">{t("刷新失败，下面是上一次拿到的内容：{0}", assistantError.value)}</div>}
            {busy && !hasTurn && !st?.breaker && (
              <div data-span="2" class="nx-live-line" data-state="run">
                <span class="nx-live-row"><span class="nx-live-dot" aria-hidden="true" /><b>{t("正在安排")}</b><span class="nx-live-now">{t("看看交给谁")}</span></span>
              </div>
            )}
            {st && consults.other.length > 0 && <div data-span="2"><ConsultCard list={consults.other} other /></div>}
          </div>
        </div>
        <SelectionShare
          key={`${itemId}|${filter}`}
          scroll={scrollRef}
          context={() => shareContext(shown.flatMap((g) => (g.turns?.length ? g.turns : [{ user: g.user, items: g.items }]).flatMap(({ user, items }) => user ? [user, ...items] : items)))}
        />
      </div>
      {controls.map(c => c.active?.sessionId && <Dock key={c.active.sessionId} sessionId={c.active.sessionId} includeDecisions onDecided={() => { void refreshAssistant(); }} />)}
      {larkBindOpen && (
        <LazyLarkBotModal
          target={{ kind: "assistant" }}
          targetName={assistantName()}
          editing={asBot}
          onClose={() => setLarkBindOpen(false)}
        />
      )}
    </section>
  );
}

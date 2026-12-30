// 新会话只提供一个草稿。as:<id> 展示这一项的完整历史，只有本页刚发出的单派发会自动交给执行会话。
import { Fragment } from "preact";
import { signal, useComputed } from "@preact/signals";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { focusFor, type SearchFocus } from "../palette/focus.ts";
import { useLocate } from "../palette/locate.ts";
import { ApiError, getJSON, mutationId, postResult } from "../api.ts";
import { assistant, assistantError, refreshAssistant, watchAssistant } from "./store.ts";
import { TurnControls } from "./TurnControls.tsx";
import { lang, t } from "../i18n.ts";
import { formatImportError, toastImportError } from "../lazy.tsx";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate, route, type Route } from "../router.ts";
import { assistantDecisionsFor, refreshPending } from "../state/decisions.ts";
import { roomsLabEnabled } from "../state/labs.ts";
import { toast } from "../state/toast.ts";
import { recentLoaded, refreshRecent, refreshWork, workItems } from "../state/work.ts";
import { formatTime } from "../time.ts";
import type { AskPick, AssistantActivity, AssistantMsg, AssistantState, DecisionView } from "../types.ts";
import {
  applySyncedArchiveState,
  archivedRecentLoaded,
  canArchiveItem,
  loadArchivedIndex,
  refreshArchivedRecent,
  reloadRoleViews,
} from "../role-workspace/store.ts";
import { FileAttachmentCards, Md, Sq, uploadFileCards, UserText } from "../work/bits.tsx";
import { JumpLatest, useFollow } from "../work/follow.tsx";
import { BackButton } from "../work/BackButton.tsx";
import { QuoteButton, QuotePreview, ReplyScope } from "../work/ReplyQuote.tsx";
import { Composer, focusComposer, type ComposerSend } from "../work/Composer.tsx";
import { Dock } from "../work/Dock.tsx";
import { Collaboration } from "../work/Collaboration.tsx";
import { assistantProgress } from "../work/collaboration-progress.ts";
import { SelectionShare } from "../share/selection-entry.ts";
import { roleColor } from "../work/list-model.ts";
import { openPicker, pickerOpen } from "../new/picker-state.ts";
import { getDraft } from "../work/drafts.ts";
import { singleHandoffTarget } from "./handoff.ts";
import { RoleAv } from "../roles/bits.tsx";
import { pseudoItem } from "../new/Draft.tsx";
import { kb } from "../new/uploads.ts";
import { sendToAssistant } from "../work/actions.ts";
import {
  activityByThread,
  activityForTurn,
  asThreads,
  asThreadState,
  askKeyOf,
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
  runningRoles,
  shiftMessageBody,
  threadBriefTitle,
  threadFollowUpPrompt,
  threadPrimaryRole,
  threadRoles,
  threadShiftTaskId,
  threadTaskIds,
  turnAutoFoldable,
  turnFoldSummary,
  visibleTurnControls,
  type TaskLookup,
  type Thread,
  type ThreadTurn,
} from "./model.ts";
import { assistantName, setAssistantName } from "../state/assistant-name.ts";
import { botForAssistant, ensureLarkBotsLoaded, larkBots } from "../lark/bots-store.ts";
import { LazyLarkBotModal } from "../lark/LarkBotModalHost.tsx";
import { daemonState } from "../state.ts";
import { WelcomeCard } from "./WelcomeCard.tsx";

function DeskArchiveIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.2" y="2.8" width="11.6" height="2.6" rx="0.8" />
      <path d="M3.2 5.4v7.2a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V5.4M6.3 8.6h3.4" />
    </svg>
  );
}

/** 派出去的任务现在怎样：看板上那张卡说了算（等你 + 有待批准 = pending） */
const taskLookup: TaskLookup = (id) => {
  const it = workItems.value?.items.find((x) => x.id === id || x.links?.sessionId === id);
  if (!it) return "";
  return it.column === "needs-you" ? (it.pending ? "pending" : "failed") : it.column === "running" ? "running" : "done";
};
const hhmm = (ts: string) => formatTime(ts, "short");

/** 判断主对话事卡是否关联了仍在运行或有待处理请求（非失败）的子任务/协作室，避免卡片侧误归档导致双侧失步 */
function hasActiveLinkedWork(g: Thread): boolean {
  const ids = new Set(threadTaskIds(g));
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

// 只在搜索直接命中历史回报时展开原文。平时的详情和续聊都留在执行会话。
function Report({ m, go, selected }: { m: AssistantMsg; selected?: SearchFocus; go: (taskId: string) => void }) {
  const r = m.report!;
  const status = ({ done: "有结论", interrupted: "被停掉了", unknown: "结果未知", cancelled: "没有下发" } as Record<string, string>)[r.outcome] || "没办成";
  return (
    <div class="nx-role-report" data-search-hit={!!selected || undefined} data-outcome={r.outcome}
      data-share-report={selected ? "" : undefined} data-role={selected ? "assistant" : undefined}>
      <div class="nx-rr-head">
        <b>{r.roleName || r.project || t("角色")}</b>
        <span class="nx-rr-st">{t(status)} · {hhmm(m.ts)}</span>
        {selected && <QuoteButton messageId={m.id} role="assistant" text={m.text} />}
        <button type="button" class="nx-link" onClick={() => go(r.taskId)}>{t("查看结果并继续 ›")}</button>
      </div>
      {selected && <Md outputFiles text={m.text} />}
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
  if (C) return <C card={m.askUser!} hint="也可以在下方输入框补充回答" onSubmit={(text, picks) => onAnswer(m.askUser!.id, text, picks)} />;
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
function RoleProposal({ m, go, onDispatch }: { m: AssistantMsg; go: (itemId: string) => void; onDispatch: (id: string) => void }) {
  const C = proposalCard.value;
  if (C) return <C key={m.roleProposal!.id} proposal={m.roleProposal!} go={go} onDispatch={onDispatch} />;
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

function TurnBody({ turn, st, consults, resolved, go, onChoose, onResend, onAnswer, onDispatch, match }: {
  match?: SearchFocus;
  turn: ThreadTurn; st: AssistantState; consults: AssistantActivity[]; resolved: ReadonlySet<string>;
  go: (taskId: string) => void;
  onChoose: (a: string, r: string) => void; onResend: (id: string) => void; onAnswer: OnAnswer; onDispatch: (id: string) => void;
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
            <div class="nx-cv-who"><b>{t("我")}</b><span class="mono">{hhmm(u.ts)}</span><QuoteButton messageId={u.id} role="user" text={u.text} /></div>
            {u.quote && <QuotePreview quote={u.quote} />}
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
        return isRealErrorMsg(m) && !m.roleProposal && !m.report ? <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-alert" data-kind="error" role="alert">{bodyText}
          {(m.delivery === "breaker-rejected" || m.delivery === "engine-rejected") && u && canRetry && <button type="button" class="nx-btn sm ghost" disabled={!!st.breaker} onClick={() => onResend(u.id)}>{t("重发")}</button>}
        </div>
        : isShiftAlertMsg(m) && !m.roleProposal ? <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-alert nx-as-shift-alert" data-kind="warning" role="status" data-share-report="" data-role="assistant">
            <QuoteButton messageId={m.id} role="assistant" text={bodyText} />
            <Md text={bodyText} class="nx-doc" />
          </div>
        : m.report ? <Report key={m.id} selected={m.id === matchId ? match : undefined} m={m} go={go} />
        : (
          <div key={m.id} data-search-hit={m.id === matchId || undefined} class="nx-msg" data-role="assistant">
            <Sq assistant name={assistantName()} />
            <div class="nx-cv-body">
              <div class="nx-cv-who"><b>{assistantName()}</b><span class="mono">{hhmm(m.ts)}</span>{m.mode === "simple" && <span class="nx-as-simple" title={t(SIMPLE_WHY)}>{t("简化模式")}</span>}
                {!m.askUser && !m.roleProposal && <QuoteButton messageId={m.id} role="assistant" text={bodyText} />}
              </div>
              {m.roleProposal ? <RoleProposal m={m} go={go} onDispatch={onDispatch} /> : m.askUser ? <AskUser m={m} onAnswer={onAnswer} /> : <Md outputFiles text={bodyText} class="nx-doc" />}
              {m.dispatch && <DispatchCard d={m.dispatch} go={go} />}
              {m.ask && <AskCard m={m} resolved={resolved.has(m.id)} onChoose={onChoose} />}
            </div>
          </div>
        );
      })}
    </>
  );
}

function ThreadView({
  g, st, consults, asking, decisions,
  onSendReply, onQuote, onChoose, onResend, onAnswer, onDispatch, onArchive, onShare,
}: {
  g: Thread; st: AssistantState;
  consults?: AssistantActivity[];
  asking: string[];
  decisions: DecisionView[];
  onQuote: () => void;
  onSendReply: (threadKey: string, ...message: Parameters<ComposerSend>) => Promise<boolean>;
  onChoose: (a: string, r: string) => void;
  onResend: (id: string) => void;
  onAnswer: OnAnswer; onDispatch: (id: string) => void;
  onArchive: (g: Thread, archived: boolean) => void;
  onShare: (msgs: AssistantMsg[]) => void;
}) {
  const [openTurns, setOpenTurns] = useState<Record<string, boolean>>({});
  const boardAskItem = workItems.value?.items.find((x) => x.id === `as:${g.key}`);
  // 读态与归档彻底解耦：仅依据服务端 archivedThreads 判断是否已归档，看过了绝不等于已归档
  const archived = isThreadArchived(g, st);
  const s = decisions.length ? { key: "ask", label: "本轮等待你决定" } : asThreadState(g, st, taskLookup);
  const canArchive = !archived && (s.key === "done" || s.key === "bad" || s.key === "warn") && !hasActiveLinkedWork(g);
  const resolved = new Set(st.resolvedAsks || []);
  const turns = g.turns?.length ? g.turns : [{ key: g.key, user: g.user, items: g.items, lastTs: g.lastTs }];
  const turnKeys = new Set(turns.map((x) => x.key));
  const controls = visibleTurnControls(st, turnKeys);
  const hasTurn = controls.length > 0;
  const go = (taskId: string) => navigate({ item: taskId, view: "chat", turn: null, drawer: null });
  const title = boardAskItem?.headline || threadBriefTitle(g);
  const rawPrompt = String(g.user?.text || "").replace(/\s+/g, " ").trim();
  const followUpPrompt = threadFollowUpPrompt(g);
  const roles = threadRoles(g);
  const roleInfo = roles[0] ?? threadPrimaryRole(g);
  const shiftTaskId = threadShiftTaskId(g);
  const firstMessage = g.user ?? g.items[0];
  const allCardMsgs = turns.flatMap(({ user, items }) => (user ? [user, ...items] : items));
  const shareable = allCardMsgs.filter((m) => !m.report);
  const dispatched = threadTaskIds(g);
  const parentId = `as:${g.key}`;
  const progress = !archived && dispatched.length > 1 ? assistantProgress(parentId, dispatched, g.items, workItems.value?.items || []) : null;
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
            <span class="nx-as-st" data-state={s.key}>{t(s.label, "queuedCount" in s ? s.queuedCount ?? 0 : 0)}</span>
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
          <button type="button" class="nx-btn sm ghost" onMouseDown={() => { shareRange = currentRange(); }} onClick={() => onShare(shareable)}>{t("分享")}</button>
        </div>
      </header>
      {progress && <Collaboration view={progress} selected={parentId} />}
      <ReplyScope scope={parentId} enabled={!decisions.length} focus={onQuote}>
      <div class="nx-chat nx-main" ref={focusScrollRef} onScroll={follow.onScroll} data-follow="">
        <div class="nx-chat-col nx-main-col nx-as-focus-col">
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
                  <TurnBody turn={turn} match={matched ? focus! : undefined} st={st} consults={activityForTurn(consults, turn.key, idx === 0, turnKeys)} resolved={resolved} go={go} onChoose={onChoose} onResend={onResend} onAnswer={onAnswer} onDispatch={onDispatch} />
                </Fragment>
              );
            })}
          </div>
          {(hasTurn || asking.length > 0) && (
            <div class="nx-as-notices">
              {controls.map(c => <TurnControls key={c.active?.commandId || c.stalled?.commandId || c.queued[0]?.queueId} state={st} control={c}
                hasDecision={decisions.some(d => d.sessionId === c.active?.sessionId || d.taskId === c.active?.sessionId)} />)}
              {asking.length > 0 && <div class="nx-as-asking" role="status">{t("正在问 {0}…", joinNames(asking))}</div>}
            </div>
          )}
          {assistantError.value && <div class="nx-stale">{t("刷新失败，下面是上一次拿到的内容：{0}", assistantError.value)}</div>}
        </div>
        <JumpLatest f={follow} />
        <SelectionShare key={`focus:${g.key}`} scroll={focusScrollRef} context={() => ({ messages: shareable.map((x) => ({ role: x.role, text: x.text, ts: x.ts, images: (x.images || []).map((i) => i.file) })) })} />
      </div>
      <Dock decisions={decisions} onDecided={() => { void refreshAssistant(); }} />
      <Composer
        key={`as-focus:${g.key}`}
        item={pseudoItem(`assistant:${g.key}`, assistantName())}
        target={{ kind: "assistant" }}
        dev={null}
        defaultEngine={st.replyEngine || {}}
        breaker={st.breaker}
        onBreakerReset={() => { void refreshAssistant(); void refreshWork(); }}
        above={<>
          {dispatched.length > 0 && (
            <div class="nx-as-recipient">
              <span>{t("发给 {0}", assistantName())}</span>
              {dispatched.length > 1
                ? <span class="nx-dim">{t("需要综合几项进展？继续问 {0}，或进入具体会话追问。", assistantName())}</span>
                : <button type="button" class="nx-link" onClick={() => go(dispatched[0])}>{t("打开完整会话 ›")}</button>}
            </div>
          )}
          {archived && (
              <div class="nx-rw-archived" role="status">
                <span>{t("这个会话已归档：对话保留，有新活动会自动回到工作中")}</span>
                <button type="button" class="nx-btn sm" data-act="focus-restore" onClick={() => onArchive(g, false)}>{t("恢复会话")}</button>
              </div>
          )}
        </>}
        busy={decisions.length > 0}
        placeholder={decisions.length ? t("先处理上面的请求，再追问…") : controls.some(c => c.active || c.queued.length) ? t("可以继续补充，消息会按顺序处理…") : t("接着这件事跟 {0} 说（Enter 发送，Shift+Enter 换行）", assistantName())}
        onSend={async (...message) => {
          const ok = await onSendReply(g.key, ...message);
          if (ok) follow.toBottom();
          return ok;
        }}
      />
      </ReplyScope>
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

function StartConversation({ itemId, st, onSend }: { itemId: string; st: AssistantState | null; onSend: ComposerSend }) {
  const [renaming, setRenaming] = useState(false);
  const [larkBindOpen, setLarkBindOpen] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);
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

  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const focus = () => section.current?.querySelector<HTMLTextAreaElement>("textarea.nx-input")?.focus();
    // A lazy page can finish loading after the user has already opened the picker.
    if (!pickerOpen.peek() && !document.querySelector('[aria-modal="true"],dialog[open]')) focus();
    addEventListener("nx-assistant-home", focus);
    return () => removeEventListener("nx-assistant-home", focus);
  }, []);
  return (
    <section ref={section} class="nx-item nx-draft nx-assistant nx-as-new" aria-label={t("新会话")}>
      <header class="nx-item-head">
        <BackButton />
        <div class="nx-item-titles">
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
            <h1 id="nx-item-title" class="nx-item-title">{assistantName()}</h1>
          )}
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
      </header>
      <div class="nx-scroll nx-as-start">
        <div class="nx-as-start-body">
          {st && !st.messages.length && !itemId.startsWith("new:consult:") ? (
            <WelcomeCard breaker={st.breaker} />
          ) : (
            <div class="nx-as-greeting">
              <img src="/achai.png" alt="" width="56" height="56" />
              <h2>{t("今天想做什么？")}</h2>
            </div>
          )}
          {assistantError.value && <div class="nx-stale" role="alert">{t("主助手暂时无法载入：{0}", assistantError.value)}</div>}
          <Composer
            startPage
            item={pseudoItem(itemId, assistantName())}
            target={{ kind: "assistant" }}
            dev={null}
            defaultEngine={daemonState.value?.assistantEngine || st?.replyEngine || {}}
            breaker={st?.breaker}
            onBreakerReset={() => { void refreshAssistant(); void refreshWork(); }}
            above={
              <div class="nx-as-recipient">
                <span>{t("发给 {0}", assistantName())}</span>
                {st?.mode === "simple" && <span class="nx-chip nx-as-mode" title={t(SIMPLE_WHY)}>{t("简化模式")}</span>}
                <span class="nx-spacer" />
                {roomsLabEnabled() && <>
                  <button type="button" class="nx-btn sm" data-act="new-workflow"
                    onClick={() => navigate({ item: "new:workflow", turn: null })}>{t("需求箱")}</button>
                  <button type="button" class="nx-btn sm" data-act="new-room"
                    onClick={() => navigate({ item: "new:room", turn: null })}>{t("新建协作室")}</button>
                </>}
                <button type="button" class="nx-btn sm" data-act="choose-role" onClick={openPicker}>{t("选角色")}</button>
              </div>
            }
            placeholder={t("告诉 {0} 你想做什么…", assistantName())}
            onSend={onSend}
          />
        </div>
      </div>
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

// 在发送返回前后都核对同一次页面访问。即使用户离开后又打开同一话题，也不能被旧请求带走。
type Handoff = { from: Route; id: string; revision: number };

export function AssistantView({ itemId }: { itemId: string }) {
  const threadKey = askKeyOf(itemId);
  useEffect(() => watchAssistant(), []);
  useEffect(() => {
    const onRefocus = () => {
      retryThread((n) => n + 1);
      void refreshAssistant();
      void refreshPending();
    };
    addEventListener("nx-route-refocus", onRefocus);
    return () => removeEventListener("nx-route-refocus", onRefocus);
  }, []);

  // 最近 200 条可能只含根锚点或裁短正文。单取完整话题，切换话题不复用旧请求。
  const focus = focusFor(itemId);
  const recentState = assistant.value;
  const [thread, setThread] = useState<{ key: string; state: AssistantState | null } | null>(null);
  const [threadRetry, retryThread] = useState(0);
  useEffect(() => {
    if (!threadKey) { setThread(null); return; }
    // 重试时清掉旧错误，刷新时保留已加载的完整话题及输入状态。
    setThread((old) => old?.key === threadKey && old.state ? old : null);
    const ctrl = new AbortController();
    void getJSON<AssistantState>(`/api/assistant?threadId=${encodeURIComponent(threadKey)}`, { signal: ctrl.signal })
      .then((state) => {
        if (!ctrl.signal.aborted) setThread({ key: threadKey, state });
      }, (err) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiError && err.status === 404) {
          setThread({ key: threadKey, state: { messages: [] } });
          return;
        }
        setThread((old) => old?.key === threadKey ? old : { key: threadKey, state: null });
        if (thread?.key === threadKey && thread.state) toast(t("话题加载失败，请重试"), "bad");
      });
    return () => ctrl.abort();
  }, [threadKey, recentState, focus, threadRetry]);
  const threadFailed = thread?.key === threadKey && thread.state === null;
  const st = threadKey ? (thread?.key === threadKey ? thread.state : null) : recentState;
  const focused = threadKey && st ? findFocusedThread(asThreads(st), threadKey) : null;
  const consults = focused ? activityByThread(st).byThread.get(focused.key) : undefined;
  const controls = focused ? visibleTurnControls(st, new Set(focused.turns.map((x) => x.key))) : [];
  const decisions = focused ? assistantDecisionsFor(focused.key, controls.flatMap(c => c.active?.sessionId ? [c.active.sessionId] : [])) : [];
  // 直接访问旧话题时，Runner 可能暂时不可达，待处理请求仍应能按话题找回。
  useEffect(() => { if (threadKey) void refreshPending(); }, [threadKey]);

  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const revision = useRef(0);
  useLayoutEffect(() => {
    // 追问草稿、选附件、填写提问卡、打开搜索或切到后台时，保留现场。
    const cancel = () => { revision.current++; };
    const events = ["input", "change", "pointerdown", "keydown", "paste", "drop", "visibilitychange"];
    for (const event of events) document.addEventListener(event, cancel, true);
    return () => {
      cancel();
      for (const event of events) document.removeEventListener(event, cancel, true);
    };
  }, []);
  const quoteHere = useCallback(() => {
    // 引用是留在这张卡继续聊的明确选择。即使随后取消引用，之前的派发也不再自动带走用户。
    revision.current++;
    setHandoff(null);
    focusComposer();
  }, []);
  const snapshot = () => ({ from: route.peek(), revision: revision.current });
  const current = (visit: Omit<Handoff, "id">) => visit.from === route.peek() && visit.revision === revision.current && !document.hidden && !focusFor(itemId);
  useEffect(() => {
    if (!handoff || !focused || !st || decisions.length || handoff.from.item !== itemId || !current(handoff)) return;
    const taskId = singleHandoffTarget(focused, st, handoff.id);
    if (!taskId || getDraft(`assistant:${focused.key}`) || document.querySelector(".nx-as-focus .nx-thumbs, .nx-as-focus .nx-composer .nx-quote")) return;
    setHandoff(null);
    navigate({ item: taskId, view: "chat", turn: null, drawer: null }, { replace: true });
    void refreshWork();
  }, [st, handoff, itemId, decisions.length]);

  const send = async (key: string, ...[text, imgs, cmid, engine, uploadScope, quote]: Parameters<ComposerSend>) => {
    if (!imgs.length && !uploadScope && /^\/(new|clear)$/.test(text.trim())) {
      navigate({ item: "assistant", turn: null, drawer: null });
      if (!key) focusComposer();
      return true;
    }
    const visit = snapshot();
    const res = await sendToAssistant(text, cmid, imgs, key, engine, uploadScope, quote);
    if (!res.ok) return false;
    if (res.id && current(visit)) {
      if (!key) navigate({ item: `as:${res.id}`, turn: null, drawer: null }, { replace: true });
      setHandoff(quote ? null : { ...snapshot(), id: res.id });
    } else if (!key) {
      toast(t("会话已创建，请在列表中查看"));
    }
    void refreshAssistant();
    return true;
  };

  const archiveThread = async (g: Thread, archived: boolean, undoScope?: { taskIds?: string[]; roomIds?: string[] }) => {
    const prevAs = assistant.peek();
    if (prevAs) {
      const nextMap = { ...(prevAs.archivedThreads || {}) };
      if (archived) {
        const nowIso = new Date().toISOString();
        nextMap[g.key] = g.lastTs && g.lastTs > nowIso ? g.lastTs : nowIso;
      } else {
        delete nextMap[g.key];
      }
      assistant.value = { ...prevAs, archivedThreads: nextMap };
    }
    const optimisticAs = assistant.peek();
    const body: Record<string, unknown> = { threadId: g.key, archived };
    if (!archived && undoScope) {
      if (undoScope.taskIds) body.taskIds = undoScope.taskIds;
      if (undoScope.roomIds) body.roomIds = undoScope.roomIds;
    }
    const r = await postResult<{ msg?: string; syncedTaskIds?: string[]; syncedRoomIds?: string[] }>("/api/assistant/archive", body);
    if (!r.ok) {
      // 归档期间收到新看板或新对话时，失败只能撤销仍是本次乐观更新的那一份。
      if (prevAs && assistant.peek() === optimisticAs) assistant.value = prevAs;
      toast(t(r.msg || "操作失败"), "bad");
      await Promise.all([refreshAssistant(), refreshWork()]);
      return;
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

  const choose = async (askId: string, roleId: string) => {
    const visit = snapshot();
    const r = await postResult<{ msg?: string }>("/api/assistant/choose", { askId, roleId });
    toast(t(r.msg || (r.ok ? "已派出" : "没派出去")), r.ok ? "info" : "bad");
    if (r.ok && current(visit)) setHandoff({ ...visit, id: askId });
    await Promise.all([refreshAssistant(), refreshWork()]);
  };
  const resend = async (id: string) => {
    const m = st?.messages.find((x) => x.id === id); if (!m) return;
    const cmid = resendIds.get(id) || mutationId();
    resendIds.set(id, cmid);
    const visit = snapshot();
    const r = await postResult<{ id?: string; msg?: string }>("/api/assistant/send", { text: m.text, clientMutationId: cmid, threadId: focused?.key, resendOf: id });
    if (r.ok) resendIds.delete(id);
    if (r.ok && r.id && current(visit)) setHandoff(m.quote ? null : { ...visit, id: r.id });
    toast(r.ok ? t("已重发") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await refreshAssistant();
  };
  const answer: OnAnswer = async (askId, text, picks) => {
    const cmid = answerIds.get(askId) || mutationId();
    answerIds.set(askId, cmid);
    const visit = snapshot();
    const r = await postResult<{ id?: string; msg?: string }>("/api/assistant/send", { text, clientMutationId: cmid, threadId: focused?.key, answers: { askId, picks } });
    if (r.ok) answerIds.delete(askId);
    if (r.ok && r.id && r.msg !== "这张卡已经答过了" && current(visit)) setHandoff({ ...visit, id: r.id });
    toast(r.ok ? t(r.msg === "这张卡已经答过了" ? r.msg : "已提交") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await refreshAssistant();
    return r.ok;
  };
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

  if (!threadKey) return <StartConversation key={itemId} itemId={itemId} st={st} onSend={(...message) => send("", ...message)} />;
  if (!st) {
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
            <div>{t("找不到这段会话，可能已被清理")}</div>
            <div style="margin-top:10px">
              <button type="button" class="nx-btn sm" onClick={() => navigate({ item: "assistant", turn: null, drawer: null })}>{t("新会话")}</button>
            </div>
          </div>
        </div></div>
      </section>
    );
  }
  return (
    <ThreadView
      key={focused.key}
      g={focused}
      st={st}
      decisions={decisions}
      consults={consults}
      asking={runningRoles({ activity: consults })}
      onSendReply={send}
      onQuote={quoteHere}
      onChoose={(a, r) => void choose(a, r)}
      onResend={(id) => void resend(id)}
      onAnswer={answer}
      onDispatch={(id) => setHandoff({ ...snapshot(), id })}
      onArchive={(th, arch) => void archiveThread(th, arch)}
      onShare={(msgs) => void share(msgs)}
    />
  );
}

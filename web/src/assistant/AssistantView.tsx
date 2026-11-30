// 主助手对话（地址 item=assistant，或看板 ask 卡 item=as:<那一问的 id> → 定位到那一块）：
// /api/assistant 的消息按「一件事一块」画（assistant/model.ts asThreads）——你的一问、Ownward 的派发卡（点进那件事）、
// 角色带回的结论（先露第一段）、选角色卡（选一个 → POST /api/assistant/choose）、没处理完的「重发」。
// 顶上状态条筛 全部 / 在跑 / 等你 / 新结论；输入框发 /api/assistant/send。没有 SSE：正在安排时 1.5s 轮询，平时 10s。
// 多角色编排阶段 1：每一问下面、回话上面一张「了解情况」卡（主助手回答前问了哪些角色：activity），输入框上方一行「正在问 ERP…」，
// mode=simple（长期会话不可用、退回一次性分派）时页头一枚「简化模式」芯片。老 daemon 没这两个字段：都不画。
// 对不上哪一问的 consult（replyTo 空 / 那一问已不在窗口里）进独立的「其他了解情况」块，画在对话最末、输入框之前——不借正在安排的那句，
// 那句忙完它们就消失了（评审 L4）。主助手的回话正文、迟到的答复按 markdown 画（Md）；error 回话仍是纯文本。
// ask_user 卡（askUser）：AskUserCard.tsx 按需 import()（单独一个 chunk），载进来之前 / 载不进来画正文（纯文本兜底），照着打字回答也行。
import { Fragment } from "preact";
import { signal, useComputed } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { mutationId, postResult } from "../api.ts";
import { assistant, assistantError, pollAssistant, refreshAssistant, watchAssistant } from "./store.ts";
import { TurnControls } from "./TurnControls.tsx";
import { lang, t } from "../i18n.ts";
import { formatImportError, toastImportError } from "../lazy.tsx";
import { ListSkeleton } from "../skeleton.tsx";
import { navigate } from "../router.ts";
import { refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork, workItems } from "../state/work.ts";
import { ageText, formatTime } from "../time.ts";
import type { AskPick, AssistantActivity, AssistantMsg, AssistantState } from "../types.ts";
import { Md, Sq } from "../work/bits.tsx";
import { Composer, focusComposer } from "../work/Composer.tsx";
import { Dock } from "../work/Dock.tsx";
import { JumpLatest, useFollow } from "../work/follow.tsx";
import { SelectionShare } from "../share/selection-entry.ts";
import { itemStatus, roleColor } from "../work/list-model.ts";
import { RoleAv } from "../roles/bits.tsx";
import { DraftHead, pseudoItem } from "../new/Draft.tsx";
import { sendToAssistant } from "../work/actions.ts";
import { activityByThread, activityForTurn, asCounts, currentConversation, asFiltered, asIsNew, asThreads, asThreadState, askKeyOf, askWaiting, consultAnswerIsMd, consultElapsed, consultRoles, consultStatus, consultTally, elapsedText, questionHead, reportFold, runningRoles, threadBriefTitle, turnAutoFoldable, turnFoldSummary, type AsFilter, type TaskLookup, type Thread, type ThreadTurn } from "./model.ts";
import { assistantInitial, assistantName, setAssistantName } from "../state/assistant-name.ts";
import { daemonState } from "../state.ts";
import { WelcomeCard } from "./WelcomeCard.tsx";
import { TopicCard, useTopics, type TopicView } from "./TopicCard.tsx";

const SEEN_KEY = "ownward-assistant-seen";   // 与旧 web 共用：哪边看过都算看过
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

function DispatchCard({ d, go }: { d: NonNullable<AssistantMsg["dispatch"]>; go: (taskId: string) => void }) {
  const it = workItems.value?.items.find((x) => x.id === d.taskId || x.links?.sessionId === d.taskId);
  const st = it ? itemStatus(it) : null;
  const name = d.roleName || d.project || t("任务");
  return (
    <button type="button" class="nx-as-card" title={t("打开这个会话")} onClick={() => go(d.taskId)}>
      <RoleAv name={name} color={roleColor(d.roleName, d.project)} size={30} />
      <span class="nx-as-card-t">
        <span class="nx-as-card-l1"><b>{name}</b><span class="nx-dim">{t(d.mode === "follow" ? "追加到已有会话" : "新任务")}</span></span>
        <span class="nx-as-card-l2">{st && <span class="nx-row-l3" data-tone={st.tone}><span class="nx-row-dot" aria-hidden="true" />{t(st.text)}</span>}<span class="nx-dim">{it?.title || d.taskId}</span></span>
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

function Report({ m, go }: { m: AssistantMsg; go: (taskId: string) => void }) {
  const [open, setOpen] = useState(false);
  const r = m.report!, f = reportFold(m.text);
  const tail = ({ interrupted: " · 被停掉了", unknown: " · 结果未知", cancelled: " · 没有下发" } as Record<string, string>)[r.outcome] || "";
  return (
    <div class="nx-role-report" data-share-report="" data-outcome={r.outcome}>
      <div class="nx-rr-head"><b>{t("{0} 的结论", r.roleName || r.project || t("角色"))}</b><span class="nx-rr-st mono">{hhmm(m.ts)}{t(tail)}</span></div>
      <Md text={f.folded && !open ? f.short : m.text} />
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
// 分享：划选要在 mousedown 时记下（点按钮那一下有的浏览器会把选区清掉），同任务页
let shareRange: Range | null = null;
const currentRange = () => { const sel = getSelection(); return sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null; };
type AskCardComp = typeof import("./AskUserCard.tsx").AskUserCard;
type OnAnswer = (askId: string, text: string, picks: AskPick[]) => Promise<boolean>;
const askCard = signal<AskCardComp | null>(null), askCardErr = signal("");
let askLoading = false;
function loadAskCard() {
  if (askCard.value || askLoading || askCardErr.value) return;
  askLoading = true;
  // 失败不重试：失败的动态 import 被浏览器按地址缓存（lazy.tsx），重试也是同一个失败；正文兜底照样能看能答
  import("./AskUserCard.tsx").then((m) => { askCard.value = m.AskUserCard; }, (e) => { askCardErr.value = formatImportError(e); }).finally(() => { askLoading = false; });
}
function AskUser({ m, onAnswer }: { m: AssistantMsg; onAnswer: OnAnswer }) {
  const C = askCard.value;
  if (C) return <C card={m.askUser!} onSubmit={(text, picks) => onAnswer(m.askUser!.id, text, picks)} />;
  if (!askCardErr.value) queueMicrotask(loadAskCard);
  return (
    <>
      <Md text={m.text} class="nx-doc" />
      {askCardErr.value && <div class="nx-dim">{t("卡片没载进来，直接在下面打字回答也行：{0}", askCardErr.value)}</div>}
    </>
  );
}

// 角色提案也按需载入；正文只给尚未载入的客户端兜底，卡片按钮不会调用 send。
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
// 秒表：全页一个 1s 的 tick，有在跑的计时挂着才走；计时文字是绑在 signal 上的文本节点（useComputed 直接当子节点），
// 每秒只改那几个字，不重渲染卡片、更不重渲染整页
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

/** 一问下面的「了解情况」卡：有在问的就展开；都结束了折成一行「问了 ERP、web-portal」，点开看每条的问题与答复。
 *  失败不许折没：折起来的那一行照样写「n 条失败」（危险色，含没等到）、「n 条超时」。
 *  other：对不上哪一问的那些（「其他了解情况」块，画在对话最末、输入框之前），头上多一个「其他了解情况」 */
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

function TurnBody({ turn, st, consults, resolved, topicsByTask, go, onChoose, onResend, onAnswer }: {
  turn: ThreadTurn; st: AssistantState; consults: AssistantActivity[]; resolved: ReadonlySet<string>;
  topicsByTask: ReadonlyMap<string, TopicView>; go: (taskId: string) => void;
  onChoose: (a: string, r: string) => void; onResend: (id: string) => void; onAnswer: OnAnswer;
}) {
  const [qOpen, setQOpen] = useState(false);
  const u = turn.user, long = !!u && (u.text.length > 300 || u.text.split("\n").length > 6);
  const canRetry = !!u && !u.answers && !st.messages.some((m) => m.resendOf === u.id);
  return (
    <>
      {u ? (
        <div class="nx-msg" data-role="user">
          <Sq me name={t("我")} />
          <div class="nx-cv-body nx-cv-mine">
            <div class="nx-cv-who"><b>{t("我")}</b><span class="mono">{hhmm(u.ts)}</span></div>
            <div class="nx-msg-text" data-clamp={long && !qOpen ? "true" : undefined}>{u.text}</div>
            {(u.images || []).length > 0 && <div class="nx-imgs">{(u.images || []).map((_, k) => <a key={k} class="nx-img" href={`/api/assistant/image?msg=${encodeURIComponent(u.id)}&i=${k}`} target="_blank" rel="noopener"><img src={`/api/assistant/image?msg=${encodeURIComponent(u.id)}&i=${k}`} alt={t("附图")} loading="lazy" /></a>)}</div>}
            {long && <button type="button" class="nx-link" onClick={() => setQOpen(!qOpen)}>{t(qOpen ? "收起" : "展开问题")}</button>}
            {(st.orphans || []).includes(u.id) && <div class="nx-as-orphan">{t("这句没处理完（daemon 重启了）")} <button type="button" class="nx-btn sm ghost" onClick={() => onResend(u.id)}>{t("重发")}</button></div>}
          </div>
        </div>
      ) : <div class="nx-dim">{t("较早的一问（已不在最近的记录里）")}</div>}
      {consults.length > 0 && <ConsultCard list={consults} />}
      {turn.items.map((m) => {
        const matchedTopic = m.dispatch ? topicsByTask.get(m.dispatch.taskId) : undefined;
        return m.error && !m.roleProposal ? <div key={m.id} class="nx-alert" data-kind="error" role="alert">{m.text}
          {m.delivery === "breaker-rejected" && u && canRetry && <button type="button" class="nx-btn sm ghost" disabled={!!st.breaker} onClick={() => onResend(u.id)}>{t("重发")}</button>}
        </div>
        : m.report ? <Report key={m.id} m={m} go={go} />
        : (
          <div key={m.id} class="nx-msg" data-role="assistant">
            <Sq assistant name={assistantName()} />
            <div class="nx-cv-body">
              <div class="nx-cv-who"><b>{assistantName()}</b><span class="mono">{hhmm(m.ts)}</span>{m.mode === "simple" && <span class="nx-as-simple" title={t(SIMPLE_WHY)}>{t("简化模式")}</span>}</div>
              {m.roleProposal ? <RoleProposal m={m} go={go} /> : m.askUser ? <AskUser m={m} onAnswer={onAnswer} /> : <Md text={m.text} class="nx-doc" />}
              {m.dispatch && (matchedTopic
                ? <TopicCard topic={matchedTopic} roleFallback={m.dispatch.roleName || m.dispatch.project} go={go} />
                : <DispatchCard d={m.dispatch} go={go} />)}
              {m.ask && <AskCard m={m} resolved={resolved.has(m.id)} onChoose={onChoose} />}
            </div>
          </div>
        );
      })}
    </>
  );
}

function Block({ g, st, seenAt, focus, continuing, consults, topicsByTask, onContinue, onChoose, onResend, onAnswer }: { g: Thread; st: AssistantState; seenAt: string; focus: boolean; continuing: boolean; consults?: AssistantActivity[]; topicsByTask: ReadonlyMap<string, TopicView>; onContinue: (g: Thread) => void; onChoose: (a: string, r: string) => void; onResend: (id: string) => void; onAnswer: OnAnswer }) {
  const [openTurns, setOpenTurns] = useState<Record<string, boolean>>({});
  const s = asThreadState(g, st, taskLookup), fresh = asIsNew(g, seenAt), resolved = new Set(st.resolvedAsks || []);
  const turns = g.turns?.length ? g.turns : [{ key: g.key, user: g.user, items: g.items, lastTs: g.lastTs }];
  const turnKeys = new Set(turns.map((x) => x.key));
  const go = (taskId: string) => { navigate({ item: `as:${g.key}` }, { replace: true }); navigate({ item: taskId, turn: null }); };
  const showTailContinue = !!g.user && !g.items.some((m) => askWaiting(m, st.messages || [])) && g.items.some((m) => m.report || (m.text || "").length > 180);
  return (
    <section class="nx-as-block" data-key={g.key} data-state={s.key} data-focus={focus ? "true" : undefined} data-continuing={continuing ? "true" : undefined}>
      <div class="nx-as-head">
        <span class="nx-as-st" data-state={s.key}>{t(s.label)}</span>
        {fresh && <span class="nx-new">{t("新结论")}</span>}
        {turns.length > 1 && <span class="nx-as-rounds mono">{t("{0} 轮", turns.length)}</span>}
        <span class="nx-spacer" />
        <span class="mono nx-dim">{g.lastTs ? ageText(Date.parse(g.lastTs), Date.now(), t) : ""}</span>
        {!!g.user && <button type="button" class="nx-btn sm ghost nx-as-cont" data-act="continue-thread" data-on={continuing ? "true" : undefined} onClick={() => onContinue(g)}>{t(continuing ? "正在续" : "接着说")}</button>}
      </div>
      {turns.map((turn, idx) => {
        const hasLaterReply = turns.slice(idx + 1).some((x) => x.items.length > 0);
        const foldable = turns.length > 1 && turnAutoFoldable(turn, st, hasLaterReply, taskLookup);
        const expanded = openTurns[turn.key] ?? !foldable;
        if (!expanded) {
          const sum = turnFoldSummary(turn);
          return (
            <button key={turn.key} type="button" class="nx-as-turn-fold" data-turn={turn.key} aria-expanded="false" onClick={() => setOpenTurns((p) => ({ ...p, [turn.key]: true }))}>
              <span class="nx-as-cons-chev" aria-hidden="true">›</span>
              <span class="nx-as-turn-tag">{idx === 0 ? t("初问") : t("第 {0} 轮", idx + 1)}</span>
              <span class="nx-as-turn-q">{sum.prompt || t("较早的一问（已不在最近的记录里）")}</span>
              <span class="nx-as-turn-st">{t(sum.status)}</span>
            </button>
          );
        }
        return (
          <Fragment key={turn.key}>
            {(idx > 0 || foldable) && (
              <div class="nx-as-turn-sep">
                <span>{idx === 0 ? t("初问") : t("第 {0} 轮", idx + 1)}</span>
                {foldable && <button type="button" class="nx-link" onClick={() => setOpenTurns((p) => ({ ...p, [turn.key]: false }))}>{t("收起这轮")}</button>}
              </div>
            )}
            <TurnBody turn={turn} st={st} consults={activityForTurn(consults, turn.key, idx === 0, turnKeys)} resolved={resolved} topicsByTask={topicsByTask} go={go} onChoose={onChoose} onResend={onResend} onAnswer={onAnswer} />
          </Fragment>
        );
      })}
      {showTailContinue && (
        <div class="nx-as-foot nx-as-tail">
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm ghost nx-as-cont" data-act="continue-thread-tail" data-on={continuing ? "true" : undefined} onClick={() => onContinue(g)}>{t(continuing ? "正在续这张卡" : "接着这件事说")}</button>
        </div>
      )}
    </section>
  );
}

/** 「重发」按消息 id 记住 clientMutationId：没回包再点一次复用，成功才删 */
const resendIds = new Map<string, string>();
/** ask_user 卡的「提交」同理，按卡 id 记（服务端另按卡 id 幂等：答过的卡再交回原来那句） */
const answerIds = new Map<string, string>();
const FILTERS: { key: AsFilter; label: string }[] = [{ key: "all", label: "全部" }, { key: "run", label: "在跑" }, { key: "ask", label: "等你" }, { key: "new", label: "新结论" }];

/** 开新对话（标题栏按钮 / ⌘⇧O / 输入框里打 /new）：主会话丢上下文重开，对话记录插一条分隔线 */
let starting = false;
export async function newConversation(): Promise<boolean> {
  if (starting) return false;
  starting = true;
  try {
    const r = await postResult<{ msg?: string }>("/api/assistant/new", {});
    toast(t(r.msg || (r.ok ? "已开新对话" : "没开成新对话")), r.ok ? "info" : "bad");
    await pollAssistant();
    return r.ok;
  } finally { starting = false; }
}
/** ⌘⇧O / Ctrl+Shift+O：主助手里开新对话（⌘⇧N 被 Chrome 的无痕窗口占着，网页拦不到；ChatGPT 的新对话也是这个键） */
export const isNewConversationKey = (e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">) =>
  (e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "o";

export function AssistantView({ itemId }: { itemId: string }) {
  const focusKey = askKeyOf(itemId);
  const [filter, setFilter] = useState<AsFilter>("all");
  const [showEarlier, setShowEarlier] = useState(false);
  const [continuing, setContinuing] = useState<{ key: string; title: string } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [seenAt] = useState(takeSeen);
  useEffect(() => watchAssistant(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isNewConversationKey(e)) { e.preventDefault(); void startNew(); return; }
      if (e.key === "Escape" && continuing && !(e.target instanceof HTMLTextAreaElement && e.target.value.trim())) {
        e.preventDefault();
        setContinuing(null);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [continuing]);
  const st = assistant.value;
  const topics = useTopics(st?.messages.length || 0);
  const topicsByTask = new Map<string, TopicView>();
  for (const tp of topics) if (tp.masterTaskId) topicsByTask.set(tp.masterTaskId, tp);
  const conv = st ? currentConversation(st.messages) : { messages: [], divider: null, earlier: 0 };
  const threads = st ? asThreads({ messages: conv.messages }) : [];
  const oldThreads = st && conv.divider && showEarlier && filter === "all" ? asThreads({ messages: st.messages.filter((m) => !conv.messages.includes(m)) }) : [];
  useEffect(() => {
    if (continuing && st && ![...oldThreads, ...threads].some((g) => g.key === continuing.key)) setContinuing(null);
  }, [st, continuing, oldThreads.length, threads.length]);
  const startContinue = (g: Thread) => {
    setContinuing((prev) => (prev?.key === g.key ? prev : { key: g.key, title: threadBriefTitle(g) }));
    requestAnimationFrame(() => focusComposer());
  };
  const isFresh = !!st?.messages.length && !!st.messages[st.messages.length - 1].divider;
  const shown = st ? asFiltered(threads, st, filter, seenAt, taskLookup) : [];
  const renderedTaskIds = new Set([...oldThreads, ...shown].flatMap((g) => g.items.map((m) => m.dispatch?.taskId || "").filter(Boolean)));
  const orphanTopics = topics.filter((tp) => tp.status !== "done" && !renderedTaskIds.has(tp.masterTaskId));
  const n = st ? asCounts(threads, st, seenAt, taskLookup) : { all: 0, run: 0, ask: 0, new: 0 };
  const consults = activityByThread(st), asking = runningRoles(st);
  // 有焦点块（定位到某一问）就滚到它一次，否则贴底；人往上翻过就不抢滚动（work/follow.tsx）
  const follow = useFollow(st, `${focusKey || ""}|${filter}`, focusKey ? (el) => el.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"]`) : undefined);

  const choose = async (askId: string, roleId: string) => {
    const r = await postResult<{ msg?: string }>("/api/assistant/choose", { askId, roleId });
    toast(t(r.msg || (r.ok ? "已派出" : "没派出去")), r.ok ? "info" : "bad");
    await Promise.all([pollAssistant(), refreshWork()]);
  };
  const resend = async (id: string) => {
    const m = st?.messages.find((x) => x.id === id); if (!m) return;
    // 同一条消息的重发共用一个 clientMutationId，成功才换（评审 M2）：「重发」没回包、再点一次，不会变成两条
    const cmid = resendIds.get(id) || mutationId();
    resendIds.set(id, cmid);
    // resendOf：m.text 可能是截短版（超过 4000 字只下发开头），原文由服务端按 id 从线程里取
    const r = await postResult<{ msg?: string }>("/api/assistant/send", { text: m.text, clientMutationId: cmid, resendOf: id });
    if (r.ok) resendIds.delete(id);
    toast(r.ok ? t("已重发") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await pollAssistant();
  };
  const answer: OnAnswer = async (askId, text, picks) => {
    const cmid = answerIds.get(askId) || mutationId();
    answerIds.set(askId, cmid);
    const r = await postResult<{ msg?: string }>("/api/assistant/send", { text, clientMutationId: cmid, answers: { askId, picks } });
    if (r.ok) { answerIds.delete(askId); setFilter("all"); follow.toBottom(); }
    toast(r.ok ? t(r.msg === "这张卡已经答过了" ? r.msg : "已提交") : t(r.msg || "没发出去"), r.ok ? "info" : "bad");
    await pollAssistant();
    return r.ok;
  };
  const turn = st?.control;
  const activeSessionId = turn?.active?.sessionId || "";
  const activeWaiting = turn?.active?.waiting === true;
  useEffect(() => {
    if (activeWaiting) void refreshPending();
  }, [turn?.active?.commandId, activeWaiting]);
  const hasTurn = !!(turn?.active || turn?.queued.length || turn?.stalled);
  const busy = hasTurn || (st?.busy || []).length > 0;
  async function startNew() { if (await newConversation()) { setContinuing(null); setShowEarlier(false); setFilter("all"); follow.toBottom(); } }
  const shareContext = (messages = st?.messages || []) => ({
    title: assistantName(),
    messages: messages.map((x) => ({ role: x.role, text: x.text, ts: x.ts, images: (x.images || []).map((i) => i.file) })),
  });
  const share = async () => {
    const range = shareRange || currentRange(); shareRange = null;
    try {
      const m = await import("../share/ShareSheet.tsx");
      m.openShare({ ...shareContext(), range });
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
  return (
    <section class="nx-item nx-assistant" aria-labelledby="nx-item-title">
      <DraftHead name={assistantName()} sub={t("主助手 · 你说事，它派给合适的角色；拿不准找谁才问你")} av={<RoleAv name={assistantInitial()} kind="assistant" size={36} />}
        acts={<>
          {st?.mode === "simple" && <span class="nx-chip nx-as-mode" title={t(SIMPLE_WHY)} aria-label={t("简化模式：{0}", t(SIMPLE_WHY))}>{t("简化模式")}</span>}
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
            <button type="button" class="nx-btn sm ghost" data-act="rename-assistant" title={t("自定义管家称呼")}
              onClick={() => { setDraftName(assistantName()); setRenaming(true); }}>{t("改名")}</button>
          )}
          {!!st && <button type="button" class="nx-btn sm ghost" data-act="new-conversation" disabled={busy || isFresh}
            title={`${t(busy ? "主助手这一轮还在处理，等它答完再开新对话" : isFresh ? "已经是新对话了" : "清空主助手的上下文，从头开始（之前的记录保留，点「查看更早」能看）")}（⌘⇧O）`} aria-keyshortcuts="Meta+Shift+O Control+Shift+O"
            onClick={() => void startNew()}>{t("新对话")}</button>}
          {!!st?.messages.length && <button type="button" class="nx-btn sm ghost" title={t("点选几条消息（或先在对话里划选一段），生成一张分享图片")}
            onMouseDown={() => { shareRange = currentRange(); }} onClick={() => void share()}>{t("分享")}</button>}
        </>} />
      {threads.length > 0 && (
        <div class="nx-as-bar" role="group" aria-label={t("按状态筛")}>
          {FILTERS.map((f) => {
            const c = n[f.key];
            return <button key={f.key} type="button" class="nx-chip" data-on={filter === f.key ? "true" : undefined} data-tone={f.key} disabled={f.key !== "all" && !c}
              onClick={() => setFilter(filter === f.key ? "all" : f.key)}>{f.key === "all" ? t("全部 {0} 件", c) : <>{t(f.label)} <b class="mono">{c}</b></>}</button>;
          })}
        </div>
      )}
      <div class="nx-chat nx-main" ref={follow.ref} onScroll={follow.onScroll} data-follow="">
        <div class="nx-chat-col nx-main-col">
          {!st ? (assistantError.value ? <div class="nx-state" data-state="error">{t("主助手暂时无法载入：{0}", assistantError.value)}</div> : <ListSkeleton rows={5} variant="two" label={t("正在载入…")} />)
            : <>
              {conv.divider && conv.earlier > 0 && filter === "all" && <button type="button" class="nx-link nx-as-earlier" onClick={() => setShowEarlier(!showEarlier)}>{showEarlier ? t("收起更早的对话") : t("查看更早的对话（{0} 条）", conv.earlier)}</button>}
              {oldThreads.map((g) => <Block key={g.key} g={g} st={st} seenAt={seenAt} focus={g.key === focusKey} continuing={continuing?.key === g.key} consults={consults.byThread.get(g.key)} topicsByTask={topicsByTask} onContinue={startContinue} onChoose={(a, r) => void choose(a, r)} onResend={(id) => void resend(id)} onAnswer={answer} />)}
              {conv.divider && <div class="nx-as-divider" role="separator"><span>{t("新对话")} · <span class="mono">{hhmm(conv.divider.ts)}</span></span></div>}
            </>}
          {!st ? null
            : !threads.length ? <>
                <div class="nx-state">{t("说一句要办的事，比如「派发弹窗的最近目录排序不对，改一下」。它会交给对应的角色，派出去的任务在这里能看到进展。")}</div>
                <WelcomeCard onSamplePrompt={(sample) => { const ta = document.querySelector<HTMLTextAreaElement>(".nx-assistant textarea"); if (ta) { ta.value = sample; ta.dispatchEvent(new Event("input", { bubbles: true })); ta.focus(); } }} />
              </>
            : !shown.length ? <div class="nx-state">{t("这一类现在没有")}</div>
            : shown.map((g) => <Block key={g.key} g={g} st={st} seenAt={seenAt} focus={g.key === focusKey} continuing={continuing?.key === g.key} consults={consults.byThread.get(g.key)} topicsByTask={topicsByTask} onContinue={startContinue} onChoose={(a, r) => void choose(a, r)} onResend={(id) => void resend(id)} onAnswer={answer} />)}
          {orphanTopics.map((tp) => <TopicCard key={tp.id} topic={tp} go={(id) => navigate({ item: id, turn: null })} />)}
          {st && assistantError.value && <div class="nx-stale">{t("刷新失败，下面是上一次拿到的内容：{0}", assistantError.value)}</div>}
          {busy && !hasTurn && !st?.breaker && <div class="nx-live-line" data-state="run"><span class="nx-live-row"><span class="nx-live-dot" aria-hidden="true" /><b>{t("正在安排")}</b><span class="nx-live-now">{t("看看交给谁")}</span></span></div>}
          {st && consults.other.length > 0 && <ConsultCard list={consults.other} other />}
        </div>
        <JumpLatest f={follow} />
        <SelectionShare key={`${itemId}|${filter}|${conv.divider?.id || ""}`} scroll={follow.ref} context={() => shareContext([...oldThreads, ...shown].flatMap((g) => (g.turns?.length ? g.turns : [{ user: g.user, items: g.items }]).flatMap(({ user, items }) => user ? [user, ...items] : items)))} />
      </div>
      {asking.length > 0 && <div class="nx-as-asking" role="status">{t("正在问 {0}…", joinNames(asking))}</div>}
      {activeSessionId && <Dock sessionId={activeSessionId} includeDecisions onDecided={() => { void refreshAssistant(); }} />}
      <Composer item={pseudoItem(continuing ? `assistant:${continuing.key}` : "assistant", assistantName())} target={{ kind: "assistant" }} dev={null} task={null}
        above={continuing ? (
          <div class="nx-as-replying" role="status">
            <span class="nx-as-replying-k">{t("正在续")}</span>
            <button type="button" class="nx-as-replying-t" title={t("定位到这张卡片")} onClick={() => {
              const el = follow.ref.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(continuing.key)}"]`);
              el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
            }}>{continuing.title}</button>
            <button type="button" class="nx-btn sm ghost nx-as-replying-x" data-act="cancel-continue" aria-label={t("取消续聊")} onClick={() => setContinuing(null)}>{t("取消")}</button>
          </div>
        ) : null}
        notices={hasTurn && st ? <TurnControls state={st} /> : null} breaker={st?.breaker}
        onBreakerReset={() => { void refreshAssistant(); void refreshWork(); }}
        placeholder={continuing ? t("接着「{0}」说，不用重复前文（Enter 发送，Esc 取消）", continuing.title) : t("跟 {0} 说要办的事（Enter 发送，Shift+Enter 换行）", assistantName())}
        onSend={async (text, imgs, cmid) => {
          const targetKey = continuing?.key;
          const res = await sendToAssistant(text, cmid, imgs, targetKey);
          if (res.ok) { setContinuing(null); setFilter("all"); follow.toBottom(); }
          await refreshAssistant();
          return res.ok;
        }} />
    </section>
  );
}

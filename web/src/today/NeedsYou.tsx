// 今日页「需要你」：和工作页「等你」是同一份数据（state/work.ts workItems 的 needs-you 代表条 + state/decisions.ts pendingDecisions + 行动项），
// 合并去重在 model.ts needsYou。Decision 卡给和请求坞一样的三个键（允许一次 / 本任务 / 拒绝），只走 POST /api/decisions/:id（submitDecision，规则 13）。
// 三个键就是请求坞那套 work/DecisionKeys.tsx（§9.7 三处长一个样）；答完卡上换成 settledText 一行（phaseOf 是信号，自己会重画）。
// 多选 / 批量只对行动项（/api/actions/state 收 ids）：入口是分区头右侧的幽灵按钮「批量」，不常驻。
import type { ComponentChildren } from "preact";
import { signal } from "@preact/signals";
import { useState } from "preact/hooks";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { phaseOf, resetPhase } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { markSeen } from "../state/work.ts";
import { ageText, formatTime } from "../time.ts";
import { settledText } from "../work/decision-model.ts";
import { DecisionKeys } from "../work/DecisionKeys.tsx";
import type { ActionView, DecisionView } from "../types.ts";
import { ActionCard } from "./ActionCard.tsx";
import { Card, Mono, SectionHead, Times } from "./bits.tsx";
import { MemoryBriefingCard, MemoryReview, MemoryReceipt } from "./MemoryReview.tsx";
import { FollowUp } from "./FollowUp.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { cardGlyph, decisionKeyState, decisionTitle, decisionWhy, familyCount, itemHeadline, memoryGroup, needsBreakdown, prunePicked, snoozeUntilTomorrowMin, type BatchState, type DecisionX, type NeedCard, type NeedsSummary, type WorkItemX } from "./model.ts";
import { setActionState, today } from "./store.ts";

// 「等了 {0}」后面接时长：ageText 给的是「31h 前」这种相对时间，去掉结尾的「前」/ ago，免得写成「等了 31h 前」
const ago = (at: string | number) => { const ms = typeof at === "number" ? at : Date.parse(at); return Number.isFinite(ms) && Date.now() - ms < 60_000 ? t("刚刚") : ageText(at, Date.now(), t).replace(/\s*(前|ago)$/u, ""); };
const dot = " · ";
const openItem = (id: string) => navigate({ tab: "work", item: id, view: "chat" });
const OpenLink = ({ id }: { id: string }) => <button type="button" class="nx-btn sm ghost" onClick={() => openItem(id)}>{t("打开这件事 →")}</button>;

function DecisionCard({ d, item }: { d: DecisionView; item: WorkItemX | null }) {
  const dx = d as DecisionX, ph = phaseOf(d.id);
  const who = item?.who?.roleName || item?.who?.project || d.taskId;
  const tt = decisionTitle(d, who), ks = decisionKeyState(dx);
  const why = decisionWhy(dx, item, t("等了 {0}", ago(d.requestedAt)));
  return (
    <Card glyph={d.kind === "question" ? "half" : d.kind === "signoff" ? "diamond" : "lock"} dataKind="decision"
      title={<>{t(tt.lead, ...tt.args)}{tt.body && <> <Mono>{tt.body}</Mono></>}{item && familyCount(item) > 1 && <Times n={familyCount(item)} />}</>}
      why={why.map((p) => (/^第 \d+ 轮$/.test(p) ? t("第 {0} 轮", p.replace(/\D/g, "")) : p === "高危" ? t("高危") : p)).join(dot)}
      acts={ph.k === "settled" ? <span class="nx-td-settled" role="status">{settledText(ph, ago(ph.at), t)}</span> : <>{/* 老 daemon 没给 rememberLimit：当 none（「本任务」灰掉），不让 keyTarget 退回默认档 */}<DecisionKeys decision={{ ...dx, rememberLimit: dx.rememberLimit || "none" }} size="sm" />{d.workItemId === null ? <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "today", todayView: "board", item: null })}>{t("会话看板")}</button> : <OpenLink id={d.workItemId || item?.id || d.taskId} />}</>}>
      {d.kind === "signoff" && d.subject.question && d.subject.question !== d.subject.brief && <div class="nx-td-detail">{d.subject.question}</div>}
      {d.kind === "signoff" && !item && <details class="nx-td-request-source"><summary>{t("请求来源")}</summary><code>{d.taskId}</code></details>}
      {d.kind !== "signoff" && ks.sessionWhy && ph.k !== "settled" && <div class="nx-td-note">{t(ks.sessionWhy)}</div>}
      {ph.k === "error" && <div class="nx-td-err" role="alert">{t("没答上：{0}", ph.msg)} <button type="button" class="nx-link" onClick={() => resetPhase(d.id)}>{t("知道了")}</button></div>}
    </Card>
  );
}

/** PR 卡：⑂ + 原因（有冲突 / CI 没过 / 请你 Review）。「打开 PR」是默认按钮——一屏常有好几张 PR 卡，主要按钮每屏最多一个（§1.7）。
 *  「不再提醒」= 对这张卡标看过（服务端 seen）：之后不进需要你，PR 又有动静会重新冒出来 */
function PrCard({ it, quiet }: { it: WorkItemX; quiet?: boolean }) {
  const pr = /^pr:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)#(\d+)$/.exec(it.id);
  return (
    <Card glyph="fork" tone={quiet ? "quiet" : undefined} dataKind="pr" title={itemHeadline(it)} why={[it.reason, it.who?.project, ago(it.lastAt)].filter(Boolean).join(dot)}
      acts={<>
        <button type="button" class="nx-btn sm" onClick={() => openItem(it.id)}>{t("查看检查详情")}</button>
        {pr && ["ci-fail", "conflict", "changes"].includes(it.prState || "") && <FollowUp label={t("派任务修复")} prompt={t("请检查 {0} 的失败项，在独立分支修复并验证，回报结果。不要合并、推送或发布。", "https://github.com/" + pr[1] + "/pull/" + pr[2])} />}
        {safeUrl(it.links?.url) && <a class="nx-btn sm" href={safeUrl(it.links?.url)} target="_blank" rel="noopener">{t("打开 PR")}</a>}
        {it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost" onClick={() => void markSeen([it.id])}>{t("不再提醒")}</button>}
        {it.links?.sessionId && <OpenLink id={it.id} />}
      </>} />
  );
}

/** 默认收起的一组（7 天没动静的 PR、更早的行动项）：组头 = 名字 · 计数 · 展开，右侧可放批量键 */
function Fold({ id, label, n, children, tools }: { id: string; label: string; n: number; children: ComponentChildren; tools?: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  if (!n) return null;
  return (
    <div class="nx-td-fold" data-fold={id}>
      <div class="nx-td-fold-h">
        <button type="button" class="nx-td-fold-t" aria-expanded={open} aria-controls={`nx-td-fold-${id}`} onClick={() => setOpen(!open)}>
          <span>{t(label)}</span><span class="nx-td-fold-n mono">{n}</span><span class="nx-td-fold-chev">{open ? t("收起") : t("展开 ›")}</span>
        </button>
        <span class="nx-spacer" />
        {tools}
      </div>
      {open && <div id={`nx-td-fold-${id}`}>{children}</div>}
    </div>
  );
}

// 仅推迟本机今日卡，不改工作线程的未读、审批和其他端的状态。新消息即时重新露出。
const delayKey = "ownward-today-shift-delay";
type Delays = Record<string, number>;
function readDelays(): Delays {
  try { return JSON.parse(localStorage.getItem(delayKey) || "{}") || {}; } catch { return {}; }
}
const delays = signal<Delays>(readDelays());
const alertKey = (it: WorkItemX) => it.id + "/" + it.lastAt;
export function alertDelayed(it: WorkItemX) {
  return it.shiftAlert && (delays.value[alertKey(it)] || 0) > Date.now();
}
function delayAlert(it: WorkItemX) {
  const now = Date.now();
  const next = Object.fromEntries(Object.entries(delays.value).filter(([, until]) => until > now));
  next[alertKey(it)] = now + snoozeUntilTomorrowMin(formatTime(now, "time")) * 60_000;
  try { localStorage.setItem(delayKey, JSON.stringify(next)); }
  catch { toast(t("未能保存推迟时间"), "bad"); return; }
  delays.value = next;
  toast(t("本机今日页已推迟到明天，工作页仍可查看"));
}

function ItemCard({ c }: { c: Extract<NeedCard, { kind: "item" }> }) {
  const it = c.item, n = familyCount(it);
  if (it.shiftAlert) return (
    <Card glyph={cardGlyph(c)} tone="attention" dataKind="shift-alert" title={itemHeadline(it)}
      why={[it.reason, ago(it.lastAt)].join(dot)}
      acts={<>
        <button type="button" class="nx-btn sm" onClick={() => openItem(it.id)}>{t("查看报告")}</button>
        {it.id.startsWith("as:") && <FollowUp thread={it.id.slice(3)} label={t("派任务跟进")} prompt={t("请跟进上面这份异常报告，核实影响范围和原因，给出处理建议。未经确认不要修改业务数据或外发。")} />}
        <span class="nx-spacer" />
        {it.acts.includes("seen") && <button type="button" class="nx-btn sm" onClick={() => void markSeen([it.id])}>{t("已处理")}</button>}
        <button type="button" class="nx-btn sm ghost" onClick={() => delayAlert(it)}>{t("本机推迟到明天")}</button>
      </>}>
      {it.conclusion && <div class="nx-td-detail">{it.conclusion}</div>}
    </Card>
  );
  return (
    <Card glyph={cardGlyph(c)} dataKind="item" title={<>{itemHeadline(it)}{n > 1 && <Times n={n} />}</>}
      why={[it.reason || t("等你处理"), it.who?.roleName || it.who?.project, it.lastAt ? t("等了 {0}", ago(it.lastAt)) : ""].filter(Boolean).join(dot)}
      acts={<>
        {it.kind === "ask" ? <button type="button" class="nx-btn sm" onClick={() => openItem(it.id.startsWith("as:") ? it.id : "assistant")}>{t("去回复主助手")}</button> : <button type="button" class="nx-btn sm" onClick={() => openItem(it.id)}>{t("打开这件事 →")}</button>}
        {it.failed && it.kind === "task" && <FollowUp label={t("派任务跟进")} prompt={t("请排查任务 {0} 失败的原因，核对产出后给出处理建议，不要直接重跑。", it.id)} />}
        {it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost" onClick={() => void markSeen([it.id])}>{t("标记已读")}</button>}
      </>} />
  );
}

/** 「需要你」整段：分区头（「需要你 n」+ 副标题「工作 a · 行动项 b · 论证 c」+ 右侧「批量」）、批处理条、卡片，
 *  默认折叠 PR、更早的提醒和已自动恢复项。候选审核及异常核查不参与普通提醒的批量关闭。
 *  summary 由 model.needsSummary 算好传进来；n 只数上面画出来的卡，和副标题的明细相加一致 */
export function NeedsYou({ summary, loading, error, boardError, initialLimit }: { summary: NeedsSummary; loading: boolean; error: boolean; boardError: string; initialLimit?: number }) {
  const { older, prs } = summary;
  const memory: ActionView[] = [];
  const cards = summary.cards.filter((c) => {
    if (c.kind === "action" && memoryGroup(c.a.id)) { memory.push(c.a); return false; }
    return true;
  });
  const count = cards.length + Number(memory.length > 0);
  const breakdown = { ...summary, actions: summary.actions - memory.length + Number(memory.length > 0) };
  const recovered = today.value.actions.filter((a) => a.state === "resolved" && (a.resolution === "runner_recovered" || a.resolution === "shift_recovered"));
  const canBatch = (a: ActionView) => a.kind !== "approve" && !a.options?.length && !/^(runner-uncertain|system|memory):/.test(a.id);
  const olderBatch = older.filter(canBatch).map((a) => a.id);
  const [multi, setMulti] = useState(false), [picked, setPicked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const limited = !!initialLimit && initialLimit > 0 && cards.length > initialLimit;
  // 批量处理时先展开全部卡，保证全选永远不涉及看不见的行动项。
  const showAll = expanded || multi || !limited;
  const visible = showAll ? cards : cards.slice(0, initialLimit);
  const actions = cards.filter((c): c is Extract<NeedCard, { kind: "action" }> => c.kind === "action").map((c) => c.a).filter(canBatch);
  const live = prunePicked(picked, actions);
  const pick = (id: string, on: boolean) => { const n = new Set(live); if (on) n.add(id); else n.delete(id); setPicked(n); };
  const batch = async (state: BatchState) => {
    const ids = [...live]; if (!ids.length) return;
    const ok = await setActionState(ids, state, state === "snoozed" ? snoozeUntilTomorrowMin(formatTime(Date.now(), "time")) : undefined);
    if (ok) setPicked(new Set());
  };
  const empty = !loading && !error && !count && !older.length && !prs.length;
  const failedChecks = prs.some(it => it.prState === "ci-fail");
  return (
    <section class="nx-td-sec" id="nx-td-needs" aria-labelledby="nx-td-needs-t">
      <SectionHead id="nx-td-needs-t" label={t("需要你")} count={loading ? "" : count || ""} attention={count > 0}>
        <span class="nx-spacer" />
        {!multi && !loading && count > 0 && <span class="nx-td-h2-note">{needsBreakdown(breakdown).map(([k, n]) => t(k, n)).join(dot)}</span>}
        {(actions.length > 0 || multi) && <button type="button" class="nx-btn sm ghost" aria-pressed={multi} title={t("批量处理普通提醒，不会执行对应操作")} onClick={() => { setMulti(!multi); setPicked(new Set()); }}>{t(multi ? "退出批量" : "批量")}</button>}
      </SectionHead>
      {multi && (
        <div class="nx-td-pickbar" role="toolbar" aria-label={t("批处理")}>
          <span>{t("已选 {0} / 共 {1}", live.size, actions.length)}</span>
          <button type="button" class="nx-btn sm ghost" disabled={!actions.length} onClick={() => setPicked(new Set(actions.map((a) => a.id)))}>{t("全选")}</button>
          <button type="button" class="nx-btn sm ghost" disabled={!live.size} onClick={() => setPicked(new Set())}>{t("清空")}</button>
          <span class="nx-spacer" />
          <ConfirmButton key={[...live].join("/")} label={t("关闭提醒")} disabled={!live.size} ask={t("只关闭选中的 {0} 条提醒，不执行对应操作。继续？", live.size)} onConfirm={() => batch("resolved")} />
          <button type="button" class="nx-btn sm" disabled={!live.size} onClick={() => batch("snoozed")}>{t("推迟到明天")}</button>
        </div>
      )}
      {loading && <><div class="nx-td-skeleton" /><div class="nx-td-skeleton" /></>}
      {error && <div class="nx-state" data-state="error">{t("行动项加载失败，请稍后刷新")}</div>}
      {boardError && <div class="nx-state" data-state="error">{boardError}</div>}
      {empty && !boardError && <div class="nx-td-empty">{t("今天没有需要你的事")}</div>}
      {visible.map((c) => c.kind === "decision" ? <DecisionCard key={c.key} d={c.d} item={c.item} />
        : c.kind === "pr" ? <PrCard key={c.key} it={c.item} />
        : c.kind === "item" ? <ItemCard key={c.key} c={c} />
        : <ActionCard key={c.key} a={c.a} glyph={cardGlyph(c)} multi={multi && canBatch(c.a)} picked={live.has(c.a.id)} onPick={(on) => pick(c.a.id, on)} />)}
      {limited && !multi && <button type="button" class="nx-btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t("收起其余事项") : t("展开其余 {0} 项", cards.length - initialLimit!)}</button>}
      {memory.length > 0 ? <MemoryReview actions={memory} /> : <MemoryBriefingCard />}
      <MemoryReceipt />
      {!loading && <Fold id="pr" label={failedChecks ? "PR（有检查未通过）" : "PR"} n={prs.length}>{prs.map((it) => <PrCard key={it.id} it={it} quiet />)}</Fold>}
      {!loading && (
        <Fold id="older" label="更早的行动项" n={older.length} tools={!!olderBatch.length && <>
          <ConfirmButton key={olderBatch.join("/")} cls="nx-btn sm ghost" label={t("关闭提醒")} ask={t("只关闭其中 {0} 条普通提醒，不执行对应操作。继续？", olderBatch.length)} onConfirm={() => setActionState(olderBatch, "resolved")} />
          <button type="button" class="nx-btn sm ghost" onClick={() => void setActionState(olderBatch, "snoozed", snoozeUntilTomorrowMin(formatTime(Date.now(), "time")))}>{t("推迟到明天")}</button>
        </>}>
          {older.map((a) => <ActionCard key={a.id} a={a} glyph={cardGlyph({ kind: "action", key: a.id, a })} tone="quiet" multi={false} picked={false} onPick={() => {}} />)}
        </Fold>
      )}
      <Fold id="recovered" label="已自动恢复" n={recovered.length}>
        {recovered.map((a) => <Card key={a.id} glyph="diamond" tone="quiet" dataKind="recovered" title={a.title} why={a.reason}
          acts={a.ref.task_id && <OpenLink id={a.ref.task_id} />} />)}
      </Fold>
    </section>
  );
}

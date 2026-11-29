// 今日页「需要你」：和工作页「等你」是同一份数据（state/work.ts workItems 的 needs-you 代表条 + state/decisions.ts pendingDecisions + 行动项），
// 合并去重在 model.ts needsYou。Decision 卡给和请求坞一样的三个键（允许一次 / 本任务 / 拒绝），只走 POST /api/decisions/:id（submitDecision，规则 13）。
// 三个键就是请求坞那套 work/DecisionKeys.tsx（§9.7 三处长一个样）；答完卡上换成 settledText 一行（phaseOf 是信号，自己会重画）。
// 多选 / 批量只对行动项（/api/actions/state 收 ids）：入口是分区头右侧的幽灵按钮「批量」，不常驻。
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { phaseOf, resetPhase } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { markSeen, refreshWork } from "../state/work.ts";
import { ageText, formatTime } from "../time.ts";
import { settledText } from "../work/decision-model.ts";
import { DecisionKeys } from "../work/DecisionKeys.tsx";
import type { DecisionView } from "../types.ts";
import { ActionCard } from "./ActionCard.tsx";
import { Card, Mono, SectionHead, Times } from "./bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { cardGlyph, decisionKeyState, decisionTitle, decisionWhy, familyCount, itemHeadline, needsBreakdown, prunePicked, snoozeUntilTomorrowMin, type BatchState, type DecisionX, type NeedCard, type NeedsSummary, type WorkItemX } from "./model.ts";
import { setActionState } from "./store.ts";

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
      acts={ph.k === "settled" ? <span class="nx-td-settled" role="status">{settledText(ph, ago(ph.at), t)}</span> : <>{/* 老 daemon 没给 rememberLimit：当 none（「本任务」灰掉），不让 keyTarget 退回默认档 */}<DecisionKeys decision={{ ...dx, rememberLimit: dx.rememberLimit || "none" }} size="sm" /><OpenLink id={item?.id || d.taskId} /></>}>
      {d.kind === "signoff" && d.subject.question && d.subject.question !== d.subject.brief && <div class="nx-td-detail">{d.subject.question}</div>}
      {d.kind === "signoff" && !item && <details class="nx-td-request-source"><summary>{t("请求来源")}</summary><code>{d.taskId}</code></details>}
      {d.kind !== "signoff" && ks.sessionWhy && ph.k !== "settled" && <div class="nx-td-note">{t(ks.sessionWhy)}</div>}
      {ph.k === "error" && <div class="nx-td-err" role="alert">{t("没答上：{0}", ph.msg)} <button type="button" class="nx-link" onClick={() => resetPhase(d.id)}>{t("知道了")}</button></div>}
    </Card>
  );
}

function ReleaseCard({ it }: { it: WorkItemX }) {
  const n = familyCount(it);
  const parts = [it.reason, it.who?.project].filter(Boolean);
  if (n > 1) parts.push(t("同一件事派了 {0} 次，这里只留最新一次", n));
  const released = async () => {
    const r = await postResult<{ msg?: string }>("/api/pipeline/released", { id: it.id });
    toast(r.ok ? t(r.msg || "已标记上线") : r.msg, r.ok ? "info" : "bad");
    void refreshWork();
  };
  return (
    <Card glyph="check" dataKind="release" title={<>{t("{0}：可发布，等你放行", itemHeadline(it))}{n > 1 && <Times n={n} />}</>} why={parts.join(dot)}
      acts={<>
        <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "work", item: it.id, drawer: "changes" })}>{t("看改动")}</button>
        {safeUrl(it.links?.prUrl || it.pipeline?.prUrl) && <a class="nx-btn sm" href={safeUrl(it.links?.prUrl || it.pipeline?.prUrl)} target="_blank" rel="noopener">{t("开 PR")}</a>}
        <ConfirmButton cls="nx-btn sm" label={t("标记已上线")} ask={t("部署由你完成；这里只把它标为已上线，确定？")} onConfirm={released} />
        {it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost" onClick={() => void markSeen([it.id])}>{t("标记已读")}</button>}
        <OpenLink id={it.id} />
      </>} />
  );
}

/** PR 卡：⑂ + 原因（有冲突 / CI 没过 / 请你 Review）。「打开 PR」是默认按钮——一屏常有好几张 PR 卡，主要按钮每屏最多一个（§1.7）。
 *  「不再提醒」= 对这张卡标看过（服务端 seen）：之后不进需要你，PR 又有动静会重新冒出来 */
function PrCard({ it, quiet }: { it: WorkItemX; quiet?: boolean }) {
  return (
    <Card glyph="fork" tone={quiet ? "quiet" : undefined} dataKind="pr" title={itemHeadline(it)} why={[it.reason, it.who?.project, ago(it.lastAt)].filter(Boolean).join(dot)}
      acts={<>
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

function ItemCard({ c }: { c: Extract<NeedCard, { kind: "item" }> }) {
  const it = c.item, n = familyCount(it);
  const retry = async () => {
    const r = await postResult<{ msg?: string }>("/api/pipeline/retry", { id: it.id });
    toast(r.ok ? t(r.msg || "已重来") : r.msg, r.ok ? "info" : "bad");
    void refreshWork();
  };
  return (
    <Card glyph={cardGlyph(c)} dataKind="item" title={<>{itemHeadline(it)}{n > 1 && <Times n={n} />}</>}
      why={[it.reason || t("等你处理"), it.who?.roleName || it.who?.project, it.lastAt ? t("等了 {0}", ago(it.lastAt)) : ""].filter(Boolean).join(dot)}
      acts={<>
        {it.kind === "ask" ? <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "work", item: "assistant" })}>{t("去回复主助手")}</button> : <button type="button" class="nx-btn sm" onClick={() => openItem(it.id)}>{t("打开这件事 →")}</button>}
        {it.acts.includes("retry") && <button type="button" class="nx-btn sm" onClick={retry}>{t("从这一段重来")}</button>}
        {it.acts.includes("seen") && <button type="button" class="nx-btn sm ghost" onClick={() => void markSeen([it.id])}>{t("标记已读")}</button>}
      </>} />
  );
}

/** 「需要你」整段：分区头（「需要你 n」+ 副标题「工作 a · 行动项 b · 论证 c」+ 右侧「批量」）、批处理条、卡片，
 *  下面两个默认收起的组：「PR」（7 天没动静的，和工作页同一组）、「更早的行动项」（7 天没动，组头批量完成 / 推迟 / 忽略）。
 *  summary 由 model.needsSummary 算好传进来；n 只数上面画出来的卡，和副标题的明细相加一致 */
export function NeedsYou({ summary, loading, error, boardError, initialLimit }: { summary: NeedsSummary; loading: boolean; error: boolean; boardError: string; initialLimit?: number }) {
  const { cards, older, prs } = summary;
  const [multi, setMulti] = useState(false), [picked, setPicked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const limited = !!initialLimit && initialLimit > 0 && cards.length > initialLimit;
  // 批量处理时先展开全部卡，保证全选永远不涉及看不见的行动项。
  const showAll = expanded || multi || !limited;
  const visible = showAll ? cards : cards.slice(0, initialLimit);
  const actions = cards.filter((c): c is Extract<NeedCard, { kind: "action" }> => c.kind === "action").map((c) => c.a);
  const live = prunePicked(picked, actions);
  const pick = (id: string, on: boolean) => { const n = new Set(live); if (on) n.add(id); else n.delete(id); setPicked(n); };
  const batch = async (state: BatchState) => {
    const ids = [...live]; if (!ids.length) return;
    await setActionState(ids, state, state === "snoozed" ? snoozeUntilTomorrowMin(formatTime(Date.now(), "time")) : undefined);
    setPicked(new Set());
  };
  const empty = !loading && !error && !cards.length;
  return (
    <section class="nx-td-sec" id="nx-td-needs" aria-labelledby="nx-td-needs-t">
      <SectionHead id="nx-td-needs-t" label={t("需要你")} count={loading ? "" : cards.length || ""} attention={cards.length > 0}>
        <span class="nx-spacer" />
        {!multi && !loading && cards.length > 0 && <span class="nx-td-h2-note">{needsBreakdown(summary).map(([k, n]) => t(k, n)).join(dot)}</span>}
        {(actions.length > 0 || multi) && <button type="button" class="nx-btn sm ghost" aria-pressed={multi} title={t("批量完成 / 推迟 / 忽略不需要你亲自处理的行动项")} onClick={() => { setMulti(!multi); setPicked(new Set()); }}>{t(multi ? "退出批量" : "批量")}</button>}
      </SectionHead>
      {multi && (
        <div class="nx-td-pickbar" role="toolbar" aria-label={t("批处理")}>
          <span>{t("已选 {0} / 共 {1}", live.size, actions.length)}</span>
          <button type="button" class="nx-btn sm ghost" disabled={!actions.length} onClick={() => setPicked(new Set(actions.map((a) => a.id)))}>{t("全选")}</button>
          <button type="button" class="nx-btn sm ghost" disabled={!live.size} onClick={() => setPicked(new Set())}>{t("清空")}</button>
          <span class="nx-spacer" />
          <button type="button" class="nx-btn sm primary" disabled={!live.size} onClick={() => batch("resolved")}>{t("完成")}</button>
          <button type="button" class="nx-btn sm" disabled={!live.size} onClick={() => batch("snoozed")}>{t("推迟到明天")}</button>
          <ConfirmButton cls="nx-btn sm ghost" disabled={!live.size} label={t("忽略")} ask={t("忽略选中的 {0} 件？忽略后不再出现在今天", live.size)} onConfirm={() => batch("dismissed")} />
        </div>
      )}
      {loading && <><div class="nx-td-skeleton" /><div class="nx-td-skeleton" /></>}
      {error && <div class="nx-state" data-state="error">{t("行动项加载失败，请稍后刷新")}</div>}
      {boardError && <div class="nx-state" data-state="error">{boardError}</div>}
      {empty && !boardError && <div class="nx-td-empty">{t("今天没有需要你的事")}</div>}
      {visible.map((c) => c.kind === "decision" ? <DecisionCard key={c.key} d={c.d} item={c.item} />
        : c.kind === "release" ? <ReleaseCard key={c.key} it={c.item} />
        : c.kind === "pr" ? <PrCard key={c.key} it={c.item} />
        : c.kind === "item" ? <ItemCard key={c.key} c={c} />
        : <ActionCard key={c.key} a={c.a} glyph={cardGlyph(c)} multi={multi} picked={live.has(c.a.id)} onPick={(on) => pick(c.a.id, on)} />)}
      {limited && !multi && <button type="button" class="nx-btn sm ghost nx-ab-expand-needs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? t("收起其余事项") : t("展开其余 {0} 项", cards.length - initialLimit!)}</button>}
      {!loading && <Fold id="pr" label="PR" n={prs.length}>{prs.map((it) => <PrCard key={it.id} it={it} quiet />)}</Fold>}
      {!loading && (
        <Fold id="older" label="更早的行动项" n={older.length} tools={<>
          <button type="button" class="nx-btn sm ghost" onClick={() => void setActionState(older.map((a) => a.id), "resolved")}>{t("完成")}</button>
          <button type="button" class="nx-btn sm ghost" onClick={() => void setActionState(older.map((a) => a.id), "snoozed", snoozeUntilTomorrowMin(formatTime(Date.now(), "time")))}>{t("推迟到明天")}</button>
          <ConfirmButton cls="nx-btn sm ghost" label={t("忽略")} ask={t("忽略这 {0} 件更早的行动项？忽略后不再出现在今天", older.length)} onConfirm={() => setActionState(older.map((a) => a.id), "dismissed")} />
        </>}>
          {older.map((a) => <ActionCard key={a.id} a={a} glyph={cardGlyph({ kind: "action", key: a.id, a })} tone="quiet" multi={false} picked={false} onPick={() => {}} />)}
        </Fold>
      )}
    </section>
  );
}

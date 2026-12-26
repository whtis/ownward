// 列表的原地 peek（DESIGN §6）与手机列表页底部的胶囊（§7）：两处都只给同一件事的第一条待处理 Decision 那三个键。
// 作答只走 state/decisions.ts submitDecision（POST /api/decisions/:id，规则 13）；「本任务」要看 rememberLimit——
// Decision 投影上没带、当前会话的 pending 里也找不到时灰掉并说明，不猜。非 Decision 的「需要你」（拍板 / PR / 可发布）只给理由 + 「打开 →」。
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate, WORK_SIDEBAR } from "../router.ts";
import { firstPendingFor, pendingDecisions, phaseOf, resetPhase, submitDecision } from "../state/decisions.ts";
import { session } from "../state/session.ts";
import { closePeek, listOpen, workItems } from "../state/work.ts";
import type { DecisionView, PendingItem, WorkItem } from "../types.ts";
import { DecisionKeys } from "./DecisionKeys.tsx";
import { capsuleFor, clipTitle, whoName, type DecisionX } from "./list-model.ts";

/** 「本任务」能不能点：Decision 投影自带的 rememberLimit 优先；没有就看当前会话 pending 里同一条的；都没有当 none（灰掉并说原因） */
export function rememberLimitOf(d: DecisionView): PendingItem["rememberLimit"] {
  const own = (d as DecisionX).rememberLimit;
  if (own) return own;
  const p = session.value?.dev?.pending?.find((x) => x.decisionId === d.id);   // .value：会话晚到也能把「本任务」点亮
  return p?.rememberLimit || "none";
}
/** 等宽那一行：Bash 给命令，提问给问题，别的工具给 brief */
export function peekBody(d: DecisionView): string {
  if (d.kind === "bash") return d.subject.command ? `$ ${d.subject.command}` : d.subject.brief;
  if (d.kind === "question") return d.subject.question || d.subject.brief;
  return d.subject.brief;
}

export function openItem(it: WorkItem) {
  closePeek(); listOpen.value = false;
  navigate({ tab: "work", item: it.id, turn: null, drawer: null }, { via: WORK_SIDEBAR });
}

/** 一行下面原地展开的块。Space / Esc 由 shortcuts.ts 管（app.tsx escBack 先收 peek）；打开时焦点给第一个能点的键（「允许一次」），Enter 就是它。
 *  三个键就是请求坞那套 DecisionKeys（§9.7 三处长一个样）；它不收 ref，所以挂载后在容器里找第一个没灰的按钮聚焦 */
export function Peek({ it, onOpen = openItem }: { it: WorkItem; onOpen?: (it: WorkItem) => void }) {
  const d = it.pending > 0 ? firstPendingFor(it.links?.sessionId || it.id, it.id) : null;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus(); }, [d?.id, it.id]);
  const open = () => onOpen(it);
  if (!d) {
    return (
      <div class="nx-peek" ref={box} role="group" aria-label={t("需要你")} data-kind="plain">
        <div class="nx-peek-why">{t(it.reason || "等你处理")}</div>
        <div class="nx-peek-acts"><span class="nx-spacer" /><button type="button" class="nx-btn sm ghost" data-act="open" onClick={open}>{t("打开 →")}</button></div>
      </div>
    );
  }
  const ph = phaseOf(d.id);
  const body = peekBody(d), why = d.kind === "signoff" ? (d.subject.question || "") : (d.policy?.why || "");
  return (
    <div class="nx-peek" ref={box} role="group" aria-label={t("需要你")} data-kind={d.kind}>
      <div class="nx-peek-cmd mono" title={body}>{body}</div>
      {why && <div class="nx-peek-why">{why}</div>}
      {ph.k === "error" && <div class="nx-peek-err" role="alert">{t("没答上：{0}", ph.msg)} <button type="button" class="nx-link" onClick={() => resetPhase(d.id)}>{t("再试")}</button></div>}
      {ph.k === "settled" && <div class="nx-peek-why nx-dim" role="status">{t(ph.choice === "allow" ? "已允许" : ph.choice === "answer" ? "已回答" : "已拒绝")}</div>}
      <div class="nx-peek-acts">
        {/* rememberLimit 按 rememberLimitOf 补齐（投影没带就看当前会话 pending），不让 keyTarget 退回默认档 */}
        <DecisionKeys key={d.id} decision={{ ...d, rememberLimit: rememberLimitOf(d) } as DecisionX} size="sm" onDone={(p) => { if (p.k === "settled") closePeek(); }} />
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" data-act="open" onClick={open}>{t("打开 →")}</button>
      </div>
    </div>
  );
}

/** 手机（≤640）工作列表页底部的胶囊：第一条待处理；策略判问且非高危才给「允许一次」，否则只给「看」 */
export function Capsule() {
  const c = capsuleFor(pendingDecisions.value);
  if (!c) return null;
  const { d, oneTap } = c;
  const items = workItems.value?.items || [];
  const it = d.workItemId !== undefined ? items.find((x) => x.id === d.workItemId)
    : items.find((x) => x.links?.sessionId === d.sessionId && x.column === "needs-you") || items.find((x) => x.id === d.taskId || x.links?.sessionId === d.sessionId);
  const who = it ? whoName(it) : d.taskId;
  const ph = phaseOf(d.id), busy = ph.k === "submitting";
  const what = d.kind === "question" ? d.subject.question || d.subject.brief : d.kind === "bash" ? d.subject.command || d.subject.brief : d.subject.brief;
  const sub = d.kind === "signoff" ? d.subject.question : d.policy?.why;
  const look = () => {
    if (d.workItemId === null) navigate({ tab: "today", todayView: "board", item: null });
    else if (it) openItem(it);
    else navigate({ tab: "work", item: d.workItemId || d.taskId, turn: null }, { via: WORK_SIDEBAR });
  };
  return (
    <div class="nx-capsule" role="group" aria-label={t(d.kind === "signoff" ? "需要你拍板" : "需要你批准")}>
      <svg class="nx-capsule-ic" viewBox="0 0 20 20" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2" /><path d="M7 9V6.5a3 3 0 0 1 6 0V9" /></svg>
      <div class="nx-capsule-t">
        <div class="nx-capsule-l1">{d.kind === "question" ? t("{0} 想问你", who) : d.kind === "signoff" ? t("{0} 等你拍板", who) : t("{0} 想运行", who)} <span class="mono">{clipTitle(what, 24)}</span></div>
        {sub && <div class="nx-capsule-l2">{sub}</div>}
      </div>
      {oneTap && d.workItemId !== null && <button type="button" class="nx-capsule-btn" data-act="allow" disabled={busy} onClick={() => void submitDecision(d.id, "allow", {})}>{t("允许一次")}</button>}
      <button type="button" class="nx-capsule-btn ghost" data-act="open" onClick={look}>{t("看")}</button>
    </div>
  );
}

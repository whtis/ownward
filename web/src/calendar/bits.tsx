import type { MouseEventHandler } from "preact";
import { useState } from "preact/hooks";
import { postResult } from "../api.ts";
import type { AutomationCalendarEntry, AutomationCalendarIssue, AutomationCalendarOverview } from "./types.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { formatTime } from "../time.ts";
import { entryLabel, entryTone, ISSUE_LABEL, occurrenceLabel, scheduleText } from "./model.ts";

export const roleName = (data: AutomationCalendarOverview, id: string) => data.roles.find((r) => r.id === id)?.name || id;
export function CalendarEntry({ entry: e, data, onClick }: { entry: AutomationCalendarEntry; data: AutomationCalendarOverview; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" class="nx-cal-entry" data-tone={entryTone(e)} onClick={onClick}><time>{formatTime(e.scheduledFor, "time")}</time><span class="nx-cal-entry-main"><strong>{e.name}</strong><small class="nx-cal-role">{roleName(data, e.roleId)}{e.kind === "manual" ? ` · ${t("手动试跑")}` : ""}</small></span><small class="nx-cal-status">{t(entryLabel(e))}</small></button>;
}
export function IssueRow({ issue, onClick }: { issue: AutomationCalendarIssue; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" class="nx-cal-issue" data-tone={issue.reason === "failed" ? "bad" : "attention"} onClick={onClick}><span class="nx-cal-issue-dot" aria-hidden="true" /><strong>{issue.name}</strong><span class="nx-cal-issue-reason">{t(ISSUE_LABEL[issue.reason])}<span class="nx-cal-arrow" aria-hidden="true"> →</span></span></button>;
}
export function CalendarDetail({ entry, issue, data, onClose, onReload }: { entry?: AutomationCalendarEntry; issue?: AutomationCalendarIssue; data: AutomationCalendarOverview; onClose: () => void; onReload?: () => void }) {
  const [busy, setBusy] = useState(false);
  const row = entry || issue; if (!row) return null;
  const o = row.occurrence, rule = data.rules.find((r) => r.id === row.ruleId), originalTime = entry?.scheduledFor || o?.scheduledFor, summary = data.summaries.find((s) => s.ruleId === row.ruleId);

  async function toggleShift(id: string, nextEnabled: boolean) {
    setBusy(true);
    try {
      const r = await postResult<{ msg?: string }>(`/api/shifts/${encodeURIComponent(id)}`, { enabled: nextEnabled });
      toast(r.ok ? t(nextEnabled ? "已恢复排班" : "已暂停排班") : t(r.msg || "操作失败"), r.ok ? "info" : "bad");
      if (r.ok) onReload?.();
    } finally { setBusy(false); }
  }
  async function runShiftNow(id: string) {
    setBusy(true);
    try {
      const r = await postResult<{ msg?: string }>(`/api/shifts/${encodeURIComponent(id)}/run`, {});
      toast(r.ok ? t(r.msg || "已触发试跑") : t(r.msg || "试跑失败"), r.ok ? "info" : "bad");
      if (r.ok) onReload?.();
    } finally { setBusy(false); }
  }

  return <aside class="nx-cal-detail" tabIndex={-1} aria-label={t("定时任务详情")}>
    <header><h2>{row.name}</h2><button class="nx-btn sm ghost" type="button" aria-label={t("关闭详情")} onClick={onClose}>×</button></header>
    <p class="nx-dim">{roleName(data, row.roleId)} · {t(row.scope === "work" ? "工作" : row.scope === "private" ? "私人" : "未分范围")}</p>
    <p class="nx-cal-detail-status">{issue ? t(ISSUE_LABEL[issue.reason]) : entry ? t(entryLabel(entry)) : ""}</p>
    {originalTime && <p>{t("原定 {0}", formatTime(originalTime))} · {t(o?.manual || entry?.kind === "manual" ? "手动试跑" : "定时运行")}</p>}
    {o?.endedAt && <p class="nx-dim">{t("结束于 {0}", formatTime(o.endedAt))}</p>}
    {o?.result && <><h3>{t("业务结果")}</h3><p>{t("模型自报，待核查")}</p><p>{o.result.summary}</p></>}
    {o?.note && <p class="nx-dim">{o.note}</p>}
    {o?.result?.evidence.length ? <><h3>{t("产物与证据")}</h3><p class="nx-dim">{t("由执行角色提供，尚未验证内容与交付状态")}</p>{o.result.evidence.map((e, i) => { const url = /^https?:\/\/\S+$/.test(e) ? safeUrl(e) : null; return <p class="nx-cal-evidence" key={i}>{url ? <a href={safeUrl(e)} target="_blank" rel="noopener noreferrer">{e}</a> : <code>{e}</code>}</p>; })}</> : o && <p class="nx-dim">{t("尚无可核查的产物证据")}</p>}
    {o?.taskId && <button class="nx-btn sm" onClick={() => navigate({ tab: "work", item: o.taskId! })}>{t("打开原始执行记录")}</button>}
    {rule && <>
      <h3>{t("执行计划")}</h3>
      <p>{t(rule.enabled ? "已启用" : "已停用")} · {scheduleText(rule.schedule, t)}</p>
      <p>{rule.nextAt ? t("下次 {0}", formatTime(rule.nextAt)) : t("后续尚未排定")}</p>
      <details class="nx-cal-requirements"><summary>{t("职责与交付要求")}</summary><p class="nx-cal-instruction">{rule.instruction}</p></details>
      <div class="nx-cal-shift-acts">
        <button class="nx-btn sm" disabled={busy} onClick={() => void runShiftNow(rule.id)}>{t("立即运行")}</button>
        <button class="nx-btn sm ghost" disabled={busy} onClick={() => void toggleShift(rule.id, !rule.enabled)}>{t(rule.enabled ? "暂停排班" : "恢复排班")}</button>
        <button class="nx-btn sm ghost" onClick={() => navigate({ tab: "settings", item: "automation", field: `/roleAutomations/${rule.id}` })}>{t("编辑定时规则")}</button>
      </div>
    </>}
    {o && <details><summary>{t("本次执行时的规则")}</summary><p>{scheduleText(o.rule.schedule, t)}</p><p class="nx-cal-instruction">{o.rule.instruction}</p></details>}
    {!rule && <p class="nx-dim">{t("当前规则已不存在，保留原始执行记录")}</p>}
    <h3>{t("最近一次定时运行")}</h3><p>{t(occurrenceLabel(summary?.latestScheduled))}</p>
    {summary?.latestScheduled && <p class="nx-dim">{formatTime(summary.latestScheduled.scheduledFor)}{summary.latestScheduled.taskId && <> · <a href={`?tab=work&item=${encodeURIComponent(summary.latestScheduled.taskId)}`}>{t("打开任务")}</a></>}</p>}
  </aside>;
}

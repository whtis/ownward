import type { MouseEventHandler } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import type { AutomationCalendarEntry, AutomationCalendarIssue, AutomationCalendarOverview, AutomationRuleView } from "./types.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { toast } from "../state/toast.ts";
import { formatTime } from "../time.ts";
import { describeSchedule, entryLabel, entryTone, ISSUE_LABEL, occurrenceLabel, scheduleText } from "./model.ts";

export const roleName = (data: AutomationCalendarOverview, id: string) =>
  id === "none" ? t("通用 Worker") : (data.roles.find((r) => r.id === id)?.name || id);
export function CalendarEntry({ entry: e, data, onClick }: { entry: AutomationCalendarEntry; data: AutomationCalendarOverview; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" class="nx-cal-entry" data-tone={entryTone(e)} onClick={onClick}><time>{formatTime(e.scheduledFor, "time")}</time><span class="nx-cal-entry-main"><strong>{e.name}</strong><small class="nx-cal-role">{roleName(data, e.roleId)}{e.kind === "manual" ? ` · ${t("手动试跑")}` : ""}</small></span><small class="nx-cal-status">{t(entryLabel(e))}</small></button>;
}
export function IssueRow({ issue, onClick }: { issue: AutomationCalendarIssue; onClick: MouseEventHandler<HTMLButtonElement> }) {
  return <button type="button" class="nx-cal-issue" data-tone={issue.reason === "failed" ? "bad" : "attention"} onClick={onClick}><span class="nx-cal-issue-dot" aria-hidden="true" /><strong>{issue.name}</strong><span class="nx-cal-issue-reason">{t(ISSUE_LABEL[issue.reason])}<span class="nx-cal-arrow" aria-hidden="true"> →</span></span></button>;
}
interface ShiftRunHistoryItem {
  runAt: string;
  scheduledFor: string;
  manual?: boolean;
  taskId?: string;
  status: "running" | "ok" | "error" | "skipped";
  summary?: string;
  error?: string;
}

export function CalendarDetail({ entry, issue, data, onClose, onReload, onEdit }: { entry?: AutomationCalendarEntry; issue?: AutomationCalendarIssue; data: AutomationCalendarOverview; onClose: () => void; onReload?: () => void; onEdit?: (id: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [history, setHistory] = useState<ShiftRunHistoryItem[] | null>(null);
  const [histLoading, setHistLoading] = useState(false);
  const row = entry || issue;
  const ruleId = row?.ruleId || "";
  useEffect(() => {
    setConfirmDel(false);
    setHistory(null);
    setHistLoading(false);
  }, [ruleId]);
  if (!row) return null;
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
  async function deleteShift(id: string) {
    setBusy(true);
    try {
      const res = await fetch(`/api/shifts/${encodeURIComponent(id)}`, { method: "DELETE", credentials: "same-origin" });
      if (!res.ok) { toast(t("删除失败"), "bad"); return; }
      toast(t("已删除定时任务"));
      setConfirmDel(false);
      onClose();
      onReload?.();
    } catch {
      toast(t("删除失败"), "bad");
    } finally { setBusy(false); }
  }
  const histReqRef = useRef(0);
  useEffect(() => () => { histReqRef.current++; }, []);
  async function loadHistory(id: string) {
    if (history !== null || histLoading) return;
    const reqSeq = ++histReqRef.current;
    setHistLoading(true);
    try {
      const res = await getJSON<{ ok?: boolean; shift?: { recentRuns?: ShiftRunHistoryItem[] } }>(`/api/shifts/${encodeURIComponent(id)}`);
      if (reqSeq !== histReqRef.current || rule?.id !== id) return;
      const list = Array.isArray(res?.shift?.recentRuns) ? [...res.shift.recentRuns].reverse() : [];
      setHistory(list);
    } catch {
      if (reqSeq === histReqRef.current && rule?.id === id) setHistory([]);
    } finally {
      if (reqSeq === histReqRef.current) setHistLoading(false);
    }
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
        <button class="nx-btn sm ghost" onClick={() => (onEdit ? onEdit(rule.id) : navigate({ tab: "today", todayView: "calendar", item: `shift:edit:${rule.id}` }))}>{t("编辑定时规则")}</button>
        {confirmDel ? (
          <>
            <button class="nx-btn sm danger" disabled={busy} onClick={() => void deleteShift(rule.id)}>{t("确认删除")}</button>
            <button class="nx-btn sm ghost" disabled={busy} onClick={() => setConfirmDel(false)}>{t("取消")}</button>
          </>
        ) : (
          <button class="nx-btn sm ghost" disabled={busy} onClick={() => setConfirmDel(true)}>{t("删除")}</button>
        )}
      </div>
      <details class="nx-cal-history" onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) void loadHistory(rule.id); }}>
        <summary>{t("最近运行历史")}{history !== null ? ` (${history.length})` : ""}</summary>
        {histLoading ? (
          <p class="nx-dim">{t("正在读取运行历史…")}</p>
        ) : history && history.length > 0 ? (
          <ul class="nx-cal-runs">
            {history.map((r, i) => (
              <li key={`${r.runAt}-${i}`} class="nx-cal-run">
                <span class="nx-shift-chip" data-tone={r.status === "error" ? "bad" : r.status === "ok" ? "ok" : r.status === "running" ? "running" : undefined}>
                  {t(r.status === "ok" ? "成功" : r.status === "error" ? "失败" : r.status === "running" ? "运行中" : "跳过")}
                </span>
                <span>{t(r.manual ? "手动" : "定时")}</span>
                <time class="mono">{formatTime(r.scheduledFor || r.runAt)}</time>
                {r.taskId && <button type="button" class="nx-link" onClick={() => navigate({ tab: "work", item: r.taskId! })}>{t("打开任务")}</button>}
                {(r.error || r.summary) && <span class="nx-dim">{(r.error || r.summary || "").slice(0, 120)}</span>}
              </li>
            ))}
          </ul>
        ) : (
          <p class="nx-dim">{t("尚无运行历史")}</p>
        )}
      </details>
    </>}
    {o && <details><summary>{t("本次执行时的规则")}</summary><p>{scheduleText(o.rule.schedule, t)}</p><p class="nx-cal-instruction">{o.rule.instruction}</p></details>}
    {!rule && <p class="nx-dim">{t("当前规则已不存在，保留原始执行记录")}</p>}
    <h3>{t("最近一次定时运行")}</h3><p>{t(occurrenceLabel(summary?.latestScheduled))}</p>
    {summary?.latestScheduled && <p class="nx-dim">{formatTime(summary.latestScheduled.scheduledFor)}{summary.latestScheduled.taskId && <> · <a href={`?tab=work&item=${encodeURIComponent(summary.latestScheduled.taskId)}`}>{t("打开任务")}</a></>}</p>}
  </aside>;
}

export function DisabledSchedules({
  rules,
  data,
  timezone,
  onReload,
  onEdit,
}: {
  rules: AutomationRuleView[];
  data: AutomationCalendarOverview;
  timezone: string;
  onReload?: () => Promise<void> | void;
  onEdit?: (id: string) => void;
}) {
  const [enablingIds, setEnablingIds] = useState<Record<string, boolean>>({});
  if (!rules.length) return null;

  async function enableShift(rule: AutomationRuleView) {
    if (enablingIds[rule.id]) return;
    setEnablingIds((cur) => ({ ...cur, [rule.id]: true }));
    try {
      const r = await postResult<{ msg?: string }>(`/api/shifts/${encodeURIComponent(rule.id)}`, { enabled: true });
      toast(r.ok ? t("已恢复排班") : t(r.msg || "操作失败"), r.ok ? "info" : "bad");
      if (r.ok) await onReload?.();
    } finally {
      setEnablingIds((cur) => {
        const next = { ...cur };
        delete next[rule.id];
        return next;
      });
    }
  }

  return (
    <details class="nx-cal-disabled">
      <summary class="nx-cal-disabled-head">
        <span class="nx-cal-disabled-chev" aria-hidden="true">
          <svg viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>
        </span>
        <span class="nx-cal-disabled-title">{t("已停用的定时任务")}</span>
        <span class="nx-cal-disabled-count">{t("{0} 项", rules.length)}</span>
      </summary>
      <ul class="nx-cal-disabled-list">
        {rules.map((r) => {
          const rLabel = roleName(data, r.roleId);
          const sched = describeSchedule(r.schedule, t, timezone);
          const busy = !!enablingIds[r.id];
          return (
            <li key={r.id} class="nx-cal-disabled-row">
              <div class="nx-cal-disabled-main">
                <strong class="nx-cal-disabled-name" title={r.name}>{r.name}</strong>
                <span class="nx-cal-disabled-role" title={rLabel}>{rLabel}</span>
              </div>
              <div class="nx-cal-disabled-sched" title={sched.tooltip}>
                <span class="nx-cal-disabled-human">{sched.primary}</span>
                {sched.secondary && <code class="nx-cal-disabled-raw">{sched.secondary}</code>}
              </div>
              <div class="nx-cal-disabled-acts">
                <button
                  type="button"
                  class="nx-btn sm"
                  disabled={busy}
                  onClick={() => void enableShift(r)}
                >
                  {t(busy ? "启用中…" : "启用")}
                </button>
                <button
                  type="button"
                  class="nx-btn sm nx-cal-disabled-edit"
                  onClick={() => (onEdit ? onEdit(r.id) : navigate({ tab: "today", todayView: "calendar", item: `shift:edit:${r.id}` }))}
                >
                  {t("编辑")}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

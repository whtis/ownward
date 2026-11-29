import type { AutomationCalendarEntry, AutomationCalendarIssue, AutomationOccurrence, RoleSchedule } from "./types.ts";

export function dayKey(at: string | number, timezone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
export function addDays(day: string, n: number): string { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function weekStart(day: string): string { return addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7)); }
export function rangeFor(day: string, view: "week" | "month") { return { from: weekStart(view === "month" ? `${day.slice(0, 7)}-01` : day), days: view === "month" ? 42 : 7 }; }
export function moveDate(day: string, view: "week" | "month", step: number): string {
  if (view === "week") return addDays(day, step * 7);
  const d = new Date(`${day.slice(0, 7)}-01T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() + step); return d.toISOString().slice(0, 10);
}
export function occurrenceLabel(o?: AutomationOccurrence): string {
  if (!o) return "尚未正式运行";
  if (o.state === "skipped") return "已跳过";
  if (o.state === "unknown" || o.runtime === "unknown") return "结果待确认";
  if (o.state === "reserved") return "正在启动";
  if (o.state === "running") return "正在运行";
  if (o.runtime === "failed") return "执行失败";
  if (o.runtime === "interrupted") return "已中断";
  if (o.runtime === "cancelled") return "已取消";
  if (o.result) return { achieved: "自报完成，待核查", partial: "部分完成", blocked: "任务受阻", failed: "业务失败" }[o.result.status];
  return "执行已结束，缺少业务结果";
}
export const entryLabel = (e: AutomationCalendarEntry): string => e.occurrence ? occurrenceLabel(e.occurrence) : e.status === "missed" ? "到点未启动" : "尚未开始";
export const entryTone = (e: AutomationCalendarEntry): string => e.occurrence?.runtime === "failed" || e.occurrence?.result?.status === "failed" ? "bad" : e.status === "missed" || e.occurrence?.state === "unknown" || ["partial", "blocked"].includes(e.occurrence?.result?.status || "") ? "attention" : e.occurrence?.state === "running" ? "running" : "normal";
export const ISSUE_LABEL: Record<AutomationCalendarIssue["reason"], string> = { unknown: "结果待确认", failed: "执行或业务失败", interrupted: "执行已中断", cancelled: "执行已取消", skipped: "本轮已跳过", partial: "本轮只完成一部分", blocked: "任务受阻", missing_result: "执行结束但缺少业务结果", overdue: "到点未启动", role_unavailable: "负责角色不在岗或有冲突", scope_conflict: "任务与角色范围不一致", schedule_exhausted: "后续尚未排定" };
export function scheduleText(s: RoleSchedule, t: (s: string, ...args: any[]) => string): string {
  const expr = (s as { expr?: string }).expr;
  const tz = (s as { tz?: string }).tz;
  if (expr) return `Cron · ${expr}${tz ? ` (${tz})` : ""}`;
  if (s.kind === "once") return t("单次");
  if (s.kind === "calendar") return t("精确时间表 · {0} 个时间", s.instants.length);
  if (s.kind === "interval") return t("每 {0} 分钟", s.minutes);
  const names = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${s.days.map((d) => t(names[d])).join(" / ")} ${s.time} · ${s.timezone}`;
}

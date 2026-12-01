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
export interface ScheduleSummary {
  primary: string;
  secondary?: string;
  tooltip?: string;
}

const WEEKDAY_KEYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const CRON_DOW_MAP: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
  "0": 0, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 0,
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

function parseCronHours(field: string, min: number): string | null {
  const parts = field.split(",");
  if (!parts.length || parts.length > 4) return null;
  const out: string[] = [];
  for (const p of parts) {
    if (!/^\d{1,2}$/.test(p)) return null;
    const h = Number(p);
    if (h < 0 || h > 23) return null;
    out.push(`${pad2(h)}:${pad2(min)}`);
  }
  return out.join(" / ");
}

function parseCronDowList(field: string): number[] | null {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const token of field.toUpperCase().split(",")) {
    if (!token) return null;
    const range = /^([A-Z0-9]+)-([A-Z0-9]+)$/.exec(token);
    if (range) {
      const rawA = range[1]!, rawB = range[2]!;
      const a = rawA === "7" ? 7 : CRON_DOW_MAP[rawA];
      const b = rawB === "7" ? 7 : CRON_DOW_MAP[rawB];
      if (a === undefined || b === undefined || a > b) return null;
      for (let d = a; d <= b; d++) {
        const norm = d === 7 ? 0 : d;
        if (!seen.has(norm)) { seen.add(norm); out.push(norm); }
      }
    } else {
      const d = CRON_DOW_MAP[token];
      if (d === undefined) return null;
      if (!seen.has(d)) { seen.add(d); out.push(d); }
    }
  }
  return out.length ? out : null;
}

function humanizeCron(expr: string, t: (s: string, ...args: any[]) => string): string | null {
  const parts = expr.trim().split(/\s+/);
  const five = parts.length === 5 ? parts : (parts.length === 6 && (parts[0] === "0" || parts[0] === "00") ? parts.slice(1) : null);
  if (!five) return null;
  const [minF, hourF, domF, monF, dowF] = five as [string, string, string, string, string];
  if (monF !== "*") return null;

  const stepMin = /^\*\/(\d{1,2})$/.exec(minF);
  if (stepMin && hourF === "*" && domF === "*" && dowF === "*") {
    const n = Number(stepMin[1]);
    if (n >= 1 && n <= 59) return t("每 {0} 分钟", n);
  }
  const stepHour = /^\*\/(\d{1,2})$/.exec(hourF);
  if (stepHour && /^\d{1,2}$/.test(minF) && Number(minF) === 0 && domF === "*" && dowF === "*") {
    const n = Number(stepHour[1]);
    if (n >= 1 && n <= 23) return t("每 {0} 小时", n);
  }

  if (!/^\d{1,2}$/.test(minF)) return null;
  const min = Number(minF);
  if (min < 0 || min > 59) return null;
  const times = parseCronHours(hourF, min);
  if (!times) return null;

  if (domF === "*") {
    if (dowF === "*") return t("每天 {0}", times);
    const dows = parseCronDowList(dowF);
    if (!dows) return null;
    const sortedKey = [...dows].sort((a, b) => a - b).join(",");
    if (sortedKey === "0,1,2,3,4,5,6") return t("每天 {0}", times);
    if (sortedKey === "1,2,3,4,5") return t("工作日 {0}", times);
    if (sortedKey === "0,6") return t("周末 {0}", times);
    if (dows.length === 1) return t("每{0} {1}", t(WEEKDAY_KEYS[dows[0]!]), times);
    return `${dows.map((d) => t(WEEKDAY_KEYS[d])).join(" / ")} ${times}`;
  }

  if (dowF === "*") {
    const domParts = domF.split(",");
    if (domParts.length >= 1 && domParts.length <= 4 && domParts.every((p) => /^\d{1,2}$/.test(p) && Number(p) >= 1 && Number(p) <= 31)) {
      return t("每月 {0} 日 {1}", domParts.map((p) => String(Number(p))).join(", "), times);
    }
  }
  return null;
}

function formatOnceAt(iso: string, timezone?: string): string | undefined {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        ...(timezone ? { timeZone: timezone } : {}),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
    );
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  } catch {
    return undefined;
  }
}

export function describeSchedule(s: RoleSchedule, t: (s: string, ...args: any[]) => string, timezone?: string): ScheduleSummary {
  if (s.kind === "calendar" && s.expr) {
    const human = humanizeCron(s.expr, t);
    const secondary = s.tz ? `${s.expr} · ${s.tz}` : s.expr;
    const tooltip = `Cron · ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
    return { primary: human || t("自定义排期"), secondary, tooltip };
  }
  if (s.kind === "once") {
    const at = s.at ? formatOnceAt(s.at, timezone) : undefined;
    return { primary: t("单次"), ...(at ? { secondary: at, tooltip: s.at } : {}) };
  }
  if (s.kind === "calendar") {
    const primary = t("精确时间表 · {0} 个时间", s.instants.length);
    return { primary, ...(s.tz ? { secondary: s.tz, tooltip: `${primary} (${s.tz})` } : {}) };
  }
  if (s.kind === "interval") {
    const primary = s.minutes >= 60 && s.minutes % 60 === 0
      ? t("每 {0} 小时", s.minutes / 60)
      : t("每 {0} 分钟", s.minutes);
    return { primary };
  }
  const dows = s.days.filter((d) => d >= 0 && d <= 6);
  const sortedKey = [...new Set(dows)].sort((a, b) => a - b).join(",");
  let primary: string;
  if (sortedKey === "0,1,2,3,4,5,6") primary = t("每天 {0}", s.time);
  else if (sortedKey === "1,2,3,4,5") primary = t("工作日 {0}", s.time);
  else if (sortedKey === "0,6") primary = t("周末 {0}", s.time);
  else if (dows.length === 1) primary = t("每{0} {1}", t(WEEKDAY_KEYS[dows[0]!]), s.time);
  else primary = `${dows.map((d) => t(WEEKDAY_KEYS[d])).join(" / ")} ${s.time}`;
  return { primary, secondary: s.timezone, tooltip: `${primary} (${s.timezone})` };
}

export function scheduleText(s: RoleSchedule, t: (s: string, ...args: any[]) => string): string {
  const info = describeSchedule(s, t);
  return info.secondary ? `${info.primary} · ${info.secondary}` : info.primary;
}

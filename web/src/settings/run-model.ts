// 运行节的纯逻辑：事件源的状态点（同 旧 web/system.js renderSysState）、额度变色、运行状态一句话总览。
import type { DecisionView } from "../types.ts";
import type { ScheduleSpecView, ScheduleView } from "./types.ts";
import type { DotTone } from "./bits.tsx";

export const SOURCE_NAMES: [string, string][] = [["lark", "飞书"], ["github", "GitHub"], ["gmail", "Gmail"], ["stock", "股票"]];

/** 一个事件源：没启用 = 空心；gmail 没授权 = 坏；否则按最近心跳的年龄（飞书 2h、其余 30min 为一档，4 档内黄，再久红） */
export function sourceHealth(key: string, st: { sources?: Record<string, boolean>; health?: Record<string, string>; gmailConfigured?: boolean } | null, now = Date.now()): { tone: DotTone; text: string; at?: string } {
  const enabled = !!st?.sources?.[key];
  if (!enabled) return { tone: "hollow", text: "未启用" };
  if (key === "gmail" && !st?.gmailConfigured) return { tone: "bad", text: "未授权" };
  const ts = st?.health?.[key];
  const age = ts ? (now - Date.parse(ts)) / 1000 : Infinity, slow = key === "lark" ? 7200 : 1800;
  return { tone: age < slow ? "ok" : age < slow * 4 ? "warn" : "bad", text: ts ? "最近心跳" : "还没有心跳", at: ts };
}

/** 额度：≥90 红、≥70 黄（主仓 SwiftUI usageColor 的语义） */
export const usageTone = (pct: unknown): "" | "warn" | "bad" => { const n = Number(pct); return n >= 90 ? "bad" : n >= 70 ? "warn" : ""; };

export const SCHED_DOT: Record<string, DotTone> = { ok: "ok", attention: "warn", down: "bad", paused: "hollow", unknown: "hollow" };
export function scheduleSummary(list: ScheduleView[]): { tone: "ok" | "warn" | "bad"; text: string; n: number } {
  const coreDown = list.filter((s) => s.group === "core" && s.health?.level === "down").length;
  const att = list.filter((s) => s.health?.level === "attention" || s.health?.level === "down").length;
  if (coreDown) return { tone: "bad", text: "ownward 核心组件未在运行，部分功能暂停", n: coreDown };
  if (att) return { tone: "warn", text: "ownward 正常运行，{0} 项需要处理", n: att };
  return { tone: "ok", text: "ownward 正常运行，所有组件在线", n: 0 };
}

/** 审批审计尾部：服务端 /api/decisions?state=decided 不收 limit（最多回 500 条、顺序不保证），按决定时间倒序取前 n */
export function auditTail(list: DecisionView[], n = 50): DecisionView[] {
  const at = (d: DecisionView) => Date.parse(d.outcome?.at || d.requestedAt) || 0;
  return [...list].sort((a, b) => at(b) - at(a)).slice(0, n);
}

/** 改调度表单 → 服务端 ScheduleSpec（schedules.ts updateSchedule 同一套数值域；越界在这里先拦，服务端照样再校验一次）。
 *  launchd 只有三种：间隔分钟 / 每天 HH:MM / 每周 D HH:MM——不是 cron 表达式，crontab 的条目服务端不让改 */
export type SpecForm = { mode: "interval" | "daily" | "weekly"; minutes: string; time: string; weekday: string };
export function specFromForm(f: SpecForm): { spec: ScheduleSpecView } | { error: string } {
  if (f.mode === "interval") {
    const n = Number(f.minutes);
    if (!/^\d+$/.test(f.minutes.trim()) || n < 1 || n > 527_040) return { error: "间隔分钟数要是 1–527040 的整数" };
    return { spec: { mode: "interval", minutes: n } };
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(f.time.trim());
  const hour = m ? Number(m[1]) : NaN, minute = m ? Number(m[2]) : NaN;
  if (!m || hour > 23 || minute > 59) return { error: "时间要写成 HH:MM" };
  if (f.mode === "daily") return { spec: { mode: "daily", hour, minute } };
  const w = Number(f.weekday);
  if (!/^[0-6]$/.test(f.weekday)) return { error: "星期要是 0–6（0 = 周日）" };
  return { spec: { mode: "weekly", weekday: w, hour, minute } };
}
export const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
/** 一句话说清改成什么（确认框里给人看）；返回 [模板, 参数]，由调用方 t() */
export function specText(s: ScheduleSpecView): [string, ...(string | number)[]] {
  const hm = `${String(s.hour ?? 0).padStart(2, "0")}:${String(s.minute ?? 0).padStart(2, "0")}`;
  if (s.mode === "interval") return ["每 {0} 分钟一次", s.minutes ?? 0];
  if (s.mode === "daily") return ["每天 {0}", hm];
  return ["每{0} {1}", WEEKDAYS[s.weekday ?? 0] || "?", hm];
}

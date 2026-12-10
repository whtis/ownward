// Shift 时间原语计算与校验（at / every / cron+tz / dates，基于 croner，零进程轮询开销）。
import { Cron } from "croner";
import { cfg, resolveTimezone } from "../util.ts";
import type { ShiftSchedule } from "./types.ts";

export const MIN_EVERY_MS = 10_000;
export const MAX_TIMER_DELAY_MS = 60_000;
export const CATCH_UP_WINDOW_MS = 12 * 3600_000;
export const MAX_CONSECUTIVE_ERRORS = 5;
export const ERROR_BACKOFF_MS = [30_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export function defaultTimeZone(): string {
  return resolveTimezone(cfg.timezone);
}

export function validateSchedule(raw: unknown): ShiftSchedule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("schedule 必须是对象（kind: at | every | cron | dates）");
  }
  const s = raw as Record<string, unknown>;
  if (s.kind === "at") {
    const at = typeof s.at === "string" ? s.at.trim() : "";
    const ms = Date.parse(at);
    if (!at || !Number.isFinite(ms)) throw new Error("at 调度必须提供合法 ISO 时间字符串（如 2026-11-28T19:00:00+08:00）");
    return { kind: "at", at: new Date(ms).toISOString() };
  }
  if (s.kind === "every") {
    const everyMs = Number(s.everyMs);
    if (!Number.isFinite(everyMs) || everyMs < MIN_EVERY_MS) {
      throw new Error(`every 调度的 everyMs 至少为 ${MIN_EVERY_MS} 毫秒（10 秒）`);
    }
    const anchorMs = s.anchorMs !== undefined ? Number(s.anchorMs) : undefined;
    if (anchorMs !== undefined && !Number.isFinite(anchorMs)) throw new Error("anchorMs 必须是毫秒时间戳");
    return { kind: "every", everyMs: Math.floor(everyMs), ...(anchorMs !== undefined ? { anchorMs: Math.floor(anchorMs) } : {}) };
  }
  if (s.kind === "cron") {
    const expr = typeof s.expr === "string" ? s.expr.trim() : "";
    if (!expr) throw new Error("cron 调度必须提供非空表达式 expr");
    const tz = typeof s.tz === "string" && s.tz.trim() ? s.tz.trim() : defaultTimeZone();
    try {
      const cron = new Cron(expr, { timezone: tz, paused: true });
      cron.nextRun(new Date());
    } catch (e) {
      throw new Error(`cron 表达式或时区不合法：${e instanceof Error ? e.message : String(e)}`);
    }
    return { kind: "cron", expr, tz };
  }
  if (s.kind === "dates") {
    const rawList = Array.isArray(s.dates) ? s.dates : [];
    if (rawList.length === 0) throw new Error("dates 调度至少需要提供一个合法 ISO 时间");
    const parsed: number[] = [];
    for (const item of rawList) {
      const str = typeof item === "string" ? item.trim() : "";
      const ms = Date.parse(str);
      if (!str || !Number.isFinite(ms)) {
        throw new Error(`dates 调度包含不合法的 ISO 时间：${String(item)}`);
      }
      parsed.push(ms);
    }
    const uniqueSorted = [...new Set(parsed)].sort((a, b) => a - b).map((ms) => new Date(ms).toISOString());
    const tz = typeof s.tz === "string" && s.tz.trim() ? s.tz.trim() : defaultTimeZone();
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      throw new Error(`dates 调度时区不合法：${tz}`);
    }
    return { kind: "dates", dates: uniqueSorted, tz };
  }
  throw new Error("未知 schedule.kind（仅支持 at / every / cron / dates）");
}

/** 计算严格大于 nowMs 的下一次自然触发时间戳（毫秒）；一次性已过期的 at 或已耗尽的 dates 返回 null。 */
export function computeNextRunAtMs(schedule: ShiftSchedule, nowMs = Date.now()): number | null {
  if (schedule.kind === "at") {
    const target = Date.parse(schedule.at);
    if (!Number.isFinite(target)) return null;
    return target > nowMs ? target : null;
  }
  if (schedule.kind === "every") {
    const every = Math.max(MIN_EVERY_MS, Math.floor(schedule.everyMs));
    const anchor = schedule.anchorMs ?? nowMs;
    if (anchor > nowMs) return anchor;
    const elapsed = nowMs - anchor;
    const steps = Math.floor(elapsed / every) + 1;
    return anchor + steps * every;
  }
  if (schedule.kind === "dates") {
    let best: number | null = null;
    for (const d of schedule.dates) {
      const ms = Date.parse(d);
      if (Number.isFinite(ms) && ms > nowMs && (best === null || ms < best)) {
        best = ms;
      }
    }
    return best;
  }
  const tz = schedule.tz || defaultTimeZone();
  const cron = new Cron(schedule.expr, { timezone: tz, paused: true });
  const next = cron.nextRun(new Date(nowMs));
  return next ? next.getTime() : null;
}

/** 列出指定时间窗口 [startMs, endMs] 内的计划触发时间点（供日历视图投影，封顶 maxCount 条）。 */
export function listOccurrencesInRange(
  schedule: ShiftSchedule,
  startMs: number,
  endMs: number,
  maxCount = 120,
): number[] {
  if (endMs <= startMs || maxCount <= 0) return [];
  if (schedule.kind === "at") {
    const t = Date.parse(schedule.at);
    return Number.isFinite(t) && t >= startMs && t <= endMs ? [t] : [];
  }
  if (schedule.kind === "every") {
    const every = Math.max(MIN_EVERY_MS, Math.floor(schedule.everyMs));
    const anchor = schedule.anchorMs ?? startMs;
    let cur = anchor >= startMs ? anchor : anchor + Math.ceil((startMs - anchor) / every) * every;
    const out: number[] = [];
    while (cur <= endMs && out.length < maxCount) {
      out.push(cur);
      cur += every;
    }
    return out;
  }
  if (schedule.kind === "dates") {
    const out: number[] = [];
    for (const d of schedule.dates) {
      const t = Date.parse(d);
      if (Number.isFinite(t) && t >= startMs && t <= endMs) out.push(t);
    }
    out.sort((a, b) => a - b);
    return out.slice(0, maxCount);
  }
  const tz = schedule.tz || defaultTimeZone();
  const cron = new Cron(schedule.expr, { timezone: tz, paused: true });
  const out: number[] = [];
  let cursor = new Date(startMs - 1);
  while (out.length < maxCount) {
    const next = cron.nextRun(cursor);
    if (!next || next.getTime() > endMs) break;
    out.push(next.getTime());
    cursor = new Date(next.getTime() + 1_000);
  }
  return out;
}

/** 计算周期/多点调度相邻触发的最小间隔（毫秒）；一次性 `at` 或不足 2 次未来触发返回 null。 */
export function minScheduleIntervalMs(schedule: ShiftSchedule, nowMs = Date.now()): number | null {
  if (schedule.kind === "at") return null;
  if (schedule.kind === "every") return Math.max(MIN_EVERY_MS, Math.floor(schedule.everyMs));
  if (schedule.kind === "dates") {
    const ts = schedule.dates
      .map((d) => Date.parse(d))
      .filter((n) => Number.isFinite(n))
      .sort((a, b) => a - b);
    if (ts.length < 2) return null;
    let min = Infinity;
    for (let i = 1; i < ts.length; i++) min = Math.min(min, ts[i]! - ts[i - 1]!);
    return Number.isFinite(min) ? min : null;
  }
  const tz = schedule.tz || defaultTimeZone();
  const cron = new Cron(schedule.expr, { timezone: tz, paused: true });
  const runs = cron.nextRuns(6, new Date(nowMs));
  if (runs.length < 2) return null;
  let min = Infinity;
  for (let i = 1; i < runs.length; i++) {
    min = Math.min(min, runs[i]!.getTime() - runs[i - 1]!.getTime());
  }
  return Number.isFinite(min) ? min : null;
}

/** 连续失败指数退避（30s -> 1m -> 5m -> 15m -> 60m）。 */
export function applyFailureBackoff(naturalNextMs: number | null, consecutiveErrors: number, nowMs = Date.now()): number | null {
  if (naturalNextMs === null) return null;
  if (consecutiveErrors <= 0) return naturalNextMs;
  const idx = Math.min(consecutiveErrors - 1, ERROR_BACKOFF_MS.length - 1);
  const minWake = nowMs + ERROR_BACKOFF_MS[idx]!;
  return Math.max(naturalNextMs, minWake);
}

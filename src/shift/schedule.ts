// Shift 时间原语计算与校验（at / every / cron + 时区，基于 croner，零进程轮询开销）。
import { Cron } from "croner";
import { cfg, resolveTimezone } from "../util.ts";
import type { ShiftSchedule } from "./types.ts";

export const MIN_EVERY_MS = 10_000;
export const MAX_TIMER_DELAY_MS = 60_000;
export const CATCH_UP_WINDOW_MS = 12 * 3600_000;
export const ERROR_BACKOFF_MS = [30_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;

export function defaultTimeZone(): string {
  return resolveTimezone(cfg.timezone);
}

export function validateSchedule(raw: unknown): ShiftSchedule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("schedule 必须是对象（kind: at | every | cron）");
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
  throw new Error("未知 schedule.kind（仅支持 at / every / cron）");
}

/** 计算严格大于 nowMs 的下一次自然触发时间戳（毫秒）；一次性已过期的 at 返回 null。 */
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

/** 连续失败指数退避（30s -> 1m -> 5m -> 15m -> 60m）。 */
export function applyFailureBackoff(naturalNextMs: number | null, consecutiveErrors: number, nowMs = Date.now()): number | null {
  if (naturalNextMs === null) return null;
  if (consecutiveErrors <= 0) return naturalNextMs;
  const idx = Math.min(consecutiveErrors - 1, ERROR_BACKOFF_MS.length - 1);
  const minWake = nowMs + ERROR_BACKOFF_MS[idx]!;
  return Math.max(naturalNextMs, minWake);
}

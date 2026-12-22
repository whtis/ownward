// 将 V4 Shift 定时任务与历史运行投影为前端日历视图（AutomationCalendarOverview），无缝兼容今日·日历面板。
import { listRoles } from "../roles.ts";
import { wallClockToUtcMs } from "../wall-clock.ts";
import { DATA, resolveTimezone } from "../util.ts";
import { defaultTimeZone, listOccurrencesInRange } from "./schedule.ts";
import { loadShifts } from "./store.ts";
import type { ShiftSchedule } from "./types.ts";

function toLegacySchedule(s: ShiftSchedule): any {
  if (s.kind === "at") return { kind: "once", at: s.at };
  if (s.kind === "every") return { kind: "interval", minutes: Math.max(1, Math.round(s.everyMs / 60_000)) };
  if (s.kind === "dates") return { kind: "calendar", instants: s.dates, ...(s.tz ? { tz: s.tz } : {}) };
  return { kind: "calendar", instants: [], expr: s.expr, tz: s.tz };
}

export function buildShiftCalendarOverview(opts: {
  from?: string;
  timezone?: string;
  days?: number;
  root?: string;
  nowMs?: number;
} = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const days = Math.max(1, Math.min(62, Math.floor(Number(opts.days) || 7)));
  let startMs = opts.from && Number.isFinite(Date.parse(opts.from)) ? Date.parse(opts.from) : nowMs - 86_400_000;
  let endMs = startMs + days * 86_400_000;
  // 按工作台日历日取两次当地午夜。夏令时切换日可能只有 23 小时或长达 25 小时。
  if (opts.from && /^\d{4}-\d{2}-\d{2}$/.test(opts.from) && Number.isFinite(Date.parse(opts.from))) {
    const tz = resolveTimezone(opts.timezone || defaultTimeZone());
    const [y, m, d] = opts.from.split("-").map(Number) as [number, number, number];
    startMs = wallClockToUtcMs(y, m, d, 0, 0, 0, 0, tz);
    endMs = wallClockToUtcMs(y, m, d + days, 0, 0, 0, 0, tz) - 1;
  }

  const jobs = loadShifts(opts.root ?? DATA);
  const allRoles = listRoles();
  const roleById = new Map(allRoles.map((r) => [r.id, r]));
  const roles = allRoles
    .filter((r) => r.status === "active" && !r.conflict)
    .map((r) => ({ id: r.id, name: r.name, scope: r.scope || "" }));
  const scopeOf = (roleId?: string): string => (roleId && roleId !== "none" ? roleById.get(roleId)?.scope || "" : "");

  const rules = jobs.map((j) => ({
    id: j.id,
    roleId: j.roleId || "none",
    scope: scopeOf(j.roleId),
    name: j.name,
    enabled: j.enabled,
    schedule: toLegacySchedule(j.schedule),
    instruction: j.prompt,
    ...(j.state.nextRunAtMs ? { nextAt: new Date(j.state.nextRunAtMs).toISOString() } : {}),
  }));

  const entries: any[] = [];
  const issues: any[] = [];
  const summaries: any[] = [];

  for (const job of jobs) {
    const scope = scopeOf(job.roleId);
    const legacyRule = { schedule: toLegacySchedule(job.schedule), instruction: job.prompt };
    let latestOcc: any;

    for (const run of job.recentRuns) {
      const occ = {
        state: run.status === "running" ? "running" : "ended",
        runtime: run.status === "ok" ? "succeeded" : run.status === "error" ? "failed" : undefined,
        scheduledFor: run.scheduledFor,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        ...(run.manual ? { manual: true } : {}),
        ...(run.taskId ? { taskId: run.taskId } : {}),
        ...(run.error ? { note: run.error } : {}),
        rule: legacyRule,
        ...(run.summary || run.error ? {
          result: {
            status: run.status === "ok" ? "achieved" : "failed",
            summary: (run.summary || run.error || "").slice(0, 300),
            evidence: [],
          },
        } : {}),
      };
      latestOcc = occ;
      const runMs = Date.parse(run.scheduledFor) || Date.parse(run.runAt) || 0;
      if (runMs >= startMs && runMs <= endMs) {
        entries.push({
          id: `${job.id}:run:${run.runAt}`,
          ruleId: job.id,
          roleId: job.roleId || "none",
          scope,
          name: job.name,
          kind: run.manual ? "manual" : "scheduled",
          scheduledFor: run.scheduledFor,
          status: "scheduled",
          occurrence: occ,
        });
      }
    }

    if (job.state.lastStatus === "error" && job.state.consecutiveErrors > 0) {
      issues.push({
        id: `${job.id}:issue`,
        ruleId: job.id,
        roleId: job.roleId || "none",
        scope,
        name: job.name,
        reason: "failed",
        ...(latestOcc ? { occurrence: latestOcc } : {}),
      });
    }

    if (job.enabled && job.state.nextRunAtMs === null && (job.schedule.kind === "dates" || job.schedule.kind === "at")) {
      issues.push({
        id: `${job.id}:exhausted`,
        ruleId: job.id,
        roleId: job.roleId || "none",
        scope,
        name: job.name,
        reason: "schedule_exhausted",
        ...(latestOcc ? { occurrence: latestOcc } : {}),
      });
    }

    if (job.enabled && job.roleId && job.roleId !== "none") {
      const bound = roleById.get(job.roleId);
      if (bound && (bound.status !== "active" || bound.conflict)) {
        issues.push({
          id: `${job.id}:role`,
          ruleId: job.id,
          roleId: job.roleId,
          scope,
          name: job.name,
          reason: "role_unavailable",
          ...(latestOcc ? { occurrence: latestOcc } : {}),
        });
      }
    }

    if (job.enabled) {
      const futureStart = Math.max(startMs, nowMs);
      const plan = job.schedule.kind === "every" && job.state.nextRunAtMs != null
        ? { ...job.schedule, anchorMs: job.state.nextRunAtMs } : job.schedule;
      for (const ts of listOccurrencesInRange(plan, futureStart, endMs, 60)) {
        const iso = new Date(ts).toISOString();
        entries.push({
          id: `${job.id}:plan:${ts}`,
          ruleId: job.id,
          roleId: job.roleId || "none",
          scope,
          name: job.name,
          kind: "scheduled",
          scheduledFor: iso,
          status: "scheduled",
        });
      }
    }

    summaries.push({ ruleId: job.id, ...(latestOcc ? { latestScheduled: latestOcc } : {}) });
  }

  entries.sort((a, b) => a.scheduledFor.localeCompare(b.scheduledFor));
  return {
    checkedAt: new Date(nowMs).toISOString(),
    entries,
    issues,
    rules,
    roles,
    summaries,
  };
}

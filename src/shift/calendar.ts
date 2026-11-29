// 将 V4 Shift 定时任务与历史运行投影为前端日历视图（AutomationCalendarOverview），无缝兼容今日·日历面板。
import { listRoles } from "../roles.ts";
import { DATA } from "../util.ts";
import { listOccurrencesInRange } from "./schedule.ts";
import { loadShifts } from "./store.ts";
import type { ShiftJob, ShiftSchedule } from "./types.ts";

function toLegacySchedule(s: ShiftSchedule): any {
  if (s.kind === "at") return { kind: "once", at: s.at };
  if (s.kind === "every") return { kind: "interval", minutes: Math.max(1, Math.round(s.everyMs / 60_000)) };
  return { kind: "calendar", instants: [], expr: s.expr, tz: s.tz };
}

export function buildShiftCalendarOverview(opts: {
  from?: string;
  days?: number;
  root?: string;
  nowMs?: number;
} = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const days = Math.max(1, Math.min(62, Math.floor(Number(opts.days) || 7)));
  const startMs = opts.from && Number.isFinite(Date.parse(opts.from)) ? Date.parse(opts.from) : nowMs - 86_400_000;
  const endMs = startMs + days * 86_400_000;

  const jobs = loadShifts(opts.root ?? DATA);
  const roles = listRoles().filter((r) => r.status === "active" && !r.conflict).map((r) => ({ id: r.id, name: r.name }));

  const rules = jobs.map((j) => ({
    id: j.id,
    roleId: j.roleId || "none",
    scope: "",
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
          scope: "",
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
        scope: "",
        name: job.name,
        reason: "failed",
        ...(latestOcc ? { occurrence: latestOcc } : {}),
      });
    }

    if (job.enabled) {
      const futureStart = Math.max(startMs, nowMs);
      for (const ts of listOccurrencesInRange(job.schedule, futureStart, endMs, 60)) {
        const iso = new Date(ts).toISOString();
        entries.push({
          id: `${job.id}:plan:${ts}`,
          ruleId: job.id,
          roleId: job.roleId || "none",
          scope: "",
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

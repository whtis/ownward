// 一轮执行的状态变更只作用于写锁内刚读到的规则。这里不调用 CLI、Runner 或通知通道。
import { applyFailureBackoff, computeNextRunAtMs, MAX_CONSECUTIVE_ERRORS } from "./schedule.ts";
import { MAX_RECENT_RUNS } from "./store.ts";
import type { ShiftJob, ShiftRunLog } from "./types.ts";

export const isRunning = (job: ShiftJob) => !!(job.state.runningTaskId || job.state.runningMutationId);
const sameSessionTarget = (a: ShiftJob, b: ShiftJob) =>
  a.sessionTarget === b.sessionTarget && a.roleId === b.roleId && a.dir === b.dir
  && a.engine === b.engine && a.model === b.model && a.effort === b.effort;

// inspectOutcome 和派发都可能跨过其他写入。只有同一轮仍在运行，才能回填回执或结算。
export function currentRun(jobs: ShiftJob[], expected: ShiftJob): ShiftJob | undefined {
  const job = jobs.find((j) => j.id === expected.id);
  if (!job || !isRunning(job)) return;
  const a = job.state, b = expected.state;
  if (a.runningTaskId === b.runningTaskId && a.runningMutationId === b.runningMutationId
    && a.runningAtMs === b.runningAtMs && a.dispatchingPid === b.dispatchingPid) return job;
}

export function trackRunEdits(cur: ShiftJob, updated: ShiftJob, scheduleChanged: boolean): void {
  // 编辑角色、工作目录或引擎后，不能继续使用旧角色的持久会话。
  if (isRunning(cur)) updated.state.runningConfig ??= { name: cur.name, delivery: cur.delivery };
  const running = updated.state.runningConfig;
  if (!sameSessionTarget(cur, updated)) {
    updated.state.persistentTaskId = null;
    if (running) running.targetChanged = true;
  }
  if (running && scheduleChanged) running.rescheduled = true;
}

export function beginRun(job: ShiftJob, nowMs: number, manual: boolean, mutationId: string, reuse: string | null): void {
  const runAt = new Date(nowMs).toISOString();
  const scheduledFor = !manual && job.state.nextRunAtMs !== null ? new Date(job.state.nextRunAtMs).toISOString() : runAt;
  // 手动标记也要先落盘，重启对账不能把试跑当成正式执行并删除一次性规则。
  job.state.dispatchingPid = process.pid;
  job.state.runningConfig = { name: job.name, delivery: job.delivery };
  job.state.runningAtMs = nowMs;
  job.state.runningTaskId = reuse;
  job.state.runningMutationId = mutationId;
  job.state.runningScheduledFor = scheduledFor;
  if (!manual) job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, nowMs);
  job.recentRuns.push({ runAt, scheduledFor, status: "running", ...(manual ? { manual } : {}), ...(reuse ? { taskId: reuse } : {}) });
}

function bindPersistentTask(job: ShiftJob, taskId: string): void {
  const config = job.state.runningConfig;
  if (job.sessionTarget === "persistent" && config && !config.targetChanged) job.state.persistentTaskId = taskId;
}

export function attachRunTask(job: ShiftJob, taskId: string, mutationId: string): void {
  delete job.state.dispatchingPid;
  job.state.runningTaskId = taskId;
  job.state.runningMutationId = mutationId;
  bindPersistentTask(job, taskId);
  const running = job.recentRuns.findLast((r) => r.status === "running");
  if (running) running.taskId = taskId;
}

/** 返回是否触发连续失败暂停，调用方在提交成功后决定如何告警。 */
export function finishRun(job: ShiftJob, allJobs: ShiftJob[], finished: ShiftRunLog, nowMs: number): boolean {
  const running = job.recentRuns.findLastIndex((r) => r.status === "running" && r.runAt === finished.runAt);
  if (running >= 0) job.recentRuns.splice(running, 1);
  if (job.state.dispatchingPid && finished.taskId) bindPersistentTask(job, finished.taskId);
  delete job.state.dispatchingPid;
  const advanceSchedule = !finished.manual && !job.state.runningConfig?.rescheduled;
  delete job.state.runningConfig;
  job.state.runningAtMs = null;
  job.state.runningTaskId = null;
  job.state.runningMutationId = null;
  job.state.runningScheduledFor = null;
  job.state.lastRunAtMs = nowMs;
  job.state.lastStatus = finished.status === "ok" ? "ok" : "error";

  let autoPaused = false;
  if (finished.status === "ok") {
    job.state.consecutiveErrors = 0;
    delete job.state.lastError;
    if (advanceSchedule) {
      job.state.nextRunAtMs = job.enabled ? computeNextRunAtMs(job.schedule, nowMs) : null;
      if (job.schedule.kind === "at" && job.state.nextRunAtMs === null) {
        job.enabled = false;
      }
    }
  } else {
    job.state.consecutiveErrors = (job.state.consecutiveErrors || 0) + 1;
    job.state.lastError = finished.error || "执行失败";
    if (advanceSchedule) {
      if (job.state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        job.enabled = false;
        job.state.nextRunAtMs = null;
        autoPaused = true;
      } else {
        const natural = job.schedule.kind === "at" ? nowMs + 1_000 : computeNextRunAtMs(job.schedule, nowMs);
        job.state.nextRunAtMs = job.enabled ? applyFailureBackoff(natural, job.state.consecutiveErrors, nowMs) : null;
      }
    }
  }

  job.recentRuns = [...job.recentRuns, finished].slice(-MAX_RECENT_RUNS);
  job.updatedAt = new Date(nowMs).toISOString();

  if (finished.status === "ok" && job.deleteAfterRun && advanceSchedule) {
    const idx = allJobs.findIndex((x) => x.id === job.id);
    if (idx >= 0) allJobs.splice(idx, 1);
  }
  return autoPaused;
}

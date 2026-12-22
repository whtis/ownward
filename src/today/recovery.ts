// 今日页按真实来源投影恢复状态，保留原始行动项，不重放命令、修改任务或代替人工决策。
import { listActions, openAction, type Action } from "../actions.ts";
import { loadTasks, type WorkTask } from "../dispatch.ts";
import { readRunJournalStrictIndexed, reduceRuns, type RunSnapshot } from "../runs/repository.ts";
import { parseShiftAlert } from "../shift/service.ts";
import { loadShifts } from "../shift/store.ts";
import type { ShiftJob, ShiftRunLog } from "../shift/types.ts";
import { taskExitKind } from "../task-outcome.ts";
import { DATA, cfg, fmt, loadState, log, updateState } from "../util.ts";

const RUNNER_ALERT = "system:runner-unavailable";

type Recovery = {
  original: string;
  resolution: "runner_recovered" | "shift_recovered";
  title: string;
  reason: string;
  updatedAt: string;
};
const recovered = new Map<string, Recovery>();

// 固定原始快照而不是引用：Action 会原地更新，不能让同 ID 的新故障、人工延后/关闭继承旧证据。
function recoveryOf(item: Action) {
  const record = recovered.get(item.id);
  return record && record.original === JSON.stringify(item) ? record : undefined;
}

function remember(item: Action, detail: Pick<Recovery, "resolution" | "title" | "reason">) {
  if (recoveryOf(item)) return false;
  recovered.set(item.id, { original: JSON.stringify(item), ...detail, updatedAt: new Date().toISOString() });
  return true;
}

/** 只在进程内展示最近一天核实的恢复项。过期后仍收起同一原始提醒，重启时重新查证。 */
export function projectRecoveredAlerts(actions: Action[], nowMs = Date.now()): Action[] {
  const projected: Action[] = [];
  for (const item of actions) {
    const record = recoveryOf(item);
    if (!record) { projected.push(item); continue; }
    if (Date.parse(record.updatedAt) <= nowMs - 86_400_000) continue;
    const { title, reason, resolution, updatedAt } = record;
    projected.push({ ...item, state: "resolved", title, reason, resolution, updatedAt });
  }
  return projected;
}

export function configuredRunnerProviders() {
  return Object.entries(cfg.providers ?? {})
    .filter(([, value]: any) => value?.enabled !== false)
    .map(([id]) => id === "claude-code" ? "claude" : id)
    .filter((id) => id === "claude" || id === "codex");
}

export interface RunnerStartupGate {
  ok: boolean;
  required: boolean;
  errorCode?: "RUNNER_UNAVAILABLE";
  detail?: string;
}

export async function requireRunnerStartupGate(
  dataRoot = DATA,
  options: { attempts?: number; delayMs?: number; expectedBuild?: string; requiredProviders?: readonly string[] } = {},
): Promise<RunnerStartupGate> {
  if (process.env.OWNWARD_TEST) return { ok: true, required: false };
  const [{ RunnerClient }, { parseRunnerHealth }] = await Promise.all([import("../runner/client.ts"), import("../runner/health-contract.ts")]);
  const attempts = options.attempts ?? 4, delayMs = options.delayMs ?? 250;
  let detail = "Runner unavailable";
  for (let attempt = 0; attempt < attempts; attempt++) {
    let client: InstanceType<typeof RunnerClient> | undefined;
    try {
      client = new RunnerClient(dataRoot, 1_000);
      const reply = await client.request("ping", {});
      const health = parseRunnerHealth({ ok: true, ...reply.body }, {
        expectedBuild: options.expectedBuild ?? (process.env.OWNWARD_RUNNER_BUILD_IDENTITY || process.env.OWNWARD_BUILD_IDENTITY),
        requiredProviders: options.requiredProviders ?? ["claude", "codex"],
      });
      if (health.draining) throw new Error("Runner draining");
      return { ok: true, required: true };
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    } finally {
      client?.close();
    }
    if (attempt + 1 < attempts) await Bun.sleep(delayMs);
  }
  return { ok: false, required: true, errorCode: "RUNNER_UNAVAILABLE", detail };
}

export function recordRunnerStartup(runnerGate: RunnerStartupGate) {
  if (!runnerGate.required) return;
  const wasHealthy = loadState().health?.runner?.ok === true;
  updateState((state) => {
    state.health = {
      ...(state.health || {}),
      runner: runnerGate.ok
        ? { ok: true, at: new Date().toISOString() }
        : { ok: false, degraded: true, errorCode: "RUNNER_UNAVAILABLE", at: new Date().toISOString(), detail: runnerGate.detail },
    };
  });
  if (!runnerGate.ok) {
    recovered.delete(RUNNER_ALERT);
    log(`Runner unavailable; daemon degraded startup: ${runnerGate.detail}`);
    openAction({
      id: RUNNER_ALERT,
      kind: "decide",
      source: "system",
      title: "Runner 不可用，Session 写操作已暂停",
      reason: "核心工作台和事件源继续运行；修复 ai.ownward.v4.runner 后重试 Session 操作。",
      ref: {},
    }, { revive: wasHealthy });
  } else {
    rememberRunnerRecovery(runnerAlert());
  }
}

function runnerAlert() {
  return listActions(false).find((item) => item.id === RUNNER_ALERT && item.source === "system" && item.kind === "decide");
}

function rememberRunnerRecovery(action: Action | undefined) {
  return !!action && remember(action, {
    resolution: "runner_recovered",
    title: "Runner 已恢复",
    reason: "已确认 Runner 可用，配置的引擎已就绪。没有重试之前的命令。",
  });
}

export async function recheckRunnerAlert() {
  const before = JSON.stringify(runnerAlert());
  const result = await requireRunnerStartupGate(DATA, { attempts: 1, requiredProviders: configuredRunnerProviders() });
  if (!result.required || !result.ok) {
    return { ok: false, resolved: false, msg: "暂未确认 Runner 恢复，请稍后再检查。没有重试任何命令。" };
  }
  const current = runnerAlert();
  if (before !== JSON.stringify(current)) return { ok: true, resolved: false, msg: "提醒已变化，请刷新后再检查。" };
  if (loadState().health?.runner?.degraded) {
    updateState((state) => { state.health.runner = { ok: true, at: new Date().toISOString() }; });
  }
  const resolved = rememberRunnerRecovery(current);
  return { ok: true, resolved, msg: "Runner 已恢复，没有重试之前的命令。" };
}

// 一张 task-fail 只带任务 ID。复用会话、追问、手动试跑、结算缺失等情况，无法证明属于哪轮就留给人。
function confirmsRound(job: ShiftJob, round: ShiftRunLog, task: WorkTask | undefined, run: RunSnapshot | undefined) {
  if (!task || !run || !round.endedAt || !run.acceptedAt || !run.endedAt || round.manual) return false;
  if (task.shiftJobId !== job.id || task.uncertain || !["exited", "done"].includes(task.status)
    || task.runId !== run.runId || task.commandId !== run.commandId || task.endedAt !== run.endedAt) return false;
  if (!(Date.parse(round.runAt) <= Date.parse(run.acceptedAt)
    && Date.parse(run.acceptedAt) <= Date.parse(run.endedAt)
    && Date.parse(run.endedAt) <= Date.parse(round.endedAt))) return false;
  if (round.status === "error") {
    return run.status === "failed" && Number.isInteger(task.exitCode) && taskExitKind(task.exitCode) === "failed";
  }
  return round.status === "ok" && !round.error && !parseShiftAlert(round.summary).alert
    && run.status === "completed" && task.exitCode === 0;
}

function recoverShiftFailures(pending: Action[]) {
  const failures = new Map<string, Action>();
  for (const item of pending) {
    const id = item.ref?.task_id;
    if (id && item.id === `task-fail:${id}` && item.source === "dispatch" && item.kind === "decide" && !item.options?.length) {
      failures.set(id, item);
    }
  }
  if (!failures.size) return false;
  const jobs = loadShifts().filter((job) => job.state.lastStatus === "ok" && !job.state.runningMutationId
    && !job.state.runningTaskId && job.recentRuns.some((r) => r.status === "error" && r.taskId && failures.has(r.taskId)));
  if (!jobs.length) return false;

  const taskIds = new Set(jobs.flatMap((j) => j.recentRuns.map((r) => r.taskId)));
  const tasks = new Map(loadTasks().filter((t) => taskIds.has(t.id)).map((t) => [t.id, t]));
  const byTask = new Map<string, RunSnapshot | undefined>();
  const events = readRunJournalStrictIndexed(DATA, undefined, (event) => taskIds.has(event.taskId));
  for (const run of reduceRuns(events)) byTask.set(run.taskId, byTask.has(run.taskId) ? undefined : run);

  let changed = false;
  for (const job of jobs) {
    const success = job.recentRuns.at(-1);
    if (!success?.taskId || success.status !== "ok" || !success.endedAt
      || !confirmsRound(job, success, tasks.get(success.taskId), byTask.get(success.taskId))) continue;
    for (const failed of job.recentRuns) {
      if (failed.status !== "error" || !failed.taskId || !failed.endedAt || failed.taskId === success.taskId) continue;
      const action = failures.get(failed.taskId);
      if (!action || !(Date.parse(failed.endedAt) < Date.parse(success.runAt))
        || !(Date.parse(failed.scheduledFor) < Date.parse(success.scheduledFor))
        || !confirmsRound(job, failed, tasks.get(failed.taskId), byTask.get(failed.taskId))) continue;
      if (remember(action, {
        resolution: "shift_recovered",
        title: `定时任务已恢复 · ${job.name}`,
        reason: `同一排班于 ${fmt(new Date(success.endedAt), "datetime")} 执行成功（${success.taskId}），原失败记录仍可查看。`,
      })) changed = true;
    }
  }
  return changed;
}

export async function sweepRecoveredAlerts(): Promise<boolean> {
  const active = listActions(false);
  const confirmed = new Set(active.filter(recoveryOf).map((a) => a.id));
  for (const id of recovered.keys()) if (!confirmed.has(id)) recovered.delete(id);
  // 已核实的失败卡即使超过展示期也不必反复读任务表、运行日志。
  let changed = false;
  try { changed = recoverShiftFailures(active.filter((a) => !confirmed.has(a.id))); }
  catch (error) { log(`today: 无法核实定时任务的恢复状态，保留提醒：${error}`); }
  if ((!confirmed.has(RUNNER_ALERT) && runnerAlert()) || loadState().health?.runner?.degraded) {
    return (await recheckRunnerAlert()).resolved || changed;
  }
  return changed;
}

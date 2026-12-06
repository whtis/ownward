// Shift 核心调度服务（V4 Phase 4，clawd 风格单 Timer 钳位 + 休眠唤醒单次补跑 + 指数退避 + 会话轮转）：
import { judgeCommand, realCommandDeps } from "../command-report.ts";
import { dispatchTask, loadTasks, updateTask, type WorkTask } from "../dispatch.ts";
import { notify } from "../notify.ts";
import { getRole } from "../roles.ts";
import { findFreshDraftForShift, type ReportDraftDetail } from "../report-drafts.ts";
import { cfg, DATA, expandHome, log } from "../util.ts";
import {
  applyFailureBackoff,
  CATCH_UP_WINDOW_MS,
  computeNextRunAtMs,
  MAX_CONSECUTIVE_ERRORS,
  MAX_TIMER_DELAY_MS,
  validateSchedule,
} from "./schedule.ts";
import { loadShifts, MAX_RECENT_RUNS, newShiftId, saveShifts } from "./store.ts";
import type {
  ShiftCreateInput,
  ShiftDelivery,
  ShiftJob,
  ShiftRunLog,
  ShiftSessionTarget,
  ShiftUpdateInput,
} from "./types.ts";

export const PERSISTENT_ROTATE_TOKENS = 150_000;
export const SHIFT_ID_RE = /^[A-Za-z0-9_-]{3,40}$/;

export interface ShiftFireMeta {
  manual?: boolean;
  scheduledFor?: string;
  nextScheduledFor?: string | null;
}

export function wrapShiftPrompt(
  job: Pick<ShiftJob, "id" | "name" | "prompt" | "delivery">,
  meta: ShiftFireMeta = {},
): string {
  const trigger = meta.manual ? "manual" : "scheduled";
  const scheduledAttr = meta.scheduledFor ? ` scheduledFor="${meta.scheduledFor}"` : "";
  const nextAttr = meta.nextScheduledFor ? ` nextScheduledFor="${meta.nextScheduledFor}"` : "";
  const announceHint = job.delivery === "announce"
    ? "\n- 结果投递档位为 announce：常规正常完成只留在例行会话与通知流，不会生成主助手事项卡；若本次巡检一切正常且无需通知，请仅回复 `SHIFT_OK`；若发现异常、报错、阻塞或需要用户人工介入处理的问题，请在首行以 `SHIFT_ALERT:` 开头给出精炼原因与建议动作，系统会将其冒泡到主助手事项卡提醒用户。"
    : "";
  const triggerLine = meta.manual
    ? `- 触发来源：manual（手动试跑${meta.scheduledFor ? `，参考时间 ${meta.scheduledFor}` : ""}）。`
    : `- 触发来源：scheduled（计划时间 ${meta.scheduledFor || "当前时刻"}${meta.nextScheduledFor ? `；下一次计划 ${meta.nextScheduledFor}` : ""}）。`;
  return [
    `<ownward-shift-fire id="${job.id}" name=${JSON.stringify(job.name)} trigger="${trigger}"${scheduledAttr}${nextAttr} delivery="${job.delivery}">`,
    "当前轮次由 Ownward Shift 定时调度器触发：",
    triggerLine,
    "- 严禁在本轮中调用 shift_create / shift_update 递归创建或修改定时任务。",
    `- 请直接执行下方指令并输出结论。${announceHint}`,
    `</ownward-shift-fire>`,
    "",
    job.prompt,
  ].join("\n");
}

export function isSilentAck(text: string | undefined): boolean {
  const t = String(text || "").trim();
  return !t || /^(?:SHIFT_OK|HEARTBEAT_OK|NO_ANOMALY)\.?$/i.test(t);
}

const SHIFT_ALERT_PREFIX_RE = /^(?:[#>*-]\s*)*(?:\*{1,2})?(?:⚠️\s*)?(?:\[\s*)?(?:SHIFT_ALERT|SHIFT_BLOCKED|SHIFT_ERROR|SHIFT_PROBLEM)(?:\s*\])?(?:\*{1,2})?(?:\s*[:：—-]\s*|\s+|$)/i;

/** 判定正常退出的 Shift 是否通过显式协议标记上报了异常/阻塞/需人工介入的问题，并剥离前缀标记 */
export function parseShiftAlert(text: string | undefined): { alert: boolean; body: string } {
  const raw = String(text || "").trim();
  if (!raw) return { alert: false, body: "" };
  const lines = raw.split(/\r?\n/);
  const firstIdx = lines.findIndex((line) => line.trim().length > 0);
  if (firstIdx < 0) return { alert: false, body: "" };
  const firstLine = lines[firstIdx]!.trim();
  if (!SHIFT_ALERT_PREFIX_RE.test(firstLine)) return { alert: false, body: raw };
  const restOfFirst = firstLine.replace(SHIFT_ALERT_PREFIX_RE, "").trim();
  const tail = lines.slice(firstIdx + 1);
  const body = [restOfFirst, ...tail].join("\n").trim();
  return { alert: true, body: body || raw };
}

export interface ShiftMainNoticeMeta {
  error?: boolean;
  shift?: {
    jobId: string;
    jobName?: string;
    taskId?: string;
    status: "error" | "alert" | "auto_paused" | "ok";
  };
}

export interface ShiftExecutionHandle {
  taskId: string;
  mutationId: string;
  immediateResult?: { ok: boolean; summary?: string; error?: string };
}

export interface ShiftServiceDeps {
  root?: string;
  runsRoot?: string;
  now?: () => number;
  tasks?: () => WorkTask[];
  contextTokensOf?: (taskId: string) => number;
  launchIsolated?: (job: ShiftJob, wrappedPrompt: string) => Promise<ShiftExecutionHandle>;
  sendPersistent?: (taskId: string, job: ShiftJob, wrappedPrompt: string, mutationId?: string) => Promise<ShiftExecutionHandle>;
  inspectOutcome?: (taskId: string, mutationId: string, ageMs: number) => Promise<{ done: boolean; ok?: boolean; summary?: string; error?: string }>;
  postMain?: (text: string, meta?: ShiftMainNoticeMeta) => Promise<void>;
  announce?: (title: string, body: string, isError: boolean) => Promise<void>;
  sendDraftCard?: (draft: ReportDraftDetail, job: ShiftJob) => Promise<void>;
}

const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function defaultDeps(root = DATA, runsRoot?: string): Required<Omit<ShiftServiceDeps, "runsRoot">> & { runsRoot?: string } {
  return {
    root,
    ...(runsRoot ? { runsRoot } : {}),
    now: () => Date.now(),
    tasks: loadTasks,
    contextTokensOf: (taskId: string) => {
      const t = loadTasks().find((x) => x.id === taskId) as any;
      return Number(t?.contextTokens || t?.usage?.contextTokens || 0);
    },
    launchIsolated: async (job, wrappedPrompt) => {
      const roots = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
      const roleDir = job.roleId && job.roleId !== "none" ? optStr(getRole(job.roleId)?.dirs?.[0]) : undefined;
      const rawDir = job.dir || roleDir || optStr(cfg.dispatch?.defaults?.dir) || optStr(roots[0]);
      const dir = rawDir ? expandHome(rawDir) : undefined;
      const task = await dispatchTask({
        ...(dir ? { dir } : {}),
        prompt: wrappedPrompt,
        role: job.roleId || "none",
        ...(job.engine ? { provider: job.engine } : {}),
        ...(job.model ? { model: job.model } : {}),
        ...(job.effort ? { effort: job.effort } : {}),
        modelInput: true,
        ordinary: true,
      });
      updateTask(task.id, { title: `[定时] ${job.name}`.slice(0, 60), shiftJobId: job.id });
      return { taskId: task.id, mutationId: `dispatch:${task.id}` };
    },
    sendPersistent: async (taskId, job, wrappedPrompt, providedMutationId) => {
      const mutationId = providedMutationId || `shift:${job.id}:${Date.now()}`;
      const { createSessionService } = await import("../session-service.ts");
      await createSessionService(taskId, cfg.architecture?.allowedRoots ?? []).send(taskId, {
        text: wrappedPrompt,
        images: [],
        solo: true,
        clientMutationId: mutationId,
      });
      return { taskId, mutationId };
    },
    inspectOutcome: async (taskId, mutationId, ageMs) => {
      const t = loadTasks().find((x) => x.id === taskId);
      if (!t) return { done: true, ok: false, error: "任务记录已不存在" };
      const cdeps = await realCommandDeps(root);
      const judged = await judgeCommand(cdeps, t, mutationId, ageMs);
      if (!judged) return { done: false };
      if (judged.outcome === "done") return { done: true, ok: true, summary: judged.report };
      return { done: true, ok: false, error: judged.report || `执行状态: ${judged.outcome}` };
    },
    postMain: async (text, meta) => {
      const { appendAssistantNotice } = await import("../assistant.ts");
      appendAssistantNotice(text, root, {
        ...(meta?.error ? { error: true } : {}),
        ...(meta?.shift ? { shift: meta.shift } : {}),
      });
    },
    announce: async (title, body, isError) => {
      await notify(`${isError ? "⚠️" : "🔔"} ${title}\n${body.slice(0, 500)}`, {
        source: "shift" as any,
        level: isError ? "act" : "fyi",
        key: `shift:${title}`,
      });
    },
    sendDraftCard: async (draft) => {
      const { sendReportDraftCard } = await import("../lark-cards.ts");
      await sendReportDraftCard({
        jobId: draft.jobId,
        date: draft.date,
        title: draft.title,
        diffSummary: draft.diffSummary,
        preview: draft.preview,
        docUrl: draft.docUrl,
      });
    },
  };
}

export class ShiftService {
  private readonly deps: Required<Omit<ShiftServiceDeps, "runsRoot">> & { runsRoot?: string };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private tickPromise: Promise<number> | null = null;
  private readonly activeMutations = new Map<string, string>();

  constructor(deps: ShiftServiceDeps = {}) {
    const base = defaultDeps(deps.root ?? DATA, deps.runsRoot);
    this.deps = { ...base, ...deps, root: deps.root ?? base.root };
  }

  get dataRoot(): string {
    return this.deps.root;
  }

  get draftRunsRoot(): string | undefined {
    return this.deps.runsRoot;
  }

  list(): ShiftJob[] {
    return loadShifts(this.deps.root);
  }

  get(id: string): ShiftJob | undefined {
    return this.list().find((j) => j.id === id);
  }

  create(input: ShiftCreateInput): ShiftJob {
    const name = String(input.name || "").trim().slice(0, 80);
    const prompt = String(input.prompt || "").trim().slice(0, 16_000);
    if (!name) throw new Error("Shift 名称不能为空");
    if (!prompt) throw new Error("Shift prompt 不能为空");
    const schedule = validateSchedule(input.schedule);
    const sessionTarget: ShiftSessionTarget = input.sessionTarget === "persistent" ? "persistent" : "isolated";
    const delivery: ShiftDelivery = input.delivery === "main" || input.delivery === "silent" ? input.delivery : "announce";
    const enabled = input.enabled !== false;
    const deleteAfterRun = input.deleteAfterRun ?? (schedule.kind === "at");
    const nowMs = this.deps.now();
    const nowIso = new Date(nowMs).toISOString();
    const jobs = this.list();
    const customId = optStr(input.id);
    if (customId && !SHIFT_ID_RE.test(customId)) {
      throw new Error("Shift ID 格式不合法（需 3–40 位字母数字、下划线或连字符）");
    }
    const id = customId ?? newShiftId();
    if (jobs.some((j) => j.id === id)) {
      throw new Error(`Shift「${id}」已存在`);
    }

    const job: ShiftJob = {
      id,
      name,
      enabled,
      ...(deleteAfterRun ? { deleteAfterRun: true } : {}),
      schedule,
      prompt,
      ...(optStr(input.roleId) ? { roleId: optStr(input.roleId) } : {}),
      ...(optStr(input.dir) ? { dir: optStr(input.dir) } : {}),
      ...(input.engine ? { engine: input.engine } : {}),
      ...(optStr(input.model) ? { model: optStr(input.model) } : {}),
      ...(optStr(input.effort) ? { effort: optStr(input.effort) } : {}),
      sessionTarget,
      delivery,
      state: {
        nextRunAtMs: enabled ? computeNextRunAtMs(schedule, nowMs) : null,
        consecutiveErrors: 0,
      },
      recentRuns: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    jobs.push(job);
    saveShifts(jobs, this.deps.root);
    if (this.started) this.armTimer();
    return job;
  }

  update(id: string, patch: ShiftUpdateInput): ShiftJob {
    const jobs = this.list();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx < 0) throw new Error(`找不到 Shift「${id}」`);
    const cur = jobs[idx]!;
    const nowMs = this.deps.now();

    const nextSchedule = patch.schedule !== undefined ? validateSchedule(patch.schedule) : cur.schedule;
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled;
    const nextName = patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : cur.name;
    const nextPrompt = patch.prompt !== undefined ? String(patch.prompt).trim().slice(0, 16_000) : cur.prompt;
    if (!nextName) throw new Error("Shift 名称不能为空");
    if (!nextPrompt) throw new Error("Shift prompt 不能为空");

    const scheduleChanged = patch.schedule !== undefined || patch.enabled !== undefined;
    const nextRunAtMs = !nextEnabled
      ? null
      : (scheduleChanged ? computeNextRunAtMs(nextSchedule, nowMs) : cur.state.nextRunAtMs);

    const updated: ShiftJob = {
      ...cur,
      name: nextName,
      prompt: nextPrompt,
      enabled: nextEnabled,
      schedule: nextSchedule,
      ...(patch.deleteAfterRun !== undefined ? { deleteAfterRun: patch.deleteAfterRun } : {}),
      ...(patch.sessionTarget ? { sessionTarget: patch.sessionTarget } : {}),
      ...(patch.delivery ? { delivery: patch.delivery } : {}),
      updatedAt: new Date(nowMs).toISOString(),
      state: {
        ...cur.state,
        nextRunAtMs,
        ...(patch.enabled === true ? { consecutiveErrors: 0, lastError: undefined } : {}),
      },
    };
    if (patch.roleId !== undefined) { if (optStr(patch.roleId)) updated.roleId = optStr(patch.roleId); else delete updated.roleId; }
    if (patch.dir !== undefined) { if (optStr(patch.dir)) updated.dir = optStr(patch.dir); else delete updated.dir; }
    if (patch.engine !== undefined) { if (patch.engine) updated.engine = patch.engine; else delete updated.engine; }
    if (patch.model !== undefined) { if (optStr(patch.model)) updated.model = optStr(patch.model); else delete updated.model; }
    if (patch.effort !== undefined) { if (optStr(patch.effort)) updated.effort = optStr(patch.effort); else delete updated.effort; }

    jobs[idx] = updated;
    saveShifts(jobs, this.deps.root);
    if (this.started) this.armTimer();
    return updated;
  }

  remove(id: string): boolean {
    const jobs = this.list();
    const next = jobs.filter((j) => j.id !== id);
    if (next.length === jobs.length) return false;
    this.activeMutations.delete(id);
    saveShifts(next, this.deps.root);
    if (this.started) this.armTimer();
    return true;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // 启动恢复：对齐漏跑窗口（最多单次补跑 1 次，绝不风暴重放 N 次）
    const nowMs = this.deps.now();
    const jobs = this.list();
    let dirty = false;
    for (const job of jobs) {
      if (!job.enabled) {
        if (job.state.nextRunAtMs !== null) { job.state.nextRunAtMs = null; dirty = true; }
        continue;
      }
      if (job.state.nextRunAtMs !== null && job.state.nextRunAtMs < nowMs) {
        const lag = nowMs - job.state.nextRunAtMs;
        if (lag <= CATCH_UP_WINDOW_MS) {
          // 12 小时内漏跑：置为当前时刻补跑 1 次，随后推进到未来
          job.state.nextRunAtMs = nowMs;
        } else {
          job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, nowMs);
        }
        dirty = true;
      } else if (job.state.nextRunAtMs === null) {
        job.state.nextRunAtMs = computeNextRunAtMs(job.schedule, nowMs);
        dirty = true;
      }
    }
    if (dirty) saveShifts(jobs, this.deps.root);
    this.armTimer();
    void this.tick();
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** 优雅停机：先停定时器，再等待正在执行中的 tick 收尾（最多 timeoutMs），避免切换版本时半截派发。 */
  async stopAndWait(timeoutMs = 3_000): Promise<void> {
    this.stop();
    if (this.tickPromise) {
      await Promise.race([this.tickPromise.catch(() => 0), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))]);
    }
  }

  /** clawd 风格单 Timer 钳位：永远只挂一个 ≤60s 的 setTimeout，完美抵御合盖休眠时钟漂移。 */
  armTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.started) return;
    const nowMs = this.deps.now();
    const jobs = this.list();
    const hasRunning = jobs.some((j) => !!j.state.runningTaskId);
    let earliest: number | null = hasRunning ? nowMs + 5_000 : null;
    for (const j of jobs) {
      if (!j.enabled || j.state.runningTaskId || j.state.nextRunAtMs === null) continue;
      if (earliest === null || j.state.nextRunAtMs < earliest) earliest = j.state.nextRunAtMs;
    }
    if (earliest === null) return;
    const delay = Math.max(0, Math.min(earliest - nowMs, MAX_TIMER_DELAY_MS));
    this.timer = setTimeout(() => { void this.tick(); }, delay);
    this.timer.unref?.();
  }

  async runNow(id: string, opts: { manual?: boolean } = {}): Promise<ShiftJob> {
    const jobs = this.list();
    const job = jobs.find((j) => j.id === id);
    if (!job) throw new Error(`找不到 Shift「${id}」`);
    if (job.state.runningTaskId) throw new Error(`Shift「${job.name}」正在执行中（task=${job.state.runningTaskId}）`);
    await this.fireJob(job, jobs, opts.manual ?? true);
    if (this.started) this.armTimer();
    return this.get(id) ?? job;
  }

  async tick(): Promise<number> {
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = (async () => {
      let fired = 0;
      try {
        await this.reconcileRunning();
        const nowMs = this.deps.now();
        const jobs = this.list();
        for (const job of [...jobs]) {
          if (!job.enabled || job.state.runningTaskId || job.state.nextRunAtMs === null) continue;
          if (job.state.nextRunAtMs <= nowMs) {
            await this.fireJob(job, jobs, false);
            fired++;
          }
        }
      } catch (e) {
        log(`shift tick error: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        this.tickPromise = null;
        if (this.started) this.armTimer();
      }
      return fired;
    })();
    return this.tickPromise;
  }

  private async fireJob(job: ShiftJob, allJobs: ShiftJob[], manual: boolean): Promise<void> {
    const nowMs = this.deps.now();
    const scheduledIso = (!manual && job.state.nextRunAtMs) ? new Date(job.state.nextRunAtMs).toISOString() : new Date(nowMs).toISOString();
    const nextAfterMs = manual ? job.state.nextRunAtMs : computeNextRunAtMs(job.schedule, nowMs);
    const wrapped = wrapShiftPrompt(job, {
      manual,
      scheduledFor: scheduledIso,
      nextScheduledFor: nextAfterMs ? new Date(nextAfterMs).toISOString() : null,
    });
    const stableOccurrence = `${nowMs}-${crypto.randomUUID().slice(0, 6)}`;
    const preMutationId = `shift:${job.id}:${stableOccurrence}`;

    let handle: ShiftExecutionHandle;
    try {
      const existingPersistent = job.sessionTarget === "persistent" ? job.state.persistentTaskId : null;
      const canReuse = existingPersistent
        && this.deps.tasks().some((t) => t.id === existingPersistent)
        && this.deps.contextTokensOf(existingPersistent) <= PERSISTENT_ROTATE_TOKENS;

      if (canReuse && existingPersistent) {
        // 派发前先持久化稳定 mutationId / scheduledFor，重启对账不退回 dispatch:<taskId>
        job.state.runningAtMs = nowMs;
        job.state.runningTaskId = existingPersistent;
        job.state.runningMutationId = preMutationId;
        job.state.runningScheduledFor = scheduledIso;
        job.state.nextRunAtMs = nextAfterMs;
        saveShifts(allJobs, this.deps.root);
        handle = await this.deps.sendPersistent(existingPersistent, job, wrapped, preMutationId);
      } else {
        handle = await this.deps.launchIsolated(job, wrapped);
        if (job.sessionTarget === "persistent") {
          job.state.persistentTaskId = handle.taskId;
        }
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      await this.settleJob(job, allJobs, {
        runAt: new Date(nowMs).toISOString(),
        scheduledFor: scheduledIso,
        endedAt: new Date(nowMs).toISOString(),
        ...(manual ? { manual: true } : {}),
        status: "error",
        error: errMsg,
      });
      return;
    }

    const runEntry: ShiftRunLog = {
      runAt: new Date(nowMs).toISOString(),
      scheduledFor: scheduledIso,
      ...(manual ? { manual: true } : {}),
      taskId: handle.taskId,
      status: "running",
    };

    if (handle.immediateResult) {
      await this.settleJob(job, allJobs, {
        ...runEntry,
        endedAt: new Date(this.deps.now()).toISOString(),
        status: handle.immediateResult.ok ? "ok" : "error",
        ...(handle.immediateResult.summary ? { summary: handle.immediateResult.summary } : {}),
        ...(handle.immediateResult.error ? { error: handle.immediateResult.error } : {}),
      });
      return;
    }

    job.state.runningAtMs = nowMs;
    job.state.runningTaskId = handle.taskId;
    job.state.runningMutationId = handle.mutationId;
    job.state.runningScheduledFor = scheduledIso;
    // 先把自然下一次触发推进到 > nowMs，防止休眠补跑或长耗时期间重复连发！
    job.state.nextRunAtMs = nextAfterMs;
    job.recentRuns = [...job.recentRuns, runEntry].slice(-MAX_RECENT_RUNS);
    this.activeMutations.set(job.id, handle.mutationId);
    saveShifts(allJobs, this.deps.root);
  }

  async reconcileRunning(): Promise<number> {
    const jobs = this.list();
    let settledCount = 0;
    const nowMs = this.deps.now();
    for (const job of [...jobs]) {
      const taskId = job.state.runningTaskId;
      if (!taskId) continue;
      const mutationId = job.state.runningMutationId || this.activeMutations.get(job.id) || `dispatch:${taskId}`;
      const ageMs = Math.max(0, nowMs - (job.state.runningAtMs || nowMs));
      const res = await this.deps.inspectOutcome(taskId, mutationId, ageMs);
      if (!res.done) continue;
      this.activeMutations.delete(job.id);
      const lastRunning = [...job.recentRuns].reverse().find((r) => r.taskId === taskId && r.status === "running");
      job.recentRuns = job.recentRuns.filter((r) => r !== lastRunning);
      await this.settleJob(job, jobs, {
        runAt: lastRunning?.runAt || new Date(job.state.runningAtMs || nowMs).toISOString(),
        scheduledFor: job.state.runningScheduledFor || lastRunning?.scheduledFor || new Date(job.state.runningAtMs || nowMs).toISOString(),
        endedAt: new Date(nowMs).toISOString(),
        ...(lastRunning?.manual ? { manual: true } : {}),
        taskId,
        status: res.ok ? "ok" : "error",
        ...(res.summary ? { summary: res.summary } : {}),
        ...(res.error ? { error: res.error } : {}),
      });
      settledCount++;
    }
    return settledCount;
  }

  private async settleJob(job: ShiftJob, allJobs: ShiftJob[], finished: ShiftRunLog): Promise<void> {
    const nowMs = this.deps.now();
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
      if (!finished.manual) {
        job.state.nextRunAtMs = job.enabled ? computeNextRunAtMs(job.schedule, nowMs) : null;
        if (job.schedule.kind === "at" && job.state.nextRunAtMs === null) {
          job.enabled = false;
        }
      }
    } else {
      job.state.consecutiveErrors = (job.state.consecutiveErrors || 0) + 1;
      job.state.lastError = finished.error || "执行失败";
      if (!finished.manual) {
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

    if (finished.status === "ok" && job.deleteAfterRun && !finished.manual) {
      const idx = allJobs.findIndex((x) => x.id === job.id);
      if (idx >= 0) allJobs.splice(idx, 1);
    }
    saveShifts(allJobs, this.deps.root);

    // 三档结果投递（silent / announce / main），连续失败达阈值自动暂停必告警
    await this.deliverOutcome(job, finished, autoPaused);
  }

  private async deliverOutcome(job: ShiftJob, finished: ShiftRunLog, autoPaused = false): Promise<void> {
    const isErr = finished.status === "error";
    const rawText = isErr ? (finished.error || "执行异常") : (finished.summary || "");
    const alertInfo = isErr ? { alert: false, body: rawText } : parseShiftAlert(rawText);
    const hasProblem = autoPaused || isErr || alertInfo.alert;
    const text = alertInfo.alert ? alertInfo.body : rawText;
    const shiftMeta = (status: "error" | "alert" | "auto_paused" | "ok") => ({
      jobId: job.id,
      jobName: job.name,
      ...(finished.taskId ? { taskId: finished.taskId } : {}),
      status,
    });
    try {
      if (autoPaused) {
        const msg = `连续失败 ${job.state.consecutiveErrors} 次，已自动暂停排班：${text}`;
        await this.deps.announce(`Shift 自动暂停 · ${job.name}`, msg, true);
        await this.deps.postMain(
          `⚠️ 定时任务已自动暂停 · ${job.name}\n${msg}`,
          { error: true, shift: shiftMeta("auto_paused") },
        );
        return;
      }
      if (job.delivery === "silent") {
        if (isErr && job.state.consecutiveErrors >= 2) {
          await this.deps.announce(`定时任务连续失败：${job.name}`, text, true);
          await this.deps.postMain(
            `⚠️ 定时任务连续失败（${job.state.consecutiveErrors} 次） · ${job.name}\n${text}`,
            { error: true, shift: shiftMeta("error") },
          );
        }
        return;
      }
      if (job.delivery === "announce") {
        if (!hasProblem && isSilentAck(text)) return;
        // 仅执行失败或显式上报异常/阻塞时冒泡进主助手事项卡；常规正常完成（含报告草稿）留在例行会话、今日页与通知流
        if (hasProblem) {
          await this.deps.announce(`Shift · ${job.name}`, text, true);
          const heading = isErr ? "⚠️ 定时异常" : "⚠️ 定时告警";
          await this.deps.postMain(
            `${heading} · ${job.name}\n${text}`,
            { error: true, shift: shiftMeta(isErr ? "error" : "alert") },
          );
          return;
        }
        // 若本轮正常落盘了待审报告草稿（如 work-daily-curator 日会周表草稿），飞书直发带正文预览与「在 App 打开」的卡片并推通知流，不占主助手事项卡
        if (!finished.manual) {
          const runStartMs = Date.parse(finished.runAt) || this.deps.now();
          const draft = findFreshDraftForShift(job.id, runStartMs, {
            dataRoot: this.deps.root,
            ...(this.deps.runsRoot ? { runsRoot: this.deps.runsRoot } : {}),
          });
          if (draft) {
            await this.deps.sendDraftCard(draft, job);
            await this.deps.announce(draft.title, `${draft.diffSummary ? `${draft.diffSummary}\n` : ""}${draft.preview.slice(0, 400)}`, false);
            return;
          }
        }
        await this.deps.announce(`Shift · ${job.name}`, text, false);
        return;
      }
      // delivery === "main"：显式要求每次汇报进主助手事项卡
      if (hasProblem) {
        const heading = isErr ? "⚠️ 定时失败" : "⚠️ 定时告警";
        await this.deps.postMain(
          `${heading} · ${job.name}\n${text}`,
          { error: true, shift: shiftMeta(isErr ? "error" : "alert") },
        );
        return;
      }
      const body = text && !isSilentAck(text) ? text : "本轮已按计划完成（无异常事项）。";
      await this.deps.postMain(
        `### ⏱️ 定时汇报 · ${job.name}\n${body}`,
        { shift: shiftMeta("ok") },
      );
    } catch (e) {
      log(`shift delivery [${job.id}] failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

let singleton: ShiftService | null = null;
export function shiftService(): ShiftService {
  if (!singleton) singleton = new ShiftService();
  return singleton;
}
export function useShiftServiceForTest(svc: ShiftService | null): void {
  singleton?.stop();
  singleton = svc;
}

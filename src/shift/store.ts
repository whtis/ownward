// Shift 持久化仓库（data/shifts.json，原子写 + 最近 30 条运行记录封顶）。
import { existsSync, readFileSync } from "fs";
import { writeFileAtomic } from "../fs-durable.ts";
import { withRunnerFileLock } from "../runner/durable-journal.ts";
import { join } from "path";
import { DATA, ensureDir } from "../util.ts";
import type { ShiftJob, ShiftStoreFile } from "./types.ts";

export const MAX_RECENT_RUNS = 30;

export function shiftsFile(root = DATA): string {
  return join(root, "shifts.json");
}

export function newShiftId(): string {
  return `shf-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`;
}

export function loadShifts(root = DATA): ShiftJob[] {
  const f = shiftsFile(root);
  if (!existsSync(f)) return [];
  let raw: Partial<ShiftStoreFile>;
  try {
    raw = JSON.parse(readFileSync(f, "utf8")) as Partial<ShiftStoreFile>;
  } catch (e) {
    throw new Error(`shifts.json 损坏 (${f}): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.jobs)) {
    throw new Error(`shifts.json 结构非法 (${f}): 缺少 jobs 数组`);
  }
  // 过滤坏行会在下一次整表写入时永久丢失原始记录。重复 ID 也无法判定回执属于哪条规则。
  const ids = new Set<string>();
  for (const [index, job] of raw.jobs.entries()) {
    if (!job || typeof job.id !== "string" || !job.id || ids.has(job.id)
      || typeof job.name !== "string" || !job.schedule || typeof job.schedule !== "object") {
      throw new Error(`shifts.json 结构非法 (${f}): 第 ${index + 1} 条排班缺少必要字段或 ID 重复`);
    }
    ids.add(job.id);
  }
  return raw.jobs.map((j) => ({
    ...j,
    recentRuns: Array.isArray(j.recentRuns) ? j.recentRuns.slice(-MAX_RECENT_RUNS) : [],
    state: {
      nextRunAtMs: j.state?.nextRunAtMs ?? null,
      ...(j.state?.dispatchingPid ? { dispatchingPid: j.state.dispatchingPid } : {}),
      ...(j.state?.runningConfig ? { runningConfig: j.state.runningConfig } : {}),
      runningAtMs: j.state?.runningAtMs ?? null,
      runningTaskId: j.state?.runningTaskId ?? null,
      runningMutationId: j.state?.runningMutationId ?? null,
      runningScheduledFor: j.state?.runningScheduledFor ?? null,
      persistentTaskId: j.state?.persistentTaskId ?? null,
      lastRunAtMs: j.state?.lastRunAtMs ?? null,
      ...(j.state?.lastStatus ? { lastStatus: j.state.lastStatus } : {}),
      ...(j.state?.lastError ? { lastError: j.state.lastError } : {}),
      consecutiveErrors: Number(j.state?.consecutiveErrors) || 0,
    },
  }));
}

export function saveShifts(jobs: ShiftJob[], root = DATA): void {
  ensureDir(root);
  const f = shiftsFile(root);
  const body: ShiftStoreFile = {
    version: 1,
    jobs: jobs.map((j) => ({
      ...j,
      recentRuns: (j.recentRuns ?? []).slice(-MAX_RECENT_RUNS),
    })),
  };
  writeFileAtomic(f, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
}

/** daemon、CLI 与插件共用短写锁。只在锁内重读和提交，不跨异步派发或投递持锁。返回 undefined 时不写。 */
export function mutateShifts<T>(root: string, change: (jobs: ShiftJob[]) => T): T {
  return withRunnerFileLock(join(root, ".locks", "shifts"), (recheck) => {
    const jobs = loadShifts(root);
    const result = change(jobs);
    if (result !== undefined) {
      recheck();
      saveShifts(jobs, root);
    }
    return result;
  }, 250);
}

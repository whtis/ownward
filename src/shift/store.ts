// Shift 持久化仓库（data/shifts.json，原子写 + 最近 30 条运行记录封顶）。
import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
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
  return raw.jobs.filter((j): j is ShiftJob =>
    !!j && typeof j === "object" && typeof j.id === "string" && typeof j.name === "string" && !!j.schedule
  ).map((j) => ({
    ...j,
    recentRuns: Array.isArray(j.recentRuns) ? j.recentRuns.slice(-MAX_RECENT_RUNS) : [],
    state: {
      nextRunAtMs: j.state?.nextRunAtMs ?? null,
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
  const tmp = `${f}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const body: ShiftStoreFile = {
    version: 1,
    jobs: jobs.map((j) => ({
      ...j,
      recentRuns: (j.recentRuns ?? []).slice(-MAX_RECENT_RUNS),
    })),
  };
  writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
}

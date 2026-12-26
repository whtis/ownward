// 双方案记录是选择和交付门禁的唯一依据。只写内部数据根，任务登记另由 dispatch 管理。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkTask } from "../dispatch.ts";
import { writeFileAtomic } from "../fs-durable.ts";
import { withRunnerFileLock } from "../runner/durable-journal.ts";

export type Engine = "claude" | "codex" | "agy";
export type Result = {
  state: "starting" | "running" | "waiting" | "failed" | "unknown" | "done";
  checkStatus: "pending" | "passed" | "failed" | "unknown";
  error?: string; checkDetail?: string; revision?: string;
  fileCount?: number; added?: number; removed?: number; files?: string[]; elapsedMs?: number;
  tokens?: number; costUsd?: number;
};
export type Side = {
  provider: Engine; taskId?: string; commandId?: string; branch?: string;
  launchError?: string; result?: Result;
};
export type Comparison = {
  id: string; clientMutationId: string; digest: string; createdAt: number;
  dir: string; prompt: string; base: string; check: string; sides: Side[];
  pickedTaskId?: string; pickedAt?: number; changedChoice?: boolean;
};

export class ComparisonStore {
  constructor(readonly root: string) {}
  read(): Comparison[] {
    const file = join(this.root, "comparisons.json");
    if (!existsSync(file)) return [];
    const rows: Comparison[] = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(rows) || rows.some(r => !r?.id || !r.digest || !Array.isArray(r.sides) || r.sides.length !== 2
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.base))) throw new Error("双方案记录损坏");
    return rows;
  }

  update(change: (rows: Comparison[]) => boolean) {
    return withRunnerFileLock(join(this.root, ".locks", "comparisons"), (recheck) => {
      const rows = this.read();
      if (change(rows)) {
        recheck();
        writeFileAtomic(join(this.root, "comparisons.json"), JSON.stringify(rows) + "\n", { mode: 0o600 });
      }
      return rows;
    }, 250);
  }
}

// 选中只放开原有交付路径。台账缺失、损坏或还没选时一律不放行。
export function comparisonBlock(t: Pick<WorkTask, "id" | "branch" | "comparisonId">, root: string): string {
  if (!t.comparisonId) return "";
  try {
    const entry = new ComparisonStore(root).read().find(r => r.id === t.comparisonId);
    if (entry?.pickedTaskId === t.id && entry.sides.some(s => s.taskId === t.id && s.branch && s.branch === t.branch && s.result?.revision)) return "";
  } catch { return "双方案记录不可读，请先核对"; }
  return "此任务尚未入选，请先在今日看板的双方案中选择要评审的分支";
}

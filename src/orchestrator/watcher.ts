// Watcher 客观证据核验器（V4 Phase 3）：
// 在 Master 验收 Worker 交付前，对任务工作区做真实只读核验（退出码 / 不确定态 / Git 干净度 / 提交推进 / 冲突标记扫描），
// 防止仅凭口头 "done" 误报完成。
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import { run } from "../util.ts";
import type { VerificationReceipt } from "./topics.ts";

const CONFLICT_RE = /^(?:<{7} |={7}$|>{7} )/m;

export async function verifyWorkerTask(
  task: Pick<WorkTask, "id" | "cwd" | "startHead" | "status" | "exitCode" | "uncertain">,
  io: { runCmd?: typeof run } = {},
): Promise<VerificationReceipt> {
  const exec = io.runCmd ?? run;
  const notes: string[] = [];
  const verifiedAt = new Date().toISOString();
  const exitCode = task.exitCode ?? null;

  if (task.status === "running") notes.push("任务仍在运行中，尚未进入终态");
  if (task.uncertain) notes.push("Runner 结果未知（uncertain=true），不能视为通过");
  if (exitCode !== null && exitCode !== 0) notes.push(`进程非零退出（exitCode=${exitCode}）`);

  let gitClean = true;
  let commitsAhead = 0;
  let changedFiles = 0;
  const conflictFiles: string[] = [];

  if (task.cwd && existsSync(task.cwd)) {
    const inside = await exec(["git", "-C", task.cwd, "rev-parse", "--is-inside-work-tree"], { timeoutMs: 8_000 });
    if (inside.code === 0) {
      const st = await exec(["git", "-C", task.cwd, "status", "--porcelain"], { timeoutMs: 8_000 });
      const dirtyLines = st.code === 0 ? st.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : [];
      gitClean = dirtyLines.length === 0;

      const touched = new Set<string>();
      for (const line of dirtyLines) {
        const rel = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
        if (rel) touched.add(rel);
      }

      if (task.startHead) {
        const ahead = await exec(["git", "-C", task.cwd, "rev-list", "--count", `${task.startHead}..HEAD`], { timeoutMs: 8_000 });
        if (ahead.code === 0) commitsAhead = parseInt(ahead.stdout.trim(), 10) || 0;
        const diffNames = await exec(["git", "-C", task.cwd, "diff", "--name-only", task.startHead], { timeoutMs: 8_000 });
        if (diffNames.code === 0) {
          for (const f of diffNames.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) touched.add(f);
        }
      }
      changedFiles = touched.size;

      for (const rel of [...touched].slice(0, 40)) {
        const full = join(task.cwd, rel);
        try {
          const stFile = statSync(full);
          if (stFile.isFile() && stFile.size <= 512 * 1024) {
            const content = readFileSync(full, "utf8");
            if (CONFLICT_RE.test(content)) conflictFiles.push(rel);
          }
        } catch { /* 已删除或二进制文件跳过 */ }
      }
      if (conflictFiles.length) notes.push(`检测到未解决的 Git 冲突标记：${conflictFiles.join(", ")}`);
      if (!gitClean) notes.push(`工作区尚有 ${dirtyLines.length} 处未提交改动`);
      if (commitsAhead > 0) notes.push(`较基线新增 ${commitsAhead} 个提交，涉及 ${changedFiles} 个文件`);
    } else {
      notes.push("非 Git 目录（跳过提交与冲突核验）");
    }
  } else {
    notes.push("任务工作目录不存在");
  }

  const passed = task.status !== "running"
    && !task.uncertain
    && (exitCode === null || exitCode === 0)
    && conflictFiles.length === 0;

  return {
    taskId: task.id,
    passed,
    gitClean,
    commitsAhead,
    changedFiles,
    conflictFiles,
    exitCode,
    notes,
    verifiedAt,
  };
}

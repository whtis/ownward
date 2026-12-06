// Watcher 客观证据核验器（V4 Phase 3）：
// 在 Master 验收 Worker 交付前，对任务工作区做真实只读核验（退出码 / 不确定态 / Git 干净度 / 提交推进 / 冲突标记扫描），
// 防止仅凭口头 "done" 误报完成。
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import { resolveTaskGitBase } from "../git-base.ts";
import { run } from "../util.ts";
import type { VerificationReceipt } from "./topics.ts";

const CONFLICT_RE = /^(?:<{7} |={7}$|>{7} )/m;

/** 解码 git C 风格转义路径（含空格、引号、反斜杠与 UTF-8 八进制转义 \344\270\255） */
export function unquoteGitPath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7" && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
      if (next in esc) {
        bytes.push(esc[next]!);
        i += 1;
        continue;
      }
    }
    const cp = inner.codePointAt(i)!;
    for (const b of Buffer.from(String.fromCodePoint(cp), "utf8")) bytes.push(b);
    if (cp > 0xffff) i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

/** 解析 git status --porcelain v1 单行路径：保留前导空格（如 " M foo.go"），重命名/复制取目标路径，解码带引号路径 */
export function parsePorcelainPath(line: string): string | null {
  const clean = line.replace(/\r$/, "");
  if (clean.length < 4 || clean[2] !== " ") return null;
  const xy = clean.slice(0, 2);
  let rest = clean.slice(3);
  if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
    if (rest.startsWith('"')) {
      let end = 1;
      while (end < rest.length) {
        if (rest[end] === "\\") { end += 2; continue; }
        if (rest[end] === '"') break;
        end += 1;
      }
      const after = rest.slice(end + 1);
      if (after.startsWith(" -> ")) rest = after.slice(4);
    } else {
      const arrow = rest.indexOf(" -> ");
      if (arrow >= 0) rest = rest.slice(arrow + 4);
    }
  }
  const parsed = unquoteGitPath(rest);
  return parsed || null;
}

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
    const git = (args: string[]) => exec(["git", ...args], { timeoutMs: 8_000 });
    const inside = await git(["-C", task.cwd, "rev-parse", "--is-inside-work-tree"]);
    if (inside.code === 0) {
      const st = await git(["-C", task.cwd, "status", "--porcelain"]);
      const dirtyLines = st.code === 0
        ? st.stdout.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.trim().length > 0)
        : [];
      gitClean = dirtyLines.length === 0;

      const touched = new Set<string>();
      for (const line of dirtyLines) {
        const rel = parsePorcelainPath(line);
        if (rel) touched.add(rel);
      }

      if (task.startHead) {
        const { base } = await resolveTaskGitBase(task.cwd, task.startHead, git);
        const ahead = await git(["-C", task.cwd, "rev-list", "--count", `${base}..HEAD`]);
        if (ahead.code === 0) commitsAhead = parseInt(ahead.stdout.trim(), 10) || 0;
        const diffNames = await git(["-C", task.cwd, "diff", "--name-only", base]);
        if (diffNames.code === 0) {
          for (const line of diffNames.stdout.split("\n")) {
            const f = unquoteGitPath(line.replace(/\r$/, ""));
            if (f) touched.add(f);
          }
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

// 持久化批量合车发布队列（Batch Merge Train）：
// - 解决多交付卡并发点「预发布并上线」时 N 个进程盲目抢 .stage.lock 撞 900s 超时、重复跑 N 遍 verify.sh / Chrome 的痛点；
// - 同一仓库的并发 stage-ship 请求写入 data/rooms/release-queue.json，由单例 detached launchd worker
//   （ai.ownward.delivery.train-<repoHash>）按批拉齐最新 master → 批量合并无冲突分支 → 整班只跑 1 次 verify-dev + promote-dev；
// - 某分支合并冲突时隔离剔除（若因同班前序分支冲突则暂缓待前序结果明确后复测），不阻塞其余分支；
// - 整班验证失败且含多分支时自动二分（bisect）定位故障分支，让健康分支照常上线。
import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { writeFileAtomic } from "./fs-durable.ts";
import { tryAutoResolveStructuredConflicts } from "./merge-structured.ts";
import type { DeliveryConflictInfo } from "./rooms/types.ts";
import { DATA, ensureDir } from "./util.ts";

export const RELEASE_TRAIN_LABEL_PREFIX = "ai.ownward.delivery.train-";
export const MAX_TRAIN_RECOVERY_ATTEMPTS = 3;
const QUEUE_CAP = 200;

export type ReleaseQueueStatus = "queued" | "boarding" | "verifying" | "promoting" | "done" | "failed";

export interface ReleaseQueueItem {
  jobId: string;
  taskId: string;
  roomId?: string;
  action: "stage" | "stage-ship";
  branch: string;
  projectDir: string;
  repoRoot: string;
  stageScriptPath: string;
  logPath: string;
  resultPath: string;
  enqueuedAt: string;
  updatedAt: string;
  status: ReleaseQueueStatus;
  batchId?: string;
  recoveryCount?: number;
  error?: string;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function repoHashOf(repoRoot: string): string {
  return createHash("sha256").update(canonicalPath(repoRoot)).digest("hex").slice(0, 8);
}

export function trainLabelForRepo(repoRoot: string): string {
  return `${RELEASE_TRAIN_LABEL_PREFIX}${repoHashOf(repoRoot)}`;
}

export function isTrainLaunchdLabel(label: string | undefined): label is string {
  return typeof label === "string" && label.startsWith(RELEASE_TRAIN_LABEL_PREFIX);
}

export function releaseQueuePath(dataRoot = DATA): string {
  return join(dataRoot, "rooms", "release-queue.json");
}

function queueLockDir(dataRoot = DATA): string {
  return join(dataRoot, "rooms", ".release-queue.lock");
}

function trainWorkerLockDir(repoRoot: string, dataRoot = DATA): string {
  return join(dataRoot, "rooms", `.train-${repoHashOf(repoRoot)}.lock`);
}

export function trainArtifactPaths(repoRoot: string, dataRoot = DATA): {
  dir: string;
  label: string;
  wrapperPath: string;
  plistPath: string;
  logPath: string;
} {
  const hash = repoHashOf(repoRoot);
  const label = trainLabelForRepo(repoRoot);
  const dir = join(dataRoot, "rooms", "delivery-results");
  return {
    dir,
    label,
    wrapperPath: join(dir, `train-${hash}.sh`),
    plistPath: join(dir, `train-${hash}.plist`),
    logPath: join(dataRoot, "logs", `dlv-train-${hash}.log`),
  };
}

/** 检测仓库 scripts/stage.sh 是否支持合车子命令（verify-dev / promote-dev）。
 *  外部仓库若只有极简自定义 stage.sh，则平滑回退到传统单任务独立执行路径。 */
export function supportsBatchTrain(stageScriptPath: string | undefined): boolean {
  if (!stageScriptPath || !existsSync(stageScriptPath)) return false;
  try {
    const content = readFileSync(stageScriptPath, "utf8");
    return /\bverify-dev\b/.test(content) && /\bpromote-dev\b/.test(content);
  } catch {
    return false;
  }
}

/** 解析 git 仓库主检出路径（与 scripts/stage.sh 的 git worktree list 首项一致）。 */
export function resolveRepoRoot(projectDir: string): string {
  try {
    const res = Bun.spawnSync(["git", "-C", projectDir, "worktree", "list", "--porcelain"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (res.exitCode === 0) {
      const first = Buffer.from(res.stdout).toString("utf8").split("\n").find((l) => l.startsWith("worktree "));
      if (first) return canonicalPath(first.slice("worktree ".length).trim());
    }
  } catch { /* 容错退回 projectDir */ }
  return canonicalPath(projectDir);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

function acquireDirLockSync(lockDir: string, meta: Record<string, unknown>, timeoutMs = 10_000): boolean {
  ensureDir(dirname(lockDir));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      try {
        writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, ...meta, startedAt: new Date().toISOString() }) + "\n", { mode: 0o600 });
      } catch { /* 容错 */ }
      return true;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
    }
    let ownerPid = 0;
    try {
      const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid?: unknown };
      if (typeof parsed.pid === "number") ownerPid = parsed.pid;
    } catch {
      // 可能刚 mkdir 还没来得及写 owner.json，短暂等待后再复查
      Bun.sleepSync(40);
      try {
        const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid?: unknown };
        if (typeof parsed.pid === "number") ownerPid = parsed.pid;
      } catch { ownerPid = 0; }
    }
    if (ownerPid > 0 && isPidAlive(ownerPid)) {
      Bun.sleepSync(30);
      continue;
    }
    const stale = `${lockDir}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
    try {
      renameSync(lockDir, stale);
      rmSync(stale, { recursive: true, force: true });
    } catch {
      Bun.sleepSync(20);
    }
  }
  return false;
}

function releaseDirLockSync(lockDir: string): void {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid?: unknown };
    if (parsed.pid !== process.pid) return;
  } catch { /* 容错 */ }
  try { rmSync(join(lockDir, "owner.json"), { force: true }); } catch { /* 容错 */ }
  try { rmSync(lockDir, { recursive: true, force: true }); } catch { /* 容错 */ }
}

function withQueueLock<T>(dataRoot: string, fn: () => T): T {
  const lock = queueLockDir(dataRoot);
  if (!acquireDirLockSync(lock, { kind: "release-queue" }, 10_000)) {
    throw new Error("获取发布队列锁超时");
  }
  try {
    return fn();
  } finally {
    releaseDirLockSync(lock);
  }
}

function readQueueUnsafe(dataRoot: string): ReleaseQueueItem[] {
  const file = releaseQueuePath(dataRoot);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as ReleaseQueueItem[]) : [];
  } catch {
    return [];
  }
}

function writeQueueUnsafe(items: ReleaseQueueItem[], dataRoot: string): void {
  ensureDir(join(dataRoot, "rooms"));
  const active = items.filter((x) => x.status !== "done" && x.status !== "failed");
  const finished = items
    .filter((x) => x.status === "done" || x.status === "failed")
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(0, QUEUE_CAP - active.length));
  const merged = [...active, ...finished].sort((a, b) => a.enqueuedAt.localeCompare(b.enqueuedAt));
  writeFileAtomic(releaseQueuePath(dataRoot), JSON.stringify(merged, null, 2));
}

export function listReleaseQueue(filter: { repoRoot?: string; dataRoot?: string; activeOnly?: boolean } = {}): ReleaseQueueItem[] {
  const dataRoot = filter.dataRoot ?? DATA;
  const targetRepo = filter.repoRoot ? canonicalPath(filter.repoRoot) : undefined;
  return readQueueUnsafe(dataRoot).filter((item) => {
    if (targetRepo && canonicalPath(item.repoRoot) !== targetRepo) return false;
    if (filter.activeOnly && (item.status === "done" || item.status === "failed")) return false;
    return true;
  });
}

export function enqueueReleaseItem(
  input: Omit<ReleaseQueueItem, "status" | "enqueuedAt" | "updatedAt">,
  dataRoot = DATA,
  opts: { requeue?: boolean } = {},
): { item: ReleaseQueueItem; position: number; activeCount: number } {
  const repoRoot = canonicalPath(input.repoRoot);
  return withQueueLock(dataRoot, () => {
    const items = readQueueUnsafe(dataRoot);
    const existing = items.find((x) => x.jobId === input.jobId);
    const now = new Date().toISOString();
    let item: ReleaseQueueItem;
    if (existing) {
      if (opts.requeue && (existing.status === "failed" || existing.status === "done")) {
        existing.status = "queued";
        existing.enqueuedAt = now;
        existing.updatedAt = now;
        existing.recoveryCount = 0;
        delete existing.batchId;
        delete existing.error;
      }
      item = existing;
    } else {
      item = {
        ...input,
        repoRoot,
        status: "queued",
        enqueuedAt: now,
        updatedAt: now,
      };
      items.push(item);
    }
    writeQueueUnsafe(items, dataRoot);
    const activeForRepo = items.filter((x) => canonicalPath(x.repoRoot) === repoRoot && x.status !== "done" && x.status !== "failed");
    const idx = activeForRepo.findIndex((x) => x.jobId === item.jobId);
    return {
      item,
      position: idx >= 0 ? idx + 1 : activeForRepo.length,
      activeCount: activeForRepo.length,
    };
  });
}

export function updateReleaseItems(
  jobIds: readonly string[],
  patch: Partial<Pick<ReleaseQueueItem, "status" | "batchId" | "error" | "recoveryCount">>,
  dataRoot = DATA,
): void {
  if (!jobIds.length) return;
  const set = new Set(jobIds);
  withQueueLock(dataRoot, () => {
    const items = readQueueUnsafe(dataRoot);
    const now = new Date().toISOString();
    let changed = false;
    for (const item of items) {
      if (!set.has(item.jobId)) continue;
      Object.assign(item, patch, { updatedAt: now });
      changed = true;
    }
    if (changed) writeQueueUnsafe(items, dataRoot);
  });
}

export function resetOrphanedTrainItems(repoRoot: string, dataRoot = DATA): {
  requeued: ReleaseQueueItem[];
  exhausted: ReleaseQueueItem[];
} {
  const target = canonicalPath(repoRoot);
  return withQueueLock(dataRoot, () => {
    const items = readQueueUnsafe(dataRoot);
    const now = new Date().toISOString();
    const requeued: ReleaseQueueItem[] = [];
    const exhausted: ReleaseQueueItem[] = [];
    let changed = false;
    for (const item of items) {
      if (canonicalPath(item.repoRoot) !== target) continue;
      if (item.status === "done" || item.status === "failed") continue;
      // 若已经落盘结果文件则不再重入队，交给 reconcileDeliveryJobs 收口
      if (existsSync(item.resultPath)) continue;
      const nextCount = (item.recoveryCount ?? 0) + 1;
      if (nextCount > MAX_TRAIN_RECOVERY_ATTEMPTS) {
        item.status = "failed";
        item.recoveryCount = nextCount;
        item.error = `发布列车 worker 异常退出且超过最大自动恢复次数（${MAX_TRAIN_RECOVERY_ATTEMPTS} 次）`;
        item.updatedAt = now;
        exhausted.push({ ...item });
      } else {
        item.status = "queued";
        item.recoveryCount = nextCount;
        item.updatedAt = now;
        requeued.push({ ...item });
      }
      changed = true;
    }
    if (changed) writeQueueUnsafe(items, dataRoot);
    return { requeued, exhausted };
  });
}

export function appendJobLog(logPath: string, text: string): void {
  try {
    ensureDir(dirname(logPath));
    appendFileSync(logPath, text.endsWith("\n") ? text : `${text}\n`);
  } catch { /* 容错 */ }
}

export function writeDeliveryResultAtomic(
  resultPath: string,
  jobId: string,
  exitCode: number,
  extra: { conflict?: DeliveryConflictInfo } = {},
): void {
  ensureDir(dirname(resultPath));
  const payload = JSON.stringify({
    jobId,
    exitCode,
    endedAt: new Date().toISOString(),
    ...(extra.conflict ? { conflict: extra.conflict } : {}),
  }) + "\n";
  const tmp = `${resultPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tmp, payload, { mode: 0o600 });
  renameSync(tmp, resultPath);
}

export interface MergeAttemptResult {
  ok: boolean;
  alreadyIncluded?: boolean;
  sha?: string;
  autoResolvedFiles?: string[];
  conflicts?: string[];
  error?: string;
}

export interface TrainCommandResult {
  ok: boolean;
  exitCode: number;
  conflict?: DeliveryConflictInfo;
}

export interface TrainExecOps {
  acquireStageLock: (devDir: string, action: string, onWaiting?: (holderPid: number) => void) => Promise<() => void>;
  ensureDevWorktree: (prodDir: string, devDir: string) => void;
  resetDevToMaster: (prodDir: string, devDir: string) => string;
  tryMergeBranch: (prodDir: string, devDir: string, branch: string) => MergeAttemptResult;
  verifyCurrentDev: (input: {
    stageScriptPath: string;
    prodDir: string;
    devDir: string;
    refLabel: string;
    lockOwnerPid: number;
    onLine: (line: string) => void;
  }) => Promise<TrainCommandResult>;
  promoteCurrentDev: (input: {
    stageScriptPath: string;
    prodDir: string;
    devDir: string;
    lockOwnerPid: number;
    onLine: (line: string) => void;
  }) => Promise<TrainCommandResult>;
  runPreviewStage: (input: {
    stageScriptPath: string;
    prodDir: string;
    devDir: string;
    branch: string;
    lockOwnerPid: number;
    onLine: (line: string) => void;
  }) => Promise<TrainCommandResult>;
}

function cleanChildEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("OWNWARD_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

async function runStreamingCommand(
  cmd: string[],
  cwd: string,
  env: Record<string, string>,
  onLine: (line: string) => void,
): Promise<TrainCommandResult> {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const pump = async (stream: ReadableStream<Uint8Array> | null) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          onLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          idx = buf.indexOf("\n");
        }
      }
      buf += decoder.decode();
      if (buf.length > 0) onLine(buf);
    } finally {
      reader.releaseLock();
    }
  };
  await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
  const exitCode = await proc.exited;
  return { ok: exitCode === 0, exitCode };
}

function gitRun(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string; exitCode: number } {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    ok: res.exitCode === 0,
    stdout: Buffer.from(res.stdout).toString("utf8").trim(),
    stderr: Buffer.from(res.stderr).toString("utf8").trim(),
    exitCode: res.exitCode,
  };
}

export const realTrainExecOps: TrainExecOps = {
  async acquireStageLock(devDir, action, onWaiting) {
    const stateDir = join(devDir, "data", "staging");
    const lockDir = join(stateDir, ".stage.lock");
    ensureDir(stateDir);
    let lastNoticeAt = 0;
    while (true) {
      try {
        mkdirSync(lockDir, { mode: 0o700 });
        writeFileSync(
          join(lockDir, "owner.json"),
          JSON.stringify({ pid: process.pid, action, startedAt: new Date().toISOString() }) + "\n",
          { mode: 0o600 },
        );
        return () => releaseDirLockSync(lockDir);
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
      }
      let holderPid = 0;
      try {
        const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid?: unknown };
        if (typeof parsed.pid === "number") holderPid = parsed.pid;
      } catch {
        await Bun.sleep(200);
        try {
          const parsed = JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")) as { pid?: unknown };
          if (typeof parsed.pid === "number") holderPid = parsed.pid;
        } catch { holderPid = 0; }
      }
      if (holderPid > 0 && isPidAlive(holderPid)) {
        const now = Date.now();
        if (now - lastNoticeAt >= 30_000) {
          onWaiting?.(holderPid);
          lastNoticeAt = now;
        }
        await Bun.sleep(2_000);
        continue;
      }
      const stale = `${lockDir}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      try {
        renameSync(lockDir, stale);
        rmSync(stale, { recursive: true, force: true });
      } catch {
        await Bun.sleep(200);
      }
    }
  },

  ensureDevWorktree(prodDir, devDir) {
    if (!existsSync(devDir)) {
      const hasDev = gitRun(prodDir, ["show-ref", "--verify", "--quiet", "refs/heads/dev"]);
      if (!hasDev.ok) {
        const mk = gitRun(prodDir, ["branch", "dev", "master"]);
        if (!mk.ok) throw new Error(`创建 dev 分支失败：${mk.stderr}`);
      }
      const add = gitRun(prodDir, ["worktree", "add", devDir, "dev"]);
      if (!add.ok) throw new Error(`创建 dev worktree 失败：${add.stderr}`);
    }
    const cur = gitRun(devDir, ["branch", "--show-current"]);
    if (!cur.ok || cur.stdout !== "dev") {
      throw new Error(`${devDir} 不在 dev 分支上（当前：${cur.stdout || "unknown"}）`);
    }
    ensureDir(join(devDir, "data", "staging"));
  },

  resetDevToMaster(prodDir, devDir) {
    const clean1 = gitRun(devDir, ["diff", "--quiet"]);
    const clean2 = gitRun(devDir, ["diff", "--cached", "--quiet"]);
    const untracked = gitRun(devDir, ["ls-files", "--others", "--exclude-standard", "--", "src", "web", "scripts", "launchd", "prompts", "clients"]);
    if (!clean1.ok || !clean2.ok || untracked.stdout.length > 0) {
      throw new Error(`${devDir} 有未提交的源码改动，无法启动合车验证`);
    }
    const master = gitRun(prodDir, ["rev-parse", "master"]);
    if (!master.ok || !master.stdout) throw new Error("无法解析生产仓库 master 分支");
    const marker = join(devDir, "data", "staging", "workflow-preview");
    if (existsSync(marker)) {
      const preview = readFileSync(marker, "utf8").split(" ")[0];
      const head = gitRun(devDir, ["rev-parse", "HEAD"]);
      if (!head.ok || (head.stdout === preview && !gitRun(prodDir, ["merge-base", "--is-ancestor", preview, master.stdout]).ok)) {
        throw new Error("工作流正在使用预发布，请处理对应的放行卡。若流程已取消，请用 own stage --reset --ref <独立分支> 替换旧预览");
      }
    }
    const reset = gitRun(devDir, ["reset", "--hard", master.stdout]);
    if (!reset.ok) throw new Error(`重置 dev 到最新 master 失败：${reset.stderr}`);
    return master.stdout;
  },

  tryMergeBranch(prodDir, devDir, branch) {
    const ref = gitRun(prodDir, ["rev-parse", "--verify", `${branch}^{commit}`]);
    if (!ref.ok || !ref.stdout) {
      return { ok: false, error: `找不到分支或提交：${branch}` };
    }
    const sha = ref.stdout;
    if (gitRun(devDir, ["merge-base", "--is-ancestor", sha, "HEAD"]).ok) {
      return { ok: true, alreadyIncluded: true, sha };
    }
    if (gitRun(devDir, ["merge-base", "--is-ancestor", "HEAD", sha]).ok) {
      const ff = gitRun(devDir, ["merge", "--ff-only", sha]);
      if (ff.ok) return { ok: true, sha };
    }
    const merged = gitRun(devDir, ["merge", "--no-edit", "-m", `chore(stage): merge ${branch} onto master`, sha]);
    if (merged.ok) return { ok: true, sha };
    const u = gitRun(devDir, ["diff", "--name-only", "--diff-filter=U"]);
    const conflicts = u.stdout ? u.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
    if (conflicts.length > 0) {
      const auto = tryAutoResolveStructuredConflicts(devDir, conflicts);
      if (auto.ok) {
        const committed = gitRun(devDir, ["commit", "--no-edit"]);
        if (committed.ok) {
          return { ok: true, sha, autoResolvedFiles: auto.resolved };
        }
      }
    }
    gitRun(devDir, ["merge", "--abort"]);
    return {
      ok: false,
      sha,
      conflicts,
      error: merged.stderr || "merge conflict",
    };
  },

  verifyCurrentDev({ stageScriptPath, prodDir, devDir, refLabel, lockOwnerPid, onLine }) {
    return runStreamingCommand(
      ["bash", stageScriptPath, "verify-dev", "--ref-label", refLabel],
      prodDir,
      cleanChildEnv({
        OWNWARD_STAGE_PROD_ROOT: prodDir,
        OWNWARD_STAGE_DEV_ROOT: devDir,
        OWNWARD_STAGE_LOCK_OWNER_PID: String(lockOwnerPid),
        OWNWARD_BUN: process.execPath,
      }),
      onLine,
    );
  },

  promoteCurrentDev({ stageScriptPath, prodDir, devDir, lockOwnerPid, onLine }) {
    return runStreamingCommand(
      ["bash", stageScriptPath, "promote-dev"],
      prodDir,
      cleanChildEnv({
        OWNWARD_STAGE_PROD_ROOT: prodDir,
        OWNWARD_STAGE_DEV_ROOT: devDir,
        OWNWARD_STAGE_LOCK_OWNER_PID: String(lockOwnerPid),
        OWNWARD_BUN: process.execPath,
      }),
      onLine,
    );
  },

  async runPreviewStage({ stageScriptPath, prodDir, devDir, branch, lockOwnerPid, onLine }) {
    const masterSha = realTrainExecOps.resetDevToMaster(prodDir, devDir);
    const merged = realTrainExecOps.tryMergeBranch(prodDir, devDir, branch);
    if (!merged.ok) {
      const hint = formatConflictHint(merged.conflicts);
      const reason = merged.conflicts?.length
        ? `${branch} 与最新 master 存在代码冲突${hint}：请在该分支 worktree 执行 git merge master 解决冲突后重跑`
        : `${branch} 合并到预发布 dev 失败：${merged.error || "merge failed"}`;
      onLine(`   ❌ ${reason}`);
      return {
        ok: false,
        exitCode: 1,
        ...(merged.conflicts?.length ? { conflict: { branch, masterSha, files: merged.conflicts, repoRoot: prodDir } } : {}),
      };
    }
    if (merged.autoResolvedFiles?.length) {
      onLine(`   🔧 已无损自动解决结构化冲突（${merged.autoResolvedFiles.join(", ")}），分支 ${branch} 已合入预发布 dev`);
    }
    const res = await realTrainExecOps.verifyCurrentDev({
      stageScriptPath,
      prodDir,
      devDir,
      refLabel: branch,
      lockOwnerPid,
      onLine,
    });
    if (res.ok) {
      onLine("   预览地址：http://127.0.0.1:4519 （左上角挂「预发布」标）；确认无误后执行 own stage promote 上生产");
    }
    return res;
  },
};

function formatConflictHint(conflicts: readonly string[] | undefined): string {
  if (!conflicts?.length) return "";
  const shown = conflicts.slice(0, 5).join(", ");
  return conflicts.length > 5 ? `（冲突文件：${shown} 等 ${conflicts.length} 个）` : `（冲突文件：${shown}）`;
}

export interface RunTrainOptions {
  repoRoot: string;
  devDir?: string;
  dataRoot?: string;
  boardingWindowMs?: number;
  ops?: TrainExecOps;
  onLog?: (msg: string) => void;
}

export interface RunTrainSummary {
  ranBatches: number;
  succeeded: string[];
  failed: string[];
  skippedBecauseLocked: boolean;
}

/** 运行单个仓库的合车队列处理循环，直至队列为空。所有步骤支持依赖注入，便于全场景单测。 */
export async function runReleaseTrainForRepo(opts: RunTrainOptions): Promise<RunTrainSummary> {
  const repoRoot = resolve(opts.repoRoot);
  const devDir = opts.devDir ? resolve(opts.devDir) : join(dirname(repoRoot), "dev");
  const dataRoot = opts.dataRoot ?? DATA;
  const ops = opts.ops ?? realTrainExecOps;
  const boardingWindowMs = opts.boardingWindowMs ?? 0;
  const workerLock = trainWorkerLockDir(repoRoot, dataRoot);
  const summary: RunTrainSummary = { ranBatches: 0, succeeded: [], failed: [], skippedBecauseLocked: false };

  if (!acquireDirLockSync(workerLock, { kind: "train-worker", repoRoot }, 500)) {
    summary.skippedBecauseLocked = true;
    return summary;
  }

  try {
    if (boardingWindowMs > 0) {
      await Bun.sleep(boardingWindowMs);
    }

    while (true) {
      const queued = listReleaseQueue({ repoRoot, dataRoot, activeOnly: true }).filter((x) => x.status === "queued");
      if (!queued.length) break;

      const head = queued[0]!;
      const batchId = `batch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      summary.ranBatches++;

      if (head.action === "stage") {
        // 仅放预发布 (:4519)：单分支独立预览，绝不顺带合入 master
        updateReleaseItems([head.jobId], { status: "verifying", batchId }, dataRoot);
        let releaseStageLock: (() => void) | null = null;
        try {
          ops.ensureDevWorktree(repoRoot, devDir);
          releaseStageLock = await ops.acquireStageLock(devDir, `train:stage:${head.branch}`, (pid) => {
            appendJobLog(head.logPath, `   ⏳ 另一轮预发布正在执行（pid ${pid}），发布列车持续排队等待…`);
          });
          const res = await ops.runPreviewStage({
            stageScriptPath: head.stageScriptPath,
            prodDir: repoRoot,
            devDir,
            branch: head.branch,
            lockOwnerPid: process.pid,
            onLine: (line) => appendJobLog(head.logPath, line),
          });
          writeDeliveryResultAtomic(head.resultPath, head.jobId, res.exitCode, {
            ...(res.conflict ? { conflict: res.conflict } : {}),
          });
          updateReleaseItems([head.jobId], { status: res.ok ? "done" : "failed" }, dataRoot);
          if (res.ok) summary.succeeded.push(head.jobId);
          else summary.failed.push(head.jobId);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          appendJobLog(head.logPath, `   ❌ 预发布预览执行异常：${msg}`);
          writeDeliveryResultAtomic(head.resultPath, head.jobId, 1);
          updateReleaseItems([head.jobId], { status: "failed", error: msg }, dataRoot);
          summary.failed.push(head.jobId);
        } finally {
          releaseStageLock?.();
        }
        continue;
      }

      // 批量合车：把当前队列中全部等待的 stage-ship 分支编入同一班列车
      const shipBatch = queued.filter((x) => x.action === "stage-ship");
      const batchIds = shipBatch.map((x) => x.jobId);
      const branchesLabel = shipBatch.map((x) => x.branch).join("、");
      updateReleaseItems(batchIds, { status: "boarding", batchId }, dataRoot);
      for (const item of shipBatch) {
        appendJobLog(
          item.logPath,
          shipBatch.length > 1
            ? `\n== 0/6 发布列车发车（合车验证，共 ${shipBatch.length} 个分支：${branchesLabel}）`
            : `\n== 0/6 发布列车发车（单分支：${item.branch}）`,
        );
      }

      let releaseStageLock: (() => void) | null = null;
      try {
        ops.ensureDevWorktree(repoRoot, devDir);
        releaseStageLock = await ops.acquireStageLock(devDir, `train:ship:${shipBatch.length}`, (pid) => {
          for (const item of shipBatch) {
            appendJobLog(item.logPath, `   ⏳ 另一轮预发布正在执行（pid ${pid}），发布列车持续排队等待…`);
          }
        });

        const executeShipCandidates = async (candidates: ReleaseQueueItem[], depth: number): Promise<void> => {
          if (!candidates.length) return;
          const masterSha = ops.resetDevToMaster(repoRoot, devDir);
          const boarded: ReleaseQueueItem[] = [];
          const deferredByTrainConflict: ReleaseQueueItem[] = [];

          for (const item of candidates) {
            updateReleaseItems([item.jobId], { status: "boarding", batchId }, dataRoot);
            const merged = ops.tryMergeBranch(repoRoot, devDir, item.branch);
            if (merged.ok) {
              boarded.push(item);
              appendJobLog(
                item.logPath,
                merged.alreadyIncluded
                  ? `   · ${item.branch} 已包含在当前主干/合车队列中（master @ ${masterSha.slice(0, 8)}）`
                  : merged.autoResolvedFiles?.length
                    ? `   🔧 已无损自动解决结构化冲突（${merged.autoResolvedFiles.join(", ")}），分支 ${item.branch} 已合入本班列车（${candidates.length} 个候选）`
                    : `   ✅ 分支 ${item.branch} 已合入本班列车（${candidates.length} 个候选）`,
              );
            } else if (boarded.length === 0) {
              // 直接与最新 master 冲突：写入结构化冲突清单，交付调度器可据此自动交回原任务会话解决并续跑
              const hint = formatConflictHint(merged.conflicts);
              const reason = merged.conflicts?.length
                ? `${item.branch} 与最新 master 存在代码冲突${hint}：请在该分支 worktree 执行 git merge master 解决冲突后重跑`
                : `${item.branch} 合并到最新 master 失败：${merged.error || "merge failed"}`;
              appendJobLog(item.logPath, `   ❌ ${reason}`);
              writeDeliveryResultAtomic(item.resultPath, item.jobId, 1, {
                ...(merged.conflicts?.length
                  ? { conflict: { branch: item.branch, masterSha, files: merged.conflicts, repoRoot } }
                  : {}),
              });
              updateReleaseItems([item.jobId], { status: "failed", error: reason }, dataRoot);
              summary.failed.push(item.jobId);
            } else {
              // 与本班已上车分支冲突：暂缓，待本班验完后再基于新 master 重试（避免误杀前序失败的情况）
              const hint = formatConflictHint(merged.conflicts);
              appendJobLog(
                item.logPath,
                `   ⏳ ${item.branch} 与同班前序分支存在重叠改动${hint}，暂移至本班结束后基于最新 master 独立合流复测`,
              );
              deferredByTrainConflict.push(item);
            }
          }

          if (boarded.length > 0) {
            const boardedIds = boarded.map((x) => x.jobId);
            const refLabel = boarded.length === 1
              ? boarded[0]!.branch
              : `train(${boarded.length}):${boarded.map((x) => x.branch).join(",")}`;
            const mirror = (line: string) => {
              for (const item of boarded) appendJobLog(item.logPath, line);
            };
            updateReleaseItems(boardedIds, { status: "verifying", batchId }, dataRoot);
            mirror(`\n== 1/6 合车同步完成（本班 ${boarded.length} 个分支：${boarded.map((x) => x.branch).join("、")}）`);

            const verifyRes = await ops.verifyCurrentDev({
              stageScriptPath: boarded[0]!.stageScriptPath,
              prodDir: repoRoot,
              devDir,
              refLabel,
              lockOwnerPid: process.pid,
              onLine: mirror,
            });

            if (verifyRes.ok) {
              updateReleaseItems(boardedIds, { status: "promoting", batchId }, dataRoot);
              const promoteRes = await ops.promoteCurrentDev({
                stageScriptPath: boarded[0]!.stageScriptPath,
                prodDir: repoRoot,
                devDir,
                lockOwnerPid: process.pid,
                onLine: mirror,
              });
              for (const item of boarded) {
                writeDeliveryResultAtomic(item.resultPath, item.jobId, promoteRes.exitCode);
                if (promoteRes.ok) summary.succeeded.push(item.jobId);
                else summary.failed.push(item.jobId);
              }
              updateReleaseItems(boardedIds, { status: promoteRes.ok ? "done" : "failed" }, dataRoot);
            } else if (boarded.length === 1) {
              const solo = boarded[0]!;
              writeDeliveryResultAtomic(solo.resultPath, solo.jobId, verifyRes.exitCode || 1);
              updateReleaseItems([solo.jobId], { status: "failed" }, dataRoot);
              summary.failed.push(solo.jobId);
            } else {
              // 多分支合车验证未通过：自动二分拆分定位故障分支，保障好分支照常上线
              mirror(`\n⚠️ 合车验证未通过（共 ${boarded.length} 个分支），自动二分拆分定位故障分支，健康分支继续上线…`);
              const mid = Math.ceil(boarded.length / 2);
              await executeShipCandidates(boarded.slice(0, mid), depth + 1);
              await executeShipCandidates(boarded.slice(mid), depth + 1);
            }
          }

          if (deferredByTrainConflict.length > 0) {
            await executeShipCandidates(deferredByTrainConflict, depth + 1);
          }
        };

        await executeShipCandidates(shipBatch, 0);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        opts.onLog?.(`release-train [${repoRoot}] error: ${msg}`);
        for (const item of shipBatch) {
          if (existsSync(item.resultPath)) continue;
          appendJobLog(item.logPath, `   ❌ 发布列车执行异常：${msg}`);
          writeDeliveryResultAtomic(item.resultPath, item.jobId, 1);
          updateReleaseItems([item.jobId], { status: "failed", error: msg }, dataRoot);
          summary.failed.push(item.jobId);
        }
      } finally {
        releaseStageLock?.();
      }
    }
  } finally {
    releaseDirLockSync(workerLock);
  }

  return summary;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildTrainWrapperScript(opts: {
  bunPath: string;
  workerScriptPath: string;
  dataRoot: string;
  repoRoot: string;
  boardingWindowMs?: number;
}): string {
  const args = [
    shellQuote(opts.bunPath),
    shellQuote(opts.workerScriptPath),
    "--data-root",
    shellQuote(opts.dataRoot),
    "--repo-root",
    shellQuote(opts.repoRoot),
    ...(typeof opts.boardingWindowMs === "number" ? ["--boarding-ms", String(opts.boardingWindowMs)] : []),
  ].join(" ");
  return [
    "#!/bin/bash",
    "set -uo pipefail",
    `exec ${args}`,
    "",
  ].join("\n");
}

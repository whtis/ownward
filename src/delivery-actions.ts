// 统一交付动作卡与一键发布执行器：
// - 同时服务「普通单任务」与「多角色协作室（Room）」，彻底消灭「钻进 session 敲上线/提 PR」的高频摩擦；
// - 所有高风险交付动作（开 PR / 推送 / 预发布 / 预发布上线）严格受 HUMAN_VIA（web / lark / mobile）人机门保护，
//   api / vertical 来源一律 403（AGENTS.md 红线 4）；
// - 卡片通过 actions.ts openAction(kind: "decide", options, ref: { task_id }) 落盘，由 kernel/approval/signoff.ts 自动桥接进请求坞。
import { comparisonBlock } from "./today/comparison-store.ts";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { listActions, openAction, resolveActionExact, type Action } from "./actions.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { HUMAN_VIA } from "./breaker-actions.ts";
import { noticeTime, recordNotice, type NoticeSource } from "./kernel/approval/notices.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
import { extractExistingPrUrl, repoAct, repoStatus, type RepoStatus } from "./repo-panel.ts";
import { isRoomsLabEnabled } from "./labs.ts";
import { detectRepoDeliveryCapability } from "./rooms/presets.ts";
import { appendTimeline, findRoomByTaskId, getRoom, updateRoom } from "./rooms/store.ts";
import type { DeliveryActionKind, DeliveryConflictInfo, DeliveryConflictResolveState, DeliveryJob, RepoDeliveryCapability, Room, RoomOutboundEvent } from "./rooms/types.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { buildDeliveryReceipt, extractShaFromRecentLog, inspectDeliveryLog, upsertSessionReceipt } from "./session-receipts.ts";
import {
  appendJobLog,
  buildTrainWrapperScript,
  enqueueReleaseItem,
  isTrainLaunchdLabel,
  listReleaseQueue,
  resetOrphanedTrainItems,
  resolveRepoRoot,
  supportsBatchTrain,
  trainArtifactPaths,
  trainLabelForRepo,
  updateReleaseItems,
} from "./release-train.ts";
import { DATA, cfg, ensureDir, log, taskLink, workbenchUrl } from "./util.ts";

export const DELIVER_OPTS_STAGE = ["预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"] as const;
export const DELIVER_OPTS_STAGE_WITH_PR = ["预发布并上线", "仅放预发布", "更新已有 PR", "暂不发布"] as const;
export const DELIVER_OPTS_GIT = ["提交并开 PR", "仅推送分支", "暂不发布"] as const;
export const DELIVER_OPTS_EXISTING_PR_UPDATE = ["更新已有 PR", "仅推送分支", "暂不发布"] as const;
export const DELIVER_OPTS_EXISTING_PR_SYNCED = ["确认已有 PR", "暂不发布"] as const;
export const ROOM_PLAN_OPTS = ["批准并转研发开工", "继续调整需求", "暂缓"] as const;
export const ROOM_QA_OPTS = ["交独立 QA 验收", "跳过验收直接交付", "继续修改"] as const;
export const ROOM_HALT_OPTS = ["放行继续 1 轮", "暂停交给我处理"] as const;

export const deliveryActionId = (taskId: string) => `deliver:${taskId}`;
export const roomPlanActionId = (roomId: string) => `room-plan:${roomId}`;
export const roomQaActionId = (roomId: string) => `room-qa:${roomId}`;
export const roomHaltActionId = (roomId: string) => `room-halt:${roomId}`;

const JOBS_CAP = 200;
const DELIVERY_RESULTS_DIR = "delivery-results";
export const DELIVERY_LAUNCHD_PREFIX = "ai.ownward.delivery.";
export const MAX_CONFLICT_RESOLVE_ATTEMPTS = 2;
export const CONFLICT_RESOLVE_TIMEOUT_MS = 15 * 60_000;
const ORPHAN_GRACE_MS = 15_000;

export interface WorktreeMergeStatus {
  ok: boolean;
  headSha?: string;
  dirty: number;
  merging: boolean;
  includesMaster: boolean;
  branchMatches: boolean;
  error?: string;
}

export interface ConflictTurnStatus {
  state: "running" | "completed" | "failed" | "missing";
  commandId?: string;
  error?: string;
}

export type DetachedJobState =
  | { state: "running" }
  | { state: "pending" }
  | { state: "exited"; exitCode?: number }
  | { state: "missing" };

type DeliveryRoomEventSink = (ev: RoomOutboundEvent) => void;
const roomEventSinks = new Set<DeliveryRoomEventSink>();
const inMemoryRunningJobs = new Set<string>();
const inMemoryRunningTrains = new Set<string>();
const inMemoryConflictDispatching = new Set<string>();

export function onDeliveryRoomEvent(fn: DeliveryRoomEventSink): () => void {
  roomEventSinks.add(fn);
  return () => { roomEventSinks.delete(fn); };
}

function emitDeliveryRoomEvent(ev: RoomOutboundEvent): void {
  for (const fn of roomEventSinks) {
    try {
      fn(ev);
    } catch (e) {
      deliveryDeps.log(`delivery room event: ${e instanceof Error ? e.message : e}`);
    }
  }
}

function jobsFile(dataRoot = DATA): string {
  return join(dataRoot, "rooms", "delivery-jobs.json");
}

function deliveryResultsDir(dataRoot = DATA): string {
  return join(dataRoot, "rooms", DELIVERY_RESULTS_DIR);
}

export function deliveryArtifactPaths(jobId: string, dataRoot = DATA): {
  dir: string;
  resultPath: string;
  wrapperPath: string;
  plistPath: string;
} {
  const dir = deliveryResultsDir(dataRoot);
  return {
    dir,
    resultPath: join(dir, `${jobId}.json`),
    wrapperPath: join(dir, `${jobId}.sh`),
    plistPath: join(dir, `${jobId}.plist`),
  };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function xmlEscape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&apos;",
  }[c] ?? c));
}

function buildCleanDeliveryEnv(baseEnv: Record<string, string | undefined> = process.env): Record<string, string> {
  const home = baseEnv.HOME || process.env.HOME || "";
  const extraPaths = [
    dirname(process.execPath),
    home ? join(home, ".local", "bin") : "",
    home ? join(home, ".bun", "bin") : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].filter(Boolean);
  const existingPath = (baseEnv.PATH || "").split(":").filter(Boolean);
  const mergedPath: string[] = [];
  for (const p of [...existingPath, ...extraPaths]) {
    if (!mergedPath.includes(p)) mergedPath.push(p);
  }
  const env: Record<string, string> = { PATH: mergedPath.join(":") };
  for (const key of ["HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"]) {
    const val = baseEnv[key];
    if (val) env[key] = val;
  }
  if (!env.SHELL) env.SHELL = "/bin/bash";
  if (!env.LANG) env.LANG = "en_US.UTF-8";
  return env;
}

export function buildDeliveryWrapperScript(opts: {
  jobId: string;
  projectDir: string;
  stageScriptPath: string;
  branch: string;
  ship: boolean;
  resultPath: string;
  logPath: string;
  appendLog?: boolean;
}): string {
  const stageArgs = [
    shellQuote(opts.stageScriptPath),
    ...(opts.ship ? ["--ship"] : []),
    "--ref",
    shellQuote(opts.branch),
  ].join(" ");
  const lines = [
    "#!/bin/bash",
    "set -uo pipefail",
    `JOB_ID=${shellQuote(opts.jobId)}`,
    `PROJECT_DIR=${shellQuote(opts.projectDir)}`,
    `RESULT_PATH=${shellQuote(opts.resultPath)}`,
    `LOG_PATH=${shellQuote(opts.logPath)}`,
    "WROTE=0",
    "write_result() {",
    '  local code="${1:-1}" ended_at tmp',
    '  [ "$WROTE" = 1 ] && return 0',
    "  WROTE=1",
    '  mkdir -p "$(dirname "$RESULT_PATH")" 2>/dev/null || true',
    '  ended_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    '  tmp="${RESULT_PATH}.tmp.$$"',
    '  printf \'{"jobId":"%s","exitCode":%d,"endedAt":"%s"}\\n\' "$JOB_ID" "$code" "$ended_at" > "$tmp" && mv -f "$tmp" "$RESULT_PATH"',
    "}",
    "trap 'write_result 143; exit 143' TERM",
    "trap 'write_result 130; exit 130' INT",
    "trap 'rc=$?; write_result \"$rc\"' EXIT",
  ];
  if (opts.appendLog) {
    lines.push('mkdir -p "$(dirname "$LOG_PATH")" 2>/dev/null || true');
    lines.push('exec >> "$LOG_PATH" 2>&1');
  }
  lines.push(
    'cd "$PROJECT_DIR" || exit 1',
    `bash ${stageArgs}`,
    "rc=$?",
    'write_result "$rc"',
    'exit "$rc"',
    "",
  );
  return lines.join("\n");
}

export function buildDeliveryLaunchdPlist(opts: {
  label: string;
  wrapperPath: string;
  projectDir: string;
  logPath: string;
  env?: Record<string, string>;
}): string {
  const env = opts.env ?? buildCleanDeliveryEnv();
  const envEntries = Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${xmlEscape(opts.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    "    <string>/bin/bash</string>",
    `    <string>${xmlEscape(opts.wrapperPath)}</string>`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xmlEscape(opts.projectDir)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envEntries,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "  <key>Umask</key>",
    "  <integer>63</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${xmlEscape(opts.logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${xmlEscape(opts.logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

const SAFE_DELIVERY_LABEL_RE = /^ai\.ownward\.delivery\.[a-z0-9-]+$/i;

function isSafeDeliveryLabel(label: string | undefined): label is string {
  return typeof label === "string" && SAFE_DELIVERY_LABEL_RE.test(label);
}

function isSafeDeliveryArtifactPath(p: string | undefined, dataRoot: string): p is string {
  if (!p) return false;
  const base = resolve(deliveryResultsDir(dataRoot));
  return resolve(p).startsWith(`${base}/`);
}

export function parseLaunchdPrintState(output: string): DetachedJobState {
  if (/^\s*state\s*=\s*running\b/m.test(output) || /^\s*pid\s*=\s*[1-9]\d*\b/m.test(output)) {
    return { state: "running" };
  }
  if (
    /^\s*state\s*=\s*(?:spawn scheduled|spawning|waiting)\b/m.test(output)
    || /^\s*runs\s*=\s*0\b/m.test(output)
    || /^\s*last exit code\s*=\s*\(never exited\)/m.test(output)
  ) {
    return { state: "pending" };
  }
  const codeMatch = output.match(/^\s*last exit code\s*=\s*(-?\d+)\b/m);
  if (codeMatch) return { state: "exited", exitCode: Number(codeMatch[1]) };
  return { state: "pending" };
}

function launchdDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 501;
  return `gui/${uid}`;
}

function realInspectLaunchdJob(label: string): DetachedJobState {
  if (process.platform !== "darwin" || !isSafeDeliveryLabel(label)) return { state: "missing" };
  const res = Bun.spawnSync(["launchctl", "print", `${launchdDomain()}/${label}`], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) return { state: "missing" };
  return parseLaunchdPrintState(Buffer.from(res.stdout).toString("utf8"));
}

function realCleanupLaunchdJob(label: string): void {
  if (process.platform !== "darwin" || !isSafeDeliveryLabel(label)) return;
  Bun.spawnSync(["launchctl", "bootout", `${launchdDomain()}/${label}`], { stdout: "ignore", stderr: "ignore" });
}

function parseDeliveryConflictInfo(raw: unknown): DeliveryConflictInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.branch !== "string" || !r.branch || typeof r.masterSha !== "string" || !r.masterSha || typeof r.repoRoot !== "string" || !r.repoRoot) {
    return undefined;
  }
  if (!Array.isArray(r.files)) return undefined;
  const files = r.files.filter((f): f is string => typeof f === "string" && !!f.trim()).map((f) => f.trim());
  if (!files.length) return undefined;
  return { branch: r.branch, masterSha: r.masterSha, files, repoRoot: r.repoRoot };
}

function readDeliveryResultFile(resultPath: string, dataRoot: string): { exitCode: number; endedAt?: string; conflict?: DeliveryConflictInfo } | null {
  if (!isSafeDeliveryArtifactPath(resultPath, dataRoot) || !existsSync(resultPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as { exitCode?: unknown; endedAt?: unknown; conflict?: unknown };
    if (typeof parsed.exitCode === "number" && Number.isFinite(parsed.exitCode)) {
      const conflict = parseDeliveryConflictInfo(parsed.conflict);
      return {
        exitCode: parsed.exitCode,
        ...(typeof parsed.endedAt === "string" && parsed.endedAt ? { endedAt: parsed.endedAt } : {}),
        ...(conflict ? { conflict } : {}),
      };
    }
  } catch { /* 写盘中或损坏，等待下一次巡检或进程退出兜底 */ }
  return null;
}

export function buildConflictResolvePrompt(input: {
  branch: string;
  masterSha: string;
  files: readonly string[];
  attempt: number;
  maxAttempts: number;
}): string {
  const shortSha = input.masterSha.slice(0, 8);
  const shown = input.files.slice(0, 8).map((f) => `\`${f}\``).join("、");
  const suffix = input.files.length > 8 ? ` 等 ${input.files.length} 个文件` : "";
  return [
    `【系统自动合流 · 第 ${input.attempt}/${input.maxAttempts} 次】你提交的分支 \`${input.branch}\` 在排队预发布时与最新 \`master\`（\`${shortSha}\`）存在代码冲突：`,
    `- 冲突文件：${shown}${suffix}`,
    "",
    "请直接在当前分支 worktree 中完成以下三步（不要执行 `own stage`，也不要重新挂 `request_delivery`）：",
    "1. 执行 `git merge --no-edit master`（优先 merge，不要 force-push 或丢弃提交），完整保留最新 `master` 与本分支双方的功能逻辑解决冲突；",
    "2. 运行对应类型检查与受影响单测确认通过（例如 `./node_modules/.bin/tsc --noEmit` 与相关 `bun test`）；",
    "3. `git add` 并提交冲突解决结果，确认 `git status` 工作区完全干净。",
    "",
    "你提交并结束本轮后，系统会自动校验并重新将本分支送入发布列车继续预发布与上线。",
  ].join("\n");
}

function conflictMutationId(jobId: string, attempt: number): string {
  return `delivery-conflict:${jobId}:${attempt}`;
}

function realInspectWorktreeMerge(projectDir: string, branch: string, masterSha: string): WorktreeMergeStatus {
  if (!projectDir || !existsSync(projectDir)) {
    return { ok: false, dirty: 0, merging: false, includesMaster: false, branchMatches: false, error: "任务工作区目录不存在" };
  }
  const git = (args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", projectDir, ...args], { stdout: "pipe", stderr: "pipe" });
    return {
      ok: r.exitCode === 0,
      stdout: Buffer.from(r.stdout).toString("utf8").trim(),
      stderr: Buffer.from(r.stderr).toString("utf8").trim(),
    };
  };
  const br = git(["branch", "--show-current"]);
  const head = git(["rev-parse", "HEAD"]);
  const st = git(["status", "--porcelain"]);
  if (!head.ok || !head.stdout) {
    return { ok: false, dirty: 0, merging: false, includesMaster: false, branchMatches: false, error: "无法读取分支 HEAD" };
  }
  const mergeHead = git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  const rebaseMerge = git(["rev-parse", "--git-path", "rebase-merge"]);
  const rebaseApply = git(["rev-parse", "--git-path", "rebase-apply"]);
  const resolveGitPath = (p: string) => (p.startsWith("/") ? p : join(projectDir, p));
  const merging = mergeHead.ok
    || (rebaseMerge.ok && !!rebaseMerge.stdout && existsSync(resolveGitPath(rebaseMerge.stdout)))
    || (rebaseApply.ok && !!rebaseApply.stdout && existsSync(resolveGitPath(rebaseApply.stdout)));
  const dirty = st.stdout ? st.stdout.split("\n").filter(Boolean).length : 0;
  const includesMaster = masterSha ? git(["merge-base", "--is-ancestor", masterSha, "HEAD"]).ok : false;
  return {
    ok: true,
    headSha: head.stdout,
    dirty,
    merging,
    includesMaster,
    branchMatches: br.ok && br.stdout === branch,
  };
}

function realCanAutoResolveConflict(taskId: string, dataRoot: string): boolean {
  try {
    return Boolean(new SessionRepository(dataRoot).getByTaskId(taskId));
  } catch {
    return false;
  }
}

function realInspectConflictTurn(taskId: string, commandId: string | undefined, mutationId: string, dataRoot: string): ConflictTurnStatus {
  try {
    const session = new SessionRepository(dataRoot).getByTaskId(taskId);
    if (!session) return { state: "missing", error: "找不到原任务会话" };
    const cmds = new SessionRunnerBridgeStore(dataRoot).list(session.id);
    const cmd = (commandId ? cmds.find((c) => c.commandId === commandId) : undefined)
      ?? cmds.findLast((c) => c.clientMutationId === mutationId);
    if (cmd) {
      if (!cmd.terminal) return { state: "running", commandId: cmd.commandId };
      if (cmd.errorCode || cmd.disposition === "rejected" || cmd.disposition === "unknown-outcome") {
        return { state: "failed", commandId: cmd.commandId, error: cmd.errorCode || cmd.disposition || "turn_failed" };
      }
      return { state: "completed", commandId: cmd.commandId };
    }
    const q = new SessionInputQueueStore(dataRoot);
    const queued = q.list(session.id).some((item) => item.clientMutationId === mutationId)
      || q.pendingBatch(session.id)?.items.some((item) => item.clientMutationId === mutationId);
    if (queued) return { state: "running" };
    return { state: "missing" };
  } catch (e) {
    return { state: "missing", error: e instanceof Error ? e.message : String(e) };
  }
}

function cleanupDeliveryArtifacts(job: DeliveryJob, dataRoot: string): void {
  if (isSafeDeliveryLabel(job.launchdLabel) && !isTrainLaunchdLabel(job.launchdLabel)) {
    try { deliveryDeps.cleanupLaunchdJob(job.launchdLabel); } catch { /* 容错 */ }
  }
  const paths = deliveryArtifactPaths(job.id, dataRoot);
  for (const p of new Set([job.resultPath, paths.resultPath, paths.wrapperPath, paths.plistPath])) {
    if (!isSafeDeliveryArtifactPath(p, dataRoot)) continue;
    try { rmSync(p, { force: true }); } catch { /* 容错 */ }
  }
}

export function listDeliveryJobs(filter: { taskId?: string; roomId?: string; dataRoot?: string } = {}): DeliveryJob[] {
  const f = jobsFile(filter.dataRoot ?? DATA);
  if (!existsSync(f)) return [];
  let list: DeliveryJob[] = [];
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    if (Array.isArray(parsed)) list = parsed as DeliveryJob[];
  } catch {
    return [];
  }
  return list
    .filter((j) => (!filter.taskId || j.taskId === filter.taskId) && (!filter.roomId || j.roomId === filter.roomId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function saveDeliveryJob(job: DeliveryJob, dataRoot = DATA): DeliveryJob {
  const f = jobsFile(dataRoot);
  ensureDir(join(dataRoot, "rooms"));
  const cur = listDeliveryJobs({ dataRoot });
  const idx = cur.findIndex((x) => x.id === job.id);
  if (idx >= 0) cur[idx] = job;
  else cur.unshift(job);
  writeFileAtomic(f, JSON.stringify(cur.slice(0, JOBS_CAP), null, 2));
  return job;
}

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const MAX_LOG_TAIL_BYTES = 16 * 1024;
const MAX_FAILURE_HINT_CHARS = 220;

/** 从交付日志尾部提炼最关键的一行失败原因（优先最后一个 ❌ 行），避免只给用户冷冰冰的「退出码 1」。 */
export function extractDeliveryFailureHint(logPath?: string): string {
  if (!logPath || !existsSync(logPath)) return "";
  try {
    const size = statSync(logPath).size;
    if (size <= 0) return "";
    const readLen = Math.min(size, MAX_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(logPath, "r");
    try { readSync(fd, buf, 0, readLen, size - readLen); } finally { closeSync(fd); }
    const lines = buf
      .toString("utf8")
      .replace(ANSI_RE, "")
      .replace(/\r/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    let hit = "";
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      const idx = line.indexOf("❌");
      if (idx >= 0) {
        hit = line.slice(idx + "❌".length).trim();
        if (hit) break;
      }
    }
    if (!hit) {
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (/\b(?:CONFLICT|fatal:|ERROR:|Terminated:|INSTALL_EXIT\s+[1-9])/i.test(line)) {
          hit = line;
          break;
        }
      }
    }
    if (!hit) return "";
    return hit.length > MAX_FAILURE_HINT_CHARS ? `${hit.slice(0, MAX_FAILURE_HINT_CHARS - 1)}…` : hit;
  } catch {
    return "";
  }
}

export interface DeliveryDeps {
  dataRoot: string;
  task: (id: string) => WorkTask | undefined;
  tasks?: () => WorkTask[];
  repoStatus: (taskId: string) => Promise<RepoStatus>;
  repoAct: (taskId: string, action: "commit" | "push" | "pr", msg?: string) => Promise<string>;
  capability: (repoDir: string) => RepoDeliveryCapability;
  detachMode: "launchd" | "inline";
  inspectLaunchdJob: (label: string) => DetachedJobState;
  cleanupLaunchdJob: (label: string) => void;
  spawnStage: (input: {
    jobId: string;
    projectDir: string;
    stageScriptPath: string;
    branch: string;
    ship: boolean;
    logPath: string;
    resultPath: string;
    launchdLabel?: string;
    dataRoot: string;
    onExit: (code: number, summaryOverride?: string) => void;
  }) => void;
  spawnTrainWorker: (input: {
    repoRoot: string;
    trainLabel: string;
    dataRoot: string;
  }) => { ok: true } | { ok: false; error: string };
  canAutoResolveConflict?: (taskId: string, dataRoot: string) => boolean;
  sendConflictResolveTurn?: (input: {
    taskId: string;
    prompt: string;
    mutationId: string;
    dataRoot: string;
  }) => Promise<{ ok: true; commandId?: string; queued?: boolean } | { ok: false; error: string }>;
  inspectConflictTurn?: (taskId: string, commandId: string | undefined, mutationId: string, dataRoot: string) => ConflictTurnStatus;
  inspectWorktreeMerge?: (projectDir: string, branch: string, masterSha: string) => WorktreeMergeStatus;
  openAction: typeof openAction;
  listActions?: () => Action[];
  resolveAction?: (id: string, resolution: string) => boolean;
  subscribePr?: (taskId: string, prUrl: string) => void;
  recordNotice: typeof recordNotice;
  notifyFailure?: (input: {
    jobId: string;
    taskId: string;
    branch: string;
    roomId?: string;
    summary: string;
    logPath?: string;
  }) => void;
  notifyDeliveryReady?: (input: {
    actionId: string;
    taskId: string;
    branch: string;
    roomId?: string;
    title: string;
    reason: string;
  }) => void;
  notifyWorkChanged?: (reason: string) => void;
  log: (msg: string) => void;
}

const realDeliveryDeps: DeliveryDeps = {
  dataRoot: DATA,
  task: (id) => loadTasks().find((t) => t.id === id),
  tasks: () => loadTasks(),
  repoStatus: (taskId) => repoStatus(taskId),
  repoAct: (taskId, action, msg) => repoAct(taskId, action, msg),
  capability: (repoDir) => detectRepoDeliveryCapability(repoDir),
  detachMode: process.platform === "darwin" ? "launchd" : "inline",
  inspectLaunchdJob: realInspectLaunchdJob,
  cleanupLaunchdJob: realCleanupLaunchdJob,
  spawnStage: ({ jobId, projectDir, stageScriptPath, branch, ship, logPath, resultPath, launchdLabel, dataRoot, onExit }) => {
    mkdirSync(join(dataRoot, "logs"), { recursive: true });
    const artifacts = deliveryArtifactPaths(jobId, dataRoot);
    mkdirSync(artifacts.dir, { recursive: true, mode: 0o700 });
    const script = buildDeliveryWrapperScript({
      jobId,
      projectDir,
      stageScriptPath,
      branch,
      ship,
      resultPath,
      logPath,
      appendLog: !launchdLabel,
    });
    writeFileSync(artifacts.wrapperPath, script, { mode: 0o700 });
    chmodSync(artifacts.wrapperPath, 0o700);

    if (launchdLabel && process.platform === "darwin") {
      // 脱离 ai.ownward.v4.daemon 的 launchd 进程组，避免 install.sh bootout 生产 daemon 时连带 SIGTERM 杀掉自身并触发回滚
      appendFileSync(logPath, "");
      try { chmodSync(logPath, 0o600); } catch { /* 容错 */ }
      const plist = buildDeliveryLaunchdPlist({
        label: launchdLabel,
        wrapperPath: artifacts.wrapperPath,
        projectDir,
        logPath,
      });
      writeFileSync(artifacts.plistPath, plist, { mode: 0o600 });
      chmodSync(artifacts.plistPath, 0o600);

      const domain = launchdDomain();
      Bun.spawnSync(["launchctl", "bootout", `${domain}/${launchdLabel}`], { stdout: "ignore", stderr: "ignore" });
      Bun.spawnSync(["launchctl", "enable", `${domain}/${launchdLabel}`], { stdout: "ignore", stderr: "ignore" });
      const boot = Bun.spawnSync(["launchctl", "bootstrap", domain, artifacts.plistPath], { stdout: "pipe", stderr: "pipe" });
      if (boot.exitCode !== 0) {
        const errText = Buffer.from(boot.stderr).toString("utf8").trim();
        try {
          appendFileSync(logPath, `[delivery] launchctl bootstrap ${domain} ${artifacts.plistPath} failed (exit ${boot.exitCode}): ${errText}\n`);
        } catch { /* 容错 */ }
        onExit(
          boot.exitCode || 1,
          `启动独立预发布任务失败（launchctl bootstrap 退出码 ${boot.exitCode}，日志：${logPath}）`,
        );
      }
      return;
    }

    inMemoryRunningJobs.add(jobId);
    const proc = Bun.spawn(["/bin/bash", artifacts.wrapperPath], {
      cwd: projectDir,
      stdout: "ignore",
      stderr: "ignore",
      env: buildCleanDeliveryEnv(),
    });
    void proc.exited.then((code) => {
      inMemoryRunningJobs.delete(jobId);
      onExit(code);
    });
  },
  spawnTrainWorker: ({ repoRoot, trainLabel, dataRoot }) => {
    mkdirSync(join(dataRoot, "logs"), { recursive: true });
    const artifacts = trainArtifactPaths(repoRoot, dataRoot);
    mkdirSync(artifacts.dir, { recursive: true, mode: 0o700 });
    const workerScriptPath = join(import.meta.dir, "release-train-worker.ts");

    if (deliveryDeps.detachMode === "launchd" && process.platform === "darwin") {
      // 单例保护：若同仓库合车 worker 已在跑，直接复用，绝不 bootout 打断正在进行的合车验证
      const probe = deliveryDeps.inspectLaunchdJob(trainLabel);
      if (probe.state === "running") return { ok: true };

      const script = buildTrainWrapperScript({
        bunPath: process.execPath,
        workerScriptPath,
        dataRoot,
        repoRoot,
      });
      writeFileSync(artifacts.wrapperPath, script, { mode: 0o700 });
      chmodSync(artifacts.wrapperPath, 0o700);
      appendFileSync(artifacts.logPath, "");
      try { chmodSync(artifacts.logPath, 0o600); } catch { /* 容错 */ }
      const plist = buildDeliveryLaunchdPlist({
        label: trainLabel,
        wrapperPath: artifacts.wrapperPath,
        projectDir: repoRoot,
        logPath: artifacts.logPath,
      });
      writeFileSync(artifacts.plistPath, plist, { mode: 0o600 });
      chmodSync(artifacts.plistPath, 0o600);

      const domain = launchdDomain();
      Bun.spawnSync(["launchctl", "bootout", `${domain}/${trainLabel}`], { stdout: "ignore", stderr: "ignore" });
      Bun.spawnSync(["launchctl", "enable", `${domain}/${trainLabel}`], { stdout: "ignore", stderr: "ignore" });
      const boot = Bun.spawnSync(["launchctl", "bootstrap", domain, artifacts.plistPath], { stdout: "pipe", stderr: "pipe" });
      if (boot.exitCode !== 0) {
        const errText = Buffer.from(boot.stderr).toString("utf8").trim();
        return { ok: false, error: `launchctl bootstrap 退出码 ${boot.exitCode}${errText ? `：${errText}` : ""}` };
      }
      return { ok: true };
    }

    if (inMemoryRunningTrains.has(trainLabel)) return { ok: true };
    const script = buildTrainWrapperScript({
      bunPath: process.execPath,
      workerScriptPath,
      dataRoot,
      repoRoot,
      boardingWindowMs: 200,
    });
    writeFileSync(artifacts.wrapperPath, script, { mode: 0o700 });
    chmodSync(artifacts.wrapperPath, 0o700);
    inMemoryRunningTrains.add(trainLabel);
    const proc = Bun.spawn(["/bin/bash", artifacts.wrapperPath], {
      cwd: repoRoot,
      stdout: "ignore",
      stderr: "ignore",
      env: buildCleanDeliveryEnv(),
    });
    void proc.exited.then(() => {
      inMemoryRunningTrains.delete(trainLabel);
      try { reconcileDeliveryJobs(dataRoot); } catch { /* 容错 */ }
    });
    return { ok: true };
  },
  canAutoResolveConflict: realCanAutoResolveConflict,
  sendConflictResolveTurn: async ({ taskId, prompt, mutationId }) => {
    try {
      const { createSessionService } = await import("./session-service.ts");
      const t = deliveryDeps.task(taskId);
      const roots = [...(cfg.architecture?.allowedRoots ?? []), ...(t ? [t.cwd, t.projectDir, ...(t.extraDirs ?? [])] : [])];
      const r = await createSessionService(taskId, roots).send(taskId, {
        text: prompt,
        images: [],
        clientMutationId: mutationId,
        solo: true,
      });
      return { ok: true, ...(r.commandId ? { commandId: r.commandId } : {}), ...(r.queued ? { queued: true } : {}) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
  inspectConflictTurn: realInspectConflictTurn,
  inspectWorktreeMerge: realInspectWorktreeMerge,
  openAction,
  listActions: () => listActions(false),
  resolveAction: (id, resolution) => resolveActionExact(id, resolution),
  subscribePr: (taskId, prUrl) => {
    void Promise.all([import("./pr-watch-runner.ts"), import("./pr-watch.ts")])
      .then(([w, k]) => w.subscribe(taskId, k.prThreadKey(prUrl)))
      .catch(() => {});
  },
  recordNotice,
  notifyFailure: ({ jobId, taskId, branch, roomId, summary }) => {
    const targetRoute = roomId ? `/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}` : `/?tab=work&item=${encodeURIComponent(taskId)}`;
    void import("./notify.ts")
      .then((m) => m.notify(`❌ 发布失败 [${branch}]\n${summary}`, {
        source: "dispatch",
        level: "act",
        key: `delivery-fail:${jobId}`,
        route: targetRoute,
        taskId,
        ...(roomId ? { roomId } : {}),
        link: roomId ? workbenchUrl(targetRoute) : taskLink(taskId),
        context: [`分支: ${branch}`, `任务: ${taskId}`],
      }))
      .catch((e) => log(`delivery notify: ${e instanceof Error ? e.message : e}`));
  },
  notifyDeliveryReady: ({ actionId, taskId, branch, roomId, title, reason }) => {
    if (process.env.NODE_ENV === "test") return;
    const targetRoute = roomId ? `/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}` : `/?tab=work&item=${encodeURIComponent(taskId)}`;
    void import("./notify.ts")
      .then((m) => m.notify(`🚀 可交付放行：${title}\n${reason.split("\n")[0]}`, {
        source: roomId ? "room" : "dispatch",
        level: "fyi",
        key: `delivery-ready:${actionId}`,
        route: targetRoute,
        taskId,
        ...(roomId ? { roomId } : {}),
        link: roomId ? workbenchUrl(targetRoute) : taskLink(taskId),
        context: [`分支: ${branch}`, `任务: ${taskId}`],
      }))
      .catch((e) => log(`delivery ready notify: ${e instanceof Error ? e.message : e}`));
  },
  notifyWorkChanged: (reason) => {
    void import("./work-items.ts")
      .then((m) => m.notifyWorkChanged(reason))
      .catch(() => {});
  },
  log,
};

let deliveryDeps: DeliveryDeps = realDeliveryDeps;
export function useDeliveryDepsForTest(patch: Partial<DeliveryDeps> | null): void {
  if (!patch) {
    deliveryDeps = realDeliveryDeps;
    inMemoryRunningJobs.clear();
    inMemoryRunningTrains.clear();
    inMemoryConflictDispatching.clear();
    return;
  }
  const hasCustomSpawn = Object.prototype.hasOwnProperty.call(patch, "spawnStage");
  const hasCustomConflictSend = Object.prototype.hasOwnProperty.call(patch, "sendConflictResolveTurn");
  const isolatedRoot = Boolean(patch.dataRoot && patch.dataRoot !== DATA);
  const hasCustomTasks = Object.prototype.hasOwnProperty.call(patch, "tasks");
  const hasCustomListActions = Object.prototype.hasOwnProperty.call(patch, "listActions");
  const hasCustomResolveAction = Object.prototype.hasOwnProperty.call(patch, "resolveAction");
  const hasCustomSubscribePr = Object.prototype.hasOwnProperty.call(patch, "subscribePr");
  deliveryDeps = {
    ...realDeliveryDeps,
    ...(hasCustomSpawn
      ? {
          detachMode: "inline" as const,
          inspectLaunchdJob: () => ({ state: "missing" as const }),
          cleanupLaunchdJob: () => {},
        }
      : {}),
    ...(hasCustomConflictSend && !Object.prototype.hasOwnProperty.call(patch, "canAutoResolveConflict")
      ? { canAutoResolveConflict: () => true }
      : {}),
    ...(!hasCustomTasks && (isolatedRoot || Object.prototype.hasOwnProperty.call(patch, "task"))
      ? { tasks: () => [] }
      : {}),
    ...(!hasCustomListActions && isolatedRoot ? { listActions: () => [] } : {}),
    ...(!hasCustomResolveAction && isolatedRoot ? { resolveAction: () => false } : {}),
    ...(!hasCustomSubscribePr && isolatedRoot ? { subscribePr: () => {} } : {}),
    ...patch,
  };
}

function openPrOf(rs: RepoStatus | null | undefined): NonNullable<RepoStatus["pr"]> | null {
  const pr = rs?.pr;
  if (!pr || typeof pr.url !== "string" || !/^https:\/\//.test(pr.url)) return null;
  return String(pr.state || "").toUpperCase() === "OPEN" ? pr : null;
}

function canonicalRepoKey(projectDir: string): string {
  if (!projectDir) return "";
  try {
    return resolveRepoRoot(projectDir);
  } catch {
    return resolve(projectDir);
  }
}

function collaborationRootOf(t: Pick<WorkTask, "id" | "delegation">): string {
  return t.delegation?.rootTaskId || t.id;
}

function relatedCollaborationTasks(task: WorkTask, allTasks: readonly WorkTask[]): WorkTask[] {
  const rootId = collaborationRootOf(task);
  return allTasks.filter((other) => other.id !== task.id && collaborationRootOf(other) === rootId);
}

function isOpenActionState(state: Action["state"]): boolean {
  return state === "open" || state === "snoozed" || state === "processing";
}

function taskIdFromDeliveryAction(action: Pick<Action, "id" | "ref">): string {
  if (typeof action.ref?.task_id === "string" && action.ref.task_id) return action.ref.task_id;
  return action.id.startsWith("deliver:") ? action.id.slice("deliver:".length) : "";
}

async function resolveTaskBranchAndPr(task: WorkTask, knownBranch?: string): Promise<{ branch: string; prUrl: string | null; dirty: number }> {
  try {
    const rs = await deliveryDeps.repoStatus(task.id);
    const branch = rs.branch && rs.branch !== "(detached)" ? rs.branch : (task.branch || knownBranch || "");
    return { branch, prUrl: openPrOf(rs)?.url ?? null, dirty: rs.dirty };
  } catch {
    return { branch: task.branch || knownBranch || "", prUrl: null, dirty: 0 };
  }
}

/** 同一协作树内，若已有任务完成同仓同分支 PR 交付，自动收敛其余重复挂起的 deliver 卡，避免父/子任务残留可重复点击的失效 PR 卡。 */
async function convergeRelatedDeliveryCards(input: {
  sourceTask: WorkTask;
  branch: string;
  prUrl?: string;
  action: "pr" | "stage-ship";
  via: NoticeSource;
  dataRoot: string;
}): Promise<string[]> {
  const allTasks = deliveryDeps.tasks?.() ?? [];
  const openDeliveryActions = (deliveryDeps.listActions?.() ?? []).filter(
    (a) => a.source === "delivery" && a.id.startsWith("deliver:") && isOpenActionState(a.state),
  );
  if (!openDeliveryActions.length) return [];

  const sourceRepoKey = canonicalRepoKey(input.sourceTask.projectDir);
  const relatedIds = new Set(relatedCollaborationTasks(input.sourceTask, allTasks).map((x) => x.id));
  if (!relatedIds.size) return [];

  const converged: string[] = [];
  for (const act of openDeliveryActions) {
    const otherTaskId = taskIdFromDeliveryAction(act);
    if (!otherTaskId || otherTaskId === input.sourceTask.id || !relatedIds.has(otherTaskId)) continue;
    const otherTask = allTasks.find((x) => x.id === otherTaskId) ?? deliveryDeps.task(otherTaskId);
    if (!otherTask) continue;
    if (canonicalRepoKey(otherTask.projectDir) !== sourceRepoKey) continue;

    // 预发布仓库上的 PR 交付不自动关闭仍可「预发布并上线」的卡；仅对纯 PR 仓（或同分支已完成 stage-ship）自动收敛
    const otherCap = deliveryDeps.capability(otherTask.projectDir);
    if (input.action === "pr" && otherCap.hasStageShip) continue;

    const otherInfo = await resolveTaskBranchAndPr(otherTask);
    const sameBranch = Boolean(input.branch && otherInfo.branch && otherInfo.branch === input.branch);
    const samePr = Boolean(input.prUrl && otherInfo.prUrl && otherInfo.prUrl === input.prUrl);
    if (!sameBranch && !samePr) continue;
    if (otherInfo.dirty > 0) continue;

    const resolution = input.action === "pr" ? "synced-pr" : "synced-ship";
    if (deliveryDeps.resolveAction?.(act.id, resolution)) {
      converged.push(act.id);
      const detail = input.prUrl
        ? `关联任务 ${input.sourceTask.id} 已完成同分支（${input.branch}）PR 交付（${input.prUrl}），本任务的重复交付放行卡已自动收敛。`
        : `关联任务 ${input.sourceTask.id} 已完成同分支（${input.branch}）上线交付，本任务的重复交付放行卡已自动收敛。`;
      try {
        deliveryDeps.recordNotice({
          taskId: otherTaskId,
          kind: "released",
          source: input.via,
          text: `${noticeTime(Date.now())} ${detail}`,
        }, input.dataRoot);
      } catch { /* 容错 */ }
    }
  }
  return converged;
}

export function deliveryOptionsFor(cap: RepoDeliveryCapability, rs?: RepoStatus | null): readonly string[] {
  const existingPr = openPrOf(rs);
  if (existingPr) {
    if (cap.hasStageShip) return DELIVER_OPTS_STAGE_WITH_PR;
    const hasPendingPush = Boolean(rs && (rs.dirty > 0 || rs.ahead > 0 || !rs.upstream));
    return hasPendingPush ? DELIVER_OPTS_EXISTING_PR_UPDATE : DELIVER_OPTS_EXISTING_PR_SYNCED;
  }
  return cap.hasStageShip ? DELIVER_OPTS_STAGE : DELIVER_OPTS_GIT;
}

export function mapOptionToDeliveryKind(option: string): DeliveryActionKind | "skip" | null {
  if (option === "预发布并上线") return "stage-ship";
  if (option === "仅放预发布") return "stage";
  if (option === "提交并开 PR" || option === "更新已有 PR" || option === "确认已有 PR") return "pr";
  if (option === "仅推送分支") return "push";
  if (option === "暂不发布") return "skip";
  return null;
}

/** 为已完成验证的代码任务 / 协作室研发分支创建「交付放行卡」（桥接进请求坞）。 */
export async function openDeliveryCard(
  taskId: string,
  opts: { roomId?: string; reason?: string; summary?: string } = {},
): Promise<{
  ok: true;
  actionId: string;
  options: string[];
  capability: RepoDeliveryCapability;
  deduplicated?: boolean;
  reusedFromTaskId?: string;
  prUrl?: string;
} | { ok: false; msg: string }> {
  const t = deliveryDeps.task(taskId);
  if (!t) return { ok: false, msg: `找不到任务 ${taskId}` };
  if (t.workflowAttemptId) return { ok: false, msg: "研发工作流任务只能在对应流程中放行" };
  const blocked = comparisonBlock(t, deliveryDeps.dataRoot);
  if (blocked) return { ok: false, msg: blocked };
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务不是 Git 仓库，无需代码交付放行卡" };
  let rs: RepoStatus | null = null;
  try { rs = await deliveryDeps.repoStatus(taskId); } catch { /* 容错 */ }
  if (t.comparisonId && rs?.branch !== t.branch) return { ok: false, msg: "双方案分支已变化，请先核对" };
  const branch = rs?.branch && rs.branch !== "(detached)" ? rs.branch : (t.branch || "");
  if (!branch) return { ok: false, msg: "当前工作区没有可发布的分支" };

  const existingOpenPr = openPrOf(rs);
  const repoKey = canonicalRepoKey(t.projectDir);
  const allTasks = deliveryDeps.tasks?.() ?? [];
  const related = relatedCollaborationTasks(t, allTasks);
  if (related.length > 0) {
    const openActions = (deliveryDeps.listActions?.() ?? []).filter(
      (a) => a.source === "delivery" && a.id.startsWith("deliver:") && isOpenActionState(a.state),
    );
    const allJobs = listDeliveryJobs({ dataRoot: deliveryDeps.dataRoot });
    const hasPendingLocalChanges = Boolean(rs && (rs.dirty > 0 || rs.ahead > 0 || !rs.upstream));
    let relatedHasDeliveryActivity = false;

    for (const other of related) {
      const otherOpenAct = openActions.find((a) => taskIdFromDeliveryAction(a) === other.id);
      const otherSucceededPr = allJobs.find((j) => j.taskId === other.id && j.action === "pr" && j.status === "succeeded");
      const otherSucceededShip = allJobs.find((j) => j.taskId === other.id && j.action === "stage-ship" && j.status === "succeeded");
      if (otherOpenAct || otherSucceededPr || otherSucceededShip) relatedHasDeliveryActivity = true;

      if (canonicalRepoKey(other.projectDir) !== repoKey) continue;

      // 1) 同协作树同仓同分支已有挂起的交付放行卡 → 复用既有卡，杜绝父子重复挂两张卡
      if (otherOpenAct) {
        const otherInfo = await resolveTaskBranchAndPr(other);
        const sameBranch = Boolean(otherInfo.branch && otherInfo.branch === branch);
        const samePr = Boolean(existingOpenPr && otherInfo.prUrl && otherInfo.prUrl === existingOpenPr.url);
        if (sameBranch || samePr) {
          return {
            ok: true,
            actionId: otherOpenAct.id,
            options: [...(otherOpenAct.options ?? [])],
            capability: cap,
            deduplicated: true,
            reusedFromTaskId: other.id,
            ...(existingOpenPr ? { prUrl: existingOpenPr.url } : otherInfo.prUrl ? { prUrl: otherInfo.prUrl } : {}),
          };
        }
      }

      // 2) 非预发布仓：关联子/父任务已完成同仓同分支 PR 交付，且本任务没有新增未提交/未推送改动 → 不再重复挂 PR 卡
      if (!cap.hasStageShip && otherSucceededPr && !hasPendingLocalChanges) {
        const sameBranch = otherSucceededPr.branch === branch;
        const samePr = Boolean(existingOpenPr && otherSucceededPr.url && otherSucceededPr.url === existingOpenPr.url);
        if (sameBranch || samePr) {
          return {
            ok: true,
            actionId: deliveryActionId(taskId),
            options: [],
            capability: cap,
            deduplicated: true,
            reusedFromTaskId: other.id,
            ...(otherSucceededPr.url ? { prUrl: otherSucceededPr.url } : existingOpenPr ? { prUrl: existingOpenPr.url } : {}),
          };
        }
      }
    }

    // 3) 父任务自身分支完全无改动、无未提交/无本地提交/无 PR，但子任务已有交付卡或已交付 → 拒绝在父任务挂空卡
    const isParentWithChildren = allTasks.some((other) => other.delegation?.parentTaskId === t.id || (t.id === collaborationRootOf(t) && other.delegation?.rootTaskId === t.id && other.id !== t.id));
    const parentHasNoChanges = Boolean(
      rs?.gitOk
      && rs.dirty === 0
      && rs.ahead === 0
      && (rs.localAhead ?? 0) === 0
      && !rs.diffStat
      && !existingOpenPr,
    );
    if (isParentWithChildren && parentHasNoChanges && relatedHasDeliveryActivity) {
      return { ok: false, msg: "当前父任务分支无独立代码改动，请直接在对应子任务的交付放行卡操作" };
    }
  }

  const titleBase = (t.title || t.task || t.project).replace(/\s+/g, " ").trim().slice(0, 48);
  const diffHint = rs?.diffStat ? `（${rs.diffStat.split("\n").pop()?.trim()}）` : "";
  const dirtyHint = rs && rs.dirty > 0 ? `；另有 ${rs.dirty} 个未提交改动` : "";
  const prNotice = existingOpenPr
    ? `分支 ${branch} 已有打开的 PR #${existingOpenPr.number}（${existingOpenPr.url}）${dirtyHint}。`
    : "";
  const baseReason = opts.reason
    ? (existingOpenPr && !opts.reason.includes(existingOpenPr.url) && !opts.reason.includes(`#${existingOpenPr.number}`)
      ? `${opts.reason}\n已有 PR：#${existingOpenPr.number}（${existingOpenPr.url}）`
      : opts.reason)
    : (prNotice || `分支 ${branch} 已就绪${diffHint}${dirtyHint}，可直接一键执行交付，无需进入会话。`);
  const reason = [
    baseReason,
    opts.summary ? `摘要：${opts.summary.slice(0, 260)}` : "",
  ].filter(Boolean).join("\n");
  const actionId = deliveryActionId(taskId);
  const options = [...deliveryOptionsFor(cap, rs)];
  // 同一任务多轮迭代或失败重来时 actionId 相同；必须 revive: true 复活已 resolved/dismissed 的旧卡并推动请求坞重出 pending 拍板
  deliveryDeps.openAction({
    id: actionId,
    kind: "decide",
    source: "delivery",
    title: `可交付放行：${titleBase}`,
    reason,
    ref: { task_id: taskId, ...(opts.roomId ? { note: `room:${opts.roomId}` } : {}) },
    options,
  }, { revive: true });
  if (opts.roomId && getRoom(opts.roomId, deliveryDeps.dataRoot)) {
    const taskEnded = t.status !== "running";
    updateRoom(opts.roomId, (r) => {
      r.lastDeliveryActionId = actionId;
      r.stage = "deliver";
      r.status = "ready_to_deliver";
      if (opts.summary && !r.summary) r.summary = opts.summary.slice(0, 180);
      if (taskEnded) {
        const p = r.participants.find((x) => x.taskId === taskId);
        if (p && p.status === "running") p.status = "done";
        if (r.activeTaskId === taskId) r.activeSeat = null;
      }
    }, deliveryDeps.dataRoot);
    appendTimeline(opts.roomId, {
      type: "delivery_card",
      actor: { kind: "system", name: "交付门禁" },
      text: `已挂出交付放行卡（分支 ${branch}），可在请求坞一键选择发布方式。`,
      meta: { taskId, branch, actionId, diffStat: rs?.diffStat },
    }, deliveryDeps.dataRoot);
  }
  if (deliveryDeps.dataRoot === DATA) {
    deliveryDeps.notifyDeliveryReady?.({
      actionId,
      taskId,
      branch,
      ...(opts.roomId ? { roomId: opts.roomId } : {}),
      title: titleBase,
      reason,
    });
  }
  return { ok: true, actionId, options, capability: cap, ...(existingOpenPr ? { prUrl: existingOpenPr.url } : {}) };
}

export function openRoomPlanCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomPlanActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "方案与验收清单待确认",
    reason: reason || "需求与验收清单（spec.md）已写完，确认后自动转研发开工。",
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_PLAN_OPTS],
  }, { revive: true });
  return id;
}

export function openRoomQaCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomQaActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "研发已交棒：选择是否进入独立验收",
    reason: reason || "研发已完成代码改动，可一键转独立 QA 验收，或直接进入交付放行。",
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_QA_OPTS],
  }, { revive: true });
  return id;
}

export function openRoomHaltCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomHaltActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "协作室已触发自动流转熔断",
    reason,
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_HALT_OPTS],
  }, { revive: true });
  return id;
}

export interface RunDeliveryInput {
  taskId: string;
  action: DeliveryActionKind;
  via: NoticeSource;
  roomId?: string;
  commitMessage?: string;
  decisionId?: string;
  actionId?: string;
  choiceLabel?: string;
  title?: string;
  /** 仅当房间显式开启 autoShipAfterQa 且 QA 客观全绿时设为 true，其余一切入口必须人工确认（HUMAN_VIA）。 */
  allowAutoShipAfterQa?: boolean;
}

export type RunDeliveryResult =
  | { ok: true; msg: string; job: DeliveryJob; url?: string }
  | { ok: false; msg: string; status?: number };

export async function runDeliveryAction(input: RunDeliveryInput): Promise<RunDeliveryResult> {
  if (!input.allowAutoShipAfterQa && !HUMAN_VIA.has(input.via)) {
    return { ok: false, msg: "代码交付/发布只能由人在网页、飞书或手机上确认触发", status: 403 };
  }
  const t = deliveryDeps.task(input.taskId);
  if (!t) return { ok: false, msg: `任务 ${input.taskId} 不存在`, status: 404 };
  if (t.workflowAttemptId) return { ok: false, msg: "研发工作流任务只能在对应流程中放行" };
  const blocked = comparisonBlock(t, deliveryDeps.dataRoot);
  if (blocked) return { ok: false, msg: blocked, status: 409 };
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务目录不是 Git 仓库", status: 400 };

  let rs: RepoStatus;
  try { rs = await deliveryDeps.repoStatus(input.taskId); }
  catch (e) { return { ok: false, msg: `读取仓库状态失败：${e instanceof Error ? e.message : e}`, status: 400 }; }
  if (!rs.gitOk) return { ok: false, msg: "当前工作区 Git 状态不可读", status: 400 };
  if (t.comparisonId && rs?.branch !== t.branch) return { ok: false, msg: "双方案分支已变化，请先核对", status: 409 };
  const branch = rs.branch && rs.branch !== "(detached)" ? rs.branch : (t.branch || "");
  if (!branch || branch === "main" || branch === "master") {
    return { ok: false, msg: `拒绝直接对受保护分支 ${branch || "(detached)"} 执行交付动作`, status: 409 };
  }

  const room = input.roomId
    ? getRoom(input.roomId, deliveryDeps.dataRoot)
    : (isRoomsLabEnabled() ? findRoomByTaskId(input.taskId, deliveryDeps.dataRoot) : null);
  const roomId = room?.id;
  const now = new Date().toISOString();
  const jobId = `dlv-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
  const metaFields = {
    ...(input.decisionId ? { decisionId: input.decisionId } : {}),
    ...(input.actionId ? { actionId: input.actionId } : {}),
    ...(input.choiceLabel ? { choiceLabel: input.choiceLabel } : {}),
    ...(input.title ? { title: input.title } : {}),
  };
  let commitSha = extractShaFromRecentLog(rs.recentLog);

  if (input.action === "push" || input.action === "pr") {
    try {
      let committed = false;
      if (input.action === "pr" && rs.dirty > 0) {
        const msg = (input.commitMessage || "").trim() || `chore: ${(t.title || t.task || branch).replace(/\s+/g, " ").trim().slice(0, 72)}`;
        await deliveryDeps.repoAct(input.taskId, "commit", msg);
        committed = true;
        try {
          const afterCommit = await deliveryDeps.repoStatus(input.taskId);
          commitSha = extractShaFromRecentLog(afterCommit.recentLog) ?? commitSha;
        } catch { /* 容错 */ }
      }

      let res = "";
      let reusedExistingPr = false;
      let pushedNewCommits = false;
      const existingOpenPr = input.action === "pr" ? openPrOf(rs) : null;

      if (input.action === "pr" && existingOpenPr) {
        const needsPush = committed || rs.ahead > 0 || !rs.upstream;
        if (needsPush) {
          await deliveryDeps.repoAct(input.taskId, "push");
          pushedNewCommits = true;
        }
        res = existingOpenPr.url;
        reusedExistingPr = true;
        try { deliveryDeps.subscribePr?.(input.taskId, res); } catch { /* 容错 */ }
      } else {
        try {
          res = await deliveryDeps.repoAct(input.taskId, input.action);
          pushedNewCommits = true;
        } catch (actErr) {
          const actErrMsg = actErr instanceof Error ? actErr.message : String(actErr);
          const existingUrl = input.action === "pr" ? extractExistingPrUrl(actErrMsg) : null;
          if (!existingUrl) throw actErr;
          // 远端 head -> base PR 已存在：补推最新提交（若有）并复用既有 PR 闭环，避免卡死在拍板卡
          if (committed || rs.ahead > 0 || !rs.upstream) {
            await deliveryDeps.repoAct(input.taskId, "push");
            pushedNewCommits = true;
          }
          res = existingUrl;
          reusedExistingPr = true;
          try { deliveryDeps.subscribePr?.(input.taskId, res); } catch { /* 容错 */ }
        }
      }

      const isUrl = /^https:\/\//.test(res);
      const summary = input.action === "pr"
        ? (reusedExistingPr
          ? (pushedNewCommits ? `已推送最新提交并复用已有 PR：${res}` : `已复用已有 PR（分支已是最新）：${res}`)
          : `已提交并创建 PR：${res}`)
        : res;
      const job = saveDeliveryJob({
        id: jobId,
        taskId: input.taskId,
        ...(roomId ? { roomId } : {}),
        action: input.action,
        branch,
        status: "succeeded",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary,
        ...(isUrl ? { url: res } : {}),
        via: input.via,
        ...metaFields,
        ...(commitSha ? { commitSha } : {}),
        pushed: true,
        ...(input.action === "push" ? { targetBranch: branch } : {}),
      }, deliveryDeps.dataRoot);
      try { upsertSessionReceipt(buildDeliveryReceipt(job), deliveryDeps.dataRoot); } catch { /* 容错 */ }
      deliveryDeps.recordNotice({
        taskId: input.taskId,
        kind: "released",
        source: input.via,
        text: `用户在 ${noticeTime(Date.now())} 一键执行「${input.choiceLabel || (input.action === "pr" ? "提交并开 PR" : "推送分支")}」（${branch}）：${summary}`,
      }, deliveryDeps.dataRoot);
      if (input.action === "pr") {
        try {
          await convergeRelatedDeliveryCards({
            sourceTask: t,
            branch,
            ...(isUrl ? { prUrl: res } : {}),
            action: "pr",
            via: input.via,
            dataRoot: deliveryDeps.dataRoot,
          });
        } catch { /* 容错 */ }
      }
      if (roomId) {
        appendTimeline(roomId, {
          type: "delivery_card",
          actor: { kind: "human", name: "你" },
          text: input.action === "pr"
            ? (reusedExistingPr ? `已确认并复用 PR：${res}` : `已一键提交并开启 PR：${res}`)
            : `已一键推送分支 ${branch}`,
          meta: { taskId: input.taskId, branch, deliveryAction: input.action, ...(isUrl ? { prUrl: res } : {}), via: input.via },
        }, deliveryDeps.dataRoot);
        if (input.action === "pr") {
          updateRoom(roomId, (r) => { r.stage = "done"; r.status = "done"; r.summary = reusedExistingPr ? `已同步 PR：${res}` : `已开 PR：${res}`; }, deliveryDeps.dataRoot);
        }
      }
      if (deliveryDeps.notifyWorkChanged !== realDeliveryDeps.notifyWorkChanged || deliveryDeps.dataRoot === DATA) {
        try { deliveryDeps.notifyWorkChanged?.("delivery-settled"); } catch { /* 容错 */ }
      }
      return { ok: true, msg: job.summary, job, ...(isUrl ? { url: res } : {}) };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      const failedJob = saveDeliveryJob({
        id: jobId,
        taskId: input.taskId,
        ...(roomId ? { roomId } : {}),
        action: input.action,
        branch,
        status: "failed",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary: errMsg,
        via: input.via,
        ...metaFields,
        ...(commitSha ? { commitSha } : {}),
        failureStage: input.action === "pr" ? "提交并开 PR" : "推送分支",
        errorSummary: errMsg.slice(0, 220),
      }, deliveryDeps.dataRoot);
      try { upsertSessionReceipt(buildDeliveryReceipt(failedJob), deliveryDeps.dataRoot); } catch { /* 容错 */ }
      if (deliveryDeps.notifyWorkChanged !== realDeliveryDeps.notifyWorkChanged || deliveryDeps.dataRoot === DATA) {
        try { deliveryDeps.notifyWorkChanged?.("delivery-settled"); } catch { /* 容错 */ }
      }
      return { ok: false, msg: `交付执行失败：${errMsg}`, status: 409 };
    }
  }

  // stage / stage-ship（依赖仓库 scripts/stage.sh，内置 .stage.lock 自动排队）
  if (!cap.hasStageShip || !cap.stageScriptPath) {
    return { ok: false, msg: "当前仓库没有 scripts/stage.sh 预发布门禁脚本，请改用「提交并开 PR」", status: 400 };
  }
  if (rs.dirty > 0) {
    return { ok: false, msg: `worktree 仍有 ${rs.dirty} 个未提交改动，请先提交后再执行预发布`, status: 409 };
  }
  const activeJob = listDeliveryJobs({ taskId: input.taskId, dataRoot: deliveryDeps.dataRoot })
    .find((j) => j.status === "running");
  if (activeJob) {
    return { ok: false, msg: `该任务已有预发布任务正在进行中（${activeJob.id}），请等待完成`, status: 409 };
  }
  const ship = input.action === "stage-ship";
  const logPath = join(deliveryDeps.dataRoot, "logs", `${jobId}.log`);
  const { resultPath } = deliveryArtifactPaths(jobId, deliveryDeps.dataRoot);
  const useBatchTrain = (
    deliveryDeps.spawnStage === realDeliveryDeps.spawnStage
    || deliveryDeps.spawnTrainWorker !== realDeliveryDeps.spawnTrainWorker
  ) && supportsBatchTrain(cap.stageScriptPath);
  const repoRoot = useBatchTrain ? resolveRepoRoot(t.projectDir) : undefined;
  const trainLabel = useBatchTrain && repoRoot ? trainLabelForRepo(repoRoot) : undefined;
  const launchdLabel = !useBatchTrain && deliveryDeps.detachMode === "launchd" ? `${DELIVERY_LAUNCHD_PREFIX}${jobId}` : undefined;
  const label = ship ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";

  let queuePosition = 1;
  if (useBatchTrain && repoRoot) {
    const enq = enqueueReleaseItem({
      jobId,
      taskId: input.taskId,
      ...(roomId ? { roomId } : {}),
      action: input.action,
      branch,
      projectDir: t.projectDir,
      repoRoot,
      stageScriptPath: cap.stageScriptPath,
      logPath,
      resultPath,
    }, deliveryDeps.dataRoot);
    queuePosition = enq.position;
    appendJobLog(
      logPath,
      queuePosition > 1
        ? `   ⏳ 已加入发布列车队列（第 ${queuePosition} 位，分支 ${branch}，下班车将自动合流验证，无 900s 抢锁超时）`
        : `   ⏳ 已进入发布列车（第 1 位，分支 ${branch}，准备合车验证）`,
    );
    try { chmodSync(logPath, 0o600); } catch { /* 容错 */ }
  }

  const startSummary = useBatchTrain
    ? (queuePosition > 1
        ? `已加入发布列车排队（第 ${queuePosition} 位，分支 ${branch}，下班车自动合流验证）`
        : `已加入发布列车（分支 ${branch}，自动合车验证中）`)
    : `已启动 ${label}（分支 ${branch}，自动排队验证中）`;

  const job = saveDeliveryJob({
    id: jobId,
    taskId: input.taskId,
    ...(roomId ? { roomId } : {}),
    action: input.action,
    branch,
    status: "running",
    startedAt: now,
    summary: startSummary,
    logPath,
    resultPath,
    ...(launchdLabel ? { launchdLabel } : {}),
    ...(trainLabel ? { trainLabel } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    via: input.via,
    ...metaFields,
    ...(commitSha ? { commitSha } : {}),
  }, deliveryDeps.dataRoot);
  try { upsertSessionReceipt(buildDeliveryReceipt(job), deliveryDeps.dataRoot); } catch { /* 容错 */ }
  if (deliveryDeps.notifyWorkChanged !== realDeliveryDeps.notifyWorkChanged || deliveryDeps.dataRoot === DATA) {
    try { deliveryDeps.notifyWorkChanged?.("delivery-started"); } catch { /* 容错 */ }
  }

  deliveryDeps.recordNotice({
    taskId: input.taskId,
    kind: "released",
    source: input.via,
    text: `用户在 ${noticeTime(Date.now())} 启动「${label}」（分支 ${branch}）`,
  }, deliveryDeps.dataRoot);

  if (roomId) {
    const ev = appendTimeline(roomId, {
      type: "delivery_card",
      actor: { kind: input.allowAutoShipAfterQa ? "system" : "human", name: input.allowAutoShipAfterQa ? "自动门禁" : "你" },
      text: `已触发 ${label}（分支 ${branch}），预发布验证与排队进行中…`,
      meta: { taskId: input.taskId, branch, deliveryAction: input.action, via: input.via },
    }, deliveryDeps.dataRoot);
    const updated = updateRoom(roomId, (r) => { r.stage = "deliver"; r.status = "running"; delete r.lastError; }, deliveryDeps.dataRoot);
    emitDeliveryRoomEvent({
      type: "delivery_card",
      roomId,
      event: ev,
      ...(updated ? { stage: updated.stage, status: updated.status } : {}),
    });
  }

  if (useBatchTrain && repoRoot && trainLabel) {
    const started = deliveryDeps.spawnTrainWorker({
      repoRoot,
      trainLabel,
      dataRoot: deliveryDeps.dataRoot,
    });
    if (!started.ok) {
      const errMsg = "error" in started ? started.error : "unknown error";
      updateReleaseItems([jobId], { status: "failed", error: errMsg }, deliveryDeps.dataRoot);
      settleDeliveryJob(
        jobId,
        { exitCode: 1, summaryOverride: `启动发布列车 worker 失败（${errMsg}，日志：${logPath}）` },
        deliveryDeps.dataRoot,
      );
    }
  } else {
    deliveryDeps.spawnStage({
      jobId,
      projectDir: t.projectDir,
      stageScriptPath: cap.stageScriptPath,
      branch,
      ship,
      logPath,
      resultPath,
      ...(launchdLabel ? { launchdLabel } : {}),
      dataRoot: deliveryDeps.dataRoot,
      onExit: (code, summaryOverride) => {
        settleDeliveryJob(jobId, { exitCode: code, ...(summaryOverride ? { summaryOverride } : {}) }, deliveryDeps.dataRoot);
      },
    });
  }

  const latest = listDeliveryJobs({ dataRoot: deliveryDeps.dataRoot }).find((x) => x.id === jobId) ?? job;
  if (latest.status === "failed") {
    return { ok: false, msg: latest.summary, status: 500 };
  }
  return { ok: true, msg: latest.summary, job: latest };
}

function settleDeliveryJob(
  jobId: string,
  outcome: { exitCode: number; endedAt?: string; summaryOverride?: string },
  dataRoot = deliveryDeps.dataRoot,
): boolean {
  const all = listDeliveryJobs({ dataRoot });
  const job = all.find((x) => x.id === jobId);
  if (!job || job.status !== "running") return false;

  const ok = outcome.exitCode === 0;
  const ship = job.action === "stage-ship";
  const label = ship ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";
  const endedAt = outcome.endedAt || new Date().toISOString();
  const failureHint = !ok && !outcome.summaryOverride ? extractDeliveryFailureHint(job.logPath) : "";
  const summary = outcome.summaryOverride ?? (ok
    ? `${label} 已完成（分支 ${job.branch}）`
    : failureHint
      ? `${label} 失败：${failureHint}（退出码 ${outcome.exitCode}，日志：${job.logPath}）`
      : `${label} 失败（退出码 ${outcome.exitCode}，日志：${job.logPath}）`);

  const details = inspectDeliveryLog(job.logPath, {
    action: job.action,
    status: ok ? "succeeded" : "failed",
    branch: job.branch,
    url: job.url,
    summary,
  });
  const settledBase = { ...job };
  delete settledBase.conflictResolve;
  const settledJob = saveDeliveryJob({
    ...settledBase,
    status: ok ? "succeeded" : "failed",
    endedAt,
    summary,
    ...(details.targetBranch ? { targetBranch: details.targetBranch } : {}),
    ...(details.commitSha ? { commitSha: details.commitSha } : {}),
    ...(details.pushed !== undefined ? { pushed: details.pushed } : {}),
    ...(details.deployed !== undefined ? { deployed: details.deployed } : {}),
    ...(details.previewUrl ? { previewUrl: details.previewUrl } : {}),
    ...(details.failureStage ? { failureStage: details.failureStage } : {}),
    ...(details.errorSummary ? { errorSummary: details.errorSummary } : (!ok && outcome.summaryOverride ? { errorSummary: outcome.summaryOverride.slice(0, 220) } : {})),
  }, dataRoot);
  try { upsertSessionReceipt(buildDeliveryReceipt(settledJob), dataRoot); } catch { /* 容错 */ }
  deliveryDeps.log(`delivery [${job.id}] ${summary}`);
  cleanupDeliveryArtifacts(job, dataRoot);

  // 无论是否协作室，异步交付结果回写任务 Notice（下一轮对话可见），失败时再发一条 best-effort 提醒防止静默消失
  try {
    deliveryDeps.recordNotice({
      taskId: job.taskId,
      kind: ok ? "released" : "note",
      source: job.via,
      text: `${noticeTime(Date.parse(endedAt) || Date.now())} ${summary}`,
    }, dataRoot);
  } catch { /* 容错 */ }
  if (!ok && (deliveryDeps.notifyFailure !== realDeliveryDeps.notifyFailure || dataRoot === DATA)) {
    try {
      deliveryDeps.notifyFailure?.({
        jobId: job.id,
        taskId: job.taskId,
        branch: job.branch,
        ...(job.roomId ? { roomId: job.roomId } : {}),
        summary,
        ...(job.logPath ? { logPath: job.logPath } : {}),
      });
    } catch { /* 容错 */ }
  }
  if (ok && ship) {
    const srcTask = deliveryDeps.task(job.taskId);
    if (srcTask) {
      void convergeRelatedDeliveryCards({
        sourceTask: srcTask,
        branch: job.branch,
        action: "stage-ship",
        via: job.via,
        dataRoot,
      }).catch(() => {});
    }
  }
  if (deliveryDeps.notifyWorkChanged !== realDeliveryDeps.notifyWorkChanged || dataRoot === DATA) {
    try { deliveryDeps.notifyWorkChanged?.("delivery-settled"); } catch { /* 容错 */ }
  }

  const currentRoom = job.roomId ? getRoom(job.roomId, dataRoot) : null;
  if (job.roomId && currentRoom) {
    const ev = appendTimeline(job.roomId, {
      type: "verify_receipt",
      actor: { kind: "system", name: "预发布门禁" },
      text: summary,
      meta: { taskId: job.taskId, branch: job.branch, deliveryAction: job.action, verdict: ok ? "pass" : "fail" },
    }, dataRoot);
    const hasNewerRoomJob = all.some(
      (other) => other.roomId === job.roomId && other.id !== job.id && other.startedAt > job.startedAt,
    );
    let updatedRoom: Room | null = null;
    if (!hasNewerRoomJob && currentRoom.stage === "deliver" && currentRoom.status !== "done") {
      updatedRoom = updateRoom(job.roomId, (r) => {
        if (r.stage !== "deliver" || r.status === "done") return;
        if (ok && ship) {
          r.stage = "done";
          r.status = "done";
          r.summary = summary;
          delete r.lastError;
        } else if (ok) {
          r.stage = "deliver";
          r.status = "ready_to_deliver";
          r.summary = summary;
          delete r.lastError;
        } else {
          r.status = "waiting_human";
          r.lastError = summary;
        }
      }, dataRoot);
    }
    emitDeliveryRoomEvent({
      type: "timeline",
      roomId: job.roomId,
      event: ev,
      ...(updatedRoom ? { stage: updatedRoom.stage, status: updatedRoom.status, summary: updatedRoom.summary } : {}),
    });
  }
  return true;
}

function notifyDeliveryProgress(dataRoot: string, reason = "delivery-progress"): void {
  if (deliveryDeps.notifyWorkChanged !== realDeliveryDeps.notifyWorkChanged || dataRoot === DATA) {
    try { deliveryDeps.notifyWorkChanged?.(reason); } catch { /* 容错 */ }
  }
}

function requeueJobAfterConflictResolve(
  job: DeliveryJob,
  opts: { headSha?: string; reasonLine: string; summary: string },
  dataRoot: string,
): boolean {
  const t = deliveryDeps.task(job.taskId);
  const cap = t ? deliveryDeps.capability(t.projectDir) : null;
  if (!t || !cap?.stageScriptPath || !job.repoRoot || !job.trainLabel || !job.resultPath || !job.logPath) {
    return settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `冲突解决后无法重新入队：缺少任务或仓库信息` }, dataRoot);
  }
  if (job.action !== "stage" && job.action !== "stage-ship") {
    return settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `非预发布任务不支持自动重入发布列车` }, dataRoot);
  }
  if (isSafeDeliveryArtifactPath(job.resultPath, dataRoot)) {
    try { rmSync(job.resultPath, { force: true }); } catch { /* 容错 */ }
  }
  appendJobLog(job.logPath, opts.reasonLine);
  enqueueReleaseItem({
    jobId: job.id,
    taskId: job.taskId,
    ...(job.roomId ? { roomId: job.roomId } : {}),
    action: job.action,
    branch: job.branch,
    projectDir: t.projectDir,
    repoRoot: job.repoRoot,
    stageScriptPath: cap.stageScriptPath,
    logPath: job.logPath,
    resultPath: job.resultPath,
  }, dataRoot, { requeue: true });

  const nextJob: DeliveryJob = {
    ...job,
    summary: opts.summary,
    ...(opts.headSha ? { commitSha: opts.headSha.slice(0, 8) } : {}),
  };
  delete nextJob.conflictResolve;
  saveDeliveryJob(nextJob, dataRoot);
  try { upsertSessionReceipt(buildDeliveryReceipt(nextJob), dataRoot); } catch { /* 容错 */ }
  notifyDeliveryProgress(dataRoot, "delivery-conflict-requeued");

  const started = deliveryDeps.spawnTrainWorker({
    repoRoot: job.repoRoot,
    trainLabel: job.trainLabel,
    dataRoot,
  });
  if (!started.ok) {
    const errMsg = "error" in started ? started.error : "unknown error";
    updateReleaseItems([job.id], { status: "failed", error: errMsg }, dataRoot);
    return settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `冲突解决后重启发布列车失败（${errMsg}，日志：${job.logPath}）` }, dataRoot);
  }
  return false;
}

function dispatchConflictResolveTurn(job: DeliveryJob, cr: DeliveryConflictResolveState, dataRoot: string): void {
  if (!deliveryDeps.sendConflictResolveTurn || inMemoryConflictDispatching.has(job.id)) return;
  const mutationId = conflictMutationId(job.id, cr.attempt);
  const prompt = buildConflictResolvePrompt({
    branch: job.branch,
    masterSha: cr.masterSha,
    files: cr.files,
    attempt: cr.attempt,
    maxAttempts: cr.maxAttempts,
  });
  inMemoryConflictDispatching.add(job.id);
  void deliveryDeps.sendConflictResolveTurn({
    taskId: job.taskId,
    prompt,
    mutationId,
    dataRoot,
  }).then((sent) => {
    inMemoryConflictDispatching.delete(job.id);
    const cur = listDeliveryJobs({ dataRoot }).find((x) => x.id === job.id);
    if (!cur || cur.status !== "running" || !cur.conflictResolve || cur.conflictResolve.attempt !== cr.attempt) return;
    if (sent.ok) {
      if (sent.commandId && cur.conflictResolve.commandId !== sent.commandId) {
        const updated = saveDeliveryJob({
          ...cur,
          conflictResolve: { ...cur.conflictResolve, commandId: sent.commandId },
        }, dataRoot);
        try { upsertSessionReceipt(buildDeliveryReceipt(updated), dataRoot); } catch { /* 容错 */ }
      }
      return;
    }
    const errMsg = "error" in sent ? sent.error : "unknown error";
    if (cur.logPath) appendJobLog(cur.logPath, `   ❌ 自动唤醒原任务解决冲突失败：${errMsg}`);
    settleDeliveryJob(job.id, {
      exitCode: 1,
      summaryOverride: `自动交回原任务解决冲突失败（第 ${cr.attempt}/${cr.maxAttempts} 次：${errMsg}，日志：${cur.logPath}）`,
    }, dataRoot);
  }).catch((e) => {
    inMemoryConflictDispatching.delete(job.id);
    const errMsg = e instanceof Error ? e.message : String(e);
    const cur = listDeliveryJobs({ dataRoot }).find((x) => x.id === job.id);
    if (!cur || cur.status !== "running" || !cur.conflictResolve || cur.conflictResolve.attempt !== cr.attempt) return;
    if (cur.logPath) appendJobLog(cur.logPath, `   ❌ 自动唤醒原任务解决冲突异常：${errMsg}`);
    settleDeliveryJob(job.id, {
      exitCode: 1,
      summaryOverride: `自动交回原任务解决冲突异常（第 ${cr.attempt}/${cr.maxAttempts} 次：${errMsg}，日志：${cur.logPath}）`,
    }, dataRoot);
  });
}

function tryStartAutoConflictResolve(
  job: DeliveryJob,
  conflict: DeliveryConflictInfo,
  dataRoot: string,
  nowMs: number,
): boolean {
  if (job.action !== "stage-ship" && job.action !== "stage") return false;
  if (!job.trainLabel || !job.repoRoot || !job.logPath || !job.resultPath) return false;
  if (!HUMAN_VIA.has(job.via)) return false;
  const used = job.conflictResolveAttempts ?? 0;
  if (used >= MAX_CONFLICT_RESOLVE_ATTEMPTS) return false;
  if (!deliveryDeps.sendConflictResolveTurn || !deliveryDeps.inspectWorktreeMerge || !deliveryDeps.inspectConflictTurn) return false;
  if (deliveryDeps.canAutoResolveConflict && !deliveryDeps.canAutoResolveConflict(job.taskId, dataRoot)) return false;

  const t = deliveryDeps.task(job.taskId);
  if (!t || !t.projectDir) return false;
  const wt = deliveryDeps.inspectWorktreeMerge(t.projectDir, job.branch, conflict.masterSha);
  if (!wt.ok || !wt.branchMatches || wt.dirty > 0 || wt.merging) {
    const why = !wt.ok ? (wt.error || "工作区不可读")
      : !wt.branchMatches ? `工作区当前不在分支 ${job.branch}`
        : wt.merging ? "工作区正处于未完成的 merge/rebase 中"
          : `工作区存在 ${wt.dirty} 个未提交改动`;
    appendJobLog(job.logPath, `   ⚠️ 跳过自动冲突解决（${why}），需人工处理后重试`);
    return false;
  }

  // 消耗本次冲突结果文件，避免下一轮巡检重复读取并触发误判
  if (isSafeDeliveryArtifactPath(job.resultPath, dataRoot)) {
    try { rmSync(job.resultPath, { force: true }); } catch { /* 容错 */ }
  }

  const attempt = used + 1;
  const fileList = conflict.files.slice(0, 5).join(", ") + (conflict.files.length > 5 ? ` 等 ${conflict.files.length} 个` : "");

  // 快路径：若分支 worktree 在排队期间已经合入该 masterSha，直接重入发布列车无需再唤醒 Agent
  if (wt.includesMaster) {
    const bumped: DeliveryJob = { ...job, conflictResolveAttempts: attempt };
    requeueJobAfterConflictResolve(bumped, {
      headSha: wt.headSha,
      reasonLine: `\n== 0.5/6 冲突自动解决（第 ${attempt}/${MAX_CONFLICT_RESOLVE_ATTEMPTS} 次）\n   ✅ 检测到分支已包含最新 master（${conflict.masterSha.slice(0, 8)}），直接重新加入发布列车验证…`,
      summary: `分支已含最新 master（${(wt.headSha || "").slice(0, 8)}），重新加入发布列车验证`,
    }, dataRoot);
    return true;
  }

  const cr: DeliveryConflictResolveState = {
    attempt,
    maxAttempts: MAX_CONFLICT_RESOLVE_ATTEMPTS,
    masterSha: conflict.masterSha,
    files: conflict.files,
    ...(wt.headSha ? { prevHeadSha: wt.headSha } : {}),
    startedAt: new Date(nowMs).toISOString(),
  };
  const updated = saveDeliveryJob({
    ...job,
    conflictResolveAttempts: attempt,
    conflictResolve: cr,
    summary: `检测到与最新 master 冲突（${fileList}），已自动交回原任务解决（第 ${attempt}/${MAX_CONFLICT_RESOLVE_ATTEMPTS} 次）`,
  }, dataRoot);
  appendJobLog(
    job.logPath,
    `\n== 0.5/6 冲突自动解决（第 ${attempt}/${MAX_CONFLICT_RESOLVE_ATTEMPTS} 次，冲突文件：${fileList}）\n   🤖 已自动唤醒原任务会话合入最新 master（${conflict.masterSha.slice(0, 8)}），解决并提交后自动重新排队预发布与上线…`,
  );
  try { upsertSessionReceipt(buildDeliveryReceipt(updated), dataRoot); } catch { /* 容错 */ }
  notifyDeliveryProgress(dataRoot, "delivery-conflict-resolving");
  dispatchConflictResolveTurn(updated, cr, dataRoot);
  return true;
}

/** 回收已落盘或异常中断的交付任务（含生产 daemon 重启后的独立 launchd 任务收口与旧版孤儿任务清理）。 */
export function reconcileDeliveryJobs(
  dataRoot = deliveryDeps.dataRoot,
  opts: { startup?: boolean; nowMs?: number } = {},
): number {
  const running = listDeliveryJobs({ dataRoot }).filter((j) => j.status === "running");
  if (!running.length) return 0;

  const nowMs = opts.nowMs ?? Date.now();
  let settled = 0;
  const recoveredTrains = new Set<string>();

  for (const job of running) {
    const label = job.action === "stage-ship" ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";
    const startedMs = Date.parse(job.startedAt);
    const ageMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : ORPHAN_GRACE_MS;

    // 自动冲突解决监测态：等待原任务 Agent 合入最新 master 并提交后自动重入发布列车
    if (job.conflictResolve) {
      const cr = job.conflictResolve;
      const crStartedMs = Date.parse(cr.startedAt);
      const crAgeMs = Number.isFinite(crStartedMs) ? Math.max(0, nowMs - crStartedMs) : 0;
      const mutationId = conflictMutationId(job.id, cr.attempt);
      const turn = deliveryDeps.inspectConflictTurn
        ? deliveryDeps.inspectConflictTurn(job.taskId, cr.commandId, mutationId, dataRoot)
        : { state: "missing" as const, error: "缺少会话状态探测能力" };

      if (turn.state === "running") {
        if (turn.commandId && turn.commandId !== cr.commandId) {
          saveDeliveryJob({ ...job, conflictResolve: { ...cr, commandId: turn.commandId } }, dataRoot);
        }
        if (crAgeMs >= CONFLICT_RESOLVE_TIMEOUT_MS) {
          if (job.logPath) appendJobLog(job.logPath, `   ❌ 自动解决冲突超过 ${Math.round(CONFLICT_RESOLVE_TIMEOUT_MS / 60_000)} 分钟未完成，中止重试`);
          if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `${label} 失败：原任务自动解决冲突超时（第 ${cr.attempt}/${cr.maxAttempts} 次，日志：${job.logPath}）` }, dataRoot)) {
            settled++;
          }
        }
        continue;
      }

      if (turn.state === "completed") {
        const t = deliveryDeps.task(job.taskId);
        const wt = t && deliveryDeps.inspectWorktreeMerge
          ? deliveryDeps.inspectWorktreeMerge(t.projectDir, job.branch, cr.masterSha)
          : null;
        if (wt?.ok && wt.branchMatches && wt.dirty === 0 && !wt.merging && wt.includesMaster) {
          const shortSha = (wt.headSha || "").slice(0, 8);
          const didSettle = requeueJobAfterConflictResolve(job, {
            headSha: wt.headSha,
            reasonLine: `   ✅ 原任务已完成冲突合流（${job.branch} @ ${shortSha}），自动重新加入发布列车继续预发布与上线…`,
            summary: `冲突已自动解决（${shortSha}），重新加入发布列车验证中`,
          }, dataRoot);
          if (didSettle) settled++;
          continue;
        }
        const why = !wt ? "找不到任务工作区"
          : !wt.ok ? (wt.error || "工作区不可读")
            : !wt.branchMatches ? `分支已切换，不再位于 ${job.branch}`
              : wt.merging ? "仍存在未完成的 merge/rebase 冲突状态"
                : wt.dirty > 0 ? `仍有 ${wt.dirty} 个未提交改动`
                  : `尚未合入最新 master（${cr.masterSha.slice(0, 8)}）`;
        if (job.logPath) appendJobLog(job.logPath, `   ❌ 原任务自动解决冲突轮次已结束，但校验未通过：${why}`);
        if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `${label} 失败：原任务已完成自动解决轮次，但${why}（日志：${job.logPath}）` }, dataRoot)) {
          settled++;
        }
        continue;
      }

      if (turn.state === "failed") {
        const why = turn.error ? `（${turn.error}）` : "";
        if (job.logPath) appendJobLog(job.logPath, `   ❌ 原任务自动解决冲突轮次异常结束${why}`);
        if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `${label} 失败：原任务自动解决冲突异常结束${why}（日志：${job.logPath}）` }, dataRoot)) {
          settled++;
        }
        continue;
      }

      // turn.state === "missing"：若仍在派发中或刚启动处于宽限期则等待；daemon 重启导致尚未发出时用幂等 mutationId 补发一次
      if (inMemoryConflictDispatching.has(job.id)) continue;
      if (!cr.commandId && (opts.startup || crAgeMs >= ORPHAN_GRACE_MS) && crAgeMs < CONFLICT_RESOLVE_TIMEOUT_MS) {
        dispatchConflictResolveTurn(job, cr, dataRoot);
        continue;
      }
      if (crAgeMs < ORPHAN_GRACE_MS && !opts.startup) continue;
      if (job.logPath) appendJobLog(job.logPath, `   ❌ 未找到原任务自动解决冲突的执行记录（${turn.error || "missing"}）`);
      if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: `${label} 失败：原任务自动解决冲突未能启动（日志：${job.logPath}）` }, dataRoot)) {
        settled++;
      }
      continue;
    }

    if (job.resultPath) {
      const res = readDeliveryResultFile(job.resultPath, dataRoot);
      if (res) {
        if (res.exitCode !== 0 && res.conflict && tryStartAutoConflictResolve(job, res.conflict, dataRoot, nowMs)) {
          continue;
        }
        if (settleDeliveryJob(job.id, res, dataRoot)) settled++;
        continue;
      }
    }

    // 合车队列模式：检查共享 train worker 存活态，意外退出时自动续跑（有界重试），绝不因单任务收口误杀同车其他任务
    if (isTrainLaunchdLabel(job.trainLabel)) {
      const trainAlive = deliveryDeps.detachMode === "launchd"
        ? deliveryDeps.inspectLaunchdJob(job.trainLabel).state === "running"
        : inMemoryRunningTrains.has(job.trainLabel);
      if (trainAlive) continue;

      if (job.resultPath) {
        const res = readDeliveryResultFile(job.resultPath, dataRoot);
        if (res) {
          if (res.exitCode !== 0 && res.conflict && tryStartAutoConflictResolve(job, res.conflict, dataRoot, nowMs)) {
            continue;
          }
          if (settleDeliveryJob(job.id, res, dataRoot)) settled++;
          continue;
        }
      }

      const probeState = deliveryDeps.detachMode === "launchd"
        ? deliveryDeps.inspectLaunchdJob(job.trainLabel).state
        : "missing";
      if ((probeState === "pending" || probeState === "missing") && !opts.startup && ageMs < ORPHAN_GRACE_MS) {
        continue;
      }

      const queueItems = listReleaseQueue({ repoRoot: job.repoRoot, dataRoot });
      const qItem = queueItems.find((x) => x.jobId === job.id);
      if (qItem && qItem.status !== "done" && qItem.status !== "failed" && job.repoRoot) {
        if (!recoveredTrains.has(job.trainLabel)) {
          recoveredTrains.add(job.trainLabel);
          const { requeued, exhausted } = resetOrphanedTrainItems(job.repoRoot, dataRoot);
          for (const ex of exhausted) {
            if (settleDeliveryJob(ex.jobId, { exitCode: 1, summaryOverride: `${label} 失败：${ex.error}（日志：${ex.logPath}）` }, dataRoot)) {
              settled++;
            }
          }
          if (requeued.length > 0) {
            const restarted = deliveryDeps.spawnTrainWorker({
              repoRoot: job.repoRoot,
              trainLabel: job.trainLabel,
              dataRoot,
            });
            if (!restarted.ok) {
              const errMsg = "error" in restarted ? restarted.error : "unknown error";
              updateReleaseItems(requeued.map((x) => x.jobId), { status: "failed", error: errMsg }, dataRoot);
              for (const rq of requeued) {
                if (settleDeliveryJob(rq.jobId, { exitCode: 1, summaryOverride: `${label} 恢复发布列车失败（${errMsg}，日志：${rq.logPath}）` }, dataRoot)) {
                  settled++;
                }
              }
            }
          }
        }
        continue;
      }

      const reason = qItem?.error
        ? `${label} 失败：${qItem.error}（日志：${job.logPath}）`
        : `${label} 发布列车已结束但未写入结果文件（日志：${job.logPath}）`;
      if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: reason }, dataRoot)) settled++;
      continue;
    }

    if (isSafeDeliveryLabel(job.launchdLabel)) {
      const probe = deliveryDeps.inspectLaunchdJob(job.launchdLabel);
      if (probe.state === "running") continue;

      // 进程刚写完结果并退出时的极短窗口复查一次
      if (job.resultPath) {
        const res = readDeliveryResultFile(job.resultPath, dataRoot);
        if (res) {
          if (settleDeliveryJob(job.id, res, dataRoot)) settled++;
          continue;
        }
      }

      if ((probe.state === "pending" || probe.state === "missing") && !opts.startup && ageMs < ORPHAN_GRACE_MS) {
        continue;
      }
      const exitCode = probe.state === "exited" && typeof probe.exitCode === "number" && probe.exitCode !== 0
        ? probe.exitCode
        : 1;
      const reason = probe.state === "exited"
        ? `${label} 进程已退出但未写入结果文件（退出码 ${probe.exitCode ?? "unknown"}，日志：${job.logPath}）`
        : probe.state === "pending"
          ? `${label} 独立任务长时间未能启动，未收到退出回执（日志：${job.logPath}）`
          : `${label} 独立任务已不存在，未收到退出回执（日志：${job.logPath}）`;
      if (settleDeliveryJob(job.id, { exitCode, summaryOverride: reason }, dataRoot)) settled++;
      continue;
    }

    if (inMemoryRunningJobs.has(job.id)) continue;
    if (!opts.startup && ageMs < ORPHAN_GRACE_MS) continue;

    const reason = `${label} 因 daemon 重启中断，未收到退出回执（日志：${job.logPath}）`;
    if (settleDeliveryJob(job.id, { exitCode: 1, summaryOverride: reason }, dataRoot)) settled++;
  }

  return settled;
}

// 统一交付动作卡与一键发布执行器：
// - 同时服务「普通单任务」与「多角色协作室（Room）」，彻底消灭「钻进 session 敲上线/提 PR」的高频摩擦；
// - 所有高风险交付动作（开 PR / 推送 / 预发布 / 预发布上线）严格受 HUMAN_VIA（web / lark / mobile）人机门保护，
//   api / vertical 来源一律 403（AGENTS.md 红线 4）；
// - 卡片通过 actions.ts openAction(kind: "decide", options, ref: { task_id }) 落盘，由 kernel/approval/signoff.ts 自动桥接进请求坞。
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { openAction } from "./actions.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { HUMAN_VIA } from "./breaker-actions.ts";
import { noticeTime, recordNotice, type NoticeSource } from "./kernel/approval/notices.ts";
import { repoAct, repoStatus, type RepoStatus } from "./repo-panel.ts";
import { isRoomsLabEnabled } from "./labs.ts";
import { detectRepoDeliveryCapability } from "./rooms/presets.ts";
import { appendTimeline, findRoomByTaskId, getRoom, updateRoom } from "./rooms/store.ts";
import type { DeliveryActionKind, DeliveryJob, RepoDeliveryCapability, Room, RoomOutboundEvent } from "./rooms/types.ts";
import { DATA, ensureDir, log, taskLink, workbenchUrl } from "./util.ts";

export const DELIVER_OPTS_STAGE = ["预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"] as const;
export const DELIVER_OPTS_GIT = ["提交并开 PR", "仅推送分支", "暂不发布"] as const;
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
const ORPHAN_GRACE_MS = 15_000;

export type DetachedJobState =
  | { state: "running" }
  | { state: "pending" }
  | { state: "exited"; exitCode?: number }
  | { state: "missing" };

type DeliveryRoomEventSink = (ev: RoomOutboundEvent) => void;
const roomEventSinks = new Set<DeliveryRoomEventSink>();
const inMemoryRunningJobs = new Set<string>();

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

function readDeliveryResultFile(resultPath: string, dataRoot: string): { exitCode: number; endedAt?: string } | null {
  if (!isSafeDeliveryArtifactPath(resultPath, dataRoot) || !existsSync(resultPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as { exitCode?: unknown; endedAt?: unknown };
    if (typeof parsed.exitCode === "number" && Number.isFinite(parsed.exitCode)) {
      return {
        exitCode: parsed.exitCode,
        ...(typeof parsed.endedAt === "string" && parsed.endedAt ? { endedAt: parsed.endedAt } : {}),
      };
    }
  } catch { /* 写盘中或损坏，等待下一次巡检或进程退出兜底 */ }
  return null;
}

function cleanupDeliveryArtifacts(job: DeliveryJob, dataRoot: string): void {
  if (isSafeDeliveryLabel(job.launchdLabel)) {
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
  openAction: typeof openAction;
  recordNotice: typeof recordNotice;
  notifyFailure?: (input: {
    jobId: string;
    taskId: string;
    branch: string;
    roomId?: string;
    summary: string;
    logPath?: string;
  }) => void;
  notifyWorkChanged?: (reason: string) => void;
  log: (msg: string) => void;
}

const realDeliveryDeps: DeliveryDeps = {
  dataRoot: DATA,
  task: (id) => loadTasks().find((t) => t.id === id),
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
  openAction,
  recordNotice,
  notifyFailure: ({ jobId, taskId, branch, roomId, summary }) => {
    void import("./notify.ts")
      .then((m) => m.notify(`❌ 发布失败 [${branch}]\n${summary}`, {
        source: "dispatch",
        level: "act",
        key: `delivery-fail:${jobId}`,
        link: roomId ? workbenchUrl(`/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}`) : taskLink(taskId),
        context: [`分支: ${branch}`, `任务: ${taskId}`],
      }))
      .catch((e) => log(`delivery notify: ${e instanceof Error ? e.message : e}`));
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
    return;
  }
  const hasCustomSpawn = Object.prototype.hasOwnProperty.call(patch, "spawnStage");
  deliveryDeps = {
    ...realDeliveryDeps,
    ...(hasCustomSpawn
      ? {
          detachMode: "inline" as const,
          inspectLaunchdJob: () => ({ state: "missing" as const }),
          cleanupLaunchdJob: () => {},
        }
      : {}),
    ...patch,
  };
}

export function deliveryOptionsFor(cap: RepoDeliveryCapability): readonly string[] {
  return cap.hasStageShip ? DELIVER_OPTS_STAGE : DELIVER_OPTS_GIT;
}

export function mapOptionToDeliveryKind(option: string): DeliveryActionKind | "skip" | null {
  if (option === "预发布并上线") return "stage-ship";
  if (option === "仅放预发布") return "stage";
  if (option === "提交并开 PR") return "pr";
  if (option === "仅推送分支") return "push";
  if (option === "暂不发布") return "skip";
  return null;
}

/** 为已完成验证的代码任务 / 协作室研发分支创建「交付放行卡」（桥接进请求坞）。 */
export async function openDeliveryCard(
  taskId: string,
  opts: { roomId?: string; reason?: string; summary?: string } = {},
): Promise<{ ok: true; actionId: string; options: string[]; capability: RepoDeliveryCapability } | { ok: false; msg: string }> {
  const t = deliveryDeps.task(taskId);
  if (!t) return { ok: false, msg: `找不到任务 ${taskId}` };
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务不是 Git 仓库，无需代码交付放行卡" };
  let rs: RepoStatus | null = null;
  try { rs = await deliveryDeps.repoStatus(taskId); } catch { /* 容错 */ }
  const branch = rs?.branch && rs.branch !== "(detached)" ? rs.branch : (t.branch || "");
  if (!branch) return { ok: false, msg: "当前工作区没有可发布的分支" };
  const titleBase = (t.title || t.task || t.project).replace(/\s+/g, " ").trim().slice(0, 48);
  const diffHint = rs?.diffStat ? `（${rs.diffStat.split("\n").pop()?.trim()}）` : "";
  const dirtyHint = rs && rs.dirty > 0 ? `；另有 ${rs.dirty} 个未提交改动` : "";
  const reason = [
    opts.reason || `分支 ${branch} 已就绪${diffHint}${dirtyHint}，可直接一键执行交付，无需进入会话。`,
    opts.summary ? `摘要：${opts.summary.slice(0, 260)}` : "",
  ].filter(Boolean).join("\n");
  const actionId = deliveryActionId(taskId);
  const options = [...deliveryOptionsFor(cap)];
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
  return { ok: true, actionId, options, capability: cap };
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
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务目录不是 Git 仓库", status: 400 };

  let rs: RepoStatus;
  try { rs = await deliveryDeps.repoStatus(input.taskId); }
  catch (e) { return { ok: false, msg: `读取仓库状态失败：${e instanceof Error ? e.message : e}`, status: 400 }; }
  if (!rs.gitOk) return { ok: false, msg: "当前工作区 Git 状态不可读", status: 400 };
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

  if (input.action === "push" || input.action === "pr") {
    try {
      if (input.action === "pr" && rs.dirty > 0) {
        const msg = (input.commitMessage || "").trim() || `chore: ${(t.title || t.task || branch).replace(/\s+/g, " ").trim().slice(0, 72)}`;
        await deliveryDeps.repoAct(input.taskId, "commit", msg);
      }
      const res = await deliveryDeps.repoAct(input.taskId, input.action);
      const isUrl = /^https:\/\//.test(res);
      const job = saveDeliveryJob({
        id: jobId,
        taskId: input.taskId,
        ...(roomId ? { roomId } : {}),
        action: input.action,
        branch,
        status: "succeeded",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary: input.action === "pr" ? `已提交并创建 PR：${res}` : res,
        ...(isUrl ? { url: res } : {}),
        via: input.via,
      }, deliveryDeps.dataRoot);
      deliveryDeps.recordNotice({
        taskId: input.taskId,
        kind: "released",
        source: input.via,
        text: `用户在 ${noticeTime(Date.now())} 一键执行「${input.action === "pr" ? "提交并开 PR" : "推送分支"}」（${branch}）：${res}`,
      }, deliveryDeps.dataRoot);
      if (roomId) {
        appendTimeline(roomId, {
          type: "delivery_card",
          actor: { kind: "human", name: "你" },
          text: input.action === "pr" ? `已一键提交并开启 PR：${res}` : `已一键推送分支 ${branch}`,
          meta: { taskId: input.taskId, branch, deliveryAction: input.action, ...(isUrl ? { prUrl: res } : {}), via: input.via },
        }, deliveryDeps.dataRoot);
        if (input.action === "pr") {
          updateRoom(roomId, (r) => { r.stage = "done"; r.status = "done"; r.summary = `已开 PR：${res}`; }, deliveryDeps.dataRoot);
        }
      }
      return { ok: true, msg: job.summary, job, ...(isUrl ? { url: res } : {}) };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      saveDeliveryJob({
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
      }, deliveryDeps.dataRoot);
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
  const launchdLabel = deliveryDeps.detachMode === "launchd" ? `${DELIVERY_LAUNCHD_PREFIX}${jobId}` : undefined;
  const label = ship ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";
  const job = saveDeliveryJob({
    id: jobId,
    taskId: input.taskId,
    ...(roomId ? { roomId } : {}),
    action: input.action,
    branch,
    status: "running",
    startedAt: now,
    summary: `已启动 ${label}（分支 ${branch}，自动排队验证中）`,
    logPath,
    resultPath,
    ...(launchdLabel ? { launchdLabel } : {}),
    via: input.via,
  }, deliveryDeps.dataRoot);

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

  saveDeliveryJob({ ...job, status: ok ? "succeeded" : "failed", endedAt, summary }, dataRoot);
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

/** 回收已落盘或异常中断的交付任务（含生产 daemon 重启后的独立 launchd 任务收口与旧版孤儿任务清理）。 */
export function reconcileDeliveryJobs(
  dataRoot = deliveryDeps.dataRoot,
  opts: { startup?: boolean; nowMs?: number } = {},
): number {
  const running = listDeliveryJobs({ dataRoot }).filter((j) => j.status === "running");
  if (!running.length) return 0;

  const nowMs = opts.nowMs ?? Date.now();
  let settled = 0;

  for (const job of running) {
    const label = job.action === "stage-ship" ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";
    const startedMs = Date.parse(job.startedAt);
    const ageMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : ORPHAN_GRACE_MS;

    if (job.resultPath) {
      const res = readDeliveryResultFile(job.resultPath, dataRoot);
      if (res) {
        if (settleDeliveryJob(job.id, res, dataRoot)) settled++;
        continue;
      }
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

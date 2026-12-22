// 多项目 Git 清理提醒（确定性扫描、零 LLM 消耗）：
// 扫描活跃角色绑定仓库 + 指定工作根目录（默认 ~/workspace/{work,private}，排除 ref/scratch/staging）+ Ownward worktree，
// 识别 P1（未提交改动、未推送提交、未完结 merge/rebase、残留 dirty/unmerged/orphan worktree）与
// P2（已合并或上游 [gone] 的本地分支、陈旧未合并分支、陈旧 stash）。
// 支持状态指纹去重冷却、定期触发（默认每周五 17:00，支持 weekly / weekdays / daily；quietExempt 避免自定义夜间时段被静默误吞）、
// 联动 publishShare 生成完整交互 HTML 清单，并通过飞书卡片 + macOS 横幅 + 主对话投递。
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "fs";
import { basename, join, resolve } from "path";
import { Cron } from "croner";
import { registerAgentTool } from "./agent-tool-registry.ts";
import { BRAND_FAVICON_LINK_TAG } from "./brand-icon.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { notify } from "./notify.ts";
import { isWithin } from "./path-within.ts";
import { listRoles, type Role } from "./roles.ts";
import { normalizeShareVisibility, publishShare, shareVisibilityLabel, type ShareVisibility } from "./share.ts";
import { cfg, DATA, ensureDir, expandHome, fmt, localCfg, log, run, TZ, workbenchUrl } from "./util.ts";
import { listWorktrees, worktreeRoot, type WorktreeEntry } from "./worktrees.ts";

export type GitHygieneFrequency = "weekly" | "weekdays" | "daily";
export type GitHygieneWeekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

export const GIT_HYGIENE_DEFAULT_FREQUENCY: GitHygieneFrequency = "weekly";
export const GIT_HYGIENE_DEFAULT_WEEKDAY: GitHygieneWeekday = "fri";
export const GIT_HYGIENE_DEFAULT_SCHEDULE = "17:00";
export const GIT_HYGIENE_CATCHUP_MINUTES = 90;

export interface GitHygieneConfig {
  enabled: boolean;
  frequency: GitHygieneFrequency;
  weekday: GitHygieneWeekday;
  schedule: string;
  /** @deprecated 兼容旧配置：未显式指定 frequency 时，weekdaysOnly=true 视为 frequency="weekdays" */
  weekdaysOnly?: boolean;
  includeRoots: string[];
  excludePatterns: string[];
  ignoreRepos: string[];
  activeGraceMinutes: number;
  staleBranchDays: number;
  staleStashDays: number;
  cooldownDays: number;
  postToAssistant: boolean;
}

export interface UnpushedBranch {
  branch: string;
  count: number;
  headSha: string;
}

export interface StaleBranch {
  branch: string;
  daysAgo: number;
}

export interface RepoHygieneFinding {
  repoDir: string;
  name: string;
  branch: string;
  severity: "p1" | "p2";
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  unpushedBranches: UnpushedBranch[];
  inProgressOp?: string;
  detachedHead?: boolean;
  mergedBranches: string[];
  staleBranches: StaleBranch[];
  staleStashes: number;
  idleMinutes: number;
  fingerprint: string;
}

export interface WorktreeHygieneFinding {
  name: string;
  path: string;
  projectDir: string;
  projectName: string;
  branch: string;
  state: "dirty" | "unmerged" | "orphan";
  dirty: number;
  unmergedCommits: number;
  reason: string;
  idleMinutes: number;
  fingerprint: string;
}

export interface GitHygieneReport {
  scannedAt: string;
  scannedRepoCount: number;
  scannedWorktreeCount: number;
  skippedActiveCount: number;
  repos: RepoHygieneFinding[];
  worktrees: WorktreeHygieneFinding[];
  p1Count: number;
  p2Count: number;
}

interface SeenRecord {
  fingerprint: string;
  notifiedAt: string;
}

interface HygieneStateFile {
  lastScheduledDate?: string;
  seen: Record<string, SeenRecord>;
}

export interface GitHygieneDeps {
  config?: Partial<GitHygieneConfig>;
  dataRoot?: string;
  shareRoot?: string;
  timeZone?: string;
  now?: () => number;
  roles?: () => Role[];
  tasks?: () => WorkTask[];
  worktrees?: () => Promise<{ root: string; entries: WorktreeEntry[]; totalKb: number }>;
  notifyFn?: typeof notify;
  postAssistant?: (text: string, dataRoot: string) => Promise<string | void> | string | void;
  publishHtml?: (title: string, html: string) => { url: string; localPath: string; visibility?: ShareVisibility } | null;
}

export interface GitHygieneRunResult {
  report: GitHygieneReport;
  notified: boolean;
  reason: string;
  shareUrl?: string;
  shareVisibility?: ShareVisibility;
  freshP1Count: number;
  freshP2Count: number;
}

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
const PROTECTED_BRANCHES = new Set(["main", "master", "dev", "develop", "release", "production"]);
const SKIP_SCAN_DIRS = new Set(["node_modules", "dist", "build", "target", ".git", ".worktrees", ".next", "vendor", "__pycache__"]);

const WEEKDAY_TO_NUM: Record<GitHygieneWeekday, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};
const NUM_TO_WEEKDAY: Record<number, GitHygieneWeekday> = {
  0: "sun", 1: "mon", 2: "tue", 3: "wed", 4: "thu", 5: "fri", 6: "sat", 7: "sun",
};
const WEEKDAY_ALIASES: Record<string, GitHygieneWeekday> = {
  sun: "sun", sunday: "sun", "0": "sun", "7": "sun", 周日: "sun", 星期日: "sun", 星期天: "sun",
  mon: "mon", monday: "mon", "1": "mon", 周一: "mon", 星期一: "mon",
  tue: "tue", tuesday: "tue", "2": "tue", 周二: "tue", 星期二: "tue",
  wed: "wed", wednesday: "wed", "3": "wed", 周三: "wed", 星期三: "wed",
  thu: "thu", thursday: "thu", "4": "thu", 周四: "thu", 星期四: "thu",
  fri: "fri", friday: "fri", "5": "fri", 周五: "fri", 星期五: "fri",
  sat: "sat", saturday: "sat", "6": "sat", 周六: "sat", 星期六: "sat",
};
const WEEKDAY_ZH: Record<GitHygieneWeekday, string> = {
  sun: "周日", mon: "周一", tue: "周二", wed: "周三", thu: "周四", fri: "周五", sat: "周六",
};

export function normalizeGitHygieneFrequency(
  raw: unknown,
  fallback: GitHygieneFrequency = GIT_HYGIENE_DEFAULT_FREQUENCY,
): GitHygieneFrequency {
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "weekly" || v === "weekdays" || v === "daily") return v;
  }
  return fallback;
}

export function normalizeGitHygieneWeekday(
  raw: unknown,
  fallback: GitHygieneWeekday = GIT_HYGIENE_DEFAULT_WEEKDAY,
): GitHygieneWeekday {
  if (typeof raw === "number" && Number.isInteger(raw) && raw in NUM_TO_WEEKDAY) {
    return NUM_TO_WEEKDAY[raw]!;
  }
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v in WEEKDAY_ALIASES) return WEEKDAY_ALIASES[v]!;
  }
  return fallback;
}

export function normalizeGitHygieneSchedule(raw: unknown, fallback = GIT_HYGIENE_DEFAULT_SCHEDULE): string {
  if (typeof raw === "string") {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
    if (m) return `${m[1]!.padStart(2, "0")}:${m[2]!}`;
  }
  return fallback;
}

export function resolveGitHygieneConfig(
  rawInput?: Partial<GitHygieneConfig>,
  override?: Partial<GitHygieneConfig>,
  localInput?: Partial<GitHygieneConfig>,
): GitHygieneConfig {
  const raw = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Partial<GitHygieneConfig>;
  const localRaw = (localInput && typeof localInput === "object" ? localInput : {}) as Partial<GitHygieneConfig>;
  const merged = { ...raw, ...override };
  const arr = (v: unknown, fallback: string[]) =>
    Array.isArray(v) ? v.map((x) => String(x || "").trim()).filter(Boolean) : fallback;
  const num = (v: unknown, fallback: number, min = 0) =>
    typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback;

  let frequency: GitHygieneFrequency;
  if (override?.frequency !== undefined) {
    frequency = normalizeGitHygieneFrequency(override.frequency);
  } else if (override?.weekdaysOnly === true) {
    frequency = "weekdays";
  } else if (localRaw.frequency !== undefined) {
    frequency = normalizeGitHygieneFrequency(localRaw.frequency);
  } else if (localRaw.weekdaysOnly === true) {
    frequency = "weekdays";
  } else {
    frequency = normalizeGitHygieneFrequency(raw.frequency);
  }

  return {
    enabled: merged.enabled !== false,
    frequency,
    weekday: normalizeGitHygieneWeekday(merged.weekday),
    schedule: normalizeGitHygieneSchedule(merged.schedule),
    includeRoots: arr(merged.includeRoots, ["~/workspace/work", "~/workspace/private"]),
    excludePatterns: arr(merged.excludePatterns, ["ref", "scratch", "private/ownward/dev"]),
    ignoreRepos: arr(merged.ignoreRepos, []),
    activeGraceMinutes: num(merged.activeGraceMinutes, 120, 0),
    staleBranchDays: num(merged.staleBranchDays, 14, 1),
    staleStashDays: num(merged.staleStashDays, 7, 1),
    cooldownDays: num(merged.cooldownDays, 3, 0),
    postToAssistant: merged.postToAssistant !== false,
  };
}

export function gitHygieneConfig(override?: Partial<GitHygieneConfig>): GitHygieneConfig {
  const raw = (cfg.gitHygiene && typeof cfg.gitHygiene === "object" ? cfg.gitHygiene : {}) as Partial<GitHygieneConfig>;
  const localRaw = (localCfg.gitHygiene && typeof localCfg.gitHygiene === "object" ? localCfg.gitHygiene : {}) as Partial<GitHygieneConfig>;
  return resolveGitHygieneConfig(raw, override, localRaw);
}

export function gitHygieneCronExpr(config: Pick<GitHygieneConfig, "frequency" | "weekday" | "schedule">): string {
  const schedule = normalizeGitHygieneSchedule(config.schedule);
  const [hh, mm] = schedule.split(":").map((n) => parseInt(n, 10));
  const freq = normalizeGitHygieneFrequency(config.frequency);
  if (freq === "daily") return `${mm} ${hh} * * *`;
  if (freq === "weekdays") return `${mm} ${hh} * * 1-5`;
  const wd = WEEKDAY_TO_NUM[normalizeGitHygieneWeekday(config.weekday)];
  return `${mm} ${hh} * * ${wd}`;
}

export function formatGitHygieneSchedule(config: Pick<GitHygieneConfig, "frequency" | "weekday" | "schedule">): string {
  const schedule = normalizeGitHygieneSchedule(config.schedule);
  const freq = normalizeGitHygieneFrequency(config.frequency);
  if (freq === "daily") return `每天 ${schedule}`;
  if (freq === "weekdays") return `工作日 ${schedule}`;
  return `每${WEEKDAY_ZH[normalizeGitHygieneWeekday(config.weekday)]} ${schedule}`;
}

function matchesScheduleDay(config: Pick<GitHygieneConfig, "frequency" | "weekday">, weekdayNum: number): boolean {
  if (config.frequency === "daily") return true;
  if (config.frequency === "weekdays") return weekdayNum >= 1 && weekdayNum <= 5;
  return weekdayNum === WEEKDAY_TO_NUM[config.weekday];
}

function canonical(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** 若是 linked worktree，解析回主检出目录；若是独立仓库，返回其规范路径；非 git 目录返回 null */
function resolveMainRepo(dir: string): string | null {
  const gitPath = join(dir, ".git");
  if (!existsSync(gitPath)) return null;
  try {
    const st = statSync(gitPath);
    if (st.isDirectory()) return canonical(dir);
    if (st.isFile()) {
      const text = readFileSync(gitPath, "utf8").trim().replace(/^gitdir:\s*/, "");
      const idx = text.indexOf("/.git/worktrees/");
      if (idx > 0) return canonical(text.slice(0, idx));
    }
  } catch { /* ignore */ }
  return null;
}

function matchesExclude(repoPath: string, patterns: string[], ignoreRepos: string[]): boolean {
  const norm = repoPath.replace(/\\/g, "/");
  const base = basename(norm);
  for (const ig of ignoreRepos) {
    const exp = canonical(expandHome(ig)).replace(/\\/g, "/");
    if (norm === exp || base === ig) return true;
  }
  for (const pat of patterns) {
    const p = pat.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!p) continue;
    if (norm === p || norm.endsWith(`/${p}`) || norm.includes(`/${p}/`)) return true;
  }
  return false;
}

export function discoverGitRepos(opts: {
  config: GitHygieneConfig;
  roles?: () => Role[];
  wtRoot?: string;
}): string[] {
  const seen = new Set<string>();
  const wtRootCanon = canonical(opts.wtRoot ?? worktreeRoot());
  const addCandidate = (dir: string) => {
    const main = resolveMainRepo(dir);
    if (!main) return;
    if (isWithin(wtRootCanon, main)) return;
    if (matchesExclude(main, opts.config.excludePatterns, opts.config.ignoreRepos)) return;
    seen.add(main);
  };

  // 1. 活跃角色绑定目录
  const roleList = (opts.roles ?? (() => listRoles()))();
  for (const role of roleList) {
    if (role.status !== "active") continue;
    for (const d of role.dirs || []) {
      if (!d) continue;
      const abs = expandHome(d);
      if (existsSync(abs)) addCandidate(abs);
    }
  }

  // 2. 配置扫描根（深度 <= 2）
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || !existsSync(dir)) return;
    const canon = canonical(dir);
    if (isWithin(wtRootCanon, canon)) return;
    if (matchesExclude(canon, opts.config.excludePatterns, opts.config.ignoreRepos)) return;
    if (existsSync(join(canon, ".git"))) {
      addCandidate(canon);
      return;
    }
    let entries: string[] = [];
    try { entries = readdirSync(canon); } catch { return; }
    for (const name of entries) {
      if (name.startsWith(".") || SKIP_SCAN_DIRS.has(name)) continue;
      const child = join(canon, name);
      try {
        if (statSync(child).isDirectory()) walk(child, depth + 1);
      } catch { /* ignore */ }
    }
  };

  for (const rootRaw of opts.config.includeRoots) {
    const rootAbs = expandHome(rootRaw);
    if (existsSync(rootAbs)) walk(rootAbs, 0);
  }

  return [...seen].sort();
}

function shortRepoName(repoDir: string): string {
  const parts = repoDir.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length >= 2 && (parts.at(-2) === "ownward" || parts.at(-2) === "work" || parts.at(-2) === "private")) {
    return `${parts.at(-2)}/${parts.at(-1)}`;
  }
  return parts.at(-1) || repoDir;
}

function hashFingerprint(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

function detectInProgressOp(repoDir: string): string | undefined {
  const gitDir = join(repoDir, ".git");
  if (!existsSync(gitDir)) return undefined;
  if (existsSync(join(gitDir, "MERGE_HEAD"))) return "merge";
  if (existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))) return "rebase";
  if (existsSync(join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry-pick";
  if (existsSync(join(gitDir, "REVERT_HEAD"))) return "revert";
  return undefined;
}

function latestDirtyMtimeMs(repoDir: string, porcelainLines: string[]): number {
  let newest = 0;
  for (const line of porcelainLines.slice(0, 40)) {
    const rawPath = line.slice(3).trim();
    const file = rawPath.includes(" -> ") ? rawPath.split(" -> ").at(-1)!.trim() : rawPath;
    const unquoted = file.replace(/^"|"$/g, "");
    try {
      const m = statSync(join(repoDir, unquoted)).mtimeMs;
      if (m > newest) newest = m;
    } catch { /* deleted file */ }
  }
  if (newest === 0) {
    try { newest = statSync(join(repoDir, ".git", "index")).mtimeMs; } catch { /* ignore */ }
  }
  return newest;
}

async function inspectSingleRepo(
  repoDir: string,
  opts: { config: GitHygieneConfig; runningCwds: Set<string>; nowMs: number },
): Promise<{ finding: RepoHygieneFinding | null; skippedActive: boolean }> {
  if (opts.runningCwds.has(canonical(repoDir))) {
    return { finding: null, skippedActive: true };
  }
  const g = (args: string[]) => run(["git", "--no-optional-locks", "-C", repoDir, ...args], { timeoutMs: 10_000 });
  const [statusR, branchR, remoteR, refsR, headSymR, stashR] = await Promise.all([
    g(["status", "--porcelain=v1"]),
    g(["branch", "--show-current"]),
    g(["remote"]),
    g(["for-each-ref", "--format=%(refname:short)\t%(objectname:short)\t%(committerdate:unix)\t%(upstream:track)", "refs/heads"]),
    g(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]),
    g(["stash", "list", "--format=%ct"]),
  ]);

  if (statusR.code !== 0) return { finding: null, skippedActive: false };

  const dirtyLines = statusR.stdout.split("\n").filter((l) => l.length >= 3);
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  for (const l of dirtyLines) {
    if (l.startsWith("??")) { untrackedCount++; continue; }
    if (l[0] && l[0] !== " ") stagedCount++;
    if (l[1] && l[1] !== " ") unstagedCount++;
  }
  const dirtyCount = dirtyLines.length;
  const inProgressOp = detectInProgressOp(repoDir);
  const currentBranch = branchR.code === 0 ? branchR.stdout.trim() : "";
  const detachedHead = !currentBranch;

  // 若近期刚改过文件（默认 120 分钟内），视作用户正在开发中，避免打断
  let idleMinutes = 99999;
  if (dirtyCount > 0) {
    const mtime = latestDirtyMtimeMs(repoDir, dirtyLines);
    if (mtime > 0) {
      idleMinutes = Math.max(0, Math.floor((opts.nowMs - mtime) / MIN_MS));
      if (opts.config.activeGraceMinutes > 0 && idleMinutes < opts.config.activeGraceMinutes) {
        return { finding: null, skippedActive: true };
      }
    }
  }

  const hasRemote = remoteR.code === 0 && remoteR.stdout.trim().length > 0;
  const localRefs = refsR.code === 0
    ? refsR.stdout.split("\n").filter(Boolean).map((line) => {
      const [branch, sha, unixStr, track] = line.split("\t");
      return {
        branch: branch || "",
        headSha: sha || "",
        commitMs: (parseInt(unixStr || "0", 10) || 0) * 1000,
        track: track || "",
      };
    }).filter((x) => !!x.branch)
    : [];

  // 判定默认分支
  let defaultBranch = "";
  if (headSymR.code === 0 && headSymR.stdout.trim()) {
    defaultBranch = headSymR.stdout.trim().replace(/^origin\//, "");
  }
  if (!defaultBranch || !localRefs.some((r) => r.branch === defaultBranch)) {
    defaultBranch = localRefs.find((r) => r.branch === "main")?.branch
      || localRefs.find((r) => r.branch === "master")?.branch
      || currentBranch;
  }

  // 检查未推送提交（仅配置了 remote 时）
  const unpushedBranches: UnpushedBranch[] = [];
  if (hasRemote) {
    const checked = await Promise.all(localRefs.slice(0, 40).map(async (ref) => {
      const r = await g(["rev-list", "--count", ref.branch, "--not", "--remotes"]);
      if (r.code !== 0) return null;
      const count = parseInt(r.stdout.trim(), 10) || 0;
      return count > 0 ? { branch: ref.branch, count, headSha: ref.headSha } : null;
    }));
    for (const item of checked) if (item) unpushedBranches.push(item);
  }

  // 检查已合并但未删的本地分支（含上游已 [gone] 的分支）
  const mergedSet = new Set<string>();
  if (defaultBranch) {
    const mergedR = await g(["branch", "--merged", defaultBranch, "--format=%(refname:short)"]);
    if (mergedR.code === 0) {
      for (const b of mergedR.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
        if (b !== defaultBranch && b !== currentBranch && !PROTECTED_BRANCHES.has(b)) {
          mergedSet.add(b);
        }
      }
    }
  }
  for (const ref of localRefs) {
    if (ref.track.includes("[gone]") && ref.branch !== currentBranch && !PROTECTED_BRANCHES.has(ref.branch)) {
      mergedSet.add(ref.branch);
    }
  }
  const mergedBranches = [...mergedSet].sort();

  // 检查陈旧未合并分支
  const staleCutoffMs = opts.nowMs - opts.config.staleBranchDays * DAY_MS;
  const staleBranches: StaleBranch[] = [];
  for (const ref of localRefs) {
    if (ref.branch === defaultBranch || ref.branch === currentBranch || PROTECTED_BRANCHES.has(ref.branch)) continue;
    if (mergedSet.has(ref.branch)) continue;
    if (ref.commitMs > 0 && ref.commitMs < staleCutoffMs) {
      staleBranches.push({ branch: ref.branch, daysAgo: Math.max(1, Math.floor((opts.nowMs - ref.commitMs) / DAY_MS)) });
    }
  }
  staleBranches.sort((a, b) => b.daysAgo - a.daysAgo);

  // 检查陈旧 Stash
  let staleStashes = 0;
  if (stashR.code === 0 && stashR.stdout.trim()) {
    const stashCutoff = opts.nowMs - opts.config.staleStashDays * DAY_MS;
    for (const tsStr of stashR.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      const ms = (parseInt(tsStr, 10) || 0) * 1000;
      if (ms > 0 && ms < stashCutoff) staleStashes++;
    }
  }

  const hasP1 = dirtyCount > 0 || unpushedBranches.length > 0 || !!inProgressOp;
  const hasP2 = mergedBranches.length > 0 || staleBranches.length > 0 || staleStashes > 0;
  if (!hasP1 && !hasP2) return { finding: null, skippedActive: false };

  // 估算空闲时间（没有 dirty 时用最新本地 commit 时间）
  if (dirtyCount === 0 && localRefs.length) {
    const latestCommit = localRefs.reduce((m, r) => Math.max(m, r.commitMs), 0);
    if (latestCommit > 0) idleMinutes = Math.max(0, Math.floor((opts.nowMs - latestCommit) / MIN_MS));
  }

  const fingerprint = hashFingerprint({
    dirty: dirtyLines.slice().sort(),
    unpushed: unpushedBranches.map((u) => `${u.branch}:${u.headSha}`).sort(),
    op: inProgressOp || "",
    merged: mergedBranches,
    stale: staleBranches.map((s) => s.branch).sort(),
    stashes: staleStashes,
  });

  return {
    skippedActive: false,
    finding: {
      repoDir,
      name: shortRepoName(repoDir),
      branch: currentBranch || "(detached)",
      severity: hasP1 ? "p1" : "p2",
      dirtyCount,
      stagedCount,
      unstagedCount,
      untrackedCount,
      unpushedBranches,
      ...(inProgressOp ? { inProgressOp } : {}),
      ...(detachedHead ? { detachedHead: true } : {}),
      mergedBranches,
      staleBranches,
      staleStashes,
      idleMinutes,
      fingerprint,
    },
  };
}

async function mapConcurrent<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function scanGitHygiene(deps: GitHygieneDeps = {}): Promise<GitHygieneReport> {
  const config = gitHygieneConfig(deps.config);
  const nowMs = (deps.now ?? Date.now)();
  const tasks = (deps.tasks ?? loadTasks)();
  const runningCwds = new Set(
    tasks.filter((t) => t.status === "running" && t.cwd).map((t) => canonical(t.cwd)),
  );

  const repoDirs = discoverGitRepos({ config, roles: deps.roles });
  const inspected = await mapConcurrent(repoDirs, 6, (dir) =>
    inspectSingleRepo(dir, { config, runningCwds, nowMs }),
  );

  let skippedActiveCount = 0;
  const repos: RepoHygieneFinding[] = [];
  for (const res of inspected) {
    if (res.skippedActive) skippedActiveCount++;
    if (res.finding) repos.push(res.finding);
  }
  repos.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "p1" ? -1 : 1;
    const scoreA = a.dirtyCount * 10 + a.unpushedBranches.length * 5 + a.mergedBranches.length;
    const scoreB = b.dirtyCount * 10 + b.unpushedBranches.length * 5 + b.mergedBranches.length;
    return scoreB - scoreA || a.name.localeCompare(b.name);
  });

  // Worktree 扫描（复用 worktrees.ts）
  let wtEntries: WorktreeEntry[] = [];
  try {
    const wt = await (deps.worktrees ?? (() => listWorktrees({ withSize: false })))();
    wtEntries = wt.entries;
  } catch (e) {
    log(`git-hygiene: listWorktrees failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const worktrees: WorktreeHygieneFinding[] = [];
  for (const e of wtEntries) {
    if (e.state !== "dirty" && e.state !== "unmerged" && e.state !== "orphan") continue;
    const idleMinutes = e.lastActiveAt > 0 ? Math.max(0, Math.floor((nowMs - e.lastActiveAt) / MIN_MS)) : 99999;
    if (e.state === "dirty" && config.activeGraceMinutes > 0 && idleMinutes < config.activeGraceMinutes) {
      skippedActiveCount++;
      continue;
    }
    worktrees.push({
      name: e.name,
      path: e.path,
      projectDir: e.projectDir,
      projectName: e.projectDir ? shortRepoName(e.projectDir) : "(orphan)",
      branch: e.branch,
      state: e.state,
      dirty: e.dirty,
      unmergedCommits: e.unmergedCommits,
      reason: e.reason,
      idleMinutes,
      fingerprint: hashFingerprint({ name: e.name, state: e.state, dirty: e.dirty, unmerged: e.unmergedCommits, branch: e.branch }),
    });
  }

  const p1Count = repos.filter((r) => r.severity === "p1").length + worktrees.length;
  const p2Count = repos.filter((r) => r.severity === "p2").length;

  return {
    scannedAt: new Date(nowMs).toISOString(),
    scannedRepoCount: repoDirs.length,
    scannedWorktreeCount: wtEntries.length,
    skippedActiveCount,
    repos,
    worktrees,
    p1Count,
    p2Count,
  };
}

function stateFilePath(dataRoot = DATA): string {
  return join(dataRoot, "git-hygiene-state.json");
}

function readHygieneState(dataRoot = DATA): HygieneStateFile {
  const f = stateFilePath(dataRoot);
  if (!existsSync(f)) return { seen: {} };
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    return {
      ...(typeof parsed?.lastScheduledDate === "string" ? { lastScheduledDate: parsed.lastScheduledDate } : {}),
      seen: parsed?.seen && typeof parsed.seen === "object" ? parsed.seen : {},
    };
  } catch {
    return { seen: {} };
  }
}

function writeHygieneState(state: HygieneStateFile, dataRoot = DATA): void {
  ensureDir(dataRoot);
  const f = stateFilePath(dataRoot);
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, f);
}

function fmtIdle(mins: number): string {
  if (mins >= 99999) return "";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** 渲染完整自包含交互式 HTML 清理报告（接入事项一 Share 托管） */
export function renderGitHygieneHtml(report: GitHygieneReport): string {
  const dateLabel = fmt(new Date(report.scannedAt), "datetime");
  const p1Repos = report.repos.filter((r) => r.severity === "p1");
  const p2Repos = report.repos.filter((r) => r.severity === "p2");

  const repoRow = (r: RepoHygieneFinding) => {
    const badges: string[] = [];
    if (r.dirtyCount) badges.push(`<span class="badge warn">${r.dirtyCount} 未提交</span>`);
    if (r.unpushedBranches.length) {
      const total = r.unpushedBranches.reduce((s, x) => s + x.count, 0);
      badges.push(`<span class="badge warn">${total} 未推送 (${r.unpushedBranches.map((x) => escapeHtml(x.branch)).join(", ")})</span>`);
    }
    if (r.inProgressOp) badges.push(`<span class="badge danger">进行中 ${escapeHtml(r.inProgressOp)}</span>`);
    if (r.mergedBranches.length) badges.push(`<span class="badge muted">${r.mergedBranches.length} 条已合分支</span>`);
    if (r.staleBranches.length) badges.push(`<span class="badge muted">${r.staleBranches.length} 条陈旧分支</span>`);
    if (r.staleStashes) badges.push(`<span class="badge muted">${r.staleStashes} 条陈旧 Stash</span>`);

    const cmds: string[] = [];
    if (r.dirtyCount || r.unpushedBranches.length) cmds.push(`cd ${r.repoDir} && git status -sb`);
    if (r.mergedBranches.length) cmds.push(`git -C ${r.repoDir} branch -d ${r.mergedBranches.join(" ")}`);
    const idle = fmtIdle(r.idleMinutes);

    return `<div class="card">
      <div class="card-head">
        <div>
          <span class="repo">${escapeHtml(r.name)}</span>
          <code class="branch">${escapeHtml(r.branch)}</code>
          ${idle ? `<span class="idle">空闲 ${idle}</span>` : ""}
        </div>
        <div class="badges">${badges.join("")}</div>
      </div>
      <div class="path">${escapeHtml(r.repoDir)}</div>
      ${r.mergedBranches.length ? `<div class="sub">可删分支：<code>${escapeHtml(r.mergedBranches.join(", "))}</code></div>` : ""}
      ${r.staleBranches.length ? `<div class="sub">陈旧未合：<code>${escapeHtml(r.staleBranches.map((b) => `${b.branch}(${b.daysAgo}天)`).join(", "))}</code></div>` : ""}
      ${cmds.length ? `<pre class="cmd">${escapeHtml(cmds.join("\n"))}</pre>` : ""}
    </div>`;
  };

  const wtRow = (w: WorktreeHygieneFinding) => `<div class="card">
    <div class="card-head">
      <div>
        <span class="repo">${escapeHtml(w.name)}</span>
        ${w.branch ? `<code class="branch">${escapeHtml(w.branch)}</code>` : ""}
        <span class="idle">${escapeHtml(w.projectName)}</span>
      </div>
      <div class="badges"><span class="badge warn">${escapeHtml(w.state)} · ${escapeHtml(w.reason)}</span></div>
    </div>
    <div class="path">${escapeHtml(w.path)}</div>
    <pre class="cmd">${escapeHtml(w.state === "dirty" ? `cd ${w.path} && git status -sb` : `own worktrees clean ${w.name} --include-unmerged`)}</pre>
  </div>`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Git 工作区清理清单 · ${escapeHtml(dateLabel)}</title>
${BRAND_FAVICON_LINK_TAG}
<style>
  :root { --bg:#F5F3EE; --sf:#FFFFFF; --sf2:#F1EFEA; --bd:#E6E2DA; --tx:#1B1A17; --tx2:#5A574F; --tx3:#75716A; --warn-bg:#FBEFE2; --warn-tx:#B5621F; --danger-bg:#FADFE3; --danger-tx:#C73342; --acc:#176FC1; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0F1012; --sf:#1A1C20; --sf2:#202329; --bd:#2A2E35; --tx:#E6E4DF; --tx2:#A8A59E; --tx3:#8C8981; --warn-bg:#2E2416; --warn-tx:#E8AE62; --danger-bg:#351B22; --danger-tx:#F0717E; --acc:#6EA3F0; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; background: var(--bg); color: var(--tx); line-height: 1.55; }
  .wrap { max-width: 920px; margin: 0 auto; padding: 28px 18px 60px; }
  h1 { font-size: 22px; margin: 0 0 6px; font-weight: 600; }
  .meta { color: var(--tx2); font-size: 13px; margin-bottom: 20px; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 24px; }
  .stat { background: var(--sf); border: 1px solid var(--bd); border-radius: 10px; padding: 12px 14px; }
  .stat .v { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .stat .k { font-size: 12px; color: var(--tx2); margin-top: 2px; }
  h2 { font-size: 15px; margin: 24px 0 10px; color: var(--tx2); font-weight: 600; }
  .card { background: var(--sf); border: 1px solid var(--bd); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; }
  .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
  .repo { font-weight: 600; font-size: 15px; margin-right: 8px; }
  .branch { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: var(--sf2); padding: 2px 6px; border-radius: 5px; }
  .idle { font-size: 12px; color: var(--tx3); margin-left: 8px; }
  .badges { display: flex; gap: 6px; flex-wrap: wrap; }
  .badge { font-size: 11.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px; }
  .badge.warn { background: var(--warn-bg); color: var(--warn-tx); }
  .badge.danger { background: var(--danger-bg); color: var(--danger-tx); }
  .badge.muted { background: var(--sf2); color: var(--tx2); }
  .path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; color: var(--tx3); margin-top: 6px; word-break: break-all; }
  .sub { font-size: 12.5px; color: var(--tx2); margin-top: 6px; }
  .cmd { margin: 10px 0 0; padding: 8px 10px; border-radius: 6px; background: var(--sf2); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-x: auto; user-select: all; }
  .empty { background: var(--sf); border: 1px solid var(--bd); border-radius: 10px; padding: 24px; text-align: center; color: var(--tx2); }
</style>
</head>
<body>
<div class="wrap">
  <h1>Git 工作区清理清单</h1>
  <div class="meta">扫描时间：${escapeHtml(dateLabel)} · 共扫描 ${report.scannedRepoCount} 个仓库、${report.scannedWorktreeCount} 个 Worktree${report.skippedActiveCount ? `（已跳过 ${report.skippedActiveCount} 个活跃中目录）` : ""}</div>
  <div class="stats">
    <div class="stat"><div class="v">${p1Repos.length}</div><div class="k">未提交 / 未推送仓库</div></div>
    <div class="stat"><div class="v">${report.worktrees.length}</div><div class="k">残留未落地 Worktree</div></div>
    <div class="stat"><div class="v">${p2Repos.length}</div><div class="k">仅含可清理分支仓库</div></div>
  </div>
  ${p1Repos.length ? `<h2>需要处理 · 未提交或未推送 (${p1Repos.length})</h2>${p1Repos.map(repoRow).join("")}` : ""}
  ${report.worktrees.length ? `<h2>残留 Worktree · 未提交或未合入 (${report.worktrees.length})</h2>${report.worktrees.map(wtRow).join("")}` : ""}
  ${p2Repos.length ? `<h2>分支与 Stash 卫生 (${p2Repos.length})</h2>${p2Repos.map(repoRow).join("")}` : ""}
  ${!p1Repos.length && !report.worktrees.length && !p2Repos.length ? `<div class="empty">所有扫描仓库与 Worktree 均已清理干净 🎉</div>` : ""}
</div>
</body>
</html>`;
}

function buildSummaryLines(
  repos: RepoHygieneFinding[],
  worktrees: WorktreeHygieneFinding[],
  shareUrl?: string,
  shareVisibility: ShareVisibility = "link",
): { headline: string; context: string[]; assistantMarkdown: string } {
  const p1Repos = repos.filter((r) => r.severity === "p1");
  const p2Repos = repos.filter((r) => r.severity === "p2");
  const totalMerged = repos.reduce((s, r) => s + r.mergedBranches.length, 0);

  const parts: string[] = [];
  if (p1Repos.length) parts.push(`${p1Repos.length} 个仓库未提交/未推送`);
  if (worktrees.length) parts.push(`${worktrees.length} 个残留 Worktree`);
  if (totalMerged) parts.push(`${totalMerged} 条已合分支未删`);
  else if (p2Repos.length) parts.push(`${p2Repos.length} 个仓库有陈旧分支/Stash`);

  const headline = `🧹 Git 清理提醒：${parts.join(" · ")}`;
  const context: string[] = [];
  for (const r of p1Repos.slice(0, 4)) {
    const bits: string[] = [];
    if (r.dirtyCount) bits.push(`${r.dirtyCount} 处未提交`);
    if (r.unpushedBranches.length) bits.push(`${r.unpushedBranches.reduce((s, x) => s + x.count, 0)} 个未推提交`);
    if (r.inProgressOp) bits.push(`进行中 ${r.inProgressOp}`);
    context.push(`${r.name} (${r.branch})：${bits.join("、")}`);
  }
  for (const w of worktrees.slice(0, 3)) {
    context.push(`Worktree ${w.name}：${w.reason}`);
  }
  if (!context.length) {
    for (const r of p2Repos.slice(0, 4)) {
      context.push(`${r.name}：${r.mergedBranches.length} 条已合分支${r.staleBranches.length ? ` / ${r.staleBranches.length} 条陈旧分支` : ""}`);
    }
  }

  const md: string[] = [`### ${headline}`];
  if (p1Repos.length) {
    md.push("**未提交 / 未推送**：");
    for (const r of p1Repos.slice(0, 8)) {
      const bits: string[] = [];
      if (r.dirtyCount) bits.push(`${r.dirtyCount} 处未提交`);
      if (r.unpushedBranches.length) bits.push(`${r.unpushedBranches.reduce((s, x) => s + x.count, 0)} 个未推提交`);
      if (r.inProgressOp) bits.push(`进行中 ${r.inProgressOp}`);
      const idle = fmtIdle(r.idleMinutes);
      md.push(`- \`${r.name}\`（\`${r.branch}\`）：${bits.join("、")}${idle ? `，空闲 ${idle}` : ""}`);
    }
  }
  if (worktrees.length) {
    md.push("**残留 Worktree**：");
    for (const w of worktrees.slice(0, 6)) {
      md.push(`- \`${w.name}\`（${w.state}）：${w.reason}`);
    }
  }
  if (p2Repos.length) {
    md.push("**可清理分支 / Stash**：");
    for (const r of p2Repos.slice(0, 6)) {
      const bits: string[] = [];
      if (r.mergedBranches.length) bits.push(`${r.mergedBranches.length} 条已合分支`);
      if (r.staleBranches.length) bits.push(`${r.staleBranches.length} 条陈旧分支`);
      if (r.staleStashes) bits.push(`${r.staleStashes} 条陈旧 Stash`);
      md.push(`- \`${r.name}\`：${bits.join("、")}`);
    }
  }
  if (shareUrl) {
    md.push(`\n完整交互清单（${shareVisibilityLabel(shareVisibility)}）：${shareUrl}（如需我派对应角色清理已合分支或 worktree，直接回复即可）`);
  }
  return { headline, context, assistantMarkdown: md.join("\n") };
}

function localClockParts(nowMs: number, timeZone = TZ): { date: string; hhmm: string; minutesOfDay: number; weekday: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(new Date(nowMs));
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "";
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const wdKey = get("weekday").replace(/\.$/, "");
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hhmm: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
    minutesOfDay: hour * 60 + minute,
    weekday: wdMap[wdKey] ?? 1,
  };
}

export async function runGitHygieneCheck(opts: { force?: boolean; deps?: GitHygieneDeps } = {}): Promise<GitHygieneRunResult> {
  const deps = opts.deps ?? {};
  const config = gitHygieneConfig(deps.config);
  const nowMs = (deps.now ?? Date.now)();
  const dataRoot = deps.dataRoot ?? DATA;
  const report = await scanGitHygiene(deps);

  if (report.p1Count === 0 && report.p2Count === 0) {
    return { report, notified: false, reason: "all-clean", freshP1Count: 0, freshP2Count: 0 };
  }

  const state = readHygieneState(dataRoot);
  const cooldownMs = config.cooldownDays * DAY_MS;
  const isFresh = (key: string, fp: string): boolean => {
    if (opts.force) return true;
    const prev = state.seen[key];
    if (!prev || prev.fingerprint !== fp) return true;
    const prevMs = Date.parse(prev.notifiedAt);
    return !Number.isFinite(prevMs) || nowMs - prevMs >= cooldownMs;
  };

  const freshRepos = report.repos.filter((r) => isFresh(`repo:${r.repoDir}`, r.fingerprint));
  const freshWts = report.worktrees.filter((w) => isFresh(`wt:${w.name}`, w.fingerprint));
  const freshP1Count = freshRepos.filter((r) => r.severity === "p1").length + freshWts.length;
  const freshP2Count = freshRepos.filter((r) => r.severity === "p2").length;

  if (freshP1Count === 0 && freshP2Count === 0) {
    return { report, notified: false, reason: "cooldown", freshP1Count: 0, freshP2Count: 0 };
  }

  // 仅在每日/工作日高频模式下，无 P1 仅 P2 时推迟到周五汇总，避免每天为几条已合分支弹窗；
  // 每周模式本身一周仅触发一次，按配置星期直接汇总 P1 与 P2。
  const clock = localClockParts(nowMs, deps.timeZone);
  if (!opts.force && config.frequency !== "weekly" && freshP1Count === 0 && clock.weekday !== 5) {
    return { report, notified: false, reason: "p2-deferred-to-friday", freshP1Count: 0, freshP2Count };
  }

  // 生成完整交互 HTML 报告并发布到 share
  let shareUrl: string | undefined;
  let shareVisibility: ShareVisibility = "link";
  try {
    const html = renderGitHygieneHtml(report);
    const title = `Git 工作区清理清单 · ${clock.date}`;
    if (deps.publishHtml) {
      const pub = deps.publishHtml(title, html);
      shareUrl = pub?.url;
      if (pub?.visibility) shareVisibility = normalizeShareVisibility(pub.visibility);
    } else {
      const pub = publishShare(
        { title, html, slug: "git-hygiene", visibility: "link", expiresDays: 7 },
        { ...(deps.shareRoot ? { root: deps.shareRoot } : {}), now: nowMs },
      );
      shareUrl = pub.url;
      shareVisibility = pub.entry.visibility;
    }
  } catch (e) {
    log(`git-hygiene: publish share html failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const { headline, context, assistantMarkdown } = buildSummaryLines(freshRepos, freshWts, shareUrl, shareVisibility);
  const actions = [
    ...(shareUrl ? [{ text: `查看完整清单（${shareVisibilityLabel(shareVisibility)}）`, url: shareUrl, primary: true }] : []),
    { text: "打开工作台", url: workbenchUrl("/?tab=today"), primary: !shareUrl },
  ];

  let assistantThreadId: string | undefined;
  if (config.postToAssistant) {
    try {
      if (deps.postAssistant) {
        const res = await deps.postAssistant(assistantMarkdown, dataRoot);
        if (typeof res === "string" && res.trim()) assistantThreadId = res.trim();
      } else {
        const { appendAssistantNotice } = await import("./assistant.ts");
        assistantThreadId = appendAssistantNotice(assistantMarkdown, dataRoot).id;
      }
    } catch (e) {
      log(`git-hygiene: postAssistant failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const targetRoute = assistantThreadId ? `/?tab=work&item=${encodeURIComponent(`as:${assistantThreadId}`)}` : "/?tab=today";
  // quietExempt: true 保证按计划触发的提醒（即使自定义在夜间静默时段）不会被 quietHours 静默吞掉
  await (deps.notifyFn ?? notify)(headline, {
    source: "git-hygiene",
    level: freshP1Count > 0 ? "act" : "fyi",
    key: `git-hygiene:${clock.date}`,
    context,
    actions,
    route: targetRoute,
    ...(assistantThreadId ? { threadId: assistantThreadId } : {}),
    link: shareUrl || workbenchUrl(targetRoute),
    quietExempt: true,
    ...(opts.force ? { force: true } : {}),
  });

  // 记录已提醒指纹，同时清理 30 天前的旧记录
  const nowIso = new Date(nowMs).toISOString();
  for (const r of freshRepos) state.seen[`repo:${r.repoDir}`] = { fingerprint: r.fingerprint, notifiedAt: nowIso };
  for (const w of freshWts) state.seen[`wt:${w.name}`] = { fingerprint: w.fingerprint, notifiedAt: nowIso };
  const activeKeys = new Set([
    ...report.repos.map((r) => `repo:${r.repoDir}`),
    ...report.worktrees.map((w) => `wt:${w.name}`),
  ]);
  for (const [k, v] of Object.entries(state.seen)) {
    const t = Date.parse(v.notifiedAt);
    if (!activeKeys.has(k) && (!Number.isFinite(t) || nowMs - t > 30 * DAY_MS)) delete state.seen[k];
  }
  writeHygieneState(state, dataRoot);

  return {
    report,
    notified: true,
    reason: freshP1Count > 0 ? "p1-notified" : "p2-summary",
    shareUrl,
    ...(shareUrl ? { shareVisibility } : {}),
    freshP1Count,
    freshP2Count,
  };
}

export interface GitHygieneNextRunOpts {
  config?: Partial<GitHygieneConfig>;
  now?: number;
  timeZone?: string;
  dataRoot?: string;
  /** 可显式传入最近一次已触发的本地日期（YYYY-MM-DD）；未传且提供 dataRoot 时从状态文件读取 */
  lastScheduledDate?: string | null;
}

export interface GitHygieneScheduleInfo {
  enabled: boolean;
  frequency: GitHygieneFrequency;
  weekday: GitHygieneWeekday;
  schedule: string;
  timeZone: string;
  cron: string;
  label: string;
  lastScheduledDate: string | null;
  nextRunAt: string | null;
}

/** 计算下一次预定触发时间（本地/配置时区）。若当日已触发（lastScheduledDate 匹配），自动跳至下一周期。 */
export function nextGitHygieneRunAt(opts: GitHygieneNextRunOpts = {}): Date | null {
  const config = gitHygieneConfig(opts.config);
  if (!config.enabled) return null;
  const nowMs = opts.now ?? Date.now();
  const timeZone = opts.timeZone ?? TZ;
  const lastDate = opts.lastScheduledDate !== undefined
    ? (opts.lastScheduledDate || undefined)
    : (opts.dataRoot ? readHygieneState(opts.dataRoot).lastScheduledDate : undefined);

  const cron = new Cron(gitHygieneCronExpr(config), { timezone: timeZone, paused: true });
  let cursor = new Date(nowMs - 1);
  for (let i = 0; i < 8; i++) {
    const next = cron.nextRun(cursor);
    if (!next) return null;
    const nextDate = localClockParts(next.getTime(), timeZone).date;
    if (!lastDate || nextDate !== lastDate) return next;
    cursor = new Date(next.getTime() + 1_000);
  }
  return null;
}

export function gitHygieneScheduleInfo(opts: GitHygieneNextRunOpts = {}): GitHygieneScheduleInfo {
  const config = gitHygieneConfig(opts.config);
  const timeZone = opts.timeZone ?? TZ;
  const dataRoot = opts.dataRoot ?? DATA;
  const lastScheduledDate = opts.lastScheduledDate !== undefined
    ? (opts.lastScheduledDate || null)
    : (readHygieneState(dataRoot).lastScheduledDate ?? null);
  const next = nextGitHygieneRunAt({
    config,
    now: opts.now,
    timeZone,
    lastScheduledDate,
  });
  return {
    enabled: config.enabled,
    frequency: config.frequency,
    weekday: config.weekday,
    schedule: config.schedule,
    timeZone,
    cron: gitHygieneCronExpr(config),
    label: formatGitHygieneSchedule(config),
    lastScheduledDate,
    nextRunAt: next ? next.toISOString() : null,
  };
}

let scheduleRunning = false;

/** daemon 每分钟调用：按配置频率判断是否进入预定触发窗口（默认每周五 17:00，含 90 分钟休眠唤醒补跑窗；错过窗口不跨日/跨周补跑） */
export async function sweepGitHygieneSchedule(deps: GitHygieneDeps = {}): Promise<GitHygieneRunResult | null> {
  const config = gitHygieneConfig(deps.config);
  if (!config.enabled) return null;
  if (scheduleRunning) return null;

  const nowMs = (deps.now ?? Date.now)();
  const timeZone = deps.timeZone ?? TZ;
  const clock = localClockParts(nowMs, timeZone);
  if (!matchesScheduleDay(config, clock.weekday)) return null;

  const [hh, mm] = config.schedule.split(":").map((n) => parseInt(n, 10));
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  const targetMinutes = hh! * 60 + mm!;
  const diff = clock.minutesOfDay - targetMinutes;
  // 在目标时刻至其后 90 分钟内触发一次（兼容休眠唤醒补跑；错过窗口或跨天后不立即补跑，等待下一个预定周期）
  if (diff < 0 || diff > GIT_HYGIENE_CATCHUP_MINUTES) return null;

  const dataRoot = deps.dataRoot ?? DATA;
  const state = readHygieneState(dataRoot);
  if (state.lastScheduledDate === clock.date) return null;

  scheduleRunning = true;
  try {
    state.lastScheduledDate = clock.date;
    writeHygieneState(state, dataRoot);
    return await runGitHygieneCheck({ deps });
  } finally {
    scheduleRunning = false;
  }
}

export function registerGitHygieneTools(): void {
  registerAgentTool({
    name: "git_hygiene_scan",
    kinds: ["org-main", "task"],
    annotations: { readOnlyHint: true },
    description: "只读扫描多项目 Git 仓库与 Ownward Worktree 的清理状态（未提交改动、未推送提交、已合并未删分支、陈旧分支与残留 Worktree），可选直接生成可访问的 HTML 分享清单。",
    inputSchema: {
      type: "object",
      properties: {
        publish_html: { type: "boolean", description: "可选：为 true 时同步生成自包含 HTML 清单并发布到 share 返回链接" },
      },
      additionalProperties: false,
    },
    handler: async (_caller, args) => {
      const report = await scanGitHygiene();
      let shareUrl: string | undefined;
      let shareVisibility: ShareVisibility | undefined;
      if (args.publish_html === true) {
        const html = renderGitHygieneHtml(report);
        const pub = publishShare({ title: `Git 工作区清理清单 · ${fmt(new Date(), "date")}`, html, slug: "git-hygiene", visibility: "link", expiresDays: 7 });
        shareUrl = pub.url;
        shareVisibility = pub.entry.visibility;
      }
      return {
        ok: true,
        scanned_repos: report.scannedRepoCount,
        scanned_worktrees: report.scannedWorktreeCount,
        skipped_active: report.skippedActiveCount,
        p1_count: report.p1Count,
        p2_count: report.p2Count,
        ...(shareUrl ? {
          share_url: shareUrl,
          share_visibility: shareVisibility,
          share_visibility_label: shareVisibilityLabel(shareVisibility || "link"),
        } : {}),
        repos: report.repos.slice(0, 30),
        worktrees: report.worktrees.slice(0, 30),
      };
    },
  });
}

registerGitHygieneTools();

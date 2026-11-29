// 轮次树快照：面板「改动 · 本轮」要的是「这一轮真正改了什么」，不是「这一轮碰过的文件在任务 diff 里现在的样子」。
//
// 做法：一轮开始（submitTurn 把命令交给 Runner 的那一刻）与结束（sync 第一次看到 terminal 事件）各给任务工作区拍一棵树——
//   复制真实索引到 data/turn-snapshots/ 下的临时文件（只读真实索引，借它的 stat 缓存免得全量重新哈希）→
//   GIT_INDEX_FILE=<临时索引> git add -A && git write-tree → 删掉临时索引。
// 真实索引、工作区、HEAD、refs 一概不碰；遵守 .gitignore；含未跟踪文件。写出的 tree / blob 是仓库对象库里的悬空对象
// （gc 默认两周后才清，够面板看）。快照行落 data/turn-snapshots/<taskId>.jsonl：
//   { commandId, runId?, phase: "start"|"end", at, tree, head? }，失败记 { …, error }（不影响主流程）。
// 某一轮的 diff = git diff-tree <start.tree> <end.tree>；没结束的那一轮 end 用下一轮的 start，再没有就当场拍一棵临时树（不落盘）。
//
// 清理：worktree 回收时删对应任务的 jsonl（worktrees.ts removeWorktree）；此外每个进程每天顺手删一次 mtime 超过
// max(dispatch.worktreeRetentionDays, 30) 天的快照文件（原地任务没有 worktree 可回收，靠这条兜住）。
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "fs";
import { isAbsolute, join } from "path";
import { cfg, run } from "./util.ts";

export type TurnPhase = "start" | "end";
export interface TurnSnapshotRow { commandId: string; runId?: string; phase: TurnPhase; at: string; tree?: string; head?: string; error?: string }
export interface TurnFile { path: string; add: number; del: number; status: string }
export interface TurnSummary {
  n: number; commandId: string; startedAt: string; endedAt?: string;
  files: TurnFile[]; add: number; del: number;
  /** 有这一轮自己的 end 快照才是 true；false 时 end 用的是下一轮的开始或当前工作区（还在跑 / 结束那一刻没拍到） */
  complete: boolean;
  /** 这一轮的 diff 拿不到（开始快照失败 / 工作区没了又没有可比的树）：files 那个空数组不能读成「这一轮没改动」（规则 9） */
  unavailable?: string;
}
export interface TurnDiff { text: string; files: TurnFile[]; truncated: boolean }

const GIT_TIMEOUT_MS = 10_000;
const DIFF_CAP = 200 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const dirOf = (dataRoot: string) => join(dataRoot, "turn-snapshots");
export function turnSnapshotFile(dataRoot: string, taskId: string): string | null {
  return SAFE_ID.test(taskId) ? join(dirOf(dataRoot), `${taskId}.jsonl`) : null;
}

/** 测试可替换：git 执行器（默认 util.run） */
export type TurnGit = (args: string[], env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;
const realGit: TurnGit = (args, env) => run(["git", ...args], { timeoutMs: GIT_TIMEOUT_MS, env: { GIT_OPTIONAL_LOCKS: "0", ...(env ?? {}) } });

/** 给 cwd 拍一棵树。tmpDir 必须在数据根下（临时索引写在那里，用完即删）；任何一步失败回 { error } */
export async function snapshotTree(cwd: string, tmpDir: string, git: TurnGit = realGit): Promise<{ tree: string; head?: string } | { error: string }> {
  if (!cwd || !isAbsolute(cwd) || !existsSync(cwd)) return { error: "CWD_MISSING" };
  const top = await git(["-C", cwd, "rev-parse", "--show-toplevel", "--git-path", "index"]);
  if (top.code !== 0) return { error: "NOT_GIT" };
  const [, idxRaw] = top.stdout.trim().split("\n");
  const realIndex = idxRaw ? (isAbsolute(idxRaw) ? idxRaw : join(cwd, idxRaw)) : "";
  mkdirSync(tmpDir, { recursive: true });
  const tmp = join(tmpDir, `.index-${process.pid}-${crypto.randomUUID()}`);
  try {
    // 只读复制真实索引：带上 stat 缓存，没改的文件不用重新哈希；复制失败（新仓库还没有索引）就从空索引开始
    let copied = false;
    try { if (realIndex && existsSync(realIndex)) { copyFileSync(realIndex, tmp); copied = true; } } catch { /* 空索引兜底 */ }
    const env = { GIT_INDEX_FILE: tmp };
    let add = await git(["-C", cwd, "add", "-A"], env);
    // 复制来的索引读不了（split index 之类）：退回空索引再来一次（慢一点：每个文件都要哈希）
    if (add.code !== 0 && add.code !== 124 && copied) { try { unlinkSync(tmp); } catch { /* 已不在 */ } add = await git(["-C", cwd, "add", "-A"], env); }
    if (add.code !== 0) return { error: add.code === 124 ? "GIT_TIMEOUT" : "GIT_ADD_FAILED" };
    const tree = await git(["-C", cwd, "write-tree"], env);
    const sha = tree.stdout.trim();
    if (tree.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return { error: "GIT_WRITE_TREE_FAILED" };
    const head = await git(["-C", cwd, "rev-parse", "--verify", "-q", "HEAD"]);
    const h = head.code === 0 ? head.stdout.trim() : "";
    return { tree: sha, ...(h ? { head: h } : {}) };
  } catch (e) {
    return { error: String((e as any)?.code || "GIT_ERROR") };
  } finally {
    for (const f of [tmp, `${tmp}.lock`]) try { unlinkSync(f); } catch { /* 没生成 */ }
  }
}

export function readTurnSnapshots(dataRoot: string, taskId: string): TurnSnapshotRow[] {
  const file = turnSnapshotFile(dataRoot, taskId);
  if (!file || !existsSync(file)) return [];
  const out: TurnSnapshotRow[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.commandId === "string" && (r.phase === "start" || r.phase === "end") && typeof r.at === "string") out.push(r);
    } catch { /* 半截行跳过 */ }
  }
  return out;
}

/** 任务 id → cwd（从这个数据根的 tasks.json 读；service 的 dataRoot 不一定是 DATA） */
function taskAt(dataRoot: string, taskId: string): { cwd: string; projectDir?: string; scratch?: boolean; roleSkillSource: boolean } | null {
  try {
    const list = JSON.parse(readFileSync(join(dataRoot, "tasks.json"), "utf8"));
    const t = Array.isArray(list) ? list.find((x: any) => x?.id === taskId) : null;
    return t && typeof t.cwd === "string" ? { cwd: t.cwd, scratch: t.workspaceKind === "scratch" || t.mainWorkspace === "isolated", roleSkillSource: Boolean(t.roleSkillScope), ...(typeof t.projectDir === "string" ? { projectDir: t.projectDir } : {}) } : null;
  } catch { return null; }
}

const inflight = new Map<string, Promise<void>>();
/** 拍一张并落一行。同一 commandId + phase 只记一次（sync 可能被 busy() 与 consume 同时叫到）。
 *  任务不在这个数据根的 tasks.json 里就什么都不写；拍失败记一行 error。绝不抛。
 *  pre：调用方提前开拍的结果（submitTurn 在交给 Runner 之前就开拍，交成功了才落） */
export function recordTurnSnapshot(dataRoot: string, taskId: string, input: { commandId: string; runId?: string; phase: TurnPhase }, opts: { git?: TurnGit; pre?: Promise<{ tree: string; head?: string } | { error: string }>; requireStart?: boolean } = {}): Promise<void> {
  const file = turnSnapshotFile(dataRoot, taskId);
  if (!file) return Promise.resolve();
  const key = `${file}\0${input.commandId}\0${input.phase}`;
  const existing = inflight.get(key);
  if (existing) return existing;
  const job = (async () => {
    try {
      // 很短的一轮：end 可能先于 start 的那张拍完——等它落了再判 requireStart
      if (input.phase === "end") await inflight.get(`${file}\0${input.commandId}\0start`);
      const rows = readTurnSnapshots(dataRoot, taskId);
      if (rows.some((r) => r.commandId === input.commandId && r.phase === input.phase)) return;
      // end 只给有 start 的命令记：控制命令（interrupt / set-options…）与本功能上线前就开始的轮次都不记
      if (opts.requireStart && !rows.some((r) => r.commandId === input.commandId && r.phase === "start")) return;
      const task = taskAt(dataRoot, taskId);
      if (!task) return;
      const shot = task.scratch ? { error: "NOT_GIT" } : opts.pre ? await opts.pre : await snapshotTree(task.cwd, dirOf(dataRoot), opts.git);
      const row: TurnSnapshotRow = { commandId: input.commandId, ...(input.runId ? { runId: input.runId } : {}), phase: input.phase, at: new Date().toISOString(), ...shot };
      mkdirSync(dirOf(dataRoot), { recursive: true });
      appendFileSync(file, JSON.stringify(row) + "\n");
      maybePrune(dataRoot);
    } catch { /* 快照是锦上添花，任何失败都不影响主流程 */ }
  })().finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/** 开始快照的提前开拍：返回 null = 这个任务不在数据根里（不拍） */
export function preSnapshot(dataRoot: string, taskId: string, git?: TurnGit, options: { roleSkillSourceOnly?: boolean } = {}): Promise<{ tree: string; head?: string } | { error: string }> | null {
  if (!turnSnapshotFile(dataRoot, taskId)) return null;
  const task = taskAt(dataRoot, taskId);
  if (!task || (options.roleSkillSourceOnly && !task.roleSkillSource)) return null;
  if (task.scratch) return Promise.resolve({ error: "NOT_GIT" });
  return snapshotTree(task.cwd, dirOf(dataRoot), git).catch(() => ({ error: "GIT_ERROR" }));
}

export function removeTurnSnapshots(dataRoot: string, taskId: string): void {
  const file = turnSnapshotFile(dataRoot, taskId);
  if (file) try { rmSync(file, { force: true }); } catch { /* 删不掉下次 prune 再说 */ }
}

/** 删 mtime 早于 maxAgeDays 的快照文件（以及残留的临时索引）。返回删了几个 */
export function pruneTurnSnapshots(dataRoot: string, maxAgeDays: number, now = Date.now()): number {
  const dir = dirOf(dataRoot);
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      const age = now - statSync(p).mtimeMs;
      const stale = name.startsWith(".index-") ? age > 3_600_000 : name.endsWith(".jsonl") && age > maxAgeDays * 86_400_000;
      if (stale) { rmSync(p, { force: true }); n++; }
    } catch { /* 并发删掉了 */ }
  }
  return n;
}
const prunedAt = new Map<string, number>();
function maybePrune(dataRoot: string): void {
  const now = Date.now();
  if (now - (prunedAt.get(dataRoot) ?? 0) < 86_400_000) return;
  prunedAt.set(dataRoot, now);
  const days = Math.max(30, Number((cfg as any)?.dispatch?.worktreeRetentionDays) || 0);
  try { pruneTurnSnapshots(dataRoot, days, now); } catch { /* 下一天再试 */ }
}

// ---------------- 读：轮次列表与单轮 diff ----------------
interface TurnPlan { n: number; commandId: string; startedAt: string; endedAt?: string; from?: string; to?: string; toLive: boolean; complete: boolean; unavailable?: string }

/** 纯函数：快照行 → 每一轮的起止树。n 从 1 起按开始时间排；end 缺失时用下一轮的 start，最后一轮用当前工作区（toLive） */
export function planTurns(rows: TurnSnapshotRow[]): TurnPlan[] {
  const starts = new Map<string, TurnSnapshotRow>(), ends = new Map<string, TurnSnapshotRow>();
  for (const r of rows) { const m = r.phase === "start" ? starts : ends; if (!m.has(r.commandId)) m.set(r.commandId, r); }
  const ordered = [...starts.values()].sort((a, b) => a.at.localeCompare(b.at));
  return ordered.map((s, i) => {
    const e = ends.get(s.commandId), next = ordered[i + 1];
    const base = { n: i + 1, commandId: s.commandId, startedAt: s.at, ...(e ? { endedAt: e.at } : {}) };
    if (!s.tree) return { ...base, toLive: false, complete: !!e, unavailable: s.error || "START_SNAPSHOT_MISSING" };
    if (e?.tree) return { ...base, from: s.tree, to: e.tree, toLive: false, complete: true };
    if (next?.tree) return { ...base, from: s.tree, to: next.tree, toLive: false, complete: false };
    if (next) return { ...base, from: s.tree, toLive: false, complete: false, unavailable: e?.error || next.error || "END_SNAPSHOT_MISSING" };
    return { ...base, from: s.tree, toLive: true, complete: false };
  });
}

function parseFiles(numstat: string, nameStatus: string): TurnFile[] {
  const status = new Map<string, string>();
  for (const line of nameStatus.split("\n")) { const m = /^([A-Z])[0-9]*\t(.+)$/.exec(line); if (m) status.set(m[2], m[1]); }
  const out: TurnFile[] = [];
  for (const line of numstat.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!m) continue;
    out.push({ path: m[3], add: m[1] === "-" ? 0 : +m[1], del: m[2] === "-" ? 0 : +m[2], status: status.get(m[3]) || "M" });
  }
  return out;
}

/** 两棵树之间的文件列表；树对象不可变，结果按 from..to 缓存 */
const filesCache = new Map<string, TurnFile[]>();
async function treeFiles(gitDir: string, from: string, to: string, git: TurnGit): Promise<TurnFile[] | null> {
  const key = `${from}..${to}`;
  const hit = filesCache.get(key);
  if (hit) return hit;
  const [ns, st] = await Promise.all([
    git(["-C", gitDir, "diff-tree", "-r", "--no-renames", "--numstat", from, to]),
    git(["-C", gitDir, "diff-tree", "-r", "--no-renames", "--name-status", from, to]),
  ]);
  if (ns.code !== 0 || st.code !== 0) return null;
  const files = parseFiles(ns.stdout, st.stdout);
  filesCache.set(key, files);
  if (filesCache.size > 2_000) filesCache.delete(filesCache.keys().next().value!);
  return files;
}

/** 有 git 可用的目录：工作区还在用工作区；worktree 回收了但主检出还在，用主检出（对象库共享，树还读得到） */
function gitDirOf(task: { cwd: string; projectDir?: string; scratch?: boolean }): string | null {
  if (task.scratch) return null;
  if (task.cwd && existsSync(task.cwd)) return task.cwd;
  if (task.projectDir && existsSync(task.projectDir)) return task.projectDir;
  return null;
}

export class TurnTaskError extends Error { constructor(msg: string) { super(msg); } }

/** GET /api/dev/repo/turns?id= 的 turns */
export async function listTurns(dataRoot: string, taskId: string, git: TurnGit = realGit): Promise<TurnSummary[]> {
  const task = taskAt(dataRoot, taskId);
  if (!task) throw new TurnTaskError("任务不存在");
  const plans = planTurns(readTurnSnapshots(dataRoot, taskId));
  if (!plans.length) return [];
  const gitDir = gitDirOf(task);
  let live: Promise<{ tree: string } | { error: string }> | null = null;
  const out: TurnSummary[] = [];
  for (const p of plans) {
    const head = { n: p.n, commandId: p.commandId, startedAt: p.startedAt, ...(p.endedAt ? { endedAt: p.endedAt } : {}), complete: p.complete };
    const none = (code: string): TurnSummary => ({ ...head, files: [], add: 0, del: 0, unavailable: code });
    if (p.unavailable || !p.from) { out.push(none(p.unavailable || "START_SNAPSHOT_MISSING")); continue; }
    if (!gitDir) { out.push(none("CWD_MISSING")); continue; }
    let to = p.to;
    if (p.toLive) {
      live ??= snapshotTree(task.cwd, dirOf(dataRoot), git);
      const shot = await live;
      if ("error" in shot) { out.push(none(shot.error)); continue; }
      to = shot.tree;
    }
    const files = await treeFiles(gitDir, p.from, to!, git);
    if (!files) { out.push(none("TREE_GONE")); continue; }
    out.push({ ...head, files, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });
  }
  return out;
}

/** GET /api/dev/repo/diff?id=&turn=<n|commandId>：null = 没有这一轮可比的快照（TURN_DIFF_UNAVAILABLE） */
export async function turnDiff(dataRoot: string, taskId: string, turn: string, git: TurnGit = realGit): Promise<TurnDiff | null> {
  const task = taskAt(dataRoot, taskId);
  if (!task) throw new TurnTaskError("任务不存在");
  const plans = planTurns(readTurnSnapshots(dataRoot, taskId));
  const p = /^\d+$/.test(turn) ? plans.find((x) => x.n === Number(turn)) : plans.find((x) => x.commandId === turn);
  if (!p || p.unavailable || !p.from) return null;
  const gitDir = gitDirOf(task);
  if (!gitDir) return null;
  let to = p.to;
  if (p.toLive) {
    const shot = await snapshotTree(task.cwd, dirOf(dataRoot), git);
    if ("error" in shot) return null;
    to = shot.tree;
  }
  const [patch, files] = await Promise.all([
    git(["-C", gitDir, "diff-tree", "-r", "-p", "--no-renames", p.from, to!]),
    treeFiles(gitDir, p.from, to!, git),
  ]);
  if (patch.code !== 0 || !files) return null;
  const truncated = patch.stdout.length > DIFF_CAP;
  return { text: truncated ? patch.stdout.slice(0, DIFF_CAP) + "\n…(截断)" : patch.stdout, files, truncated };
}

/** 测试用 */
export function resetTurnSnapshotCachesForTest(): void { filesCache.clear(); prunedAt.clear(); }

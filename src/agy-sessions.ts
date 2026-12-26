// Antigravity（agy CLI + Antigravity App 桌面端）外部会话：旁观、收割与 CLI 接管，对齐 CC / Codex 会话。
// CLI 数据落在 ~/.gemini/antigravity-cli/，App 数据落在 ~/.gemini/antigravity/：
// 会话正文位于 <root>/brain/<id>/.system_generated/logs/transcript.jsonl，
// 元数据（workspace / title / status / 子代理层级）落在 <root>/conversation_summaries.db，
// 活跃占用锁在 <root>/presence/<id>.lock（flock 独占锁，进程活着即持锁、退出即释锁）。
// App 桌面端会话使用稳定 ID `agy:app:<id>` 并标记 readOnly=true（阶段一仅只读旁观与收割，不碰共享 Hub LS 锁）。
import { observationWindow } from "./observation-window.ts";
import { Database } from "bun:sqlite";
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync, type Stats } from "fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import type { CcMessage, CcSessionMeta } from "./cc-sessions.ts";
import { agyRootDir, agySessionRoots, type AgySessionSource } from "./host-homes.ts";
import { isWithinDataDir } from "./internal-path.ts";
import { formatAskToolBrief, normalizeAskQuestions, unquoteTranscriptToolArgs } from "./ask-questions.ts";
import { normalizeAgyToolCall } from "./providers/agy/protocol.ts";
import { loadAgyFullContentByStep, unwrapAgyUserContent } from "./providers/agy/transcript.ts";
import { humanText, sessionTitle } from "./session-head.ts";
import { DATA, log } from "./util.ts";

export type { AgySessionSource };
export type AgySessionRootsInput = string | ReadonlyArray<readonly [AgySessionSource, string]>;
export const AGY_APP_READONLY_REASON = "Antigravity App 会话目前仅支持只读旁观与收割，暂不支持接管续聊";

const AGY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const STABLE_ID_RE = /^agy:(?:(app):)?([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const RUNNING_STALE_MS = 10 * 60_000;
const ACTIVE_MTIME_MS = 120_000;

export interface AgyMeta extends CcSessionMeta {
  kind: "agy";
  conversationId: string;
  source: AgySessionSource;
}

interface AgySummaryRow {
  title: string;
  cwd: string;
  status: string;
  lastModifiedMs: number;
  isSubagent: boolean;
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

type FlockLib = { symbols: { flock(fd: number, op: number): number } };
let flockLib: FlockLib | null | undefined;
function getFlockLib(): FlockLib | null {
  if (flockLib !== undefined) return flockLib;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    flockLib = null;
    return null;
  }
  try {
    flockLib = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    }) as unknown as FlockLib;
  } catch {
    flockLib = null;
  }
  return flockLib;
}

/** 探测 ~/.gemini/antigravity-cli/presence/<id>.lock 是否被其他 agy 进程持有 flock。
 *  返回 true=明确被锁，false=锁文件存在但空闲（无人附着），null=锁文件不存在或平台不支持探测。 */
export function isAgyPresenceLocked(conversationId: string, root = agyRootDir()): boolean | null {
  if (!validConversationId(conversationId)) return null;
  const lockPath = join(root, "presence", `${conversationId}.lock`);
  if (!existsSync(lockPath)) return null;
  const lib = getFlockLib();
  if (!lib) return null;
  let fd = -1;
  try {
    fd = openSync(lockPath, "r");
    const r = lib.symbols.flock(fd, LOCK_EX | LOCK_NB);
    if (r === 0) {
      lib.symbols.flock(fd, LOCK_UN);
      return false;
    }
    return true;
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function validConversationId(id: string): boolean {
  return AGY_ID_RE.test(id) && !id.includes("..");
}

function readBytes(path: string, from: number, len: number): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, from);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function parseWorkspaceUri(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("file://")) {
    try { return fileURLToPath(s); } catch { return ""; }
  }
  return isAbsolute(s) ? s : "";
}

function parseWorkspaceUrisJson(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return "";
    for (const item of arr) {
      if (typeof item !== "string") continue;
      const dir = parseWorkspaceUri(item);
      if (dir) return dir;
    }
  } catch { /* ignore */ }
  return "";
}

function parseSummaryTime(raw: unknown): number {
  if (typeof raw !== "string" || !raw.trim()) return 0;
  // SQLite 存的格式如 "2026-11-27 08:27:45.731569+00:00"
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

function openSummaryDb(root: string): Database | null {
  const dbPath = join(root, "conversation_summaries.db");
  if (!existsSync(dbPath)) return null;
  try {
    return new Database(dbPath, { readonly: true });
  } catch {
    // Antigravity 的 conversation_summaries.db 为 WAL 模式（文件头 readVer=2）；
    // 上次写连接关闭并清掉 -wal/-shm 后，SQLITE_OPEN_READONLY 因无权创建 -shm 会报 unable to open database file。
    // 当不存在非空 -wal 时，数据已完整落回主库文件，改用 file: URI + immutable=1 只读打开。
    try {
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath) && statSync(walPath).size > 0) return null;
      const uri = pathToFileURL(dbPath);
      uri.searchParams.set("immutable", "1");
      return new Database(uri.href, { readonly: true });
    } catch {
      return null;
    }
  }
}

function readSummaryMap(root: string): Map<string, AgySummaryRow> {
  const out = new Map<string, AgySummaryRow>();
  const db = openSummaryDb(root);
  if (!db) return out;
  let stmt: ReturnType<Database["query"]> | null = null;
  try {
    stmt = db.query(
      "SELECT conversation_id, title, workspace_uris, status, last_modified_time, parent_conversation_id, nesting_depth FROM conversation_summaries",
    );
    const rows = stmt.all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id : "";
      if (!id) continue;
      const parent = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
      const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : Number(row.nesting_depth || 0);
      out.set(id, {
        title: typeof row.title === "string" ? row.title.trim() : "",
        cwd: parseWorkspaceUrisJson(row.workspace_uris),
        status: typeof row.status === "string" ? row.status : "",
        lastModifiedMs: parseSummaryTime(row.last_modified_time),
        isSubagent: !!parent || depth > 0,
      });
    }
  } catch {
    /* DB 版本不兼容/临时锁竞争时降级到 history.jsonl + transcript */
  } finally {
    try { stmt?.finalize(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
  }
  return out;
}

function readSummaryOne(root: string, conversationId: string): AgySummaryRow | null {
  const db = openSummaryDb(root);
  if (!db) return null;
  let stmt: ReturnType<Database["query"]> | null = null;
  try {
    stmt = db.query(
      "SELECT conversation_id, title, workspace_uris, status, last_modified_time, parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
    );
    const row = stmt.get(conversationId) as Record<string, unknown> | null;
    if (!row) return null;
    const parent = typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
    const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : Number(row.nesting_depth || 0);
    return {
      title: typeof row.title === "string" ? row.title.trim() : "",
      cwd: parseWorkspaceUrisJson(row.workspace_uris),
      status: typeof row.status === "string" ? row.status : "",
      lastModifiedMs: parseSummaryTime(row.last_modified_time),
      isSubagent: !!parent || depth > 0,
    };
  } catch {
    return null;
  } finally {
    try { stmt?.finalize(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
  }
}

function readHistoryWorkspaces(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const file = join(root, "history.jsonl");
  if (!existsSync(file)) return out;
  try {
    const size = statSync(file).size;
    if (!size) return out;
    const cap = 512 * 1024;
    const from = Math.max(0, size - cap);
    let raw = readBytes(file, from, size - from);
    if (from > 0) raw = raw.slice(raw.indexOf("\n") + 1);
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const id = typeof row?.conversationId === "string" ? row.conversationId : "";
        const ws = typeof row?.workspace === "string" ? row.workspace : "";
        if (id && ws && isAbsolute(ws)) out.set(id, ws);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out;
}

/** 从头部 chunk 提取首条真实人话（纯函数，单测在 agy-sessions.test.ts） */
export function scanAgyHead(head: string): { firstUser: string } {
  let firstUser = "";
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === "USER_INPUT" && typeof e.content === "string") {
      const text = humanText(unwrapAgyUserContent(e.content)).slice(0, 120);
      if (text) { firstUser = text; break; }
    }
  }
  return { firstUser };
}

const headCache = new Map<string, { version: string; firstUser: string }>();
function headFirstUser(path: string, stat = statSync(path)): string {
  const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const hit = headCache.get(path);
  if (hit?.version === version) return hit.firstUser;
  let { firstUser } = scanAgyHead(readBytes(path, 0, Math.min(64 * 1024, stat.size)));
  if (!firstUser && stat.size > 64 * 1024) {
    firstUser = scanAgyHead(readBytes(path, 0, Math.min(512 * 1024, stat.size))).firstUser;
  }
  if (headCache.size > 2000) headCache.clear();
  headCache.set(path, { version, firstUser });
  return firstUser;
}

function isRunningSummary(summary: AgySummaryRow | null | undefined, mtimeMs: number, now = Date.now()): boolean {
  if (!summary || summary.status !== "CASCADE_RUN_STATUS_RUNNING") return false;
  return now - Math.max(mtimeMs, summary.lastModifiedMs) < RUNNING_STALE_MS;
}

/** 判定外部 agy 会话是否正在执行轮次（真正写入中）。
 *  注意：agy 交互终端只要窗口没关就会一直持有 presence/<id>.lock，哪怕已空闲数小时（CASCADE_RUN_STATUS_IDLE）；
 *  旁观列表的 active 与接管前置校验只拦「正在跑轮次」，空闲持锁的终端在真正接管时由 releaseIdleAgyPresence 优雅退出释锁。 */
export function isAgyTurnRunning(
  conversationId: string,
  root = agyRootDir(),
  opts: { strictLockOnly?: boolean; mtimeMs?: number; summary?: AgySummaryRow | null; locked?: boolean | null; now?: number } = {},
): boolean {
  if (!validConversationId(conversationId)) return false;
  const now = opts.now ?? Date.now();
  const locked = opts.locked !== undefined ? opts.locked : isAgyPresenceLocked(conversationId, root);
  if (locked === false) return false;
  const summary = opts.summary !== undefined ? opts.summary : readSummaryOne(root, conversationId);
  const mtimeMs = opts.mtimeMs ?? (() => {
    try { return statSync(transcriptPathFor(root, conversationId)).mtimeMs; } catch { return 0; }
  })();
  if (isRunningSummary(summary, mtimeMs, now)) return true;
  if (summary && summary.status && summary.status !== "CASCADE_RUN_STATUS_RUNNING") return false;
  if (opts.strictLockOnly) return false;
  return mtimeMs > 0 && now - mtimeMs < ACTIVE_MTIME_MS;
}

/** 结合 presence 锁与运行态判定会话是否仍被外部进程附着或正在运行。 */
export function isAgySessionExternallyActive(conversationId: string, root = agyRootDir(), opts: { strictLockOnly?: boolean; mtimeMs?: number; summary?: AgySummaryRow | null; now?: number } = {}): boolean {
  if (!validConversationId(conversationId)) return false;
  const locked = isAgyPresenceLocked(conversationId, root);
  if (locked === true) return true;
  return isAgyTurnRunning(conversationId, root, { ...opts, locked });
}

export interface AgyHolderProcess {
  pid: number;
  uid: number;
  comm: string;
  args: string;
}

export interface AgyLockReleaseOptions {
  isReleasableHolder?: (proc: AgyHolderProcess) => boolean;
}

function defaultIsReleasableHolder(proc: AgyHolderProcess): boolean {
  const commBin = basename(proc.comm.trim());
  const tokens = proc.args.trim().split(/\s+/).filter(Boolean);
  const argBin = tokens[0] ? basename(tokens[0]) : "";
  if (commBin !== "agy" && argBin !== "agy") return false;
  if (proc.comm.includes(".app/Contents/MacOS/") || proc.args.includes(".app/Contents/MacOS/")) return false;
  if (tokens[1] === "acp") return false;
  return true;
}

async function execCapture(cmd: string[]): Promise<{ code: number; stdout: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const [stdout, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout };
  } catch {
    return { code: 1, stdout: "" };
  }
}

async function ancestorPids(startPid = process.pid): Promise<Set<number>> {
  const out = new Set<number>();
  let cur = startPid;
  for (let i = 0; i < 32 && Number.isSafeInteger(cur) && cur > 1 && !out.has(cur); i++) {
    out.add(cur);
    const { code, stdout } = await execCapture(["ps", "-p", String(cur), "-o", "ppid="]);
    if (code !== 0) break;
    const ppid = parseInt(stdout.trim(), 10);
    if (!Number.isSafeInteger(ppid) || ppid <= 1) break;
    cur = ppid;
  }
  return out;
}

async function findLockHolderPids(lockPath: string): Promise<number[]> {
  const lsofBin = existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
  const { stdout } = await execCapture([lsofBin, "-n", "-P", "-F", "pc", "--", lockPath]);
  const pids = new Set<number>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("p")) continue;
    const pid = parseInt(line.slice(1).trim(), 10);
    if (Number.isSafeInteger(pid) && pid > 1) pids.add(pid);
  }
  return [...pids];
}

async function inspectProcess(pid: number): Promise<AgyHolderProcess | null> {
  const [commRes, argsRes] = await Promise.all([
    execCapture(["ps", "-p", String(pid), "-o", "comm="]),
    execCapture(["ps", "-p", String(pid), "-o", "uid=,args="]),
  ]);
  if (commRes.code !== 0 || argsRes.code !== 0) return null;
  const comm = commRes.stdout.trim();
  const m = /^\s*(\d+)\s+(.*)$/.exec(argsRes.stdout.trim());
  if (!comm || !m) return null;
  const uid = parseInt(m[1]!, 10);
  if (!Number.isSafeInteger(uid)) return null;
  return { pid, uid, comm, args: m[2]!.trim() };
}

async function waitUnlocked(conversationId: string, root: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isAgyPresenceLocked(conversationId, root) !== true) return true;
    await Bun.sleep(40);
  }
  return isAgyPresenceLocked(conversationId, root) !== true;
}

/** 接管前释放外部空闲的终端 agy 进程所持有的 presence/<id>.lock：
 *  - 若该会话正在跑轮次（RUNNING），绝不强杀，直接抛 SESSION_EXTERNAL_ACTIVE；
 *  - 若锁由非终端 agy CLI（如桌面端 App、当前进程祖先链、acp 宿主）持有，也拒绝强杀并提示先手动关闭；
 *  - 若确认为本用户下空闲的外部终端 agy CLI，发送 SIGTERM → SIGHUP → SIGKILL 等待释锁。 */
export async function releaseIdleAgyPresence(
  conversationId: string,
  root = agyRootDir(),
  opts: AgyLockReleaseOptions = {},
): Promise<{ releasedPids: number[] }> {
  if (!validConversationId(conversationId)) return { releasedPids: [] };
  const locked = isAgyPresenceLocked(conversationId, root);
  if (locked !== true) {
    if (isAgyTurnRunning(conversationId, root, { strictLockOnly: true, locked })) {
      throw Object.assign(new Error("该 Antigravity 会话正在其他终端运行，等本轮结束后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
    }
    return { releasedPids: [] };
  }
  if (isAgyTurnRunning(conversationId, root, { locked: true })) {
    throw Object.assign(new Error("该 Antigravity 会话正在其他终端运行，等本轮结束后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }

  const lockPath = join(root, "presence", `${conversationId}.lock`);
  const pids = await findLockHolderPids(lockPath);
  if (!pids.length) {
    if (isAgyPresenceLocked(conversationId, root) !== true) return { releasedPids: [] };
    throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }

  const ancestors = await ancestorPids(process.pid);
  if (pids.some((pid) => ancestors.has(pid))) {
    throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }

  const myUid = typeof process.getuid === "function" ? process.getuid() : -1;
  const check = opts.isReleasableHolder ?? defaultIsReleasableHolder;
  const holders: AgyHolderProcess[] = [];
  for (const pid of pids) {
    const info = await inspectProcess(pid);
    if (!info) continue;
    if (myUid >= 0 && info.uid !== myUid) {
      throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
    }
    if (!check(info)) {
      throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
    }
    holders.push(info);
  }
  if (!holders.length) {
    if (isAgyPresenceLocked(conversationId, root) !== true) return { releasedPids: [] };
    throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }

  // 发信号前再核对一次是否刚刚开始跑新轮次
  if (isAgyTurnRunning(conversationId, root, { locked: true })) {
    throw Object.assign(new Error("该 Antigravity 会话正在其他终端运行，等本轮结束后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }

  const signalAll = (sig: NodeJS.Signals) => {
    for (const h of holders) {
      try { process.kill(h.pid, sig); } catch { /* ESRCH: 已退出 */ }
    }
  };
  signalAll("SIGTERM");
  if (!(await waitUnlocked(conversationId, root, 1_200))) {
    signalAll("SIGHUP");
    if (!(await waitUnlocked(conversationId, root, 600))) {
      signalAll("SIGKILL");
      await waitUnlocked(conversationId, root, 700);
    }
  }
  if (isAgyPresenceLocked(conversationId, root) === true) {
    throw Object.assign(new Error("该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管"), { code: "SESSION_EXTERNAL_ACTIVE" });
  }
  clearAgyListCache();
  const releasedPids = holders.map((h) => h.pid);
  log(`agy takeover [${conversationId}]: 已关闭空闲外部终端 agy (${releasedPids.join(",")})`);
  return { releasedPids };
}

function transcriptPathFor(root: string, conversationId: string): string {
  const brain = join(root, "brain");
  const full = normalize(join(brain, conversationId, ".system_generated", "logs", "transcript.jsonl"));
  const rel = relative(brain, full);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("非法 Antigravity 会话 id");
  return full;
}

export function parseAgyStableId(stableId: string): { source: AgySessionSource; conversationId: string } | null {
  const match = STABLE_ID_RE.exec(stableId);
  if (!match) return null;
  const conversationId = match[2]!;
  if (!validConversationId(conversationId)) return null;
  return { source: match[1] === "app" ? "app" : "cli", conversationId };
}

function resolveAgyRoots(roots?: AgySessionRootsInput): ReadonlyArray<readonly [AgySessionSource, string]> {
  if (!roots) return agySessionRoots();
  if (typeof roots === "string") return [["cli", roots]];
  return roots;
}

function buildMeta(
  conversationId: string,
  path: string,
  st: Stats,
  summary: AgySummaryRow | null,
  historyCwd: string,
  root: string,
  source: AgySessionSource = "cli",
): AgyMeta {
  const cwd = summary?.cwd || historyCwd || "";
  const project = cwd
    ? cwd.split(/[\\/]/).filter(Boolean).pop() || cwd
    : source === "app" ? "antigravity-app" : "agy";
  const firstUser = headFirstUser(path, st);
  const title = firstUser
    ? sessionTitle(firstUser, project)
    : summary?.title
      ? sessionTitle(summary.title, project)
      : sessionTitle("", project);
  const active = isAgyTurnRunning(conversationId, root, { mtimeMs: st.mtimeMs, summary });
  const id = source === "app" ? `agy:app:${conversationId}` : `agy:${conversationId}`;
  const meta: AgyMeta & { _path: string } = {
    kind: "agy",
    id,
    conversationId,
    source,
    ...(source === "app" ? { readOnly: true, readOnlyReason: AGY_APP_READONLY_REASON } : {}),
    cwd,
    project,
    title,
    firstUser,
    mtime: Math.floor(st.mtimeMs),
    size: st.size,
    active,
    _path: path,
  };
  return meta;
}

/** 绕过列表缓存的精确单文件检查，供安全敏感的接管凭证签发与核销使用 */
export function inspectAgySessionFile(path: string, conversationId: string, root = agyRootDir(), source: AgySessionSource = "cli"): AgyMeta {
  if (!validConversationId(conversationId)) throw new Error("Antigravity 会话 id 非法");
  const st = statSync(path);
  const summary = readSummaryOne(root, conversationId);
  if (summary?.isSubagent) throw new Error("子代理内部会话不支持接管");
  const historyCwd = summary?.cwd ? "" : (readHistoryWorkspaces(root).get(conversationId) || "");
  return buildMeta(conversationId, path, st, summary, historyCwd, root, source);
}

function listAgySessionsInRoot(limit: number, source: AgySessionSource, resolvedRoot: string): AgyMeta[] {
  const brain = join(resolvedRoot, "brain");
  if (!existsSync(brain)) return [];

  const files: { conversationId: string; path: string; st: Stats }[] = [];
  let entries: string[];
  try { entries = readdirSync(brain); } catch { return []; }
  for (const name of entries) {
    if (!validConversationId(name)) continue;
    const p = join(brain, name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = statSync(p);
      if (!st.isFile() || !st.size) continue;
      files.push({ conversationId: name, path: p, st });
    } catch { /* transcript 不存在或竞态 */ }
  }
  files.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);

  const summaries = readSummaryMap(resolvedRoot);
  let historyMap: Map<string, string> | null = null;
  const items: AgyMeta[] = [];
  for (const x of files.slice(0, Math.max(limit * 4, 80))) {
    if (items.length >= limit) break;
    try {
      const summary = summaries.get(x.conversationId) ?? null;
      if (summary?.isSubagent) continue;
      let historyCwd = "";
      if (!summary?.cwd) {
        historyMap ??= readHistoryWorkspaces(resolvedRoot);
        historyCwd = historyMap.get(x.conversationId) || "";
      }
      const cwd = summary?.cwd || historyCwd || "";
      if (cwd && isWithinDataDir(cwd, DATA)) continue;
      items.push(buildMeta(x.conversationId, x.path, x.st, summary, historyCwd, resolvedRoot, source));
    } catch { /* 单文件坏不影响整体列表 */ }
  }
  return items;
}

let listCache: { at: number; key: string; limit: number; items: AgyMeta[] } | null = null;

/** 扫描外部 Antigravity 会话（默认同时扫描 cli 与 app 两个目录，每个来源各取最多 limit 条再按 mtime 合并，避免 CLI 自身任务挤掉 App 会话） */
export function listAgySessions(limit = 30, roots?: AgySessionRootsInput): AgyMeta[] {
  const cacheable = !roots;
  const resolvedRoots = resolveAgyRoots(roots);
  const key = resolvedRoots.map(([source, dir]) => `${source}:${dir}`).join("\0");
  if (cacheable && listCache && listCache.key === key && listCache.limit === limit && Date.now() - listCache.at < 15_000) {
    return listCache.items;
  }

  const seen = new Set<string>();
  const items: AgyMeta[] = [];
  for (const [source, dir] of resolvedRoots) {
    for (const meta of listAgySessionsInRoot(limit, source, dir)) {
      if (seen.has(meta.id)) continue;
      seen.add(meta.id);
      items.push(meta);
    }
  }
  items.sort((a, b) => b.mtime - a.mtime);
  if (cacheable) listCache = { at: Date.now(), key, limit, items };
  return items;
}

/** 精确按稳定 id（agy:<conversationId> 或 agy:app:<conversationId>）查磁盘最新状态，不依赖列表缓存和窗口上限 */
export function findAgySessionFresh(stableId: string, roots?: AgySessionRootsInput): { meta: AgyMeta; path: string } | null {
  const parsed = parseAgyStableId(stableId);
  if (!parsed) return null;
  const resolvedRoots = resolveAgyRoots(roots);
  const matched = resolvedRoots.find(([source]) => source === parsed.source);
  if (!matched) return null;
  const [source, root] = matched;
  let path: string;
  try { path = transcriptPathFor(root, parsed.conversationId); } catch { return null; }
  if (!existsSync(path)) return null;
  try {
    const meta = inspectAgySessionFile(path, parsed.conversationId, root, source);
    if (meta.cwd && isWithinDataDir(meta.cwd, DATA)) return null;
    return { meta, path };
  } catch {
    return null;
  }
}

export function agySessionPath(stableId: string, roots?: AgySessionRootsInput): string {
  const found = findAgySessionFresh(stableId, roots);
  if (found) return found.path;
  throw new Error("Antigravity 会话不存在（刷新后再试）");
}

function agyToolBrief(input: Record<string, unknown>): string {
  if (Array.isArray(input.questions)) {
    const qs = normalizeAskQuestions(input);
    if (qs) return formatAskToolBrief(qs);
  }
  const v = input.command || input.file_path || input.path || input.pattern || input.url
    || input.query || input.toolSummary || input.Prompt || input.Description || "";
  return String(v).replace(/\s+/g, " ").slice(0, 160);
}

/** 按字节增量读 agy transcript.jsonl，与 CC / Codex 旁观语义一致 */
export function readAgyMessages(path: string, after = 0, before?: number, fullText = false) {
  const { text, offset, start, skipped } = observationWindow(path, after, before);
  const truncated = after === 0 && start > 0;
  const messages: CcMessage[] = [];
  let fullByStep: Map<number, string> | null = null;
  const resolveContent = (e: any): string => {
    if (Array.isArray(e?.truncated_fields) && e.truncated_fields.includes("content") && Number.isInteger(e?.step_index)) {
      fullByStep ??= loadAgyFullContentByStep(join(dirname(path), "transcript_full.jsonl"));
      const full = fullByStep.get(e.step_index);
      if (typeof full === "string" && full) return full;
    }
    return typeof e?.content === "string" ? e.content : "";
  };
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const ts = typeof e?.created_at === "string" ? e.created_at : undefined;
    if (e?.type === "USER_INPUT" && typeof e.content === "string") {
      const value = unwrapAgyUserContent(resolveContent(e));
      if (value) messages.push({ role: "user", text: fullText ? value : value.slice(0, 32_000), ...(ts ? { ts } : {}) });
    } else if (e?.type === "PLANNER_RESPONSE") {
      const content = resolveContent(e);
      if (content.trim()) {
        messages.push({ role: "assistant", text: fullText ? content.trim() : content.trim().slice(0, 32_000), ...(ts ? { ts } : {}) });
      }
      if (Array.isArray(e.tool_calls)) {
        for (let idx = 0; idx < e.tool_calls.length; idx++) {
          const call = e.tool_calls[idx];
          if (!call || typeof call !== "object") continue;
          const args = unquoteTranscriptToolArgs(call.args);
          const norm = normalizeAgyToolCall(call.name, args);
          const askQuestions = norm.toolName === "AskUserQuestion" ? normalizeAskQuestions(norm.input) : null;
          const askId = typeof call.id === "string" && call.id.trim() ? call.id.trim().slice(0, 128) : `agy-ask-${e.step_index ?? messages.length}-${idx}`;
          messages.push({
            role: "tool",
            name: norm.toolName,
            text: askQuestions ? formatAskToolBrief(askQuestions) : agyToolBrief(norm.input),
            ...(askQuestions ? { askUser: { id: askId, questions: askQuestions } } : {}),
            ...(ts ? { ts } : {}),
          });
        }
      }
    } else if (e?.type === "GENERIC" && e?.error) {
      const errText = typeof e.error === "string" ? e.error : typeof e.error?.message === "string" ? e.error.message : JSON.stringify(e.error);
      if (errText.trim()) messages.push({ role: "system", name: "error", text: `⚠️ ${errText.trim().slice(0, 300)}`, ...(ts ? { ts } : {}) });
    }
  }
  if (skipped) messages.push({ role: "system", name: "warning", text: "单条记录过大，已跳过" });
  return { messages, offset, truncated, ...(truncated ? { before: start } : {}) };
}

export function clearAgyListCache(): void {
  listCache = null;
}

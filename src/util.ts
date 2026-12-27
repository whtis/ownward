import { readFileSync, mkdirSync, existsSync, renameSync, statSync, watch, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import { resolveSpawnCommand } from "./spawn-command.ts";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
function runtimeSourceRoot(): string {
  if (process.env.OWNWARD_SOURCE_ROOT) return resolve(expandHome(process.env.OWNWARD_SOURCE_ROOT));
  try { const manifest=JSON.parse(readFileSync(join(ROOT,"release.json"),"utf8"));if(typeof manifest.sourceRoot==="string"&&manifest.sourceRoot)return resolve(manifest.sourceRoot); } catch {}
  return ROOT;
}
export const SOURCE_ROOT = runtimeSourceRoot();
export const CONFIG_ROOT = process.env.OWNWARD_CONFIG_ROOT ? expandHome(process.env.OWNWARD_CONFIG_ROOT) : ROOT;
// 测试/故障演练可把整个运行时数据面隔离到临时目录；生产未设置时仍固定为仓库 data/。
export const DATA = process.env.OWNWARD_DATA_ROOT ? expandHome(process.env.OWNWARD_DATA_ROOT) : join(SOURCE_ROOT, "data");

export function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/** 配置分层：config.default.json（进 git，无个人信息）← config.json（本机，gitignored）覆盖。
 *  递归合并，只合对象；数组和标量整个替换（watchlist 这类语义是「换掉」不是「追加」）。 */
export function mergeDeep(base: any, over: any): any {
  if (!over || typeof over !== "object" || Array.isArray(over)) return over === undefined ? base : over;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) && base?.[k] && typeof base[k] === "object" && !Array.isArray(base[k])
      ? mergeDeep(base[k], v)
      : v;
  }
  return out;
}

/** 旧工作日开关仅在本层没有频率时生效，必须在合并前解析，否则内置 weekly 会遮住本机的旧设置。 */
export function resolveConfigLayer(layer: Record<string, any>): Record<string, any> {
  const git = layer.gitHygiene;
  if (git?.weekdaysOnly === true && git.frequency === undefined) {
    return { ...layer, gitHygiene: { ...git, frequency: "weekdays" } };
  }
  return layer;
}

export function loadConfigFiles(
  defaultFile: string,
  localFile: string,
  overlayFile?: string | null,
): { config: Record<string, any>; local: Record<string, any>; overlay: Record<string, any> } {
  const def = JSON.parse(readFileSync(defaultFile, "utf8"));
  let local: any = {};
  try {
    local = JSON.parse(readFileSync(localFile, "utf8"));
  } catch (e: any) {
    // 文件不存在 = 还没跑 install.sh，用默认值跑（能起来但只有本地功能）；
    // 存在但 JSON 坏了必须炸，否则用户改错一个逗号会静默回落到默认配置
    if (e?.code !== "ENOENT") throw new Error(`config.json 解析失败：${e.message}`);
  }
  let overlay: any = {};
  if (overlayFile) {
    try {
      overlay = JSON.parse(readFileSync(overlayFile, "utf8"));
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw new Error(`${overlayFile} 解析失败：${e.message}`);
    }
  }
  const baseMerged = mergeDeep(def, resolveConfigLayer(local));
  const merged = overlayFile ? mergeDeep(baseMerged, resolveConfigLayer(overlay)) : baseMerged;
  return { config: merged, local, overlay };
}

export function envConfigOverlayFile(): string | null {
  const raw = (process.env.OWNWARD_CONFIG_OVERLAY || process.env.OWNWARD_V4_OVERLAY || "").trim();
  return raw ? expandHome(raw) : null;
}

const DEFAULT_CONFIG_FILE = join(ROOT, "config.default.json");
const LOCAL_CONFIG_FILE = join(CONFIG_ROOT, "config.json");
const loadedConfig = loadConfigFiles(DEFAULT_CONFIG_FILE, LOCAL_CONFIG_FILE, envConfigOverlayFile());
export function resolveTimezone(raw?: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (s && s !== "auto") {
    try {
      new Intl.DateTimeFormat("en", { timeZone: s });
      return s;
    } catch { /* 非法时区退回系统本地 IANA 时区 */ }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const cfg = loadedConfig.config;
/** 未合并的 config.json（或叠加后的本地覆盖），仅用于需要判断本机显式覆盖来源的控制面。 */
export const localCfg = loadedConfig.local;
export let TZ: string = resolveTimezone(cfg.timezone);

const configReloadListeners = new Set<() => void>();
export function onConfigReload(listener: () => void): () => void {
  configReloadListeners.add(listener);
  return () => { configReloadListeners.delete(listener); };
}

export function writeFileAtomic(file: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, file);
}

/** 热重载本机 config.json，就地更新导出的 cfg / localCfg 对象引用（无需重启 daemon）。 */
export function reloadConfig(
  defaultFile = DEFAULT_CONFIG_FILE,
  localFile = LOCAL_CONFIG_FILE,
  overlayFile = envConfigOverlayFile(),
): { config: Record<string, any>; local: Record<string, any>; overlay: Record<string, any> } {
  const next = loadConfigFiles(defaultFile, localFile, overlayFile);
  for (const k of Object.keys(cfg)) delete cfg[k];
  Object.assign(cfg, next.config);
  for (const k of Object.keys(localCfg)) delete localCfg[k];
  Object.assign(localCfg, next.local);
  TZ = resolveTimezone(cfg.timezone);
  dtFmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: TZ,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hour12: false,
  });
  for (const fn of configReloadListeners) {
    try { fn(); } catch { /* listener 错误不阻断重载 */ }
  }
  return next;
}

let configWatchStarted = false;
export function startConfigWatch(): void {
  if (configWatchStarted) return;
  configWatchStarted = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const triggerReload = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try { reloadConfig(); } catch (e) { log(`config hot-reload skipped: ${e instanceof Error ? e.message : e}`); }
    }, 80);
  };
  const watchTarget = (dir: string, targetFile: string) => {
    if (!existsSync(dir)) return;
    try {
      watch(dir, (_, filename) => {
        if (filename && filename !== targetFile) return;
        triggerReload();
      }).unref?.();
    } catch { /* watch 不可用时仅靠 API 写后同步 reloadConfig */ }
  };
  watchTarget(CONFIG_ROOT, "config.json");
  const overlay = envConfigOverlayFile();
  if (overlay) {
    const ovDir = dirname(overlay);
    const ovBase = overlay.slice(ovDir.length + 1);
    watchTarget(ovDir, ovBase);
  }
}

export function log(...args: unknown[]) {
  console.log(fmt(new Date(), "datetime"), ...args);
}

// Intl.DateTimeFormat 构造很贵（ICU 初始化），模块级单例——每条日志都要走这里
let dtFmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ,
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  hour12: false,
});

export function fmt(d: Date, kind: "date" | "time" | "datetime"): string {
  const parts = dtFmt.format(d); // sv-SE → "2026-07-16 14:03:05"
  const [date, time] = parts.split(" ");
  if (kind === "date") return date;
  if (kind === "time") return time.slice(0, 5);
  return `${date} ${time}`;
}

// 配置热加载只改变下一次启动的端口。MCP 授权、任务回调和本机链接必须指向当前监听地址。
// Bun 在 stop() 后把 port 置为 0；保留 server 引用而非端口快照，也覆盖 port: 0 动态分配的场景。
let dashboardServer: { readonly port: number } | undefined;
export function registerDashboardServer(server: { readonly port: number }): void {
  dashboardServer = server;
}
export function dashboardPort(): number {
  return dashboardServer?.port || cfg.dashboard?.port || 4517;
}

/** 工作台地址。飞书卡片上的按钮会在手机上点开，localhost 到不了——
 *  配了 notify.workbenchUrl（外网隧道地址）就用它，没配就退回本机地址（至少在电脑上能点）。 */
/** 任务深链。W5 起 / 是新前端：地址只有 ?tab=&item=&view= 一种形状（web/src/route.ts）。
 *  已经发出去的旧链接（旧 tasks 页的 session= 深链）由 web/src/legacy-route.ts 的映射表接住，别再拼旧形状 */
export function taskLink(taskId: string): string { return workbenchUrl(`/?tab=work&item=${encodeURIComponent(taskId)}&view=chat`); }
export function workbenchUrl(path = "/"): string {
  const base = String(cfg.notify?.workbenchUrl || "").replace(/\/+$/, "") || `http://localhost:${dashboardPort()}`;
  return path.startsWith("/") ? base + path : `${base}/${path}`;
}

export function inQuietHours(d = new Date()): boolean {
  const t = fmt(d, "time");
  const { start, end } = cfg.quietHours || {};
  if (!start || !end) return false;
  return start > end ? t >= start || t < end : t >= start && t < end;
}

const STATE_FILE = join(DATA, "state.json");

// state.json 在热路径（例如每次 SSE snapshot）被频繁读取——
// 内存缓存 + mtime 校验：命中时零 I/O，跨进程写入（CLI）靠 mtime 变化感知
let stateCache: { data: Record<string, any>; mtimeMs: number } | null = null;

export function loadState(): Record<string, any> {
  try {
    const m = statSync(STATE_FILE).mtimeMs;
    if (stateCache && stateCache.mtimeMs === m) return stateCache.data;
    const data = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    stateCache = { data, mtimeMs: m };
    return data;
  } catch {
    return stateCache?.data ?? {};
  }
}

export function saveState(state: Record<string, any>) {
  mkdirSync(DATA, { recursive: true });
  // 原子写（tmp + rename）：避免读端读到半截 JSON
  const tmp = STATE_FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_FILE);
  try { stateCache = { data: state, mtimeMs: statSync(STATE_FILE).mtimeMs }; } catch { stateCache = null; }
}

/** 读-改-写收口：进程内走同一个缓存对象，消除 RMW 竞态窗口 */
export function updateState(mut: (s: Record<string, any>) => void) {
  const s = loadState();
  mut(s);
  saveState(s);
}

/** 按字节从文件尾读取，最多 maxBytes——日志类 API 禁止全量读 */
export function tailRead(path: string, maxBytes = 128 * 1024): string {
  const { openSync, readSync, closeSync } = require("fs") as typeof import("fs");
  const size = statSync(path).size;
  const chunk = Math.min(size, maxBytes);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(chunk);
    readSync(fd, buf, 0, chunk, size - chunk);
    let text = buf.toString("utf8");
    if (chunk < size) text = text.slice(text.indexOf("\n") + 1);
    return text;
  } finally {
    closeSync(fd);
  }
}

/**
 * launchd 只管把 stdout/stderr 一路追加到同一个文件，自己不轮转——日志会无限长到撑爆磁盘。
 * 超 maxBytes 就地截到尾部 keepBytes（同一个 inode 重写：launchd 手里的 fd 是 append 模式，
 * 写位置永远算到当前末尾，不会因为截断而写到空洞里，也不需要它重开文件）。
 */
export function rotateLogFile(file: string, maxBytes = 5 * 1024 * 1024, keepBytes = 512 * 1024): void {
  try {
    if (!existsSync(file) || statSync(file).size <= maxBytes) return;
    writeFileSync(file, `(rotated ${new Date().toISOString()})\n` + tailRead(file, keepBytes));
  } catch { /* 轮转失败不阻塞调用方 */ }
}

export interface RunResult { code: number; stdout: string; stderr: string; }

function quoteForPowerShell(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

const RUN_KILL_GRACE_MS = 1_500;
export async function run(
  cmd: string[],
  opts: { timeoutMs?: number; cwd?: string; env?: Record<string, string>; input?: string } = {},
): Promise<RunResult> {
  // Windows 从任务计划程序或隐藏进程启动时常没有 HOME；Codex CLI 依赖它定位登录态。
  // 显式补齐与 os.homedir() 一致的值，避免后台 Agent 看起来启动了、实际无法调用模型。
  const inheritedEnv = { ...process.env, HOME: process.env.HOME || homedir() };
  // Bun 在 Windows 直接执行位于含空格路径里的 .cmd/.bat 时会丢失首参数引号。
  // 经 PowerShell 逐参数单引号转义，npm 全局安装的 CLI（如 Codex）才能稳定启动。
  if (!cmd.length || !cmd[0]) {
    return { code: 127, stdout: "", stderr: "command not found" };
  }
  const mergedEnv = opts.env ? { ...inheritedEnv, ...opts.env } : inheritedEnv;
  const spawnCmd = resolveSpawnCommand(cmd, { env: mergedEnv });
  let proc: ReturnType<typeof Bun.spawn<"pipe" | "ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(spawnCmd, {
      cwd: opts.cwd ?? ROOT,
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts.input === undefined ? "ignore" : "pipe",
      env: mergedEnv,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stderr = /command not found/i.test(msg) ? msg : `${cmd[0]}: command not found (${msg})`;
    return { code: 127, stdout: "", stderr };
  }
  if (opts.input !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    proc.stdin.write(opts.input);
    proc.stdin.end();
  }
  let timedOut = false;
  let giveUp = () => {};
  const abandoned = new Promise<null>((resolve) => { giveUp = () => setTimeout(() => resolve(null), RUN_KILL_GRACE_MS); });
  const timer = opts.timeoutMs
    ? setTimeout(() => { timedOut = true; proc.kill(); giveUp(); }, opts.timeoutMs)
    : null;
  const finished = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // 杀了主进程不等于管道会关：git fetch 的 ssh 子进程还握着 stderr，超时能被拖到一分多钟（2026-10-30 实测 75s）。
  // 超时之后最多再等这么一小会儿，拿不到输出也如实回 124
  const done = await Promise.race([finished, abandoned]);
  if (timer) clearTimeout(timer);
  if (!done) return { code: 124, stdout: "", stderr: "" };
  const [stdout, stderr, code] = done;
  return { code: timedOut ? 124 : code, stdout, stderr };
}

export function ensureDir(p: string) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true });
}

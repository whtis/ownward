// Dashboard server：127.0.0.1 only。静态 UI + JSON API + SSE 实时流。
// SSE 靠 watch feed.jsonl 文件驱动——CLI 等外部进程写入的通知也能实时到达页面。
import { ensureApiToken } from "./api-token.ts";
import { assistantName } from "./assistant-name.ts";
import { assistantReplyEngine } from "./assistant.ts";
import { BRAND_FAVICON_LINK_TAG, PUBLIC_BRAND_ICON_PATHS } from "./brand-icon.ts";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, watch } from "fs";
import { createHash, createHmac, randomBytes } from "crypto";
import { hostname } from "os";
import { join, resolve, sep } from "path";
import { isIP } from "net";
import { loadTasks } from "./dispatch.ts";
import { FEED_FILE, readFeed } from "./feed.ts";
import { runHeartbeat } from "./heartbeat.ts";
import { notify } from "./notify.ts";
import { registerDesktopNotifier } from "./presence.ts";
import { queueSize } from "./spool.ts";
import { isDevDomainRoute, routeDevDomain } from "./dev-routes.ts";
import { runTriage } from "./triage.ts";
import { OWNWARD_DIR, VAULT_ROOT } from "./paths.ts";
import { DATA, ROOT, TZ, cfg, expandHome, fmt, loadState, log, onConfigReload, registerDashboardServer } from "./util.ts";
import { handleWorkbench } from "./workbench.ts";
import { invalidateWorkItemsCache, notifyWorkChanged, setWorkBroadcaster, workItemsSnapshot } from "./work-items.ts";
import { labsSnapshot } from "./labs.ts";
import { connectorSourceSnapshot } from "./connector-config.ts";
import { onboardingProgress, startOnboardingImports } from "./onboarding.ts";
import { routeConfig } from "./config/routes.ts";
import { routeSkills } from "./skills/routes.ts";
import { routeShifts } from "./shift/routes.ts";
import { routeReportDrafts } from "./report-drafts.ts";
import { routeLocalFiles } from "./local-files.ts";
import { localPanelRoute, routeLocalPanel } from "./plugins/local-panels.ts";
import { routePlugins } from "./plugins/loader.ts";
import { routePortfolio } from "./portfolio/index.ts";
import { highRiskMode, type HighRiskMode } from "./approval.ts";
import { privateGatePolicy, privateGateScript, privateShareViewer, shareLoginResponse } from "./share-viewer.ts";

/** 前端（web/，Preact + Bun 打包）的构建产物；见 scripts/build-web.ts。它就是 / */
export const WEB_DIST = join(ROOT, "web", "dist");
/** 新一代五端统一前端（web-next/，React 19 + Bun 打包）的构建产物；独立挂载于 /next，与 / 并存验证 */
export const WEB_NEXT_DIST = join(ROOT, "web-next", "dist");
/** 不经打包器、原样在根上提供的静态文件（皮肤 token style.css、英文词典 i18n-en.js / i18n.js、PWA 清单与图标、策略扩展页 strategy.html） */
export const WEB_PUBLIC = join(ROOT, "web", "public");
const UI_SESSION_COOKIE = "ownward_ui_session";
const sseClients = new Set<ReadableStreamDefaultController>();
const sseCleanups = new Map<ReadableStreamDefaultController, () => void>();
function dropSseClient(c: ReadableStreamDefaultController) {
  sseClients.delete(c);
  const cleanup = sseCleanups.get(c);
  if (cleanup) { sseCleanups.delete(c); cleanup(); }
}
export const CORE_API_PATHS = ["/api/state", "/api/feed", "/api/tasks", "/api/events"] as const;
export const SSE_EVENT_NAMES = ["state", "feed", "tasks", "inbox", "work", "decision", "onboarding"] as const;

let inboxRevision = 1;
export function broadcastInbox(reason?: string) {
  inboxRevision++;
  broadcast("inbox", { rev: inboxRevision, at: new Date().toISOString(), reason });
}
export function broadcastState() {
  broadcast("state", stateSnapshot());
}

export function formatSseEvent(event: typeof SSE_EVENT_NAMES[number], data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function shouldBroadcastTaskUpdate(method: string, pathname: string, response: Response | null): boolean {
  return method === "POST" && pathname === "/api/work" && response?.ok === true;
}

/** 派发默认值下发前把目录里的 `~` 展开成绝对路径。
 *  config 里写 `~/workspace` 便于迁移，但 /api/projects 的候选全是 realpath 绝对路径：
 *  网页目录框预填 `~/workspace` 后，datalist 按子串匹配一条都对不上，「最近目录」就像丢了；
 *  安卓/iOS 的候选 chip 也是按字符串相等判选中。展开只发生在下发这一步，不改配置文件。 */
export function dispatchDefaultsSnapshot(defaults: unknown): Record<string, unknown> {
  if (!defaults || typeof defaults !== "object") return {};
  const out = { ...(defaults as Record<string, unknown>) };
  const dir = typeof out.dir === "string" ? out.dir.trim() : "";
  if (dir) out.dir = expandHome(dir);
  return out;
}

/** 统一安全响应头：禁外源脚本/连接（限制数据外传面）+ 禁 iframe 内嵌（防点击劫持）。已自带响应头的不覆盖。 */
export function secureResponse(res: Response, _pathname?: string): Response {
  const h = res.headers;
  if (!h.has("X-Content-Type-Options")) h.set("X-Content-Type-Options", "nosniff");
  if (!h.has("X-Frame-Options")) h.set("X-Frame-Options", "DENY");
  if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "no-referrer");
  if ((h.get("Content-Type") || "").includes("text/html") && !h.has("Content-Security-Policy"))
    h.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; frame-src 'self' http://127.0.0.1:* http://localhost:*; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  return res;
}

const STATIC_MIME: Record<string, string> = {
  js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", html: "text/html; charset=utf-8",
  svg: "image/svg+xml", png: "image/png", ico: "image/x-icon", woff2: "font/woff2", webmanifest: "application/manifest+json",
  json: "application/json", map: "application/json",
};

export type WebStaticHit =
  | { kind: "file"; file: string; mime: string; shell?: true }
  | { kind: "missing-dist" };

/** 页面与静态资产的路由（纯函数，src/web-routes.test.ts 测）：
 *  - `/`、`/index.html`、`/library` → dist/index.html（Preact 旧版壳）
 *  - `/next`、`/next/` → nextDist/index.html（React 19 新一代跨端统一工作台壳）
 *  - `/next/<名>.<后缀>` 单段 → 先找 nextDist（main.js / boot.js / main.css / chunk-*.js），找不到再看 web/public/
 *  - `/<名>.<后缀>` 单段 → 先找 dist，找不到再看 web/public/；别的一律 null（404）
 *  单段文件名正则本身排除 / 和 ..；所有目录内再各做一次「解析后必须落在目录内」。dist 没建出来时回 missing-dist，不假装有页面。 */
export function webStaticRoute(pathname: string, opts: { distRoot?: string; nextDistRoot?: string; publicRoot?: string; exists?: (f: string) => boolean } = {}): WebStaticHit | null {
  const dist = opts.distRoot ?? WEB_DIST, nextDist = opts.nextDistRoot ?? WEB_NEXT_DIST, pub = opts.publicRoot ?? WEB_PUBLIC, exists = opts.exists ?? existsSync;
  if (pathname === "/" || pathname === "/index.html" || pathname === "/library" || pathname === "/library/") {
    const file = join(dist, "index.html");
    return exists(file) ? { kind: "file", file, mime: STATIC_MIME.html, shell: true } : { kind: "missing-dist" };
  }
  if (pathname === "/next" || pathname === "/next/" || pathname === "/next/library" || pathname === "/next/library/") {
    const file = join(nextDist, "index.html");
    return exists(file) ? { kind: "file", file, mime: STATIC_MIME.html, shell: true } : { kind: "missing-dist" };
  }
  const inside = (root: string, rel: string) => { const r = resolve(root), f = resolve(r, rel); return f.startsWith(r + sep) ? f : null; };
  if (pathname.startsWith("/next/")) {
    const sub = pathname.slice("/next/".length);
    const nm = /^([\w-][\w.-]*)\.(js|css|svg|png|ico|woff2|webmanifest|json|map)$/.exec(sub);
    if (!nm) return null;
    const inNext = inside(nextDist, sub);
    if (inNext && exists(inNext)) return { kind: "file", file: inNext, mime: STATIC_MIME[nm[2]] };
    const inPublic = inside(pub, sub);
    if (inPublic && exists(inPublic)) return { kind: "file", file: inPublic, mime: STATIC_MIME[nm[2]] };
    return null;
  }
  const m = /^([\w-][\w.-]*)\.(js|css|html|svg|png|ico|woff2|webmanifest|json|map)$/.exec(pathname.slice(1));
  if (!m) return null;
  const inDist = inside(dist, pathname.slice(1));
  if (inDist && m[2] !== "html" && exists(inDist)) return { kind: "file", file: inDist, mime: STATIC_MIME[m[2]] };
  const inPublic = inside(pub, pathname.slice(1));
  if (inPublic && exists(inPublic)) return { kind: "file", file: inPublic, mime: STATIC_MIME[m[2]] };
  return null;
}

/** 静态资产的缓存头（纯函数，src/web-routes.test.ts 测）：
 *  - chunk-<hash>.js：文件名是 Bun 按内容算的哈希（同名必同内容，scripts/build-web.ts 的分块说明），给一年 immutable——
 *    同一版本里切 tab / 刷新不再重下；框架那块不引别的 chunk，名字跨版本都不变，升级后也不用重下
 *  - 字体：周级缓存（大且几乎不变）
 *  - 其余（main.js / boot.js / main.css / web/public 里的）：no-cache，防 PWA 跑旧前端；调用方带 ETag，没变就回 304 */
export function webStaticCache(file: string): string {
  const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
  if (/^chunk-[a-z0-9]+\.js$/.test(name)) return "public, max-age=31536000, immutable";
  if (name.endsWith(".woff2")) return "public, max-age=604800";
  return "no-cache";
}

/** no-cache 资产的弱校验器：大小 + 修改时间（发版是整目录换新，内容变了这两样必有一个变；不用读文件算哈希） */
export const webStaticEtag = (st: { size: number; mtimeMs: number }) => `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;

export interface MacosReleaseMeta {
  ok: true;
  versionName: string;
  build: number;
  arch: string;
  minMacOS: string;
  notes: string;
  downloadUrl: string;
  releaseUrl: string;
  sha256: string;
  updateUrl?: string;
  updateSha256?: string;
  updateSizeBytes?: number;
  publishedAt?: string;
  minRequiredBuild?: number;
  forceUpdate: boolean;
}

export interface WindowsReleaseMeta {
  ok: true;
  versionName: string;
  build: number;
  arch: string;
  minWindows: string;
  notes: string;
  downloadUrl: string;
  releaseUrl: string;
  sha256: string;
  updateUrl?: string;
  updateSha256?: string;
  updateSizeBytes?: number;
  publishedAt?: string;
  minRequiredBuild?: number;
  forceUpdate: boolean;
}

const DEFAULT_MACOS_FEED_URL = "https://whtis.github.io/ownward/macos.json";
const DEFAULT_WINDOWS_FEED_URL = "https://whtis.github.io/ownward/windows.json";

function sameOriginUrl(a: URL, b: URL): boolean {
  const port = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");
  return a.protocol === b.protocol && a.hostname.toLowerCase() === b.hostname.toLowerCase() && port(a) === port(b);
}

function isTrustedDesktopAssetUrl(raw: string, feed: URL, feedUrl: string, defaultFeedUrl: string): boolean {
  try {
    const u = new URL(raw);
    const official = u.protocol === "https:" && u.hostname.toLowerCase() === "github.com" && u.pathname.startsWith("/whtis/ownward/releases/download/");
    const customSameOrigin = feedUrl !== defaultFeedUrl && sameOriginUrl(u, feed);
    return official || customSameOrigin;
  } catch {
    return false;
  }
}

/** 校验 macOS 桌面版更新源元数据：只接受官方 GitHub Release 下载链接（或显式自定义 feed 的同源地址）。 */
export function parseMacosReleaseMeta(raw: unknown, feedUrl = DEFAULT_MACOS_FEED_URL): MacosReleaseMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.ok === false) return null;
  const versionName = typeof o.versionName === "string" ? o.versionName.trim() : "";
  const downloadUrl = typeof o.downloadUrl === "string" ? o.downloadUrl.trim() : "";
  if (!versionName || !downloadUrl) return null;
  let feed: URL;
  try {
    feed = new URL(feedUrl);
  } catch {
    return null;
  }
  if (!isTrustedDesktopAssetUrl(downloadUrl, feed, feedUrl, DEFAULT_MACOS_FEED_URL)) return null;

  const rawBuild = typeof o.build === "number" ? o.build : typeof o.versionCode === "number" ? o.versionCode : Number(o.build ?? 0);
  const build = Number.isFinite(rawBuild) && rawBuild > 0 ? Math.floor(rawBuild) : 0;
  const rawRel = typeof o.releaseUrl === "string" ? o.releaseUrl.trim() : "";
  let releaseUrl = "https://github.com/whtis/ownward/releases";
  if (rawRel) {
    try {
      const r = new URL(rawRel);
      const okRel = (r.protocol === "https:" && r.hostname.toLowerCase() === "github.com" && r.pathname.startsWith("/whtis/ownward"))
        || (feedUrl !== DEFAULT_MACOS_FEED_URL && sameOriginUrl(r, feed));
      if (okRel) releaseUrl = rawRel;
    } catch { /* fallback to default releases page */ }
  }
  const rawUpdateUrl = typeof o.updateUrl === "string" ? o.updateUrl.trim() : "";
  const updateUrl = rawUpdateUrl && isTrustedDesktopAssetUrl(rawUpdateUrl, feed, feedUrl, DEFAULT_MACOS_FEED_URL) ? rawUpdateUrl : undefined;
  const updateSha256 = typeof o.updateSha256 === "string" && o.updateSha256.trim() ? o.updateSha256.trim().toLowerCase() : undefined;
  const rawSize = typeof o.updateSizeBytes === "number" ? o.updateSizeBytes : Number(o.updateSizeBytes ?? 0);
  const updateSizeBytes = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : undefined;
  const publishedAt = typeof o.publishedAt === "string" && o.publishedAt.trim() ? o.publishedAt.trim() : undefined;
  const rawMinReq = typeof o.minRequiredBuild === "number" ? o.minRequiredBuild : Number(o.minRequiredBuild ?? 0);
  const minRequiredBuild = Number.isFinite(rawMinReq) && rawMinReq > 0 ? Math.floor(rawMinReq) : undefined;
  const meta: MacosReleaseMeta = {
    ok: true,
    versionName,
    build,
    arch: typeof o.arch === "string" && o.arch.trim() ? o.arch.trim() : "arm64",
    minMacOS: typeof o.minMacOS === "string" && o.minMacOS.trim() ? o.minMacOS.trim() : "14.0",
    notes: typeof o.notes === "string" ? o.notes.trim() : "",
    downloadUrl,
    releaseUrl,
    sha256: typeof o.sha256 === "string" ? o.sha256.trim().toLowerCase() : "",
    forceUpdate: Boolean(o.forceUpdate ?? o.force_update),
  };
  if (updateUrl) meta.updateUrl = updateUrl;
  if (updateSha256) meta.updateSha256 = updateSha256;
  if (updateSizeBytes) meta.updateSizeBytes = updateSizeBytes;
  if (publishedAt) meta.publishedAt = publishedAt;
  if (minRequiredBuild) meta.minRequiredBuild = minRequiredBuild;
  return meta;
}

/** 校验 Windows 桌面版更新源元数据：与 macOS 同构，仅允许官方 GitHub Release 或显式自定义 feed 同源下载链接。 */
export function parseWindowsReleaseMeta(raw: unknown, feedUrl = DEFAULT_WINDOWS_FEED_URL): WindowsReleaseMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.ok === false) return null;
  const versionName = typeof o.versionName === "string" ? o.versionName.trim() : "";
  const downloadUrl = typeof o.downloadUrl === "string" ? o.downloadUrl.trim() : "";
  if (!versionName || !downloadUrl) return null;
  let feed: URL;
  try {
    feed = new URL(feedUrl);
  } catch {
    return null;
  }
  if (!isTrustedDesktopAssetUrl(downloadUrl, feed, feedUrl, DEFAULT_WINDOWS_FEED_URL)) return null;

  const rawBuild = typeof o.build === "number" ? o.build : typeof o.versionCode === "number" ? o.versionCode : Number(o.build ?? 0);
  const build = Number.isFinite(rawBuild) && rawBuild > 0 ? Math.floor(rawBuild) : 0;
  const rawRel = typeof o.releaseUrl === "string" ? o.releaseUrl.trim() : "";
  let releaseUrl = "https://github.com/whtis/ownward/releases";
  if (rawRel) {
    try {
      const r = new URL(rawRel);
      const okRel = (r.protocol === "https:" && r.hostname.toLowerCase() === "github.com" && r.pathname.startsWith("/whtis/ownward"))
        || (feedUrl !== DEFAULT_WINDOWS_FEED_URL && sameOriginUrl(r, feed));
      if (okRel) releaseUrl = rawRel;
    } catch { /* fallback to default releases page */ }
  }
  const rawUpdateUrl = typeof o.updateUrl === "string" ? o.updateUrl.trim() : "";
  const updateUrl = rawUpdateUrl && isTrustedDesktopAssetUrl(rawUpdateUrl, feed, feedUrl, DEFAULT_WINDOWS_FEED_URL) ? rawUpdateUrl : undefined;
  const updateSha256 = typeof o.updateSha256 === "string" && o.updateSha256.trim() ? o.updateSha256.trim().toLowerCase() : undefined;
  const rawSize = typeof o.updateSizeBytes === "number" ? o.updateSizeBytes : Number(o.updateSizeBytes ?? 0);
  const updateSizeBytes = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : undefined;
  const publishedAt = typeof o.publishedAt === "string" && o.publishedAt.trim() ? o.publishedAt.trim() : undefined;
  const rawMinReq = typeof o.minRequiredBuild === "number" ? o.minRequiredBuild : Number(o.minRequiredBuild ?? 0);
  const minRequiredBuild = Number.isFinite(rawMinReq) && rawMinReq > 0 ? Math.floor(rawMinReq) : undefined;
  const meta: WindowsReleaseMeta = {
    ok: true,
    versionName,
    build,
    arch: typeof o.arch === "string" && o.arch.trim() ? o.arch.trim() : "x64",
    minWindows: typeof o.minWindows === "string" && o.minWindows.trim() ? o.minWindows.trim() : "10.0.19041",
    notes: typeof o.notes === "string" ? o.notes.trim() : "",
    downloadUrl,
    releaseUrl,
    sha256: typeof o.sha256 === "string" ? o.sha256.trim().toLowerCase() : "",
    forceUpdate: Boolean(o.forceUpdate ?? o.force_update),
  };
  if (updateUrl) meta.updateUrl = updateUrl;
  if (updateSha256) meta.updateSha256 = updateSha256;
  if (updateSizeBytes) meta.updateSizeBytes = updateSizeBytes;
  if (publishedAt) meta.publishedAt = publishedAt;
  if (minRequiredBuild) meta.minRequiredBuild = minRequiredBuild;
  return meta;
}

/** 设置页页脚用的版本与构建：version 是根 package.json 的 version；build 是当前 release 的构建指纹
 *  （OWNWARD_BUILD_IDENTITY，取前 12 位短 hash），源码直跑没有 release 时为 "dev"。 */
export function releaseIdentity(env: Record<string, string | undefined> = process.env, root = ROOT): { version: string; build: string } {
  let version = "unknown";
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) version = pkg.version;
  } catch { /* package.json 坏了也别让 /api/state 跟着挂 */ }
  const id = (env.OWNWARD_BUILD_IDENTITY || "").trim();
  return { version, build: id ? id.slice(0, 12) : "dev" };
}
let releaseIdentityCache: { version: string; build: string } | null = null;

/** 界面语言设置（config `lang`：zh | en | auto，W6 信息规则「语言」）。不认识的值按 auto——默认跟随浏览器语言 */
export type UiLangSetting = "zh" | "en" | "auto";
export function langSetting(v: unknown = cfg.lang): UiLangSetting { return v === "zh" || v === "en" ? v : "auto"; }
/** 新前端壳 HTML 发出去之前把 `<html lang="zh-CN"` 改成配置值：zh → zh-CN、en → en、auto → auto（前端 i18n.ts 读到 auto / 空才看浏览器语言；
 *  留着 zh-CN 不改的话 auto 永远是中文）。只改根元素这一个属性，别的 lang= 不碰 */
export function shellHtmlWithLang(html: string, lang: UiLangSetting = langSetting()): string {
  const want = lang === "zh" ? "zh-CN" : lang;
  return html.replace(/^(\s*(?:<!doctype[^>]*>\s*)?<html\b[^>]*?\slang=)(["'])[^"']*\2/i, `$1$2${want}$2`);
}

/** 从 config.notify.workbenchUrl 提取公网工作台源（如 https://own.example.com），供前端识别本实例的 /share/ 链接并在页内沙箱分栏预览。 */
export function workbenchPublicOrigin(raw: unknown = cfg.notify?.workbenchUrl): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    return (u.protocol === "http:" || u.protocol === "https:") ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

function stateSnapshot() {
  const s = loadState();
  const origin = workbenchPublicOrigin();
  return {
    now: new Date().toISOString(),
    pid: process.pid,
    platform: process.platform,
    hostName: hostname().replace(/\.local$/i, ""),
    ...(releaseIdentityCache ??= releaseIdentity()),
    queue: queueSize(),
    lang: langSetting(),   // 界面语言：zh | en | auto（config.lang；auto 才看浏览器）。壳 HTML 的 <html lang> 也按它改写
    health: s.health || {},
    lastTriageAt: s.lastTriageAt || null,
    lastHeartbeatAt: s.lastHeartbeatAt || null,
    triageIntervalMin: cfg.triage.intervalMin,
    heartbeatIntervalMin: cfg.heartbeat.intervalMin,
    quietHours: cfg.quietHours,
    timezone: TZ,   // 前端所有时间格式化按 daemon 的 config.timezone（web/src/time.ts），不用浏览器本地时区
    vaultToday: join(OWNWARD_DIR, `${fmt(new Date(), "date")}.md`),
    vaultRoot: VAULT_ROOT,   // 客户端剥 vault 相对路径用（别在客户端硬编码目录名）
    ...(origin ? { workbenchOrigin: origin } : {}),
    allowFullAccess: cfg.architecture?.allowFullAccess === true,
    assistantName: assistantName(),   // 主助手的显示名（config assistant.name）：三端都按它画，不硬编码 Ownward
    staging: cfg.prerelease?.enabled === true,   // 预发布实例（../dev）：页面挂标，免得把 dev 当生产用
    // 派发弹窗的默认值（config: dispatch.defaults = {dir, provider, model, permission}）——前端不硬编码
    dispatchDefaults: dispatchDefaultsSnapshot(cfg.dispatch?.defaults),
    activeEngine: cfg.activeEngine || { provider: "", model: "", effort: "" },
    assistantEngine: assistantReplyEngine(),
    sources: connectorSourceSnapshot(cfg),
    approval: approvalPolicySnapshot(cfg),   // 审批策略四开关（config.approval，设置 · 审批 → 策略）：坞 / 手机胶囊 / 三端按它画
    labs: labsSnapshot(cfg),                 // 实验室开关（config.labs，设置 · 实验室）：默认全部关闭，供前后端统一门控
  };
}

/** config.approval → /api/state.approval。缺键按默认：高危 session、预审关、手机一键放行开、一次只问一件开。
 *  highRisk 只会是 session / always-ask（approval.ts highRiskMode，没有更宽的档） */
export function approvalPolicySnapshot(c: { approval?: any } = cfg): { highRisk: HighRiskMode; precheck: { enabled: boolean; engine: string; timeoutSec: number }; mobileQuickAllow: boolean; oneAtATime: boolean } {
  const a = c?.approval ?? {}, p = a.precheck ?? {};
  return {
    highRisk: highRiskMode(c),
    precheck: { enabled: p.enabled === true, engine: typeof p.engine === "string" && p.engine ? p.engine : "codex", timeoutSec: Number.isFinite(p.timeoutSec) && p.timeoutSec > 0 ? p.timeoutSec : 45 },
    mobileQuickAllow: a.mobileQuickAllow !== false,
    oneAtATime: a.oneAtATime !== false,
  };
}

function broadcast(event: typeof SSE_EVENT_NAMES[number], data: unknown) {
  const msg = formatSseEvent(event, data);
  for (const c of sseClients) {
    try { c.enqueue(msg); } catch { dropSseClient(c); }
  }
}

function watchFeed() {
  let offset = existsSync(FEED_FILE) ? statSync(FEED_FILE).size : 0;
  const emit = () => {
    if (!existsSync(FEED_FILE)) return;
    const size = statSync(FEED_FILE).size;
    if (size <= offset) { offset = size; return; }
    // 按字节增量读：之前用字符 slice 配字节 offset，中文内容会切错位产生坏 JSON
    const fd = openSync(FEED_FILE, "r");
    const buf = Buffer.alloc(size - offset);
    readSync(fd, buf, 0, buf.length, offset);
    closeSync(fd);
    offset = size;
    for (const line of buf.toString("utf8").split("\n").filter(Boolean)) {
      try { broadcast("feed", JSON.parse(line)); } catch { /* skip */ }
    }
  };
  try {
    watch(DATA, (_, file) => { if (file === "feed.jsonl") emit(); });
  } catch (e) { log(`feed watch failed: ${e}`); }
  // macOS 文件事件可能静默丢失；按同一个字节游标补读，保持外部进程写入可见且不重复广播。
  setInterval(() => { try { emit(); } catch (e) { log(`feed poll failed: ${e}`); } }, 1_000).unref();
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

/** 远程访问（iPhone 真机走 Tailscale）：listen="all" 才对外监听，且非本机请求必须带 token */
/** 令牌比较用常数时间,不给远程侧留时序侧信道 */
function tokenEq(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try { return require("crypto").timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; }
}

// 远程模式下浏览器未带凭证时的令牌输入页(输入后走 ?token= 引导换 cookie)
const TOKEN_PAGE = `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ownward · 访问令牌</title>${BRAND_FAVICON_LINK_TAG}<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
<body style="font:14px/1.6 -apple-system,'PingFang SC',sans-serif;background:#0d1117;color:#e6edf3;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<form onsubmit="location.search='token='+encodeURIComponent(document.getElementById('t').value.trim());return false" style="text-align:center;max-width:340px">
<p style="margin-bottom:12px">远程访问需要<b>访问令牌</b><br><span style="color:#6e7681;font-size:12px">在主机的 data/secrets/api-token.txt 里,找管理员要一次即可,本浏览器会记住</span></p>
<input id="t" autofocus autocomplete="off" style="padding:9px 12px;width:100%;box-sizing:border-box;border-radius:9px;border:1px solid #2d333c;background:#161b22;color:#e6edf3;font-family:ui-monospace,monospace">
<button style="margin-top:10px;padding:8px 18px;border-radius:9px;border:1px solid #2b527f;background:#1f3a5f;color:#a8cdff;cursor:pointer">进入</button></form>`;

// 失败限速：同 IP 10 分钟窗口 40 次带凭证的失败尝试 → 封 10 分钟（防 token 爆破）。
// 只计「带了凭证但错了」的请求——裸访问(无 token/cookie)只会看到令牌页,不计数,
// 避免换了 token 后旧 cookie 的浏览器自己把自己刷进小黑屋。
const authFails = new Map<string, { n: number; winAt: number; until: number }>();
function authBlocked(ip: string): boolean {
  const e = authFails.get(ip);
  return !!e && Date.now() < e.until;
}
function authFail(ip: string) {
  const now = Date.now();
  if (authFails.size > 2000) {
    // 只清「过期且未封禁」的项，不整表清空——整表清空会把正在被封的攻击者一起解封，
    // 可被 IP 轮换（灌 2001+ 个 IP）利用来重置自己主 IP 的失败计数。
    for (const [k, v] of authFails) { if (now - v.winAt > 600_000 && v.until < now) authFails.delete(k); }
    // 仍超限就丢最旧一条（Map 按插入序迭代），保住近期的封禁记录
    if (authFails.size > 2000) { const oldest = authFails.keys().next().value; if (oldest !== undefined) authFails.delete(oldest); }
  }
  const e = authFails.get(ip);
  if (!e || now - e.winAt > 600_000) { authFails.set(ip, { n: 1, winAt: now, until: 0 }); return; }
  e.n++;
  if (e.n >= 40) { e.until = now + 600_000; e.n = 0; e.winAt = now; }
}

const loadApiToken = () => ensureApiToken(DATA);

const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"] as const;

function isLoopbackIp(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function isAllowedLocalOrigin(origin: string | null, port: number): boolean {
  return !origin || origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}` || origin === `http://[::1]:${port}`;
}

/** 只信任回环反代写入的 XFF；直连远端即使伪造 XFF 也只能落入其 socket IP 桶。 */
export function remoteRateLimitKey(peerIp: string, xForwardedFor: string | null): string {
  if (!isLoopbackIp(peerIp) || !xForwardedFor) return peerIp;
  const clientIp = xForwardedFor.split(",").at(-1)?.trim() || "";
  return isIP(clientIp) !== 0 ? clientIp : peerIp;
}

/** listen=all 时仅真正的本机直连免 token；Host 也必须可信，避免回环 socket 上的 DNS rebinding 绕过鉴权。 */
export function isTrustedLocalDirectRequest(req: Request, ip: string, port: number): boolean {
  const host = req.headers.get("host") || "";
  const localHost = host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
  const localSocket = isLoopbackIp(ip);
  const proxied = PROXY_HEADERS.some((header) => req.headers.has(header));
  return localHost && localSocket && !proxied;
}

function browserSessionCookie(req: Request): string | undefined {
  return (req.headers.get("cookie") || "").match(/(?:^|;\s*)ownward_ui_session=([A-Za-z0-9]{32,128})(?=;|$)/)?.[1];
}
export function browserControlSession(req: Request): string | null {
  const raw = browserSessionCookie(req);
  return raw ? new Bun.CryptoHasher("sha256").update(raw).digest("hex") : null;
}

/** 人工审批能力只在实际 dashboard 页面会话的 same-origin fetch 中成立。 */
/** 返回 null 表示可以审批；否则返回**具体**是哪一条没过。四个前提塌成一句
 *  「只有经过同源验证的交互式设置页可以执行此操作」时，用户和排查者都无从下手。 */
export function browserApprovalDenial(req: Request): string | null {
  const session = browserControlSession(req), origin = req.headers.get("origin"), fetchSite = req.headers.get("sec-fetch-site");
  if (!session) return "页面没有 ownward_ui_session cookie（请重新打开 dashboard 首页）";
  if (!origin) return "请求缺少 Origin 头";
  if (fetchSite !== "same-origin") return `Sec-Fetch-Site 是 ${fetchSite || "（缺失）"}，不是 same-origin`;
  try {
    const from = new URL(origin).origin, to = new URL(req.url).origin;
    return from === to ? null : `页面来自 ${from}，daemon 看到的是 ${to}（换成同一个地址访问）`;
  } catch { return "Origin 或请求 URL 无法解析"; }
}
export function isBrowserApprovalRequest(req: Request): boolean { return browserApprovalDenial(req) === null; }

function todayHumanWrite(path: string) {
  return path === "/api/today/dispatch-queue"
    || path === "/api/today/comparisons"
    || path === "/api/today/memory-review"
    || path === "/api/today/memory-triage/undo"
    || path === "/api/today/memory-triage/run"
    || path === "/api/memory/goals/confirm"
    || path === "/api/today/runner-recheck";
}

/** 只许人调用的写接口：作答审批、切审批档位 / 全部放行、往任务里记「用户的决定」、点决策卡。
 *  评审第 2 条：本机请求不带 Origin 以前一律放行，agent 能 curl 这些接口自己批自己 */
export function isHumanOnlyRoute(method: string, path: string): boolean {
  if (method !== "POST") return false;
  return path === "/api/shares/organize" || path === "/api/workflows" || localPanelRoute.test(path) || path.startsWith("/api/decisions/") || path === "/api/dev/approval-mode" || path === "/api/dev/set-access"
    || path === "/api/approvals/revoke" || path === "/api/approvals/revoke-many"
    || /^\/api\/work\/items\/.+\/note$/.test(path) || path === "/api/actions/choose" || path === "/api/assistant/control"
    || path === "/api/assistant/role-proposal" || path === "/api/local-files/open" || path === "/api/local-files/reveal"
    || /^\/api\/roles\/[\w-]+\/candidates\/[\w-]+\/(?:promote|dismiss)$/.test(path)
    || /^\/api\/roles\/[\w-]+\/project-candidates\/[\w-]+\/(?:promote|dismiss)$/.test(path)
    || /^\/api\/roles\/[\w-]+\/project-candidates\/(?:accept|dismiss)-batch$/.test(path)
    || /^\/api\/roles\/[\w-]+\/auto-decisions\/[\w-]+\/undo$/.test(path)
    || /^\/api\/roles\/[\w-]+\/project-status\/(?:refresh|toggle)$/.test(path)
    || path === "/api/vault/save" || path === "/api/vault/new" || todayHumanWrite(path)
    || /^\/api\/lark\/bots\/(?:bind|unbind|toggle|test|probe|lookup-owner|pair\/(?:start|cancel))$/.test(path)
    || /^\/api\/plugins\/[a-z0-9][a-z0-9-]{1,39}\/toggle$/.test(path)
    || /^\/api\/plugins\/(?:oauth\/(?:start|complete|disconnect)|custom-apps(?:\/remove)?|link|unlink|views(?:\/(?:pin|toggle|remove|mcp-data))?)$/.test(path);
}
/** 人工写接口的门：页面会话（ui_session cookie + same-origin），或远程模式下带对了 token（移动端 Bearer / 远程浏览器 cookie）。
 *  纯本机、无 Origin 的请求（curl、脚本、agent）一律不认。返回 null = 放行 */
export function humanWriteDenial(req: Request, opts: { tokenAuthed: boolean }): string | null {
  if (opts.tokenAuthed) return null;
  const why = browserApprovalDenial(req);
  if (why !== null) return `这个接口只接受人的操作（工作台页面或带 token 的客户端）：${why}`;
  return null;
}

const SHARE_EXPIRED_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>分享已过期 · Ownward</title>${BRAND_FAVICON_LINK_TAG}<style>:root{color-scheme:light dark;--bg:#F5F3EE;--card:#FFFFFF;--border:#D6D1C7;--ink:#1B1A17;--muted:#5A574F}@media(prefers-color-scheme:dark){:root{--bg:#0F1012;--card:#1A1C20;--border:#30343A;--ink:#E6E4DF;--muted:#A8A59E}}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif}main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:24px;text-align:center}h1{margin:0 0 8px;font-size:17px;font-weight:600}p{margin:0;color:var(--muted);font-size:13.5px}</style><main><h1>该分享链接已过期</h1><p>如需继续查看，请在 Ownward 工作台「资料库 → 分享」修改有效期或联系分享者。</p></main>`;

const SHARE_GATE_BASE_CSS = `:root{color-scheme:light dark;--bg:#F5F3EE;--card:#FFFFFF;--border:#D6D1C7;--ink:#1B1A17;--muted:#5A574F;--faint:#75716A;--accent:#176FC1;--accent-bg:#E6EFF9;--pill:#F1EFEA;--err:#C73342;--err-bg:#FADFE3;--in-bg:#FBFAF7}
@media(prefers-color-scheme:dark){:root{--bg:#0F1012;--card:#1A1C20;--border:#30343A;--ink:#E6E4DF;--muted:#A8A59E;--faint:#8C8981;--accent:#6EA3F0;--accent-bg:#172539;--pill:#202329;--err:#F0717E;--err-bg:#351B22;--in-bg:#141518}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,'PingFang SC','Segoe UI',sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:24px}
.badge{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--pill);color:var(--muted);font-size:12px;font-weight:600;margin-bottom:12px}
h1{margin:0 0 8px;font-size:17px;line-height:1.4;font-weight:600}
p{margin:0 0 14px;color:var(--muted);font-size:13.5px}
.err{padding:8px 10px;border-radius:8px;background:var(--err-bg);color:var(--err);font-size:13px;margin:0 0 12px}
.status{padding:8px 10px;border-radius:8px;background:var(--accent-bg);color:var(--accent);font-size:13px;margin:0 0 12px}
input{width:100%;padding:9px 12px;border-radius:8px;border:1px solid var(--border);background:var(--in-bg);color:var(--ink);font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.06em}
button{margin-top:10px;width:100%;padding:9px 16px;border-radius:8px;border:0;background:var(--accent);color:#fff;font-size:13.5px;font-weight:500;cursor:pointer}
button:disabled,input:disabled{opacity:.6;cursor:not-allowed}
.foot{margin:14px 0 0;font-size:12px;color:var(--faint)}`;

const SHARE_GATE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** 凭码解锁页前端自动解锁脚本（静态常量，配合 CSP sha256 哈希严格放行）：
 *  支持 #code=<码>（首选，不进服务端日志与 Referer）以及兼容 #pwd= / ?code= / ?pwd=；
 *  静默 POST 验码写入单页 HttpOnly Cookie 后，通过 history.replaceState 清除地址栏中的敏感码参数再加载正文；
 *  若链接携带的码无效/已重置，同样先清参数并平滑回退到手动输入界面给出明确提示。 */
export const SHARE_PASSCODE_UNLOCK_SCRIPT = `(function(){
var form=document.getElementById("unlock-form");
var input=document.getElementById("passcode");
var btn=document.getElementById("unlock-btn");
var statusEl=document.getElementById("auto-status");
var errEl=document.getElementById("err-box");
if(!form||!input||!btn)return;
function safeDecode(v){try{return decodeURIComponent(String(v||""));}catch(_){return String(v||"");}}
function extractFromUrl(){
var hashCode="",queryCode="",hasSensitive=false;
var rawHash=location.hash?location.hash.slice(1):"";
var keptHash=[];
if(rawHash){
var parts=rawHash.split("&");
for(var i=0;i<parts.length;i++){
var seg=parts[i];
var m=/^(code|pwd|passcode)=(.*)$/i.exec(seg);
if(m){
hasSensitive=true;
var key=m[1].toLowerCase();
var val=safeDecode(m[2]).trim();
if(val&&(!hashCode||key==="code"))hashCode=val;
}else if(seg){keptHash.push(seg);}
}
}
var sp=new URLSearchParams(location.search);
var cleanSp=new URLSearchParams();
sp.forEach(function(v,k){
var kl=k.toLowerCase();
if(kl==="code"||kl==="pwd"||kl==="passcode"){
hasSensitive=true;
var val=String(v||"").trim();
if(val&&(!queryCode||kl==="code"))queryCode=val;
}else{cleanSp.append(k,v);}
});
var cleanSearch=cleanSp.toString();
cleanSearch=cleanSearch?"?"+cleanSearch:"";
var cleanHash=keptHash.length?"#"+keptHash.join("&"):"";
var cleanUrl=location.pathname+cleanSearch+cleanHash;
return {code:hashCode||queryCode,hasSensitive:hasSensitive,cleanSearch:cleanSearch,cleanHash:cleanHash,cleanUrl:cleanUrl};
}
function clearUrl(u){try{if(history&&typeof history.replaceState==="function")history.replaceState(null,"",u);}catch(_){}}
function showErr(msg){if(!errEl)return;errEl.textContent=msg;errEl.hidden=false;}
function setStatus(msg){if(!statusEl)return;statusEl.textContent=msg||"";statusEl.hidden=!msg;}
var parsed=extractFromUrl();
if(!parsed.code){if(parsed.hasSensitive)clearUrl(parsed.cleanUrl);return;}
if(form.getAttribute("data-locked")==="1"){clearUrl(parsed.cleanUrl);return;}
var action=form.getAttribute("action")||location.pathname;
var nextIn=form.querySelector('input[name="next"]');
var nextVal=nextIn?nextIn.value:"";
setStatus("正在自动验证访问码…");
if(errEl)errEl.hidden=true;
input.disabled=true;
btn.disabled=true;
fetch(action,{
method:"POST",
credentials:"same-origin",
headers:{"Content-Type":"application/json","Accept":"application/json"},
body:JSON.stringify({passcode:parsed.code,next:nextVal})
}).then(function(res){
return res.json().catch(function(){return {};}).then(function(data){return {status:res.status,ok:res.ok,data:data};});
}).then(function(r){
clearUrl(parsed.cleanUrl);
if(r.ok&&r.data&&r.data.ok){
var dest=(typeof r.data.redirect==="string"&&r.data.redirect.charAt(0)==="/"&&r.data.redirect.charAt(1)!=="/")?r.data.redirect:location.pathname;
var target=dest+parsed.cleanSearch+parsed.cleanHash;
if(target===parsed.cleanUrl){location.reload();}else{location.replace(target);}
return;
}
setStatus("");
if(r.status===429){showErr((r.data&&r.data.msg)||"尝试次数过多，请稍后再试");return;}
if(r.status===410||(r.data&&r.data.expired)){showErr("该分享链接已过期，如需继续查看请联系分享者。");return;}
showErr("链接中携带的访问码无效或已重置，请手动输入访问码");
input.disabled=false;
btn.disabled=false;
input.value="";
try{input.focus();}catch(_){}
}).catch(function(){
clearUrl(parsed.cleanUrl);
setStatus("");
showErr("自动验证失败，请手动输入访问码重试");
input.disabled=false;
btn.disabled=false;
try{input.focus();}catch(_){}
});
})();`;

const SHARE_PASSCODE_SCRIPT_HASH = createHash("sha256").update(SHARE_PASSCODE_UNLOCK_SCRIPT, "utf8").digest("base64");
export const SHARE_PASSCODE_GATE_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${SHARE_PASSCODE_SCRIPT_HASH}'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

function escGateAttr(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function renderSharePrivateDeniedHtml(text: string, crossSite: boolean): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>私密分享 · Ownward</title>
  ${BRAND_FAVICON_LINK_TAG}
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <style>${SHARE_GATE_BASE_CSS}</style>
</head>
<body>
  <main>
    <div class="badge">私密分享 · 仅本人</div>
    <h1>${escGateAttr(text)}</h1>
    <p>如果这是你的工作台，请先登录。登录后会自动返回这份分享。</p>
    <a id="share-login" href="/" style="color:var(--accent)"${crossSite ? " data-resume" : ""}>登录工作台</a>
  </main>
  <script>${privateGateScript}</script>
</body>
</html>`;
}

export function renderSharePasscodeUnlockHtml(
  actionPath: string,
  opts: { error?: string; nextSubPath?: string; locked?: boolean } = {},
): string {
  const errNote = opts.error
    ? `<p class="err" id="err-box" role="alert">${escGateAttr(opts.error)}</p>`
    : `<p class="err" id="err-box" role="alert" hidden></p>`;
  const nextInput = opts.nextSubPath !== undefined
    ? `<input type="hidden" name="next" value="${escGateAttr(opts.nextSubPath)}">`
    : "";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>凭码查看 · Ownward</title>
  ${BRAND_FAVICON_LINK_TAG}
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <style>${SHARE_GATE_BASE_CSS}</style>
</head>
<body>
  <main>
    <div class="badge">凭码访问 · 单页隔离</div>
    <h1>请输入访问码查看此页面</h1>
    <p>验证仅对当前分享页生效，不会暴露工作台其他内容。</p>
    <p class="status" id="auto-status" role="status" hidden></p>
    ${errNote}
    <form id="unlock-form" method="POST" action="${escGateAttr(actionPath)}" autocomplete="off"${opts.locked ? ' data-locked="1"' : ""}>
      ${nextInput}
      <input id="passcode" name="passcode" type="password" inputmode="text" autofocus autocomplete="one-time-code" required minlength="4" maxlength="32" placeholder="输入访问码"${opts.locked ? " disabled" : ""}>
      <button id="unlock-btn" type="submit"${opts.locked ? " disabled" : ""}>验证并查看</button>
    </form>
    <p class="foot">访问码由分享者提供；带码直达链接会自动校验并清理地址栏，通过后本浏览器将在 24 小时内免重复输入（若分享者重置访问码则立即失效）。</p>
  </main>
  <script>${SHARE_PASSCODE_UNLOCK_SCRIPT}</script>
</body>
</html>`;
}

function effectiveRequestHost(req: Request, trustProxy: boolean): string {
  if (trustProxy) {
    const xfHost = (req.headers.get("x-forwarded-host") || "").split(",")[0]?.trim();
    if (xfHost) return xfHost;
  }
  return (req.headers.get("host") || "").trim();
}

function requestPublicOrigin(req: Request, url: URL, trustProxy = false): string {
  const host = effectiveRequestHost(req, trustProxy);
  const xfProto = trustProxy ? (req.headers.get("x-forwarded-proto") || "").split(",")[0]?.trim() : "";
  if (host && (xfProto === "https" || xfProto === "http")) return `${xfProto}://${host}`;
  if (host) return `${url.protocol}//${host}`;
  return url.origin;
}

function sanitizeShareRedirectSearch(search: URLSearchParams): string {
  const clean = new URLSearchParams();
  for (const [k, v] of search) {
    const kl = k.toLowerCase();
    if (kl === "token" || kl === "code" || kl === "pwd" || kl === "passcode" || kl === "password") continue;
    clean.append(k, v);
  }
  const s = clean.toString();
  return s ? `?${s}` : "";
}

async function tryServeShareRoute(
  req: Request,
  url: URL,
  opts: {
    authed: boolean;
    isLocal: boolean;
    trustProxy?: boolean;
    clientIp?: string;
    secureCookie?: string;
    onNotFound?: () => void;
    onAuthOk?: () => void;
  },
): Promise<Response | null> {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") return null;
  if (!url.pathname.startsWith("/share/")) return null;
  const {
    checkPasscodeRateLimit,
    normalizeSafeNextSubPath,
    parseShareRoutePath,
    resolveShareRequest,
    SHARE_PASSCODE_COOKIE,
    SHARE_PASSCODE_REQUIRED_TEXT,
    SHARE_PRIVATE_DENIED_TEXT,
    sharePathFor,
    verifyShareUnlock,
  } = await import("./share.ts");
  const parsed = parseShareRoutePath(url.pathname);
  if (!parsed) return null;

  const clientIp = opts.clientIp || "local";
  const acceptHdr = req.headers.get("accept") || "";
  const wantsHtml = acceptHdr.includes("text/html");
  const wantsJson = !wantsHtml && acceptHdr.includes("application/json");

  // 凭码解锁提交：严格只接受 POST，绝不从 URL Query 直接在服务端放行
  if (req.method === "POST") {
    if (parsed.assetGrant) return new Response("not found", { status: 404, headers: { "X-Robots-Tag": "noindex, nofollow" } });
    const origin = req.headers.get("origin");
    if (origin) {
      let oh = "";
      try { oh = new URL(origin).host; } catch {}
      const expectedHost = effectiveRequestHost(req, Boolean(opts.trustProxy));
      if (!oh || oh !== expectedHost) return new Response("csrf blocked", { status: 403 });
    }
    const cl = Number(req.headers.get("content-length") || 0);
    if (cl > 4096) return new Response("payload too large", { status: 413 });
    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody) > 4096) return new Response("payload too large", { status: 413 });
    let passcode = "";
    let nextRaw = "";
    const ct = (req.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("application/json")) {
      try {
        const j = JSON.parse(rawBody) as { passcode?: unknown; next?: unknown };
        passcode = typeof j?.passcode === "string" ? j.passcode : "";
        nextRaw = typeof j?.next === "string" ? j.next : "";
      } catch {
        return new Response("invalid json", { status: 400 });
      }
    } else {
      const form = new URLSearchParams(rawBody);
      passcode = form.get("passcode") || "";
      nextRaw = form.get("next") || "";
    }

    const canonicalBase = sharePathFor("passcode", parsed.token);
    const safeNext = normalizeSafeNextSubPath(nextRaw || undefined, nextRaw === "");
    const unlock = verifyShareUnlock(parsed.token, passcode, { ip: clientIp });

    if (unlock.kind === "rate-limited") {
      const msg = `尝试次数过多，请 ${unlock.retryAfterSec} 秒后再试`;
      const headers: Record<string, string> = {
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Retry-After": String(unlock.retryAfterSec),
      };
      if (wantsHtml) {
        return new Response(renderSharePasscodeUnlockHtml(canonicalBase, { error: msg, nextSubPath: safeNext, locked: true }), {
          status: 429,
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": SHARE_PASSCODE_GATE_CSP, "Referrer-Policy": "same-origin" },
        });
      }
      return new Response(JSON.stringify({ ok: false, msg, retryAfterSec: unlock.retryAfterSec }), {
        status: 429,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }
    if (unlock.kind === "invalid") {
      const msg = "访问码错误，请核对后重试";
      const headers: Record<string, string> = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
      if (wantsHtml) {
        return new Response(renderSharePasscodeUnlockHtml(canonicalBase, { error: msg, nextSubPath: safeNext }), {
          status: 401,
          headers: { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": SHARE_PASSCODE_GATE_CSP, "Referrer-Policy": "same-origin" },
        });
      }
      return new Response(JSON.stringify({ ok: false, msg }), {
        status: 401,
        headers: { ...headers, "Content-Type": "application/json" },
      });
    }
    if (unlock.kind === "expired") {
      if (wantsJson) {
        return new Response(JSON.stringify({ ok: false, expired: true, msg: "该分享链接已过期" }), {
          status: 410,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
        });
      }
      return new Response(SHARE_EXPIRED_HTML, {
        status: 410,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Content-Security-Policy": SHARE_GATE_CSP },
      });
    }
    if (unlock.kind === "not-found") {
      opts.onNotFound?.();
      return new Response("not found", { status: 404, headers: { "X-Robots-Tag": "noindex, nofollow" } });
    }

    const nextLoc = safeNext
      ? `${canonicalBase}/${safeNext}`
      : unlock.isDir
        ? `${canonicalBase}/`
        : canonicalBase;
    const cookie = `${SHARE_PASSCODE_COOKIE}=${unlock.cookieValue}; Path=${canonicalBase}; HttpOnly; SameSite=Lax${opts.secureCookie || ""}; Max-Age=${unlock.maxAgeSec}`;
    if (wantsJson) {
      return new Response(JSON.stringify({ ok: true, redirect: nextLoc }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Set-Cookie": cookie,
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
    return new Response(null, {
      status: 303,
      headers: {
        "Location": nextLoc,
        "Set-Cookie": cookie,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  const cookieHeader = req.headers.get("cookie") || "";
  const passcodeCookie = cookieHeader.match(new RegExp(`(?:^|;\\s*)${SHARE_PASSCODE_COOKIE}=([A-Za-z0-9_.-]+)`))?.[1];
  const dest = req.headers.get("sec-fetch-dest");
  const previewMode = url.searchParams.get("preview") === "1" && !(parsed.mode === "private" && dest === "document");

  const resolved = resolveShareRequest(parsed.token, parsed.subPath, {
    ownerAuthed: opts.authed,
    passcodeCookie,
    previewMode,
    // 只在浏览器顶层使用查看器。Bearer 客户端不一定能把请求头传给子框架。
    browserDocument: (dest === "document" || (!dest && wantsHtml)) && !req.headers.has("authorization"),
    publicOrigin: workbenchPublicOrigin(),
    desktop: /\bOwnwardDesktop\//i.test(req.headers.get("user-agent") ?? ""),
    assetGrant: parsed.assetGrant,
    routeMode: parsed.mode,
    hasTrailingSlash: parsed.hasTrailingSlash,
    requestOrigin: requestPublicOrigin(req, url, Boolean(opts.trustProxy)),
  });

  if (resolved.kind === "private-denied") {
    if (wantsHtml) {
      // 站外进入时 Strict Cookie 可能未发送。仅允许跨站首跳自动恢复，之后的同源请求不再重试。
      const crossSite = req.headers.get("sec-fetch-site") === "cross-site";
      return new Response(req.method === "HEAD" ? null : renderSharePrivateDeniedHtml(SHARE_PRIVATE_DENIED_TEXT, crossSite), {
        status: 401,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": privateGatePolicy,
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
    return new Response(req.method === "HEAD" ? null : SHARE_PRIVATE_DENIED_TEXT, {
      status: 401,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }
  if (resolved.kind === "passcode-required") {
    const rl = checkPasscodeRateLimit(clientIp, parsed.token);
    const errMsg = rl.blocked ? `尝试次数过多，请 ${rl.retryAfterSec} 秒后再试` : undefined;
    const status = rl.blocked ? 429 : 401;
    const extra: Record<string, string> = rl.blocked ? { "Retry-After": String(rl.retryAfterSec) } : {};
    if (wantsHtml) {
      return new Response(
        req.method === "HEAD" ? null : renderSharePasscodeUnlockHtml(resolved.canonicalPath, { error: errMsg, nextSubPath: resolved.nextSubPath, locked: rl.blocked }),
        {
          status,
          headers: {
            ...extra,
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": SHARE_PASSCODE_GATE_CSP,
            "Referrer-Policy": "same-origin",
            "Cache-Control": "no-store",
            "X-Robots-Tag": "noindex, nofollow",
          },
        },
      );
    }
    return new Response(req.method === "HEAD" ? null : (errMsg || SHARE_PASSCODE_REQUIRED_TEXT), {
      status,
      headers: {
        ...extra,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }
  if (resolved.kind === "redirect") {
    if (opts.authed) opts.onAuthOk?.();
    return new Response(null, {
      status: 302,
      headers: {
        "Location": resolved.location + sanitizeShareRedirectSearch(url.searchParams),
        "Cache-Control": "private, no-cache",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }
  if (resolved.kind === "expired") {
    if (opts.authed) opts.onAuthOk?.();
    return new Response(req.method === "HEAD" ? null : SHARE_EXPIRED_HTML, {
      status: 410,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": SHARE_GATE_CSP,
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }
  if (resolved.kind === "not-found") {
    opts.onNotFound?.();
    return new Response("not found", {
      status: 404,
      headers: { "X-Robots-Tag": "noindex, nofollow" },
    });
  }
  if (opts.authed) opts.onAuthOk?.();
  if (req.method === "GET" && (resolved.kind === "private-viewer" || resolved.isHtml)) {
    let hasSensitiveQuery = false;
    for (const [k] of url.searchParams) {
      const kl = k.toLowerCase();
      if (kl === "token" || kl === "code" || kl === "pwd" || kl === "passcode" || kl === "password") {
        hasSensitiveQuery = true;
        break;
      }
    }
    if (hasSensitiveQuery) {
      return new Response(null, {
        status: 302,
        headers: {
          "Location": url.pathname + sanitizeShareRedirectSearch(url.searchParams),
          "Cache-Control": "no-store",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
  }
  if (resolved.kind === "private-viewer") return privateShareViewer(resolved.title, req.method === "HEAD", SHARE_GATE_BASE_CSS);
  const cacheControl = resolved.noStore ? "private, no-store" : "private, no-cache, must-revalidate";
  const headers: Record<string, string> = {
    "Content-Type": resolved.mime,
    "Cache-Control": cacheControl,
    "X-Robots-Tag": "noindex, nofollow",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": resolved.allowFrame ? "SAMEORIGIN" : "DENY",
  };
  if (resolved.etag) headers["ETag"] = resolved.etag;
  if (resolved.isHtml) headers["Vary"] = parsed.mode === "private" ? "User-Agent, Sec-Fetch-Dest, Accept" : "User-Agent";
  if (resolved.csp) headers["Content-Security-Policy"] = resolved.csp;
  // 304 也要保留同一份沙箱和嵌入策略，避免 secureResponse 回退到工作台的 DENY。
  if (!resolved.noStore && resolved.etag) {
    const inm = req.headers.get("if-none-match") || "";
    if (inm === "*" || inm.split(",").some(part => part.trim().replace(/^W\//i, "") === resolved.etag)) {
      return new Response(null, { status: 304, headers });
    }
  }
  return new Response(req.method === "HEAD" ? null : resolved.bin, { headers });
}

export function startServer({ webDist = WEB_DIST, webNextDist = WEB_NEXT_DIST, port = cfg.dashboard?.port || 4517 }: { webDist?: string; webNextDist?: string; port?: number } = {}) {
  const listenAll = cfg.dashboard?.listen === "all";
  const apiToken = listenAll ? loadApiToken() : "";
  const browserSessionKey = randomBytes(32);
  const browserSessionTTL = 86_400_000;
  const signBrowserSession = (payload: string) => createHmac("sha256", browserSessionKey).update(payload).digest("hex").slice(0, 32);
  const issueBrowserSession = () => {
    const expiresAt = (Date.now() + browserSessionTTL).toString(16).padStart(12, "0");
    const payload = expiresAt + randomBytes(10).toString("hex");
    return payload + signBrowserSession(payload);
  };
  const ownsBrowserSession = (req: Request): boolean => {
    const value = browserSessionCookie(req);
    if (!value || !/^[a-f0-9]{64}$/.test(value)) return false;
    if (Number.parseInt(value.slice(0, 12), 16) <= Date.now()) return false;
    return tokenEq(value.slice(32), signBrowserSession(value.slice(0, 32)));
  };
  const issuedHumanDenial = (req: Request, tokenAuthed: boolean) => humanWriteDenial(req, { tokenAuthed })
    ?? (tokenAuthed || ownsBrowserSession(req) ? null : "页面会话已失效，请重新打开 dashboard 首页");
  startOnboardingImports((job) => broadcast("onboarding", job));
  watchFeed();
  onConfigReload(() => {
    broadcast("state", stateSnapshot());
    invalidateWorkItemsCache();
    notifyWorkChanged("config");
  });
  // 审批：要问人的 Decision 变了（新的要问人 / 被答掉 / 超时）推一条最新状态；策略 / 规则当场放行的不推。只推真实数据根的（测试根不进广播）
  void import("./kernel/approval/service.ts").then((m) => m.onDecisionChanged((d, root, meta) => { if (root === DATA && meta.visible) broadcast("decision", d); })).catch((e) => log(`decision sse: ${e instanceof Error ? e.name : "unknown"}`));
  setInterval(() => broadcast("state", stateSnapshot()), 15_000);
  // 工作看板 SSE `work`：写入口（任务、主助手、PR、看过）主动通知；会话轮次 / 待批准不经过写入口，每 5s 有人听时重算一次，变了才推
  setWorkBroadcaster((payload) => broadcast("work", payload), () => sseClients.size > 0);
  setInterval(() => { if (sseClients.size) notifyWorkChanged("tick"); }, 5_000);

  const handle = async (req: Request, server: { port: number; requestIP(req: Request): { address: string } | null; timeout?(req: Request, seconds: number): void }): Promise<Response> => {
      const port = server.port;
      const url = new URL(req.url);
      const p = url.pathname;
      // /mcp/agent 会同步等待工具调用完成。idleTimeout 120 会把
      // 还没回响应的请求直接断掉（2026-11-06 实测 Bun 1.4.2：idleTimeout=2、处理 5s 的请求约 4s 被掐，timeout(req, 0) 后正常返回）。
      // 这条路由只认 token、handler 自己有超时，关掉它的空闲上限
      if (p === "/mcp/agent") server.timeout?.(req, 0);

      // 请求体全局护栏：已知最大合法 body 是图片 send（约 20MB，路由内还有流式硬停）。
      // 超大声明直接 413；不带长度的 chunked 上传没有合法来源（浏览器 fetch 一律带 Content-Length），拒收。
      if (req.method !== "GET" && req.method !== "HEAD") {
        if ((req.headers.get("transfer-encoding") || "").includes("chunked")) return new Response("length required", { status: 411 });
        if (Number(req.headers.get("content-length") || 0) > 32 * 1024 * 1024) return new Response("payload too large", { status: 413 });
      }

      // CSRF / DNS-rebinding 防护（仅默认 localhost 模式；listenAll 远程模式靠下面的 token 鉴权）。
      // 恶意网页用 fetch 打 localhost:4517 时，浏览器带的 Host 是攻击者域名（DNS rebinding 也会暴露）→ 拒；
      // 原生客户端 / 本地 web dashboard 都发 127.0.0.1|localhost。状态变更再查 Origin（浏览器跨站必带，
      // 原生 URLSession 不带 Origin 故放行）。见安全评审 HIGH#1。
      if (!listenAll) {
        const host = req.headers.get("host") || "";
        const okHost = host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
        if (!okHost) return new Response("invalid host", { status: 403 });
        if (req.method !== "GET" && req.method !== "HEAD") {
          const origin = req.headers.get("origin");
          if (!isAllowedLocalOrigin(origin, port)) {
            return new Response("csrf blocked", { status: 403 });
          }
        }
        const shareResp = await tryServeShareRoute(req, url, { authed: true, isLocal: true, clientIp: server.requestIP(req)?.address || "127.0.0.1" });
        if (shareResp) return shareResp;
      }

      let tokenAuthed = false;   // 远程模式下带对了 token：人工写接口认它（移动端 / 远端桌面端走 Bearer）
      let isLocal = !listenAll;  // 仅真正的宿主机回环直连为 true（用于区分本机 vs 远端桌面通知端）
      if (listenAll) {
        const ip = server.requestIP(req)?.address || "";
        // 本机直连免鉴权，但带了正确的 Bearer（本机跑的移动端模拟器等）也记作 token 客户端
        if (apiToken && tokenEq((req.headers.get("authorization") || "").replace(/^Bearer /, ""), apiToken)) tokenAuthed = true;
        // 本地反代会让远程流量看起来像回环连接；只有回环 socket + 本机 Host + 无代理头才免鉴权。
        // Host 不能单独信任，否则 DNS rebinding 可借本机 socket 绕过 token。
        isLocal = isTrustedLocalDirectRequest(req, ip, port);
        if (isLocal && req.method !== "GET" && req.method !== "HEAD" && !isAllowedLocalOrigin(req.headers.get("origin"), port)) {
          return new Response("csrf blocked", { status: 403 });
        }
        if (isLocal) {
          const shareResp = await tryServeShareRoute(req, url, { authed: true, isLocal: true, clientIp: ip || "127.0.0.1" });
          if (shareResp) return shareResp;
        }
        if (!isLocal) {
          const authKey = remoteRateLimitKey(ip, req.headers.get("x-forwarded-for"));
          if (authBlocked(authKey)) return new Response("尝试次数过多，10 分钟后再试", { status: 429 });
          // TLS 终结在反代（cloudflared/nginx）时给 cookie 加 Secure，纯内网 http（Tailscale IP 直连）不加
          const secure = (req.headers.get("x-forwarded-proto") || "").includes("https") ? "; Secure" : "";
          // 登出：清 cookie 回令牌页（不需要已登录，幂等）
          if (p === "/logout") {
            const headers = new Headers({ Location: "/" });
            headers.append("Set-Cookie", `ownward_token=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`);
            headers.append("Set-Cookie", `${UI_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`);
            return new Response(null, { status: 302, headers });
          }
          if (req.method === "POST" && p === "/api/auth/logout") {
            const origin = req.headers.get("origin");
            if (origin) {
              let oh = "";
              try { oh = new URL(origin).host; } catch {}
              if (oh !== (req.headers.get("host") || "")) return new Response("csrf blocked", { status: 403 });
            }
            const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
            headers.append("Set-Cookie", `ownward_token=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`);
            headers.append("Set-Cookie", `${UI_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=0`);
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
          }
          const cookieTok = (req.headers.get("cookie") || "").match(/(?:^|;\s*)ownward_token=([A-Za-z0-9]+)/)?.[1] || "";
          const bearer = (req.headers.get("authorization") || "").replace(/^Bearer /, "");
          const authed = tokenEq(bearer, apiToken) || tokenEq(cookieTok, apiToken);
          // /share/{private,code,link}/<token> 及兼容 /share/auth/<token>、/share/<token>：
          // 严格按记录实时 visibility 鉴权；凭码仅接受解锁页 POST（独立按 IP + token 退避限速），与 Ownward 主 Token 彻底解耦。
          if ((req.method === "GET" || req.method === "HEAD" || req.method === "POST") && p.startsWith("/share/")) {
            const shareResp = await tryServeShareRoute(req, url, {
              authed,
              isLocal: false,
              trustProxy: isLoopbackIp(ip),
              clientIp: authKey,
              secureCookie: secure,
              onNotFound: () => authFail(authKey),
              onAuthOk: () => authFails.delete(authKey),
            });
            if (shareResp) return shareResp;
          }
          // 公开品牌静态图标（favicon / apple-touch-icon / og:image）：仅限 5 个硬编码只读图标文件，供令牌页与 /share/{link,auth}/<token> 链接预览使用
          if (PUBLIC_BRAND_ICON_PATHS.has(p) && (req.method === "GET" || req.method === "HEAD")) {
            const iconHit = webStaticRoute(p, { distRoot: webDist });
            if (iconHit?.kind === "file") {
              const etag = webStaticEtag(statSync(iconHit.file));
              const headers = { "Content-Type": iconHit.mime, "Cache-Control": "public, max-age=3600", ETag: etag };
              if ((req.headers.get("if-none-match") || "").split(",").some((t) => t.trim() === etag)) return new Response(null, { status: 304, headers });
              return new Response(req.method === "HEAD" ? null : readFileSync(iconHit.file), { headers });
            }
          }
          if (!authed && p === "/auth/share" && (req.method === "GET" || req.method === "HEAD")) {
            return shareLoginResponse(false, req.method === "HEAD", SHARE_GATE_BASE_CSS);
          }
          if (!authed) {
            // 浏览器引导:?token=xxx 验证通过 → 换 HttpOnly cookie → 跳回干净 URL(令牌不留在地址栏)
            const qt = url.searchParams.get("token") || "";
            if (tokenEq(qt, apiToken)) {
              authFails.delete(authKey);
              url.searchParams.delete("token");
              return new Response(null, { status: 302, headers: {
                "Location": url.pathname + url.search,
                "Set-Cookie": `ownward_token=${apiToken}; Path=/; HttpOnly; SameSite=Strict${secure}; Max-Age=31536000`,
              } });
            }
            if (qt || bearer || cookieTok) authFail(authKey);  // 带了凭证但错了才计数
            if ((req.headers.get("accept") || "").includes("text/html")) {
              // 券商跨站跳回时 Strict cookie 尚未随请求发送。同源再导航一次，之后仍走正常鉴权。
              if (req.method === "GET" && p === "/api/plugins/oauth/callback" && url.searchParams.has("state")
                && !url.searchParams.has("ownward_resume")) {
                return new Response(`<!doctype html><meta charset="utf-8"><title>Ownward</title>
<p>正在返回工作台完成授权…</p><script>
const next = new URL(location.href);
next.searchParams.set("ownward_resume", "1");
location.replace(next.href);
</script>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
              }
              return new Response(TOKEN_PAGE, { status: 401, headers: { "Content-Type": "text/html; charset=utf-8" } });
            }
            return new Response("unauthorized", { status: 401 });
          }
          authFails.delete(authKey);
          tokenAuthed = true;
          // cookie 会话有 CSRF 面:改状态请求若带 Origin,必须与 Host 同源(Bearer 的 API 客户端不带 Origin,放行)
          if (req.method !== "GET" && req.method !== "HEAD") {
            const origin = req.headers.get("origin");
            if (origin) {
              let oh = "";
              try { oh = new URL(origin).host; } catch {}
              if (oh !== effectiveRequestHost(req, isLoopbackIp(ip))) return new Response("csrf blocked", { status: 403 });
            }
          }
        }
      }

      if (p === "/auth/share" && (req.method === "GET" || req.method === "HEAD")) {
        return shareLoginResponse(true, req.method === "HEAD", SHARE_GATE_BASE_CSS);
      }
      if (p === "/api/library/files" || p.startsWith("/api/library/files/")) {
        // 本机直连也必须有 daemon 签发的页面会话；分享凭码 Cookie 不代表实例主人。
        const site = req.headers.get("sec-fetch-site");
        const hasAuth = req.headers.has("authorization");
        if ((hasAuth && (!apiToken || !tokenEq(req.headers.get("authorization")!, "Bearer " + apiToken)))
          || (!tokenAuthed && !(isLocal && ownsBrowserSession(req))))
          return json({ ok: false, msg: "请重新登录工作台" }, 401);
        if ((site && site !== "same-origin" && site !== "none")
          || (req.method === "POST" && !hasAuth && !req.headers.get("origin")))
          return json({ ok: false, msg: "请从工作台上传或访问文件" }, 403);
        const { routeLibraryFiles } = await import("./library-files.ts");
        return routeLibraryFiles(req, url, DATA);
      }

      // 本机面板的静态页和操作都要求同源、直连且会话由当前 daemon 签发。
      const localPluginAccess = p.startsWith("/api/plugins") && !cfg.prerelease?.enabled && isLocal
        && isTrustedLocalDirectRequest(req, server.requestIP(req)?.address || "", port)
        && !req.headers.has("authorization") && ownsBrowserSession(req)
        && (req.method === "GET" ? req.headers.get("sec-fetch-site") === "same-origin" : !issuedHumanDenial(req, false));
      const panel = localPanelRoute.exec(p);
      if (panel) {
        if (!localPluginAccess) return json({ error: "请在本机重新打开工作台", errorCode: "HUMAN_ONLY" }, 403);
        if (Number(req.headers.get("content-length")) > 32768) return json({ error: "请求过大" }, 413);
        // 请求体读完再放开空闲超时，避免逐条核查进展时 HTTP 提前断开。
        return routeLocalPanel(req, panel[1], panel[2], browserControlSession(req)!, () => server.timeout?.(req, 0));
      }

      if (isHumanOnlyRoute(req.method, p)) {
        const needsIssuedSession = p === "/api/shares/organize" || p === "/api/workflows" || p === "/api/assistant/control" || p === "/api/assistant/role-proposal"
          || p === "/api/local-files/open" || p === "/api/local-files/reveal"
          || p === "/api/vault/save" || p === "/api/vault/new" || todayHumanWrite(p)
          || /^\/api\/roles\/[\w-]+\/(?:candidates|project-candidates|auto-decisions|project-status)\//.test(p);
        const why = needsIssuedSession ? issuedHumanDenial(req, tokenAuthed) : humanWriteDenial(req, { tokenAuthed });
        if (why) return json({ ok: false, msg: why, errorCode: "HUMAN_ONLY" }, 403);
      }

      // no-cache：响应本身没带校验器，浏览器启发式缓存会让 PWA 长期跑旧 JS——本地小文件，每次取最新
      // 页面壳发 ui_session cookie：设置页的人工审批要认它
      const shellResponse = (body: Uint8Array | string) => {
        const headers = new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        if (!ownsBrowserSession(req)) {
          const secureCookie = (req.headers.get("x-forwarded-proto") || "").includes("https") ? "; Secure" : "";
          headers.set("Set-Cookie", `${UI_SESSION_COOKIE}=${issueBrowserSession()}; Path=/; HttpOnly; SameSite=Strict${secureCookie}; Max-Age=${browserSessionTTL / 1000}`);
        }
        return new Response(body, { headers });
      };
      // /notes 永久兼容重定向到 /library?tab=notes（保留原有 path/item 等查询参数，确保老书签与深链不失效）
      if ((req.method === "GET" || req.method === "HEAD") && (p === "/notes" || p === "/notes/")) {
        const nextQuery = new URLSearchParams(url.searchParams);
        nextQuery.set("tab", "notes");
        return new Response(null, { status: 302, headers: { Location: `/library?${nextQuery.toString()}`, "Cache-Control": "no-cache" } });
      }
      // / = 前端（web/dist），/next = 新一代跨端统一工作台（web-next/dist），单段文件回退 web/public。路由表在 webStaticRoute（有单测）。
      // 鉴权与上面的 Host/Origin 校验对它们同样生效
      if (req.method === "GET" || req.method === "HEAD") {
        const hit = webStaticRoute(p, { distRoot: webDist, nextDistRoot: webNextDist });
        if (hit?.kind === "missing-dist") {
          return new Response(`<!doctype html><meta charset="utf-8"><title>Ownward</title>${BRAND_FAVICON_LINK_TAG}<p>工作台前端还没构建：在 Ownward 源码目录跑 <code>bun run build:web</code>（或重新运行 <code>./install.sh</code>）。</p>`,
            { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
        }
        if (hit?.kind === "file") {
          if (hit.shell) return shellResponse(shellHtmlWithLang(readFileSync(hit.file, "utf8")));
          // 缓存头见 webStaticCache：内容哈希的 chunk 长缓存，其余 no-cache + ETag（没变就 304，不重传）
          const cache = webStaticCache(hit.file), etag = webStaticEtag(statSync(hit.file));
          const headers = { "Content-Type": hit.mime, "Cache-Control": cache, ETag: etag };
          if ((req.headers.get("if-none-match") || "").split(",").some((t) => t.trim() === etag)) return new Response(null, { status: 304, headers });
          return new Response(readFileSync(hit.file), { headers });
        }
      }
      // 皮肤壁纸资产：sha 寻址（内容不可变 → immutable 缓存），文件名严格正则无穿越面
      const skinAssetM = p.match(/^\/skin-asset\/([a-f0-9]{16,64}\.(?:webp|jpe?g|png))$/);
      if (req.method === "GET" && skinAssetM) {
        const { skinAsset } = await import("./skins.ts");
        const a = skinAsset(skinAssetM[1]);
        if (a) return new Response(a.bin, { headers: { "Content-Type": a.mime, "Cache-Control": "public, max-age=31536000, immutable" } });
        return new Response("not found", { status: 404 });
      }
      // 会话图片（agent 截图/读图，data/runner/agent-images/）：内容寻址不可变 → immutable 缓存
      const agentImgM = p.match(/^\/api\/agent-image\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/([a-f0-9]{16}\.(?:png|jpg|webp|gif))$/);
      if (req.method === "GET" && agentImgM) {
        const { readAgentImage } = await import("./runner/agent-images.ts");
        const img = readAgentImage(DATA, agentImgM[1], agentImgM[2]);
        if (img) return new Response(img.bin, { headers: { "Content-Type": img.mime, "Cache-Control": "public, max-age=31536000, immutable" } });
        return new Response("not found", { status: 404 });
      }
      const sessionImgM = p.match(/^\/api\/session-image\/([A-Za-z0-9][A-Za-z0-9._:-]{0,127})\/([a-f0-9]{64})$/);
      if ((req.method === "GET" || req.method === "HEAD") && sessionImgM) {
        const { readSessionImage } = await import("./kernel/sessions/session-images.ts");
        const img = readSessionImage(DATA, sessionImgM[1], sessionImgM[2]);
        if (img) return new Response(req.method === "HEAD" ? null : img.bin, { headers: { "Content-Type": img.mime, "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=31536000, immutable" } });
        return new Response("not found", { status: 404 });
      }
      // Android 客户端自更新：data/app/ 由 scripts/android-release.sh 写入（APK 不进 git）
      if (p === "/api/app/android") {
        const f = join(DATA, "app", "android.json");
        if (!existsSync(f)) return json({ ok: false, msg: "尚未发布安卓版本" }, 404);
        return new Response(readFileSync(f), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
      }
      // iOS 客户端「检查更新」：data/app/ios.json 由 scripts/ios-release.sh 写入
      // （{ok,versionName,versionCode,notes,url}，url 为 TestFlight/安装页；ipa 不进 git）
      if (p === "/api/app/ios") {
        const f = join(DATA, "app", "ios.json");
        if (!existsSync(f)) return json({ ok: false, msg: "尚未发布 iOS 版本" }, 404);
        return new Response(readFileSync(f), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
      }
      // macOS 桌面版「检查更新」：未带 ?remote=1 且本地有 data/app/macos.json 时优先返回本地缓存，否则拉取公开更新源
      if (p === "/api/app/macos") {
        const forceRemote = url.searchParams.get("remote") === "1";
        const f = join(DATA, "app", "macos.json");
        const feedUrl = (process.env.OWNWARD_MACOS_UPDATE_URL || DEFAULT_MACOS_FEED_URL).trim() || DEFAULT_MACOS_FEED_URL;
        if (!forceRemote && existsSync(f)) {
          try {
            const parsed = parseMacosReleaseMeta(JSON.parse(readFileSync(f, "utf8")), feedUrl);
            if (parsed) return new Response(JSON.stringify(parsed), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
          } catch { /* fall through to remote */ }
        }
        try {
          const upstream = await fetch(feedUrl, { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(8_000) });
          if (!upstream.ok) return json({ ok: false, msg: `更新源返回异常（HTTP ${upstream.status}）` }, 502);
          const parsed = parseMacosReleaseMeta(await upstream.json(), feedUrl);
          if (!parsed) return json({ ok: false, msg: "更新源元数据格式无效或下载地址未通过校验" }, 502);
          return new Response(JSON.stringify(parsed), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
        } catch (err) {
          return json({ ok: false, msg: `无法连接更新源：${(err as Error)?.message || String(err)}` }, 502);
        }
      }
      // Windows 桌面版「检查更新」：未带 ?remote=1 且本地有 data/app/windows.json 时优先返回本地缓存，否则拉取公开更新源
      if (p === "/api/app/windows") {
        const forceRemote = url.searchParams.get("remote") === "1";
        const f = join(DATA, "app", "windows.json");
        const feedUrl = (process.env.OWNWARD_WINDOWS_UPDATE_URL || DEFAULT_WINDOWS_FEED_URL).trim() || DEFAULT_WINDOWS_FEED_URL;
        if (!forceRemote && existsSync(f)) {
          try {
            const parsed = parseWindowsReleaseMeta(JSON.parse(readFileSync(f, "utf8")), feedUrl);
            if (parsed) return new Response(JSON.stringify(parsed), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
          } catch { /* fall through to remote */ }
        }
        try {
          const upstream = await fetch(feedUrl, { headers: { "Accept": "application/json" }, signal: AbortSignal.timeout(8_000) });
          if (!upstream.ok) return json({ ok: false, msg: `更新源返回异常（HTTP ${upstream.status}）` }, 502);
          const parsed = parseWindowsReleaseMeta(await upstream.json(), feedUrl);
          if (!parsed) return json({ ok: false, msg: "更新源元数据格式无效或下载地址未通过校验" }, 502);
          return new Response(JSON.stringify(parsed), { headers: { "Content-Type": "application/json", "Cache-Control": "no-cache" } });
        } catch (err) {
          return json({ ok: false, msg: `无法连接更新源：${(err as Error)?.message || String(err)}` }, 502);
        }
      }
      if ((req.method === "GET" || req.method === "HEAD") && p === "/app/ownward.apk") {
        const f = join(DATA, "app", "ownward.apk");
        if (!existsSync(f)) return new Response("not found", { status: 404 });
        const size = String(statSync(f).size);
        return new Response(req.method === "HEAD" ? null : Bun.file(f), {
          headers: { "Content-Type": "application/vnd.android.package-archive", "Content-Length": size, "Cache-Control": "no-cache" },
        });
      }
      if (p === "/api/state") return json(stateSnapshot());
      // 远端桌面端 / 客户端统一会话换取：凭证通过 Authorization: Bearer（或已有 cookie）校验后，
      // 通过 Set-Cookie 写入 HttpOnly ownward_token + ownward_ui_session，避免把令牌放进 URL 查询串。
      if (req.method === "POST" && p === "/api/auth/session") {
        const secureCookie = (req.headers.get("x-forwarded-proto") || "").includes("https") || url.protocol === "https:" ? "; Secure" : "";
        const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
        const snap = stateSnapshot();
        if (listenAll && apiToken && tokenAuthed) {
          headers.append("Set-Cookie", `ownward_token=${apiToken}; Path=/; HttpOnly; SameSite=Strict${secureCookie}; Max-Age=31536000`);
          headers.append("Set-Cookie", `${UI_SESSION_COOKIE}=${issueBrowserSession()}; Path=/; HttpOnly; SameSite=Strict${secureCookie}; Max-Age=${browserSessionTTL / 1000}`);
        }
        return new Response(JSON.stringify({
          ok: true,
          authRequired: listenAll,
          authenticated: !listenAll || tokenAuthed || isLocal,
          hostName: snap.hostName,
          version: snap.version,
          build: snap.build,
          assistantName: snap.assistantName,
          nextWorkbench: existsSync(join(webNextDist, "index.html")),
        }), { status: 200, headers });
      }
      if (req.method === "POST" && p === "/api/auth/logout") {
        const secureCookie = (req.headers.get("x-forwarded-proto") || "").includes("https") || url.protocol === "https:" ? "; Secure" : "";
        const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
        headers.append("Set-Cookie", `ownward_token=; Path=/; HttpOnly; SameSite=Strict${secureCookie}; Max-Age=0`);
        headers.append("Set-Cookie", `${UI_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict${secureCookie}; Max-Age=0`);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }
      const configResponse = await routeConfig(req, url, undefined, {
        humanWriteDenial: () => humanWriteDenial(req, { tokenAuthed }),
        onApplied: () => {
          broadcast("state", stateSnapshot());
          invalidateWorkItemsCache();
          notifyWorkChanged("config");
        },
      });
      if (configResponse) return configResponse;
      const skillsResponse = await routeSkills(req, url, {
        humanWriteDenial: () => humanWriteDenial(req, { tokenAuthed }),
      });
      if (skillsResponse) return skillsResponse;
      const shiftsResponse = await routeShifts(req, url, {
        humanWriteDenial: () => humanWriteDenial(req, { tokenAuthed }),
      });
      if (shiftsResponse) return shiftsResponse;
      const reportDraftsResponse = await routeReportDrafts(req, url, {
        humanWriteDenial: () => humanWriteDenial(req, { tokenAuthed }),
        onChanged: () => broadcastInbox("report-drafts"),
      });
      if (reportDraftsResponse) return reportDraftsResponse;
      const peerIp = server.requestIP(req)?.address || "";
      const localFilesResponse = await routeLocalFiles(req, url, {
        isLocal,
        tokenAuthed,
        expectedHost: effectiveRequestHost(req, isLoopbackIp(peerIp)),
        ownsBrowserSession,
        hasBrowserSessionCookie: (r) => Boolean(browserSessionCookie(r)),
        issuedHumanDenial,
      });
      if (localFilesResponse) return localFilesResponse;
      const isSandboxedOrigin = (r: Request) => r.headers.get("origin") === "null" || r.headers.get("sec-fetch-site") === "cross-site";
      if (req.method === "GET" && p === "/api/shares") {
        if (isSandboxedOrigin(req)) return json({ ok: false, msg: "禁止沙箱或跨站访问" }, 403);
        try {
          const { listAdminShares } = await import("./share.ts");
          const inc = url.searchParams.get("includeExpired") || url.searchParams.get("all");
          const includeExpired = inc === "1" || inc === "true";
          const { shares, counts } = listAdminShares({
            includeArchived: url.searchParams.get("includeArchived") === "1",
            q: url.searchParams.get("q") || undefined,
            visibility: url.searchParams.get("visibility") || undefined,
            includeExpired,
          });
          return new Response(JSON.stringify({ ok: true, shares, counts }), {
            status: 200,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        } catch (err) {
          return json({ ok: false, msg: err instanceof Error ? err.message : String(err) }, 500);
        }
      }
      if (req.method === "POST" && p === "/api/shares/organize") {
        if (isSandboxedOrigin(req)) return json({ ok: false, msg: "禁止沙箱或跨站访问" }, 403);
        let body: { action?: unknown; items?: unknown } | null;
        try { body = await req.json(); } catch { return json({ ok: false, msg: "请求体不是合法 JSON" }, 400); }
        try {
          const { organizeShares } = await import("./share.ts");
          const result = organizeShares(body);
          return json(result, result.ok === false ? result.status : 200);
        } catch (err) {
          if (err instanceof (await import("./share.ts")).ShareConflictError) return json({ ok: false, msg: err.message }, 409);
          return json({ ok: false, msg: err instanceof Error ? err.message : String(err) }, 500);
        }
      }
      if (req.method === "POST" && p === "/api/shares/batch-delete") {
        if (isSandboxedOrigin(req)) return json({ ok: false, msg: "禁止沙箱或跨站访问" }, 403);
        const why = humanWriteDenial(req, { tokenAuthed });
        if (why) return json({ ok: false, msg: why, errorCode: "HUMAN_ONLY" }, 403);
        let body: { ids?: unknown };
        try { body = await req.json() as { ids?: unknown }; } catch { return json({ ok: false, msg: "请求体不是合法 JSON" }, 400); }
        if (!Array.isArray(body?.ids) || body.ids.length === 0 || body.ids.length > 200) {
          return json({ ok: false, msg: "请提供 1–200 条待删除的分享 ID" }, 400);
        }
        const ids = body.ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
        if (!ids.length) return json({ ok: false, msg: "缺少有效的分享 ID" }, 400);
        try {
          const { deleteShares } = await import("./share.ts");
          const res = deleteShares(ids);
          return new Response(JSON.stringify({
            ok: true,
            deletedIds: res.deletedIds,
            notFoundIds: res.notFoundIds,
            freedBytes: res.freedBytes,
            msg: res.deletedIds.length ? `已删除 ${res.deletedIds.length} 份分享` : "未找到可删除的分享",
          }), {
            status: 200,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        } catch (err) {
          if (err instanceof (await import("./share.ts")).ShareConflictError) return json({ ok: false, msg: err.message }, 409);
          return json({ ok: false, msg: err instanceof Error ? err.message : String(err) }, 500);
        }
      }
      const shareActionM = req.method === "POST" ? p.match(/^\/api\/shares\/([A-Za-z0-9_-]{20,64})\/(rollback|content)$/) : null;
      if (shareActionM) {
        if (isSandboxedOrigin(req)) return json({ ok: false, msg: "禁止沙箱或跨站访问" }, 403);
        const why = humanWriteDenial(req, { tokenAuthed });
        if (why) return json({ ok: false, msg: why, errorCode: "HUMAN_ONLY" }, 403);
        const id = shareActionM[1]!;
        const action = shareActionM[2]!;
        let body: Record<string, unknown>;
        try { body = await req.json() as Record<string, unknown>; } catch { return json({ ok: false, msg: "请求体不是合法 JSON" }, 400); }
        if (action === "rollback") {
          const rev = typeof body.revision === "number" ? body.revision : Number(body.revision);
          const { rollbackShare } = await import("./share.ts");
          const res = rollbackShare(id, rev);
          if (res.ok === false) return json({ ok: false, msg: res.msg }, res.status);
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        }
        try {
          const { listAdminShares, publishShare } = await import("./share.ts");
          const pub = publishShare({
            shareId: id,
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(typeof body.html === "string" ? { html: body.html } : {}),
            ...(typeof body.sourcePath === "string" ? { sourcePath: body.sourcePath } : {}),
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
            ...(typeof body.changeNote === "string" ? { changeNote: body.changeNote } : {}),
            ...(typeof body.entry === "string" ? { entry: body.entry } : {}),
          });
          const share = listAdminShares({ includeExpired: true }).shares.find((x) => x.token === id) ?? null;
          return new Response(JSON.stringify({
            ok: true,
            action: pub.action,
            revision: pub.revision,
            previousRevision: pub.previousRevision,
            url: pub.url,
            plainUrl: pub.plainUrl,
            share,
          }), {
            status: 200,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes("未找到分享") ? 404 : 400;
          return json({ ok: false, msg }, status);
        }
      }
      const shareIdM = (req.method === "PATCH" || req.method === "DELETE") ? p.match(/^\/api\/shares\/([A-Za-z0-9_-]{20,64})$/) : null;
      if (shareIdM) {
        if (isSandboxedOrigin(req)) return json({ ok: false, msg: "禁止沙箱或跨站访问" }, 403);
        const why = humanWriteDenial(req, { tokenAuthed });
        if (why) return json({ ok: false, msg: why, errorCode: "HUMAN_ONLY" }, 403);
        const id = shareIdM[1]!;
        if (req.method === "PATCH") {
          let body: Record<string, unknown>;
          try { body = await req.json() as Record<string, unknown>; } catch { return json({ ok: false, msg: "请求体不是合法 JSON" }, 400); }
          const { updateShare } = await import("./share.ts");
          const res = updateShare(id, body as Parameters<typeof updateShare>[1]);
          if (res.ok === false) return json({ ok: false, msg: res.msg }, res.status);
          return new Response(JSON.stringify(res), {
            status: 200,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        }
        try {
          const { deleteShare } = await import("./share.ts");
          const ok = deleteShare(id);
          return json(ok ? { ok: true, msg: "分享已删除" } : { ok: false, msg: "分享不存在" }, ok ? 200 : 404);
        } catch (err) {
          if (err instanceof (await import("./share.ts")).ShareConflictError) return json({ ok: false, msg: err.message }, 409);
          return json({ ok: false, msg: err instanceof Error ? err.message : String(err) }, 500);
        }
      }
      if (req.method === "GET" && p === "/api/git-hygiene") {
        const { gitHygieneScheduleInfo, scanGitHygiene } = await import("./git-hygiene.ts");
        const report = await scanGitHygiene();
        return json({ ok: true, report, schedule: gitHygieneScheduleInfo() });
      }
      const pluginsResponse = await routePlugins(req, url, { local: localPluginAccess });
      if (pluginsResponse) return pluginsResponse;
      const portfolioResponse = await routePortfolio(req, url);
      if (portfolioResponse) return portfolioResponse;
      if (p === "/api/system/connectors") return json(await (await import("./connectors.ts")).connectorDiagnostics());
      if (isDevDomainRoute(p)) {
        const dev = await routeDevDomain(req, url);
        if (shouldBroadcastTaskUpdate(req.method, p, dev)) {
          broadcast("tasks", loadTasks().slice(-30).reverse());
          broadcastInbox("work");
          notifyWorkChanged("tasks");
        }
        return dev ?? new Response("not found", { status: 404 });
      }
      const wb = await handleWorkbench(req, url);
      if (wb) return wb;
      if (p === "/api/feed") return json(readFeed(parseInt(url.searchParams.get("limit") || "100", 10)));
      if (p === "/api/tasks") return json(loadTasks().slice(-30).reverse());

      if (p === "/api/events") {
        let ctrl: ReadableStreamDefaultController;
        const desktopNativeNotify = url.searchParams.get("client") === "macos-desktop" && url.searchParams.get("nativeNotify") === "1";
        const sseClientId = (url.searchParams.get("clientId") || "").trim().slice(0, 80);
        const sseLabel = (url.searchParams.get("label") || "").trim().slice(0, 80);
        const sseMode = (url.searchParams.get("mode") || "").trim();
        const sseIsLocal = isLocal && sseMode !== "remote";
        const stream = new ReadableStream({
          start(c) {
            ctrl = c;
            sseClients.add(c);
            if (desktopNativeNotify) {
              sseCleanups.set(c, registerDesktopNotifier({ clientId: sseClientId, isLocal: sseIsLocal, label: sseLabel }));
            }
            c.enqueue(formatSseEvent("state", stateSnapshot()));
            const job = onboardingProgress().job;
            if (job.id) c.enqueue(formatSseEvent("onboarding", job));
            c.enqueue(formatSseEvent("inbox", { rev: inboxRevision, at: new Date().toISOString() }));
            // 首帧带一份整的看板，客户端不必再单拉。复用 1s 内的缓存 / 正在算的那趟：每条新连接都现算一份全量太贵（评审第 5 条）；
            // 那一趟若开始于某次变化之前，变化本身会触发 publish（单飞，算完补算），新结果照样推到这条连接上
            void workItemsSnapshot({ maxAgeMs: 1_000 }).then((w) => { try { c.enqueue(formatSseEvent("work", { ...w, since: null })); } catch { /* 已断开 */ } }).catch(() => {});
          },
          cancel() { dropSseClient(ctrl); },
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
        });
      }

      if (req.method === "POST" && p === "/api/action") {
        const { action, incidentId } = await req.json() as { action: string; incidentId?: unknown };
        if (action === "triage") { runTriage().then(() => { broadcast("state", stateSnapshot()); broadcastInbox("triage"); }).catch((e) => log(`triage action: ${e}`)); return json({ ok: true, msg: "triage 已触发" }); }
        if (action === "heartbeat") { runHeartbeat().then(() => { broadcast("state", stateSnapshot()); broadcastInbox("heartbeat"); }).catch((e) => log(`heartbeat action: ${e}`)); return json({ ok: true, msg: "heartbeat 已触发" }); }
        if (action === "git-hygiene") {
          import("./git-hygiene.ts").then((m) => m.runGitHygieneCheck({ force: true })).then(() => { broadcast("state", stateSnapshot()); broadcastInbox("git-hygiene"); }).catch((e) => log(`git-hygiene action: ${e}`));
          return json({ ok: true, msg: "Git 清理巡检已触发" });
        }
        if (action === "breaker-reset") {
          // 恢复熔断必须只走人工入口：/api/action 不在 isHumanOnlyRoute 白名单里，
          // 不单独校验的话 agent 能 curl 自己把闸打开（/api/actions/choose 已有这道门）。
          const why = incidentId === undefined ? humanWriteDenial(req, { tokenAuthed }) : issuedHumanDenial(req, tokenAuthed);
          if (why) return json({ ok: false, msg: why, errorCode: "HUMAN_ONLY" }, 403);
          const [{ recoverBackgroundAI }, { validBreakerIncidentId }] = await Promise.all([import("./breaker-actions.ts"), import("./heartbeat-breaker.ts")]);
          const target = validBreakerIncidentId(incidentId) ? { incidentId } : undefined;
          if (incidentId !== undefined && !target)
            return json({ ok: false, msg: "暂停标识无效", code: "BREAKER_INCIDENT_INVALID", errorCode: "BREAKER_INCIDENT_INVALID" }, 400);
          const result = recoverBackgroundAI(tokenAuthed ? "mobile" : "web", target);
          if (result.ok === false) return json({ ok: false, msg: result.msg, code: result.code, errorCode: result.code }, result.status);
          broadcastInbox("actions");
          return json(result);
        }
        if (action === "test-notify") {
          // force：自测就是要验通道，前台/静默/冷却都不该把它吞掉；结果如实回报，别报「已发送」骗人
          const pushed = await notify("✅ dashboard 测试通知", {
            source: "system",
            level: "act",
            force: true,
            route: "/?tab=work&item=assistant",
          });
          return json({ ok: true, msg: pushed ? "已发送" : "通道都没发出去，看设置里的通知开关" });
        }
        if (action === "open-vault") {
          // 走本机 open 命令：webview 里自定义协议跳转会被 WKWebView 拦截。
          // 打开器按平台分：Windows 上没有 `open`，硬调会抛 ENOENT 并把整个请求
          // 变成 500 HTML 错误页（不是 JSON），前端只会看到一坨乱码。
          const uri = `obsidian://open?path=${encodeURIComponent(stateSnapshot().vaultToday)}`;
          const opener = process.platform === "darwin" ? ["open", uri]
            : process.platform === "win32" ? ["cmd", "/c", "start", "", uri]
            : ["xdg-open", uri];
          try { Bun.spawn(opener, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); }
          catch { return json({ ok: false, msg: "打不开 Obsidian（没装，或系统没注册 obsidian:// 协议）" }, 500); }
          return json({ ok: true, msg: "已在 Obsidian 打开" });
        }
        return json({ ok: false, msg: `未知动作: ${action}` }, 400);
      }

      if (req.method === "GET" && p === "/api/fs/dirs") {
        const { listDirs } = await import("./fs-browse.ts");
        const r = listDirs(url.searchParams.get("path"), cfg.architecture?.allowedRoots ?? []);
        return json(r, r.ok ? 200 : 400);
      }

      return new Response("not found", { status: 404 });
  };

  const srv = Bun.serve({
    hostname: listenAll ? "0.0.0.0" : "127.0.0.1",
    port,
    idleTimeout: 120, // SSE 长连接：默认 10s 会掐断流；配合 15s 的 state 推送保活
    async fetch(req, server) { return secureResponse(await handle(req, server), new URL(req.url).pathname); },
  });
  registerDashboardServer(srv);
  log(`dashboard: http://127.0.0.1:${srv.port}`);  // 原先写在 return 之后，从没执行过
  return srv;
}

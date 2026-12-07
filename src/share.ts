// Ownward 外部可访问静态 HTML 分享托管：
// 非项目类产物（调研报告、数据对比、专题分析、复盘简报等）统一落盘到 ~/.ownward/share/（可配置），
// 按可见性暴露高熵随机链接：免登 `/share/link/<token>`、需令牌 `/share/auth/<token>`（向下兼容旧 `/share/<token>`），
// 并强制沙箱 CSP 隔离同源 Cookie。
import { randomBytes } from "crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { extname, join, resolve } from "path";
import { MainError } from "./agent-mcp.ts";
import { registerAgentTool } from "./agent-tool-registry.ts";
import { BRAND_FAVICON_LINK_TAG, injectShareBrandHead } from "./brand-icon.ts";
import { isStrictlyWithin } from "./path-within.ts";
import { cfg, ensureDir, expandHome, log, workbenchUrl } from "./util.ts";

export type ShareVisibility = "link" | "auth";
export type ShareRouteMode = ShareVisibility | "legacy";

export interface ParsedShareRoute {
  mode: ShareRouteMode;
  token: string;
  subPath: string | undefined;
  hasTrailingSlash: boolean;
  basePath: string;
}

export interface ShareEntry {
  token: string;
  title: string;
  slug: string;
  relDir: string;
  entry: string;
  visibility: ShareVisibility;
  isDir?: boolean;
  roleId?: string;
  taskId?: string;
  createdAt: string;
  expiresAt?: string;
  bytes: number;
}

interface ShareIndexFile {
  version: 1;
  items: ShareEntry[];
}

export interface PublishShareInput {
  title: string;
  html?: string;
  sourcePath?: string;
  slug?: string;
  entry?: string;
  visibility?: ShareVisibility;
  expiresDays?: number;
  roleId?: string;
  taskId?: string;
}

export interface PublishShareResult {
  entry: ShareEntry;
  url: string;
  localPath: string;
  visibilityLabel: string;
}

export type ResolveShareResult =
  | { kind: "file"; bin: Uint8Array; mime: string; isHtml: boolean; entry: ShareEntry; csp?: string }
  | { kind: "redirect"; location: string; reason: "trailing-slash" | "visibility-mismatch"; entry: ShareEntry }
  | { kind: "auth-required"; entry?: ShareEntry; canonicalPath?: string }
  | { kind: "expired"; entry: ShareEntry }
  | { kind: "not-found" };

export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
export const SHARE_AUTH_REQUIRED_TEXT = "这是一份受限分享，需要 Ownward 令牌/登录后访问";
const SHARE_TYPED_ROUTE_RE = /^\/share\/(link|auth)\/([A-Za-z0-9_-]{20,64})(?:\/(.*))?$/;
const SHARE_LEGACY_ROUTE_RE = /^\/share\/([A-Za-z0-9_-]{20,64})(?:\/(.*))?$/;

export function normalizeShareVisibility(v: unknown): ShareVisibility {
  // 任何未知/损坏值一律 fail-closed 按 auth 处理，绝不意外放开免登访问
  return v === "link" ? "link" : "auth";
}

export function sharePathFor(visibility: ShareVisibility, token: string): string {
  return `/share/${visibility === "link" ? "link" : "auth"}/${token}`;
}

export function shareVisibilityLabel(visibility: ShareVisibility): string {
  return visibility === "auth" ? "需令牌" : "免登";
}

export function shareVisibilityHint(visibility: ShareVisibility): string {
  return visibility === "auth"
    ? "需 Ownward 令牌/登录后访问（不可免登外发）"
    : "持链免登可访问（可直接外发）";
}

export function parseShareRoutePath(pathname: string): ParsedShareRoute | null {
  const typed = pathname.match(SHARE_TYPED_ROUTE_RE);
  if (typed) {
    const mode = typed[1] as ShareVisibility;
    const token = typed[2]!;
    const subPath = typed[3];
    return {
      mode,
      token,
      subPath,
      hasTrailingSlash: subPath !== undefined && (subPath === "" || subPath.endsWith("/")),
      basePath: `/share/${mode}/${token}`,
    };
  }
  const legacy = pathname.match(SHARE_LEGACY_ROUTE_RE);
  if (legacy) {
    const token = legacy[1]!;
    const subPath = legacy[2];
    return {
      mode: "legacy",
      token,
      subPath,
      hasTrailingSlash: subPath !== undefined && (subPath === "" || subPath.endsWith("/")),
      basePath: `/share/${token}`,
    };
  }
  return null;
}
const MAX_SINGLE_HTML_BYTES = 20 * 1024 * 1024;
const MAX_DIR_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_DIR_FILES = 100;
const DAY_MS = 86_400_000;

export const SHARE_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".pdf": "application/pdf",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

export function shareRoot(overrideRoot?: string): string {
  const raw = String(overrideRoot || cfg.share?.root || "~/.ownward/share").trim() || "~/.ownward/share";
  return resolve(expandHome(raw));
}

function indexFilePath(root: string): string {
  return join(root, "index.json");
}

function readIndex(root: string): ShareIndexFile {
  const file = indexFilePath(root);
  if (!existsSync(file)) return { version: 1, items: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const items = Array.isArray(raw?.items) ? raw.items.filter((x: unknown): x is ShareEntry => {
      if (!x || typeof x !== "object") return false;
      const e = x as Record<string, unknown>;
      return typeof e.token === "string" && SHARE_TOKEN_RE.test(e.token)
        && typeof e.relDir === "string" && !!e.relDir
        && typeof e.entry === "string" && !!e.entry;
    }) : [];
    return { version: 1, items };
  } catch {
    return { version: 1, items: [] };
  }
}

function writeIndex(root: string, data: ShareIndexFile): void {
  ensureDir(root);
  const file = indexFilePath(root);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

export function sanitizeShareSlug(raw: string): string {
  const cleaned = String(raw || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "report";
}

function escapeHtmlText(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function normalizeHtmlDocument(html: string, title: string): string {
  const trimmed = html.trim();
  if (/^<!doctype\s+html\b/i.test(trimmed) || /<html[\s>]/i.test(trimmed)) {
    return injectShareBrandHead(html, { title });
  }
  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${escapeHtmlText(title)}</title>`,
    `  ${BRAND_FAVICON_LINK_TAG}`,
    "  <style>",
    "    :root { color-scheme: light dark; }",
    "    body { font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; line-height: 1.65; max-width: 900px; margin: 0 auto; padding: 28px 20px 56px; }",
    "    pre, code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }",
    "    pre { overflow-x: auto; padding: 12px 14px; border-radius: 8px; background: rgba(127,127,127,.1); }",
    "    table { border-collapse: collapse; width: 100%; margin: 16px 0; }",
    "    th, td { border: 1px solid rgba(127,127,127,.25); padding: 8px 10px; text-align: left; }",
    "  </style>",
    "</head>",
    "<body>",
    html,
    "</body>",
    "</html>",
  ].join("\n");
}

function safeSubPathSegments(relPath: string): string[] | null {
  const normalized = relPath.replace(/^\/+/, "");
  if (!normalized) return [];
  if (normalized.includes("\\") || normalized.includes("\0")) return null;
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.startsWith(".")) return null;
    if (/[\x00-\x1f\x7f]/.test(part)) return null;
  }
  return parts;
}

function copySafeDirectory(srcDir: string, dstDir: string): { totalBytes: number; fileCount: number } {
  const realSrcRoot = realpathSync(srcDir);
  let totalBytes = 0;
  let fileCount = 0;

  const walk = (curSrc: string, curDst: string) => {
    ensureDir(curDst);
    for (const name of readdirSync(curSrc)) {
      if (name.startsWith(".")) continue;
      const srcPath = join(curSrc, name);
      const lstat = lstatSync(srcPath);
      if (lstat.isSymbolicLink()) throw new Error(`分享目录不允许包含符号链接: ${name}`);
      if (lstat.isDirectory()) {
        walk(srcPath, join(curDst, name));
        continue;
      }
      if (!lstat.isFile()) continue;
      const ext = extname(name).toLowerCase();
      if (!SHARE_MIME[ext]) throw new Error(`不支持分享该文件类型: ${name}`);
      fileCount++;
      if (fileCount > MAX_DIR_FILES) throw new Error(`分享目录文件数超过上限 (${MAX_DIR_FILES})`);
      totalBytes += lstat.size;
      if (totalBytes > MAX_DIR_TOTAL_BYTES) throw new Error("分享目录总大小超过 30MB 上限");
      const realSrc = realpathSync(srcPath);
      if (!isStrictlyWithin(realSrcRoot, realSrc)) throw new Error("源文件越界");
      copyFileSync(srcPath, join(curDst, name));
    }
  };

  walk(realSrcRoot, dstDir);
  return { totalBytes, fileCount };
}

export function isShareExpired(entry: Pick<ShareEntry, "expiresAt">, now = Date.now()): boolean {
  if (!entry.expiresAt) return false;
  const ms = Date.parse(entry.expiresAt);
  return Number.isFinite(ms) && ms <= now;
}

/** 构造 /share HTML 的沙箱 CSP：刻意不包含 allow-same-origin，使页面运行在 opaque origin 下，
 *  绝对无法携带工作台的 ownward_token / ownward_ui_session Cookie 或调用同源 /api/*。 */
export function buildShareHtmlCsp(shareAssetPrefix?: string): string {
  const assetSrc = shareAssetPrefix ? ` ${shareAssetPrefix}` : "";
  return [
    "sandbox allow-scripts allow-popups allow-downloads",
    "default-src 'none'",
    `style-src 'unsafe-inline'${assetSrc}`,
    `script-src 'unsafe-inline'${assetSrc}`,
    `img-src data: blob:${assetSrc}`,
    `font-src data:${assetSrc}`,
    `media-src data: blob:${assetSrc}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** 独立打开 SVG 子资源时的只读沙箱 CSP（禁脚本、无 allow-same-origin）。 */
export function buildShareSvgCsp(): string {
  return "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'";
}

export function publishShare(input: PublishShareInput, opts: { root?: string; now?: number; baseUrl?: string } = {}): PublishShareResult {
  const title = String(input.title || "").trim().slice(0, 140);
  if (!title) throw new Error("title 不能为空");
  const hasHtml = typeof input.html === "string" && input.html.trim().length > 0;
  const hasSource = typeof input.sourcePath === "string" && input.sourcePath.trim().length > 0;
  if (hasHtml === hasSource) throw new Error("html 与 sourcePath 必须二选一");

  const root = shareRoot(opts.root);
  ensureDir(root);
  const nowMs = opts.now ?? Date.now();
  const dt = new Date(nowMs);
  const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
  const ymd = `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}`;
  const slug = sanitizeShareSlug(input.slug || title);
  const token = randomBytes(16).toString("base64url"); // 22 chars, 128-bit entropy
  const shortId = randomBytes(4).toString("hex");
  const relDir = `${ym}/${ymd}-${slug}-${shortId}`;
  const targetDir = join(root, relDir);
  ensureDir(targetDir);

  let entryName = "index.html";
  let bytes = 0;
  let isDir = false;

  try {
    if (hasHtml) {
      const fullHtml = normalizeHtmlDocument(input.html!, title);
      const buf = Buffer.from(fullHtml, "utf8");
      if (buf.byteLength > MAX_SINGLE_HTML_BYTES) throw new Error("HTML 内容超过 20MB 上限");
      writeFileSync(join(targetDir, entryName), buf, { mode: 0o644 });
      bytes = buf.byteLength;
    } else {
      const src = resolve(expandHome(input.sourcePath!.trim()));
      if (!existsSync(src)) throw new Error(`源文件或目录不存在: ${src}`);
      const st = lstatSync(src);
      if (st.isSymbolicLink()) throw new Error("不允许直接分享符号链接");
      if (st.isFile()) {
        const ext = extname(src).toLowerCase();
        if (ext !== ".html" && ext !== ".htm") throw new Error("sourcePath 为单文件时仅支持 .html/.htm");
        if (st.size > MAX_SINGLE_HTML_BYTES) throw new Error("HTML 文件超过 20MB 上限");
        copyFileSync(src, join(targetDir, entryName));
        bytes = st.size;
      } else if (st.isDirectory()) {
        const requestedEntry = String(input.entry || "index.html").trim();
        const segs = safeSubPathSegments(requestedEntry);
        if (!segs || !segs.length) throw new Error("entry 路径非法");
        entryName = segs.join("/");
        const copied = copySafeDirectory(src, targetDir);
        if (!existsSync(join(targetDir, entryName))) throw new Error(`目录中未找到入口文件: ${entryName}`);
        bytes = copied.totalBytes;
        isDir = true;
      } else {
        throw new Error("sourcePath 必须是普通文件或目录");
      }
    }
  } catch (err) {
    try { rmSync(targetDir, { recursive: true, force: true }); } catch { /* 清理失败不遮盖原错 */ }
    throw err;
  }

  const defaultVis: ShareVisibility = cfg.share?.defaultVisibility === "auth" ? "auth" : "link";
  const visibility: ShareVisibility = input.visibility === "auth" || input.visibility === "link" ? input.visibility : defaultVis;
  const rawExpire = input.expiresDays ?? (typeof cfg.share?.defaultExpireDays === "number" ? cfg.share.defaultExpireDays : 30);
  const expiresDays = Number.isFinite(rawExpire) ? rawExpire : 30;
  const expiresAt = expiresDays > 0 ? new Date(nowMs + expiresDays * DAY_MS).toISOString() : undefined;

  const entry: ShareEntry = {
    token,
    title,
    slug,
    relDir,
    entry: entryName,
    visibility,
    ...(isDir ? { isDir: true } : {}),
    ...(input.roleId ? { roleId: input.roleId } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    createdAt: new Date(nowMs).toISOString(),
    ...(expiresAt ? { expiresAt } : {}),
    bytes,
  };

  const index = readIndex(root);
  index.items.unshift(entry);
  writeIndex(root, index);

  const pathPart = sharePathFor(visibility, token);
  const url = opts.baseUrl ? `${opts.baseUrl.replace(/\/+$/, "")}${pathPart}` : workbenchUrl(pathPart);
  return { entry, url, localPath: join(targetDir, entryName), visibilityLabel: shareVisibilityLabel(visibility) };
}

export function listShares(opts: { root?: string; includeExpired?: boolean; now?: number; baseUrl?: string } = {}): Array<ShareEntry & { url: string; visibilityLabel: string; expired: boolean }> {
  const root = shareRoot(opts.root);
  const now = opts.now ?? Date.now();
  const base = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : "";
  return readIndex(root).items
    .map((entry) => {
      const visibility = normalizeShareVisibility(entry.visibility);
      const expired = isShareExpired(entry, now);
      const pathPart = sharePathFor(visibility, entry.token);
      const url = base ? `${base}${pathPart}` : workbenchUrl(pathPart);
      return { ...entry, visibility, url, visibilityLabel: shareVisibilityLabel(visibility), expired };
    })
    .filter((item) => opts.includeExpired || !item.expired);
}

export function deleteShare(token: string, opts: { root?: string } = {}): boolean {
  if (!SHARE_TOKEN_RE.test(token)) return false;
  const root = shareRoot(opts.root);
  const index = readIndex(root);
  const found = index.items.find((x) => x.token === token);
  if (!found) return false;
  index.items = index.items.filter((x) => x.token !== token);
  writeIndex(root, index);
  try {
    const realRoot = realpathSync(root);
    const dir = join(root, found.relDir);
    if (existsSync(dir)) {
      const realDir = realpathSync(dir);
      if (isStrictlyWithin(realRoot, realDir)) {
        rmSync(realDir, { recursive: true, force: true });
      }
    }
  } catch (err) {
    log(`share delete cleanup failed [${token}]: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

/** 清理已过期超过 graceDays（默认 7 天）的分享目录与索引项 */
export function pruneExpiredShares(opts: { root?: string; now?: number; graceDays?: number } = {}): number {
  const root = shareRoot(opts.root);
  if (!existsSync(indexFilePath(root))) return 0;
  const now = opts.now ?? Date.now();
  const graceMs = Math.max(0, opts.graceDays ?? 7) * DAY_MS;
  const index = readIndex(root);
  const keep: ShareEntry[] = [];
  let pruned = 0;
  const realRoot = realpathSync(root);

  for (const item of index.items) {
    const expMs = item.expiresAt ? Date.parse(item.expiresAt) : NaN;
    if (Number.isFinite(expMs) && expMs + graceMs <= now) {
      pruned++;
      try {
        const dir = join(root, item.relDir);
        if (existsSync(dir)) {
          const realDir = realpathSync(dir);
          if (isStrictlyWithin(realRoot, realDir)) rmSync(realDir, { recursive: true, force: true });
        }
      } catch { /* ignore */ }
    } else {
      keep.push(item);
    }
  }
  if (pruned > 0) writeIndex(root, { version: 1, items: keep });
  return pruned;
}

function encodeSubPath(segs: string[]): string {
  return segs.map((s) => encodeURIComponent(s)).join("/");
}

function buildCanonicalAuthPath(token: string, rawSubPath: string | undefined, hasTrailingSlash: boolean): string {
  const base = sharePathFor("auth", token);
  if (!rawSubPath) return hasTrailingSlash ? `${base}/` : base;
  try {
    const decoded = decodeURIComponent(rawSubPath);
    if (decoded.endsWith("//")) return base;
    const trailing = decoded.endsWith("/");
    const trimmed = trailing ? decoded.slice(0, -1) : decoded;
    const segs = safeSubPathSegments(trimmed);
    if (!segs || !segs.length) return base;
    return `${base}/${encodeSubPath(segs)}${trailing ? "/" : ""}`;
  } catch {
    return base;
  }
}

function isDirectoryShare(entry: ShareEntry, realShareDir: string): boolean {
  if (entry.isDir === true) return true;
  if (entry.entry.includes("/")) return true;
  if (entry.isDir === false) return false;
  // 兼容旧版 index.json（无 isDir 字段）：目录内包含多文件或入口非单文件则视为目录型静态站点
  try {
    const names = readdirSync(realShareDir).filter((n) => !n.startsWith("."));
    return names.length > 1 || (names.length === 1 && names[0] !== entry.entry);
  } catch {
    return false;
  }
}

export function resolveShareRequest(
  token: string,
  subPath: string | undefined,
  opts: {
    root?: string;
    authed?: boolean;
    now?: number;
    requestOrigin?: string;
    routeMode?: ShareRouteMode;
    hasTrailingSlash?: boolean;
  } = {},
): ResolveShareResult {
  if (!SHARE_TOKEN_RE.test(token)) return { kind: "not-found" };
  const routeMode: ShareRouteMode = opts.routeMode ?? "legacy";
  const root = shareRoot(opts.root);
  const entry = readIndex(root).items.find((x) => x.token === token);
  if (!entry) {
    // 未登录访问 /share/auth/<token> 不暴露 token 存在性，统一要求鉴权
    if (routeMode === "auth" && !opts.authed) return { kind: "auth-required" };
    return { kind: "not-found" };
  }

  const realVisibility = normalizeShareVisibility(entry.visibility);
  const hasTrailingSlash = opts.hasTrailingSlash ?? (subPath === "" || Boolean(subPath && subPath.endsWith("/")));

  // 严守权限边界：任何 auth 分享（无论经 /share/auth/、旧 /share/ 还是手工拼 /share/link/）在未鉴权时一律先拦住，
  // 既不绕过鉴权，也不在未登录时暴露是否过期或是否为目录型站点。
  if (realVisibility === "auth" && !opts.authed) {
    const canonicalPath = routeMode === "link"
      ? buildCanonicalAuthPath(token, subPath, hasTrailingSlash)
      : undefined;
    return { kind: "auth-required", entry, ...(canonicalPath ? { canonicalPath } : {}) };
  }

  if (isShareExpired(entry, opts.now ?? Date.now())) return { kind: "expired", entry };

  const relDirSegments = safeSubPathSegments(entry.relDir);
  if (!relDirSegments || !relDirSegments.length) return { kind: "not-found" };

  try {
    const realRoot = realpathSync(root);
    const shareDir = join(root, ...relDirSegments);
    if (!existsSync(shareDir)) return { kind: "not-found" };
    const realShareDir = realpathSync(shareDir);
    if (!isStrictlyWithin(realRoot, realShareDir)) return { kind: "not-found" };

    const canonicalBasePath = sharePathFor(realVisibility, token);
    const modeMismatch = routeMode !== "legacy" && routeMode !== realVisibility;
    const targetBasePath = routeMode === "legacy" ? `/share/${token}` : canonicalBasePath;

    let realTarget: string;
    if (!subPath) {
      const entrySegs = safeSubPathSegments(entry.entry);
      if (!entrySegs || !entrySegs.length) return { kind: "not-found" };
      const entryCandidate = join(realShareDir, ...entrySegs);
      if (!existsSync(entryCandidate)) return { kind: "not-found" };
      const realEntry = realpathSync(entryCandidate);
      if (!isStrictlyWithin(realShareDir, realEntry) || !statSync(realEntry).isFile()) return { kind: "not-found" };

      if (entrySegs.length > 1) {
        return {
          kind: "redirect",
          location: `${targetBasePath}/${encodeSubPath(entrySegs)}`,
          reason: modeMismatch ? "visibility-mismatch" : "trailing-slash",
          entry,
        };
      }
      if (isDirectoryShare(entry, realShareDir)) {
        if (modeMismatch || !hasTrailingSlash) {
          return {
            kind: "redirect",
            location: `${targetBasePath}/`,
            reason: modeMismatch ? "visibility-mismatch" : "trailing-slash",
            entry,
          };
        }
      } else if (modeMismatch) {
        return {
          kind: "redirect",
          location: `${canonicalBasePath}${hasTrailingSlash ? "/" : ""}`,
          reason: "visibility-mismatch",
          entry,
        };
      }
      realTarget = realEntry;
    } else {
      let decodedSub = "";
      try { decodedSub = decodeURIComponent(subPath); } catch { return { kind: "not-found" }; }
      if (decodedSub.endsWith("//")) return { kind: "not-found" };
      const wantDirIndex = decodedSub.endsWith("/");
      const trimmedSub = wantDirIndex ? decodedSub.slice(0, -1) : decodedSub;
      const segs = safeSubPathSegments(trimmedSub);
      if (!segs || !segs.length) return { kind: "not-found" };

      const candidate = join(realShareDir, ...segs);
      if (!existsSync(candidate)) return { kind: "not-found" };
      const realCandidate = realpathSync(candidate);
      if (!isStrictlyWithin(realShareDir, realCandidate)) return { kind: "not-found" };
      const st = statSync(realCandidate);

      if (st.isDirectory()) {
        const dirIndex = join(realCandidate, "index.html");
        if (!existsSync(dirIndex)) return { kind: "not-found" };
        const realDirIndex = realpathSync(dirIndex);
        if (!isStrictlyWithin(realShareDir, realDirIndex) || !statSync(realDirIndex).isFile()) return { kind: "not-found" };
        if (modeMismatch || !wantDirIndex) {
          return {
            kind: "redirect",
            location: `${targetBasePath}/${encodeSubPath(segs)}/`,
            reason: modeMismatch ? "visibility-mismatch" : "trailing-slash",
            entry,
          };
        }
        realTarget = realDirIndex;
      } else if (st.isFile()) {
        if (wantDirIndex) return { kind: "not-found" };
        if (modeMismatch) {
          return {
            kind: "redirect",
            location: `${canonicalBasePath}/${encodeSubPath(segs)}`,
            reason: "visibility-mismatch",
            entry,
          };
        }
        realTarget = realCandidate;
      } else {
        return { kind: "not-found" };
      }
    }

    const ext = extname(realTarget).toLowerCase();
    const mime = SHARE_MIME[ext];
    if (!mime) return { kind: "not-found" };

    const isHtml = ext === ".html" || ext === ".htm";
    const assetPrefix = isHtml && opts.requestOrigin ? `${opts.requestOrigin.replace(/\/+$/, "")}${targetBasePath}/` : undefined;
    const csp = isHtml ? buildShareHtmlCsp(assetPrefix) : ext === ".svg" ? buildShareSvgCsp() : undefined;
    const bin = isHtml
      ? Buffer.from(injectShareBrandHead(readFileSync(realTarget, "utf8"), { title: entry.title, origin: opts.requestOrigin }), "utf8")
      : readFileSync(realTarget);
    return {
      kind: "file",
      bin,
      mime,
      isHtml,
      entry,
      ...(csp ? { csp } : {}),
    };
  } catch {
    return { kind: "not-found" };
  }
}

export function registerShareTools(): void {
  registerAgentTool({
    name: "publish_share",
    kinds: ["task", "topic-master", "org-main"],
    description: [
      "将非项目类产出（调研报告、数据对比、专题分析、复盘简报、可视化展示等）以自包含 HTML 发布到 Ownward share 目录，返回按可见性区分的分享链接：免登链接为 /share/link/<token>，需令牌链接为 /share/auth/<token>。",
      "与具体代码项目直接相关的文档/设计仍应写入对应项目目录或项目知识库的 .md 文件，不要滥用此工具。",
      "请提供 html（完整自包含 HTML 字符串，内联 CSS/JS 且适配手机与桌面端）或 source_path（工作区内已生成的 .html 文件或静态站点目录）。回传给用户时请明确注明可见性（「免登」或「需令牌」）。",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "页面标题（必填，简明概括产出内容）" },
        html: { type: "string", description: "自包含 HTML 内容（与 source_path 二选一）" },
        source_path: { type: "string", description: "已生成的本地 .html 文件或静态目录绝对路径（与 html 二选一）" },
        slug: { type: "string", description: "可选：英文/拼音短名，用于本地目录命名（如 q4-pricing-review）" },
        entry: { type: "string", description: "可选：source_path 为目录时的入口文件名，默认 index.html" },
        visibility: { type: "string", enum: ["link", "auth"], description: "link=免登随机链接（/share/link/<token>，持链免登可看，默认）；auth=受限链接（/share/auth/<token>，需 Ownward 令牌/登录后访问，适合敏感内容）" },
        expires_days: { type: "integer", description: "可选：有效天数（默认 30；0 表示永久）" },
      },
      required: ["title"],
      additionalProperties: false,
    },
    handler: async (caller, args) => {
      try {
        const res = publishShare({
          title: String(args.title || ""),
          ...(typeof args.html === "string" ? { html: args.html } : {}),
          ...(typeof args.source_path === "string" ? { sourcePath: args.source_path } : {}),
          ...(typeof args.slug === "string" ? { slug: args.slug } : {}),
          ...(typeof args.entry === "string" ? { entry: args.entry } : {}),
          ...(args.visibility === "link" || args.visibility === "auth" ? { visibility: args.visibility } : {}),
          ...(typeof args.expires_days === "number" ? { expiresDays: args.expires_days } : {}),
          roleId: caller.mainTask.roleId,
          taskId: caller.mainTask.id,
        });
        return {
          ok: true,
          token: res.entry.token,
          url: res.url,
          local_path: res.localPath,
          visibility: res.entry.visibility,
          visibility_label: res.visibilityLabel,
          access_hint: shareVisibilityHint(res.entry.visibility),
          share_summary: `[${res.visibilityLabel}] ${res.entry.title} — ${res.url}`,
          expires_at: res.entry.expiresAt ?? null,
        };
      } catch (err) {
        throw new MainError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  registerAgentTool({
    name: "list_shares",
    kinds: ["task", "topic-master", "org-main"],
    annotations: { readOnlyHint: true },
    description: "列出近期发布到 Ownward share 目录的 HTML 分享页（标题、链接、可见性「免登/需令牌」、创建时间与过期时间）。",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "可选：最多返回条数，默认 20（上限 50）" },
      },
      additionalProperties: false,
    },
    handler: async (_caller, args) => {
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
      const items = listShares().slice(0, limit).map((x) => ({
        token: x.token,
        title: x.title,
        url: x.url,
        visibility: x.visibility,
        visibility_label: x.visibilityLabel,
        access_hint: shareVisibilityHint(x.visibility),
        role_id: x.roleId || null,
        created_at: x.createdAt,
        expires_at: x.expiresAt || null,
      }));
      return { ok: true, count: items.length, shares: items };
    },
  });
}

registerShareTools();

import { withRunnerFileLock } from "./runner/durable-journal.ts";
import { wallClockToUtcMs } from "./wall-clock.ts";
// Ownward 外部可访问静态 HTML 分享托管：
// 非项目类产物（调研报告、数据对比、专题分析、复盘简报等）统一落盘到 ~/.ownward/share/（可配置），
// 三档权限与高熵随机链接：
//   - private（私密 · 仅工作台本人）：/share/private/<token>
//   - passcode（凭码访问 · 单页隔离，默认）：/share/code/<token>
//   - link（持链免登）：/share/link/<token>
// 向下兼容旧 /share/auth/<token>、/share/<token> 与历史 visibility="auth"（fail-closed 自动映射为 private），
// 并严格保持不含 allow-same-origin 的沙箱 CSP 与 SVG 禁脚本策略。
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from "crypto";
import {
  chmodSync,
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
import { MainError, readLedger } from "./agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "./agent-tool-registry.ts";
import { assistantName } from "./assistant-name.ts";
import { BRAND_FAVICON_LINK_TAG, injectShareBrandHead } from "./brand-icon.ts";
import { isStrictlyWithin } from "./path-within.ts";
import { getRole } from "./roles.ts";
import { extractShareTokensFromText, type ShareContextBrief } from "./share-envelope.ts";
import { privateShareBridge } from "./share-viewer.ts";
import { cfg, DATA, ensureDir, expandHome, log, TZ, workbenchUrl } from "./util.ts";

export type ShareVisibility = "private" | "passcode" | "link";
export type ShareRouteMode = ShareVisibility | "auth" | "legacy";

export interface ParsedShareRoute {
  mode: ShareRouteMode;
  token: string;
  subPath: string | undefined;
  hasTrailingSlash: boolean;
  basePath: string;
  assetGrant?: { kind: "a" | "p"; grant: string };
}

export interface ShareSource {
  taskId?: string;
  sessionId?: string;
  threadId?: string;
  roleId?: string;
  roleName?: string;
}

export const MAX_SHARE_REVISIONS = 3;

export interface ShareRevisionSnapshot {
  revision: number;
  relDir: string;
  entry: string;
  isDir?: boolean;
  bytes: number;
  title?: string;
  summary?: string;
  changeNote?: string;
  restoredFromRevision?: number;
  createdAt: string;
  archivedAt: string;
}

export interface ShareRevisionAdminItem {
  revision: number;
  archivedAt: string;
  createdAt: string;
  bytes: number;
  isDir: boolean;
  title?: string;
  summary?: string;
  changeNote?: string;
  restoredFromRevision?: number;
}

export interface ShareEntry {
  archived?: boolean;
  token: string;
  title: string;
  slug: string;
  relDir: string;
  entry: string;
  visibility: ShareVisibility;
  isDir?: boolean;
  summary?: string;
  passcodeHash?: string;
  passcodeCipher?: string;
  passcodeVersion: number;
  source?: ShareSource;
  roleId?: string;
  taskId?: string;
  createdAt: string;
  updatedAt?: string;
  expiresAt: string | null;
  bytes: number;
  revision: number;
  changeNote?: string;
  restoredFromRevision?: number;
  revisions?: ShareRevisionSnapshot[];
}

interface ShareIndexFile {
  original?: string;
  version: 1;
  items: ShareEntry[];
}

export interface ShareAdminItem {
  archived: boolean;
  stateTag: string;
  id: string;
  token: string;
  title: string;
  summary: string;
  slug: string;
  visibility: ShareVisibility;
  visibilityLabel: string;
  url: string;
  plainUrl: string;
  path: string;
  previewPath: string;
  isDir: boolean;
  hasPasscode: boolean;
  passcode: string | null;
  passcodeVersion: number;
  source: ShareSource | null;
  roleId?: string;
  taskId?: string;
  createdAt: string;
  updatedAt?: string;
  expiresAt: string | null;
  expired: boolean;
  bytes: number;
  storageBytes: number;
  revision: number;
  changeNote?: string;
  restoredFromRevision?: number;
  revisions: ShareRevisionAdminItem[];
}

export interface ShareListCounts {
  total: number;
  active: number;
  expired: number;
  private: number;
  passcode: number;
  link: number;
}

export interface PublishShareInput {
  shareId?: string;
  title?: string;
  html?: string;
  sourcePath?: string;
  summary?: string;
  changeNote?: string;
  slug?: string;
  entry?: string;
  visibility?: ShareVisibility | "auth";
  passcode?: string;
  expiresDays?: number;
  expiresAt?: string | null;
  roleId?: string;
  taskId?: string;
  source?: ShareSource;
  /** MCP 调用时注入当前调用者上下文用于原地更新归属校验；管理接口/CLI 显式调用时省略 */
  callerSource?: ShareSource;
  callerIsOrgMain?: boolean;
  allowedTaskIds?: readonly string[];
  /** 用户原话中显式贴出的分享 token（经主会话台账/当前轮次确认），允许新开任务原地更新对应分享页 */
  allowedShareIds?: readonly string[];
}

export interface PublishShareResult {
  action: "created" | "updated";
  entry: ShareEntry;
  revision: number;
  previousRevision?: number;
  revisionsCount: number;
  url: string;
  plainUrl: string;
  localPath: string;
  visibilityLabel: string;
  passcode?: string;
  visibilityChanged?: boolean;
  passcodeChanged?: boolean;
}

export type RollbackShareResult =
  | { ok: true; share: ShareAdminItem; rolledBackTo: number; revision: number }
  | { ok: false; status: number; msg: string };

export interface BatchDeleteSharesResult {
  deletedIds: string[];
  notFoundIds: string[];
  freedBytes: number;
  cleanupFailedCount?: number;
}

export interface UpdateShareInput {
  title?: string;
  summary?: string;
  visibility?: ShareVisibility;
  passcode?: string;
  resetPasscode?: boolean;
  expiresDays?: number;
  extendDays?: number;
  permanent?: boolean;
  expiresAt?: string | null;
}

export type ResolveShareResult =
  | { kind: "private-viewer"; title: string }
  | { kind: "file"; bin: Uint8Array; mime: string; isHtml: boolean; entry: ShareEntry; csp?: string; allowFrame?: boolean; noStore?: boolean; etag?: string }
  | { kind: "redirect"; location: string; reason: "trailing-slash" | "visibility-mismatch" | "asset-html"; entry: ShareEntry }
  | { kind: "private-denied"; entry?: ShareEntry }
  | { kind: "passcode-required"; entry: ShareEntry; canonicalPath: string; nextSubPath?: string }
  | { kind: "expired"; entry: ShareEntry }
  | { kind: "not-found" };

export type VerifyUnlockResult =
  | { kind: "ok"; entry: ShareEntry; cookieValue: string; maxAgeSec: number; isDir: boolean }
  | { kind: "invalid" }
  | { kind: "rate-limited"; retryAfterSec: number }
  | { kind: "expired"; entry: ShareEntry }
  | { kind: "not-found" };

export const SHARE_TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
export const SHARE_PASSCODE_COOKIE = "ownward_share_code";
export const SHARE_PRIVATE_DENIED_TEXT = "此页面为私密分享，仅工作台本人可查看";
export const SHARE_PASSCODE_REQUIRED_TEXT = "此页面需要访问码才能查看";
/** 6 位默认去歧义访问码字符集：大写字母 + 数字，剔除 0/O/1/I/L */
export const SHARE_PASSCODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const SHARE_PASSCODE_RE = /^[\x21-\x7e]{4,32}$/;

const SHARE_TYPED_ROUTE_RE = /^\/share\/(private|code|link|auth)\/([A-Za-z0-9_-]{20,64})(?:\/(.*))?$/;
const SHARE_LEGACY_ROUTE_RE = /^\/share\/([A-Za-z0-9_-]{20,64})(?:\/(.*))?$/;
const SHARE_ASSET_GRANT_RE = /^~([ap])\/([A-Za-z0-9_.-]{16,128})(?:\/(.*))?$/;

const MAX_SINGLE_HTML_BYTES = 20 * 1024 * 1024;
const MAX_DIR_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_DIR_FILES = 100;
const DAY_MS = 86_400_000;
export const MAX_SHARE_EXPIRE_DAYS = 36_500;
const VISITOR_COOKIE_MAX_SEC = 24 * 3600;
const ASSET_GRANT_TTL_SEC = 30 * 60;
const PREVIEW_GRANT_TTL_SEC = 15 * 60;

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

export function normalizeShareVisibility(v: unknown): ShareVisibility {
  // 任何未知/损坏值以及历史 "auth" 一律 fail-closed 按 private 处理，绝不意外放开访问
  if (v === "link") return "link";
  if (v === "passcode") return "passcode";
  return "private";
}

export function normalizeDefaultShareVisibility(v: unknown): ShareVisibility {
  if (v === undefined || v === null || v === "") return "passcode";
  return normalizeShareVisibility(v);
}

export function sharePathFor(visibility: ShareVisibility, token: string): string {
  if (visibility === "link") return `/share/link/${token}`;
  if (visibility === "passcode") return `/share/code/${token}`;
  return `/share/private/${token}`;
}

/** 将访问码以 Hash 片段（#code=<passcode>）拼到分享链接末尾，避免落入服务端日志与 Referer；已有 Hash 时替换。 */
export function appendSharePasscodeHash(url: string, passcode?: string | null): string {
  const base = String(url || "").trim();
  const code = typeof passcode === "string" ? passcode.trim() : "";
  if (!base || !code) return base;
  const hashIdx = base.indexOf("#");
  const cleanBase = hashIdx >= 0 ? base.slice(0, hashIdx) : base;
  return `${cleanBase}#code=${encodeURIComponent(code)}`;
}

/** 生成默认对外分享直达链接：凭码分享且可取回明文码时附带 #code=<passcode>；其余档位或历史仅存哈希记录返回纯链。 */
export function shareDirectUrlFor(
  plainUrl: string,
  visibility: ShareVisibility,
  passcode?: string | null,
): string {
  return visibility === "passcode" && passcode ? appendSharePasscodeHash(plainUrl, passcode) : plainUrl;
}

export function shareVisibilityLabel(visibility: ShareVisibility): string {
  if (visibility === "link") return "免登";
  if (visibility === "passcode") return "凭码";
  return "私密";
}

export function shareVisibilityHint(visibility: ShareVisibility): string {
  if (visibility === "link") return "持链免登可访问（可直接外发）";
  if (visibility === "passcode") return "凭码访问（单页隔离；直达链接附带 #code 自动解锁，也可凭纯链手动输入访问码）";
  return "私密分享（仅工作台本人已登录可查看）";
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (y < 1970 || y > 9999 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function safeShareTimeZone(timeZone?: string): string {
  const tz = (timeZone || TZ || "").trim();
  if (tz) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    } catch { /* fall through */ }
  }
  return "UTC";
}

/** 解析用户指定的到期时间：
 *  - YYYY-MM-DD 按目标时区当日 23:59:59.999 解析（允许选今天）；
 *  - YYYY-MM-DD[T ]HH:mm[:ss[.SSS]]（无时区后缀）按目标时区本地墙钟解析；
 *  - 带时区偏移（Z / ±HH:MM）的完整 ISO 时间按精确时间戳解析，同时严格校验日历日期合法性。 */
export function parseShareExpiresAt(raw: string, timeZone?: string): number | null {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  const tz = safeShareTimeZone(timeZone);

  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const y = Number(dateOnly[1]), m = Number(dateOnly[2]), d = Number(dateOnly[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
    return wallClockToUtcMs(y, m, d, 23, 59, 59, 999, tz);
  }

  const localDt = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(trimmed);
  if (localDt) {
    const y = Number(localDt[1]), m = Number(localDt[2]), d = Number(localDt[3]);
    const hh = Number(localDt[4]), mm = Number(localDt[5]), ss = Number(localDt[6] ?? "0");
    const msPart = localDt[7] ? Number(localDt[7].padEnd(3, "0")) : 0;
    if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null;
    return wallClockToUtcMs(y, m, d, hh, mm, ss, msPart, tz);
  }

  const isoPrefix = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(trimmed);
  if (isoPrefix) {
    const y = Number(isoPrefix[1]), m = Number(isoPrefix[2]), d = Number(isoPrefix[3]);
    if (!isValidCalendarDate(y, m, d)) return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const yr = new Date(ms).getUTCFullYear();
  if (yr < 1970 || yr > 9999) return null;
  return ms;
}

export function formatShareDateInTz(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const tz = safeShareTimeZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const v = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value || "";
  return `${v("year")}-${v("month")}-${v("day")}`;
}

function resolveShareExpiryPatch(
  patch: Pick<UpdateShareInput, "permanent" | "expiresAt" | "expiresDays" | "extendDays">,
  curExpiresAt: string | null,
  now: number,
  timeZone?: string,
): { ok: true; changed: boolean; expiresAt?: string | null } | { ok: false; status: number; msg: string } {
  const hasAny = patch.permanent !== undefined
    || patch.expiresAt !== undefined
    || patch.expiresDays !== undefined
    || patch.extendDays !== undefined;
  if (!hasAny) return { ok: true, changed: false };

  if (patch.permanent !== undefined && typeof patch.permanent !== "boolean") {
    return { ok: false, status: 400, msg: "permanent 须为布尔值" };
  }
  if (patch.permanent === true) {
    return { ok: true, changed: true, expiresAt: null };
  }

  if (patch.expiresAt !== undefined) {
    if (patch.expiresAt === null) {
      return { ok: true, changed: true, expiresAt: null };
    }
    if (typeof patch.expiresAt !== "string") {
      return { ok: false, status: 400, msg: "无效的过期时间" };
    }
    const ms = parseShareExpiresAt(patch.expiresAt, timeZone);
    if (ms === null) {
      return { ok: false, status: 400, msg: "无效的过期时间（请使用 YYYY-MM-DD 或 ISO 日期时间）" };
    }
    if (ms <= now) {
      return { ok: false, status: 400, msg: "到期时间不能早于当前时间" };
    }
    return { ok: true, changed: true, expiresAt: new Date(ms).toISOString() };
  }

  if (patch.expiresDays !== undefined) {
    if (
      typeof patch.expiresDays !== "number"
      || !Number.isFinite(patch.expiresDays)
      || !Number.isInteger(patch.expiresDays)
      || patch.expiresDays < 0
      || patch.expiresDays > MAX_SHARE_EXPIRE_DAYS
    ) {
      return { ok: false, status: 400, msg: `有效天数须为 0–${MAX_SHARE_EXPIRE_DAYS} 的整数（0 表示永久有效）` };
    }
    if (patch.expiresDays === 0) {
      return { ok: true, changed: true, expiresAt: null };
    }
    return { ok: true, changed: true, expiresAt: new Date(now + patch.expiresDays * DAY_MS).toISOString() };
  }

  if (patch.extendDays !== undefined) {
    if (
      typeof patch.extendDays !== "number"
      || !Number.isFinite(patch.extendDays)
      || !Number.isInteger(patch.extendDays)
      || patch.extendDays < 1
      || patch.extendDays > MAX_SHARE_EXPIRE_DAYS
    ) {
      return { ok: false, status: 400, msg: `续期天数须为 1–${MAX_SHARE_EXPIRE_DAYS} 的正整数` };
    }
    const curMs = curExpiresAt ? Date.parse(curExpiresAt) : NaN;
    const baseMs = Number.isFinite(curMs) && curMs > now ? curMs : now;
    return { ok: true, changed: true, expiresAt: new Date(baseMs + patch.extendDays * DAY_MS).toISOString() };
  }

  return { ok: false, status: 400, msg: "取消永久有效时请指定新的有效天数或到期时间" };
}

export function parseShareRoutePath(pathname: string): ParsedShareRoute | null {
  const typed = pathname.match(SHARE_TYPED_ROUTE_RE);
  if (typed) {
    const rawMode = typed[1]!;
    const mode: ShareRouteMode = rawMode === "code" ? "passcode" : rawMode as ShareRouteMode;
    const token = typed[2]!;
    let subPath = typed[3];
    let assetGrant: ParsedShareRoute["assetGrant"];
    if (subPath) {
      const gm = subPath.match(SHARE_ASSET_GRANT_RE);
      if (gm) {
        assetGrant = { kind: gm[1] as "a" | "p", grant: gm[2]! };
        subPath = gm[3] ?? "";
      }
    }
    const baseSegment = rawMode;
    return {
      mode,
      token,
      subPath,
      hasTrailingSlash: subPath !== undefined && (subPath === "" || subPath.endsWith("/")),
      basePath: `/share/${baseSegment}/${token}`,
      ...(assetGrant ? { assetGrant } : {}),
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

export function shareRoot(overrideRoot?: string): string {
  const raw = String(overrideRoot || cfg.share?.root || "~/.ownward/share").trim() || "~/.ownward/share";
  return resolve(expandHome(raw));
}

// ---- 访问码生成、校验、本地派生密钥加密与签名 ----

/** 生成 6 位去歧义访问码（拒绝采样，无取模偏差） */
export function generateSharePasscode(length = 6): string {
  const alphabet = SHARE_PASSCODE_ALPHABET;
  const maxUnbiased = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = "";
  while (out.length < length) {
    const buf = randomBytes(16);
    for (let i = 0; i < buf.length && out.length < length; i++) {
      const b = buf[i]!;
      if (b < maxUnbiased) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

export function validateSharePasscode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SHARE_PASSCODE_RE.test(trimmed)) return null;
  return trimmed;
}

export function hashSharePasscode(passcode: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(passcode, salt, 32).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifySharePasscodeHash(passcode: string, storedHash: string | undefined): boolean {
  if (!passcode || !storedHash) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash || !/^[a-f0-9]{64}$/i.test(hexHash)) return false;
  try {
    const actual = scryptSync(passcode, salt, 32);
    const expected = Buffer.from(hexHash, "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

const masterKeyCache = new Map<string, { mtimeMs: number; key: Buffer }>();

/** 本地分享主密钥：落在 <dataRoot>/secrets/share-key.txt（0700 目录 + 0600 文件，与 api-token.txt 彻底解耦、永不进 git 或公开导出）。 */
export function ensureShareMasterKey(dataRoot = DATA): Buffer {
  const dir = join(resolve(dataRoot), "secrets");
  const file = join(dir, "share-key.txt");
  try {
    const st = statSync(file);
    const cached = masterKeyCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.key;
    const raw = readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(raw)) {
      try { chmodSync(dir, 0o700); chmodSync(file, 0o600); } catch { /* best-effort */ }
      const key = Buffer.from(raw, "hex");
      masterKeyCache.set(file, { mtimeMs: st.mtimeMs, key });
      return key;
    }
  } catch { /* generate on first use */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
  const key = randomBytes(32);
  writeFileSync(file, key.toString("hex"), { mode: 0o600 });
  const st = statSync(file);
  masterKeyCache.set(file, { mtimeMs: st.mtimeMs, key });
  return key;
}

function deriveShareSubkey(purpose: "cipher" | "cookie" | "asset", dataRoot = DATA): Buffer {
  const master = ensureShareMasterKey(dataRoot);
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), Buffer.from(`ownward-share-${purpose}-v1`), 32));
}

export function encryptSharePasscode(passcode: string, token: string, dataRoot = DATA): string {
  const key = deriveShareSubkey("cipher", dataRoot);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`share:${token}`));
  const ct = Buffer.concat([cipher.update(passcode, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
}

export function decryptSharePasscode(encoded: string | undefined, token: string, dataRoot = DATA): string | null {
  if (!encoded || !encoded.startsWith("v1:")) return null;
  const parts = encoded.split(":");
  if (parts.length !== 4) return null;
  try {
    const [, ivB64, tagB64, ctB64] = parts;
    const key = deriveShareSubkey("cipher", dataRoot);
    const iv = Buffer.from(ivB64!, "base64url");
    const tag = Buffer.from(tagB64!, "base64url");
    const ct = Buffer.from(ctB64!, "base64url");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(`share:${token}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function constantTimeEqStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** 签发单页访客 Cookie 值（载荷绑定 token + passcodeVersion + exp，独立派生密钥 HMAC-SHA256 签名） */
export function signPasscodeCookie(
  entry: Pick<ShareEntry, "token" | "passcodeVersion" | "expiresAt">,
  opts: { dataRoot?: string; now?: number; maxAgeSec?: number } = {},
): { value: string; maxAgeSec: number; expSec: number } {
  const now = opts.now ?? Date.now();
  let maxAgeSec = Math.max(60, Math.min(VISITOR_COOKIE_MAX_SEC, opts.maxAgeSec ?? VISITOR_COOKIE_MAX_SEC));
  if (entry.expiresAt) {
    const expMs = Date.parse(entry.expiresAt);
    if (Number.isFinite(expMs)) {
      const remSec = Math.max(1, Math.floor((expMs - now) / 1000));
      maxAgeSec = Math.min(maxAgeSec, remSec);
    }
  }
  const expSec = Math.floor(now / 1000) + maxAgeSec;
  const payload = `${entry.token}.${entry.passcodeVersion}.${expSec}`;
  const sig = createHmac("sha256", deriveShareSubkey("cookie", opts.dataRoot)).update(payload).digest("base64url");
  return { value: `${payload}.${sig}`, maxAgeSec, expSec };
}

export function verifyPasscodeCookie(
  cookieValue: string | undefined,
  entry: Pick<ShareEntry, "token" | "passcodeVersion" | "expiresAt">,
  opts: { dataRoot?: string; now?: number } = {},
): { ok: true; expSec: number } | { ok: false } {
  if (!cookieValue) return { ok: false };
  const parts = cookieValue.split(".");
  if (parts.length !== 4) return { ok: false };
  const [tok, verStr, expStr, sig] = parts;
  if (!tok || !verStr || !expStr || !sig) return { ok: false };
  if (tok !== entry.token) return { ok: false };
  const ver = Number(verStr);
  const expSec = Number(expStr);
  if (!Number.isInteger(ver) || ver !== entry.passcodeVersion) return { ok: false };
  const now = opts.now ?? Date.now();
  if (!Number.isInteger(expSec) || expSec * 1000 <= now) return { ok: false };
  if (isShareExpired(entry, now)) return { ok: false };
  const payload = `${tok}.${verStr}.${expStr}`;
  const expectedSig = createHmac("sha256", deriveShareSubkey("cookie", opts.dataRoot)).update(payload).digest("base64url");
  if (!constantTimeEqStr(sig, expectedSig)) return { ok: false };
  return { ok: true, expSec };
}

export function normalizeShareRevision(v: unknown): number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : 1;
}

/** 签发目录型分享的无 Cookie 子资源短期签名（仅绑定单页 token + visibility + passcodeVersion + revision + kind + exp）。
 *  用于不含 allow-same-origin 的沙箱文档加载自身 CSS/JS/图片等子资源，重置访问码、切权限或原地更新/回滚后刷新即换新前缀。 */
export function signShareAssetGrant(
  entry: Pick<ShareEntry, "token" | "visibility" | "passcodeVersion" | "expiresAt"> & { revision?: number },
  kind: "a" | "p",
  opts: { dataRoot?: string; now?: number; ttlSec?: number } = {},
): string {
  const now = opts.now ?? Date.now();
  let ttl = opts.ttlSec ?? (kind === "p" ? PREVIEW_GRANT_TTL_SEC : ASSET_GRANT_TTL_SEC);
  if (entry.expiresAt) {
    const expMs = Date.parse(entry.expiresAt);
    if (Number.isFinite(expMs)) {
      ttl = Math.min(ttl, Math.max(1, Math.floor((expMs - now) / 1000)));
    }
  }
  const expSec = Math.floor(now / 1000) + Math.max(1, ttl);
  const expHex = expSec.toString(16);
  const vis = normalizeShareVisibility(entry.visibility);
  const rev = normalizeShareRevision(entry.revision);
  const msg = `${kind}:${entry.token}:${vis}:${entry.passcodeVersion}:${rev}:${expHex}`;
  const sig = createHmac("sha256", deriveShareSubkey("asset", opts.dataRoot)).update(msg).digest("base64url").slice(0, 32);
  return `${expHex}.${sig}`;
}

export function verifyShareAssetGrant(
  grant: string | undefined,
  kind: "a" | "p",
  entry: Pick<ShareEntry, "token" | "visibility" | "passcodeVersion" | "expiresAt"> & { revision?: number },
  opts: { dataRoot?: string; now?: number } = {},
): boolean {
  if (!grant) return false;
  const dot = grant.indexOf(".");
  if (dot <= 0) return false;
  const expHex = grant.slice(0, dot);
  const sig = grant.slice(dot + 1);
  if (!/^[0-9a-f]{6,16}$/i.test(expHex) || !/^[A-Za-z0-9_-]{32}$/.test(sig)) return false;
  const expSec = Number.parseInt(expHex, 16);
  const now = opts.now ?? Date.now();
  if (!Number.isFinite(expSec) || expSec * 1000 <= now) return false;
  if (isShareExpired(entry, now)) return false;
  const vis = normalizeShareVisibility(entry.visibility);
  const rev = normalizeShareRevision(entry.revision);
  const msg = `${kind}:${entry.token}:${vis}:${entry.passcodeVersion}:${rev}:${expHex}`;
  const expectedSig = createHmac("sha256", deriveShareSubkey("asset", opts.dataRoot)).update(msg).digest("base64url").slice(0, 32);
  return constantTimeEqStr(sig, expectedSig);
}

// ---- 按 IP + token 的访问码限速与连续失败退避锁定 ----

interface PasscodeFailRecord {
  fails: number;
  winAt: number;
  lockedUntil: number;
}

const PASSCODE_WINDOW_MS = 15 * 60_000;
const PASSCODE_BACKOFF_MS = [0, 0, 0, 0, 30_000, 60_000, 120_000, 300_000, 900_000];
const passcodeFails = new Map<string, PasscodeFailRecord>();

function rateKey(ip: string, token: string): string {
  return `${ip || "unknown"}::${token}`;
}

export function checkPasscodeRateLimit(ip: string, token: string, now = Date.now()): { blocked: boolean; retryAfterSec: number; fails: number } {
  const rec = passcodeFails.get(rateKey(ip, token));
  if (!rec) return { blocked: false, retryAfterSec: 0, fails: 0 };
  if (rec.lockedUntil > now) {
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)), fails: rec.fails };
  }
  if (now - rec.winAt > PASSCODE_WINDOW_MS) {
    passcodeFails.delete(rateKey(ip, token));
    return { blocked: false, retryAfterSec: 0, fails: 0 };
  }
  return { blocked: false, retryAfterSec: 0, fails: rec.fails };
}

export function recordPasscodeFailure(ip: string, token: string, now = Date.now()): { blocked: boolean; retryAfterSec: number; fails: number } {
  if (passcodeFails.size > 4000) {
    for (const [k, v] of passcodeFails) {
      if (now - v.winAt > PASSCODE_WINDOW_MS && v.lockedUntil <= now) passcodeFails.delete(k);
    }
    if (passcodeFails.size > 4000) {
      const oldest = passcodeFails.keys().next().value;
      if (oldest !== undefined) passcodeFails.delete(oldest);
    }
  }
  const key = rateKey(ip, token);
  const prev = passcodeFails.get(key);
  const rec: PasscodeFailRecord = (!prev || (now - prev.winAt > PASSCODE_WINDOW_MS && prev.lockedUntil <= now))
    ? { fails: 1, winAt: now, lockedUntil: 0 }
    : { fails: prev.fails + 1, winAt: prev.winAt, lockedUntil: prev.lockedUntil };
  const backoff = PASSCODE_BACKOFF_MS[Math.min(rec.fails - 1, PASSCODE_BACKOFF_MS.length - 1)]!;
  if (backoff > 0) rec.lockedUntil = now + backoff;
  passcodeFails.set(key, rec);
  const blocked = rec.lockedUntil > now;
  return { blocked, retryAfterSec: blocked ? Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)) : 0, fails: rec.fails };
}

export function clearPasscodeRateLimit(ip: string, token: string): void {
  passcodeFails.delete(rateKey(ip, token));
}

export function resetPasscodeRateLimitsForTests(): void {
  passcodeFails.clear();
}

// ---- 索引读写 ----

function indexFilePath(root: string): string {
  return join(root, "index.json");
}

function normalizeSource(raw: unknown, fallbackRoleId?: unknown, fallbackTaskId?: unknown): ShareSource | undefined {
  const src: ShareSource = {};
  if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (typeof o.taskId === "string" && o.taskId.trim()) src.taskId = o.taskId.trim();
    if (typeof o.sessionId === "string" && o.sessionId.trim()) src.sessionId = o.sessionId.trim();
    if (typeof o.threadId === "string" && o.threadId.trim()) src.threadId = o.threadId.trim();
    if (typeof o.roleId === "string" && o.roleId.trim()) src.roleId = o.roleId.trim();
    if (typeof o.roleName === "string" && o.roleName.trim()) src.roleName = o.roleName.trim();
  }
  if (!src.roleId && typeof fallbackRoleId === "string" && fallbackRoleId.trim()) src.roleId = fallbackRoleId.trim();
  if (!src.taskId && typeof fallbackTaskId === "string" && fallbackTaskId.trim()) src.taskId = fallbackTaskId.trim();
  if (src.roleId && !src.roleName) {
    try {
      const role = getRole(src.roleId);
      if (role?.name) src.roleName = role.name;
    } catch { /* best-effort */ }
  }
  return Object.keys(src).length > 0 ? src : undefined;
}

function normalizeRevisionSnapshots(raw: unknown): ShareRevisionSnapshot[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const out: ShareRevisionSnapshot[] = [];
  const seen = new Set<number>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const rev = typeof r.revision === "number" && Number.isInteger(r.revision) && r.revision >= 1 ? r.revision : 0;
    if (!rev || seen.has(rev)) continue;
    if (typeof r.relDir !== "string" || !r.relDir.trim()) continue;
    if (typeof r.entry !== "string" || !r.entry.trim()) continue;
    seen.add(rev);
    out.push({
      revision: rev,
      relDir: r.relDir,
      entry: r.entry,
      ...(typeof r.isDir === "boolean" ? { isDir: r.isDir } : {}),
      bytes: typeof r.bytes === "number" && Number.isFinite(r.bytes) ? r.bytes : 0,
      ...(typeof r.title === "string" && r.title.trim() ? { title: r.title.trim() } : {}),
      ...(typeof r.summary === "string" && r.summary.trim() ? { summary: r.summary.trim() } : {}),
      ...(typeof r.changeNote === "string" && r.changeNote.trim() ? { changeNote: r.changeNote.trim() } : {}),
      ...(typeof r.restoredFromRevision === "number" && Number.isInteger(r.restoredFromRevision) && r.restoredFromRevision >= 1
        ? { restoredFromRevision: r.restoredFromRevision }
        : {}),
      createdAt: typeof r.createdAt === "string" && r.createdAt ? r.createdAt : new Date(0).toISOString(),
      archivedAt: typeof r.archivedAt === "string" && r.archivedAt ? r.archivedAt : new Date(0).toISOString(),
    });
    if (out.length >= MAX_SHARE_REVISIONS) break;
  }
  return out.length ? out : undefined;
}

function readIndex(root: string): ShareIndexFile {
  const file = indexFilePath(root);
  if (!existsSync(file)) return { version: 1, items: [] };
  let raw: unknown;
  let original: string;
  try {
    original = readFileSync(file, "utf8");
    raw = JSON.parse(original);
  } catch (e) {
    throw new Error(`分享索引文件损坏 (${file}): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray((raw as any).items)) {
    throw new Error(`分享索引文件结构非法 (${file})`);
  }
  const items: ShareEntry[] = [];
  for (const x of (raw as { items: unknown[] }).items) {
    if (!x || typeof x !== "object") continue;
    const e = x as Record<string, unknown>;
    if (typeof e.token !== "string" || !SHARE_TOKEN_RE.test(e.token)) continue;
    if (typeof e.relDir !== "string" || !e.relDir) continue;
    if (typeof e.entry !== "string" || !e.entry) continue;
    const source = normalizeSource(e.source, e.roleId, e.taskId);
    const vis = normalizeShareVisibility(e.visibility);
    const pv = typeof e.passcodeVersion === "number" && Number.isInteger(e.passcodeVersion) && e.passcodeVersion >= 0
      ? e.passcodeVersion
      : (typeof e.passcodeHash === "string" && e.passcodeHash ? 1 : 0);
    const revision = normalizeShareRevision(e.revision);
    const revisions = normalizeRevisionSnapshots(e.revisions);
    items.push({
      token: e.token,
      ...(e.archived === true ? { archived: true } : {}),
      title: typeof e.title === "string" && e.title.trim() ? e.title.trim() : e.slug ? String(e.slug) : "未命名分享",
      slug: typeof e.slug === "string" ? e.slug : "report",
      relDir: e.relDir,
      entry: e.entry,
      visibility: vis,
      ...(typeof e.isDir === "boolean" ? { isDir: e.isDir } : {}),
      ...(typeof e.summary === "string" && e.summary.trim() ? { summary: e.summary.trim() } : {}),
      ...(typeof e.passcodeHash === "string" && e.passcodeHash ? { passcodeHash: e.passcodeHash } : {}),
      ...(typeof e.passcodeCipher === "string" && e.passcodeCipher ? { passcodeCipher: e.passcodeCipher } : {}),
      passcodeVersion: pv,
      ...(source ? { source } : {}),
      ...(source?.roleId ? { roleId: source.roleId } : {}),
      ...(source?.taskId ? { taskId: source.taskId } : {}),
      createdAt: typeof e.createdAt === "string" && e.createdAt ? e.createdAt : new Date(0).toISOString(),
      ...(typeof e.updatedAt === "string" && e.updatedAt ? { updatedAt: e.updatedAt } : {}),
      expiresAt: typeof e.expiresAt === "string" && e.expiresAt.trim() ? e.expiresAt.trim() : null,
      bytes: typeof e.bytes === "number" && Number.isFinite(e.bytes) ? e.bytes : 0,
      revision,
      ...(typeof e.changeNote === "string" && e.changeNote.trim() ? { changeNote: e.changeNote.trim() } : {}),
      ...(typeof e.restoredFromRevision === "number" && Number.isInteger(e.restoredFromRevision) && e.restoredFromRevision >= 1
        ? { restoredFromRevision: e.restoredFromRevision }
        : {}),
      ...(revisions ? { revisions } : {}),
    });
  }
  return { version: 1, items, original };
}

export class ShareConflictError extends Error {}

function writeIndex(root: string, data: ShareIndexFile): void {
  ensureDir(root);
  const file = indexFilePath(root);
  // CLI、MCP 和工作台可能同时写入。不在复制正文时占锁，只在替换前核对读取时的完整索引。
  const content = JSON.stringify({ version: data.version, items: data.items }, null, 2) + "\n";
  withRunnerFileLock(join(root, ".locks", "index"), (check) => {
    const latest = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (latest !== data.original) throw new ShareConflictError("分享列表已变更，请刷新后重试");
    const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, content, { mode: 0o600 });
      check();
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  });
}

export function sanitizeShareSlug(raw: string): string {
  const cleaned = raw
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

function extractMetaDescription(html: string): string | undefined {
  const m = html.match(/<meta\b[^>]*\bname\s*=\s*(?:"description"|'description')[^>]*\bcontent\s*=\s*(?:"([^"]{1,280})"|'([^']{1,280})')/i)
    || html.match(/<meta\b[^>]*\bcontent\s*=\s*(?:"([^"]{1,280})"|'([^']{1,280})')[^>]*\bname\s*=\s*(?:"description"|'description')/i);
  const raw = (m?.[1] || m?.[2] || "").replace(/\s+/g, " ").trim();
  return raw || undefined;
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
export function buildShareHtmlCsp(
  shareAssetPrefix?: string,
  opts: { allowFrame?: boolean; allowBaseUri?: boolean; allowAssetConnect?: boolean; desktop?: boolean } = {},
): string {
  const assetSrc = shareAssetPrefix ? ` ${shareAssetPrefix}` : "";
  const directives = [
    // window.print() 受 modals 控制，资料库和侧栏 iframe 也必须允许。仍禁止同源、表单和顶层导航。
    "sandbox allow-scripts allow-popups allow-downloads" + (opts.desktop ? "" : " allow-modals"),
    "default-src 'none'",
    `style-src 'unsafe-inline'${assetSrc}`,
    `script-src 'unsafe-inline'${assetSrc}`,
    `img-src data: blob:${assetSrc}`,
    `font-src data:${assetSrc}`,
    `media-src data: blob:${assetSrc}`,
    ...(opts.allowAssetConnect && shareAssetPrefix ? [`connect-src ${shareAssetPrefix}`] : []),
    `frame-ancestors ${opts.allowFrame ? "'self'" : "'none'"}`,
    `base-uri ${opts.allowBaseUri && shareAssetPrefix ? shareAssetPrefix : "'none'"}`,
    "form-action 'none'",
  ];
  return directives.join("; ");
}

// macOS 壳的 WKWebView 不处理 window.print()。仅在响应中提供页内指引，不开放原生弹窗或桌面桥接。
const DESKTOP_PRINT_HINT = `<script>
window.print = function () {
  if (!document.body || document.querySelector("dialog[data-ownward-print][open]")) return;
  const dialog = document.createElement("dialog");
  dialog.setAttribute("data-ownward-print", "");
  dialog.style.cssText = "max-width:min(24rem,80vw);padding:20px;border:none;border-radius:10px;line-height:1.6";
  const message = document.createElement("p");
  message.textContent = "桌面端无法直接打印。" + (window === window.top
    ? "请按 ⌥⌘O 在浏览器中打开此页，再点打印或按 ⌘P 保存为 PDF。"
    : "请在预览上方点「新标签打开」，在新窗口按 ⌥⌘O 用浏览器打开，再按 ⌘P 打印或保存为 PDF。");
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "知道了";
  close.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.append(message, close);
  document.body.append(dialog);
  dialog.showModal();
};
</script>`;

/** 独立打开 SVG 子资源时的只读沙箱 CSP（禁脚本、无 allow-same-origin）。 */
export function buildShareSvgCsp(): string {
  return "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'";
}

/** 为受保护目录型分享注入 <base href="...">（配合短期签名子资源前缀）与页内锚点平滑跳转脚本，
 *  使无 allow-same-origin 的沙箱文档可完整加载独立 CSS/JS/图片/字体，且地址栏始终保持干净。 */
function injectDirectoryAssetBase(html: string, baseHref: string): string {
  const baseTag = `<base href="${escapeHtmlText(baseHref)}">`;
  const hashScript = `<script>document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href^='#']");if(!a)return;var id=decodeURIComponent((a.getAttribute("href")||"").slice(1));if(!id)return;var t=document.getElementById(id);if(t){e.preventDefault();t.scrollIntoView();}},true);</script>`;
  let out = html;
  if (/<head(?:\s[^>]*)?>/i.test(out)) {
    out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n  ${baseTag}`);
  } else if (/<html(?:\s[^>]*)?>/i.test(out)) {
    out = out.replace(/<html(?:\s[^>]*)?>/i, (m) => `${m}\n<head>${baseTag}</head>`);
  } else {
    out = `${baseTag}\n${out}`;
  }
  if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `  ${hashScript}\n</head>`);
  } else {
    out = `${out}\n${hashScript}`;
  }
  return out;
}

function safeRemoveShareRelDir(realRoot: string, relDir: string): boolean {
  const segs = safeSubPathSegments(relDir);
  if (!segs || !segs.length) return false;
  const dir = join(realRoot, ...segs);
  if (!isStrictlyWithin(realRoot, dir)) return false;
  if (existsSync(dir)) {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink()) return false;
    const realDir = realpathSync(dir);
    if (!isStrictlyWithin(realRoot, realDir)) return false;
    rmSync(realDir, { recursive: true, force: true });
  }
  // 逐级清理已变空的容器目录与月份目录（严格限制在 realRoot 内且跳过符号链接）
  for (let depth = segs.length - 1; depth >= 1; depth--) {
    const parent = join(realRoot, ...segs.slice(0, depth));
    if (!isStrictlyWithin(realRoot, parent) || !existsSync(parent)) break;
    try {
      if (lstatSync(parent).isSymbolicLink()) break;
      if (readdirSync(parent).length === 0) {
        rmSync(parent, { recursive: false, force: true });
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return true;
}

function removeShareStorage(realRoot: string, entry: Pick<ShareEntry, "relDir" | "revisions">): boolean {
  const dirs = new Set<string>([entry.relDir]);
  for (const snap of entry.revisions ?? []) {
    if (snap.relDir) dirs.add(snap.relDir);
  }
  let complete = true;
  for (const relDir of dirs) {
    try {
      if (!safeRemoveShareRelDir(realRoot, relDir)) complete = false;
    } catch { complete = false; }
  }
  return complete;
}

function stageShareContent(
  parentDir: string,
  finalSubName: string,
  input: Pick<PublishShareInput, "html" | "sourcePath" | "summary" | "entry">,
  effectiveTitle: string,
): { finalDir: string; entryName: string; bytes: number; isDir: boolean; extractedSummary: string } {
  const hasHtml = typeof input.html === "string" && input.html.trim().length > 0;
  ensureDir(parentDir);
  const tmpDir = join(parentDir, `.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`);
  const finalDir = join(parentDir, finalSubName);
  mkdirSync(tmpDir, { recursive: true, mode: 0o755 });

  let entryName = "index.html";
  let bytes = 0;
  let isDir = false;
  let extractedSummary = "";

  try {
    if (hasHtml) {
      const fullHtml = normalizeHtmlDocument(input.html!, effectiveTitle);
      extractedSummary = extractMetaDescription(fullHtml) || "";
      const buf = Buffer.from(fullHtml, "utf8");
      if (buf.byteLength > MAX_SINGLE_HTML_BYTES) throw new Error("HTML 内容超过 20MB 上限");
      writeFileSync(join(tmpDir, entryName), buf, { mode: 0o644 });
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
        copyFileSync(src, join(tmpDir, entryName));
        try { extractedSummary = extractMetaDescription(readFileSync(src, "utf8")) || ""; } catch { /* ignore */ }
        bytes = st.size;
      } else if (st.isDirectory()) {
        const requestedEntry = String(input.entry || "index.html").trim();
        const segs = safeSubPathSegments(requestedEntry);
        if (!segs || !segs.length) throw new Error("entry 路径非法");
        entryName = segs.join("/");
        const copied = copySafeDirectory(src, tmpDir);
        if (!existsSync(join(tmpDir, entryName))) throw new Error(`目录中未找到入口文件: ${entryName}`);
        try { extractedSummary = extractMetaDescription(readFileSync(join(tmpDir, entryName), "utf8")) || ""; } catch { /* ignore */ }
        bytes = copied.totalBytes;
        isDir = true;
      } else {
        throw new Error("sourcePath 必须是普通文件或目录");
      }
    }
    renameSync(tmpDir, finalDir);
  } catch (err) {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* 清理失败不遮盖原错 */ }
    try { if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }

  return { finalDir, entryName, bytes, isDir, extractedSummary };
}

function nextVersionLocation(
  curRelDir: string,
  nextRevision: number,
  nowMs: number,
  slug: string,
): { parentRel: string; subName: string; relDir: string } {
  const segs = safeSubPathSegments(curRelDir);
  const subName = `r${nextRevision}-${randomBytes(3).toString("hex")}`;
  if (segs && segs.length >= 3 && /^r\d+(?:-[a-f0-9]+)?$/i.test(segs[segs.length - 1]!)) {
    const parentRel = segs.slice(0, -1).join("/");
    return { parentRel, subName, relDir: `${parentRel}/${subName}` };
  }
  if (segs && segs.length >= 2) {
    // 兼容存量 2 段式分享目录（YYYY-MM/YYYYMMDD-slug-id）：保留原目录作 r1 快照，新版本放入独立版本容器
    const parentRel = `${segs[0]}/${segs[1]}-revs`;
    return { parentRel, subName, relDir: `${parentRel}/${subName}` };
  }
  const dt = new Date(nowMs);
  const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
  const ymd = `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}`;
  const parentRel = `${ym}/${ymd}-${sanitizeShareSlug(slug)}-${randomBytes(4).toString("hex")}`;
  return { parentRel, subName, relDir: `${parentRel}/${subName}` };
}

function assertShareUpdateOwnership(
  existing: ShareEntry,
  opts: { callerSource?: ShareSource; callerIsOrgMain?: boolean; allowedTaskIds?: readonly string[]; allowedShareIds?: readonly string[] },
): void {
  const callerSrc = opts.callerSource;
  if (!callerSrc) return;
  const allowedShares = new Set(opts.allowedShareIds ?? []);
  if (allowedShares.has(existing.token)) return;
  const target = existing.source;
  if (!target) {
    throw new Error(`无权原地更新分享「${existing.token}」：该分享缺少归属来源记录，不能被当前会话覆盖。请核对 share_id，或省略 share_id 新建分享。`);
  }
  const allowedTasks = new Set(opts.allowedTaskIds ?? []);
  if (opts.callerIsOrgMain) {
    if (callerSrc.threadId) {
      const sameThread = Boolean(target.threadId && target.threadId === callerSrc.threadId);
      const linkedTask = Boolean(target.taskId && allowedTasks.has(target.taskId));
      if (sameThread || linkedTask) return;
    } else if (!target.threadId && !target.taskId && callerSrc.sessionId && target.sessionId === callerSrc.sessionId) {
      return;
    }
    throw new Error(`无权原地更新分享「${existing.token}」：目标分享不属于当前对话卡片或关联任务。请先调用 list_shares(scope="current") 核对 share_id，或省略 share_id 新建分享。`);
  }
  if (callerSrc.roleId && target.roleId && callerSrc.roleId !== target.roleId) {
    throw new Error(`无权原地更新分享「${existing.token}」：目标分享归属其他角色（${target.roleName || target.roleId}），不允许跨角色覆写。请核对 share_id 或省略 share_id 新建分享。`);
  }
  const sameTask = Boolean(callerSrc.taskId && target.taskId && callerSrc.taskId === target.taskId);
  const linkedTask = Boolean(target.taskId && allowedTasks.has(target.taskId));
  const sameSessionNoConflict = Boolean(
    callerSrc.sessionId
    && target.sessionId === callerSrc.sessionId
    && (!target.taskId || !callerSrc.taskId || target.taskId === callerSrc.taskId),
  );
  const sameThreadSameRole = Boolean(callerSrc.threadId && target.threadId && callerSrc.threadId === target.threadId);
  if (sameTask || linkedTask || sameSessionNoConflict || sameThreadSameRole) return;
  throw new Error(`无权原地更新分享「${existing.token}」：目标分享属于其他任务或会话，不能跨任务覆写。请先调用 list_shares(scope="current") 核对 share_id，或省略 share_id 新建分享。`);
}

export function publishShare(
  input: PublishShareInput,
  opts: { root?: string; dataRoot?: string; now?: number; baseUrl?: string; timeZone?: string } = {},
): PublishShareResult {
  const hasHtml = typeof input.html === "string" && input.html.trim().length > 0;
  const hasSource = typeof input.sourcePath === "string" && input.sourcePath.trim().length > 0;
  if (hasHtml === hasSource) throw new Error("html 与 sourcePath 必须二选一");

  const shareId = typeof input.shareId === "string" ? input.shareId.trim() : "";
  const root = shareRoot(opts.root);
  ensureDir(root);
  const nowMs = opts.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const changeNote = typeof input.changeNote === "string"
    ? input.changeNote.replace(/\s+/g, " ").trim().slice(0, 200)
    : "";

  // ---- 原地更新已有分享（复用 share_id / token / URL / 权限 / 访问码 + 原子切换 + 最近 3 版快照环） ----
  if (shareId) {
    if (!SHARE_TOKEN_RE.test(shareId)) {
      throw new Error(`无效的 share_id「${shareId}」，请核对后重试或省略 share_id 新建分享`);
    }
    const index = readIndex(root);
    const idx = index.items.findIndex((x) => x.token === shareId);
    if (idx < 0) {
      throw new Error(`未找到分享「${shareId}」，请核对 share_id（可先调用 list_shares 确认），或省略 share_id 新建分享`);
    }
    const cur = index.items[idx]!;
    assertShareUpdateOwnership(cur, {
      callerSource: input.callerSource,
      callerIsOrgMain: input.callerIsOrgMain,
      allowedTaskIds: input.allowedTaskIds,
      allowedShareIds: input.allowedShareIds,
    });

    const title = typeof input.title === "string" && input.title.trim()
      ? input.title.trim().slice(0, 140)
      : cur.title;

    const prevVis = normalizeShareVisibility(cur.visibility);
    const nextVis = input.visibility !== undefined ? normalizeShareVisibility(input.visibility) : prevVis;
    const visibilityChanged = nextVis !== prevVis;

    let passcodeHash = cur.passcodeHash;
    let passcodeCipher = cur.passcodeCipher;
    let passcodeVersion = cur.passcodeVersion;
    let passcodeChanged = false;
    let versionBumped = false;
    const bumpPasscodeVersion = () => {
      if (!versionBumped) {
        passcodeVersion = (passcodeVersion || 0) + 1;
        versionBumped = true;
      }
    };
    const existingPlain = passcodeHash ? decryptSharePasscode(passcodeCipher, cur.token, opts.dataRoot) : null;
    let plainPasscode: string | undefined;

    if (prevVis === "passcode" && nextVis !== "passcode") {
      bumpPasscodeVersion();
    }
    if (nextVis === "passcode") {
      if (typeof input.passcode === "string" && input.passcode.trim() !== "") {
        const valid = validateSharePasscode(input.passcode);
        if (!valid) throw new Error("访问码长度须为 4–32 位，且仅限可见 ASCII 字符（不含空格）");
        if (valid !== existingPlain) {
          passcodeHash = hashSharePasscode(valid);
          passcodeCipher = encryptSharePasscode(valid, cur.token, opts.dataRoot);
          bumpPasscodeVersion();
          passcodeChanged = true;
        }
        plainPasscode = valid;
      } else if (!passcodeHash) {
        const code = generateSharePasscode(6);
        passcodeHash = hashSharePasscode(code);
        passcodeCipher = encryptSharePasscode(code, cur.token, opts.dataRoot);
        bumpPasscodeVersion();
        passcodeChanged = true;
        plainPasscode = code;
      } else {
        plainPasscode = existingPlain ?? undefined;
      }
    }

    let expiresAt = cur.expiresAt;
    if (input.expiresAt !== undefined || input.expiresDays !== undefined) {
      const expRes = resolveShareExpiryPatch(
        {
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          ...(input.expiresDays !== undefined ? { expiresDays: input.expiresDays } : {}),
        },
        cur.expiresAt,
        nowMs,
        opts.timeZone,
      );
      if (expRes.ok === false) throw new Error(expRes.msg);
      if (expRes.changed) expiresAt = expRes.expiresAt ?? null;
    }

    const prevRevision = normalizeShareRevision(cur.revision);
    const maxKnownRev = Math.max(prevRevision, ...(cur.revisions ?? []).map((r) => normalizeShareRevision(r.revision)));
    const nextRevision = maxKnownRev + 1;

    const loc = nextVersionLocation(cur.relDir, nextRevision, nowMs, cur.slug);
    const staged = stageShareContent(join(root, loc.parentRel), loc.subName, input, title);

    const explicitSummary = typeof input.summary === "string"
      ? input.summary.replace(/\s+/g, " ").trim().slice(0, 280)
      : undefined;
    const summary = explicitSummary !== undefined
      ? (explicitSummary || cur.summary || "")
      : (cur.summary || staged.extractedSummary || "");

    const snapshot: ShareRevisionSnapshot = {
      revision: prevRevision,
      relDir: cur.relDir,
      entry: cur.entry,
      ...(cur.isDir !== undefined ? { isDir: cur.isDir } : {}),
      bytes: cur.bytes,
      title: cur.title,
      ...(cur.summary ? { summary: cur.summary } : {}),
      ...(cur.changeNote ? { changeNote: cur.changeNote } : {}),
      ...(cur.restoredFromRevision !== undefined ? { restoredFromRevision: cur.restoredFromRevision } : {}),
      createdAt: cur.updatedAt || cur.createdAt,
      archivedAt: nowIso,
    };

    const allRevs = [snapshot, ...(cur.revisions ?? []).filter((r) => r.revision !== snapshot.revision && r.relDir !== loc.relDir)];
    const keptRevs = allRevs.slice(0, MAX_SHARE_REVISIONS);
    const evictedRevs = allRevs.slice(MAX_SHARE_REVISIONS);

    const updatedEntry: ShareEntry = {
      ...(cur.archived ? { archived: true } : {}),
      token: cur.token,
      title,
      slug: cur.slug,
      relDir: loc.relDir,
      entry: staged.entryName,
      visibility: nextVis,
      ...(staged.isDir ? { isDir: true } : { isDir: false }),
      ...(summary ? { summary } : {}),
      ...(passcodeHash ? { passcodeHash } : {}),
      ...(passcodeCipher ? { passcodeCipher } : {}),
      passcodeVersion,
      ...(cur.source ? { source: cur.source } : {}),
      ...(cur.roleId ? { roleId: cur.roleId } : {}),
      ...(cur.taskId ? { taskId: cur.taskId } : {}),
      createdAt: cur.createdAt,
      updatedAt: nowIso,
      expiresAt,
      bytes: staged.bytes,
      revision: nextRevision,
      ...(changeNote ? { changeNote } : {}),
      revisions: keptRevs,
    };

    index.items[idx] = updatedEntry;
    try {
      writeIndex(root, index);
    } catch (err) {
      try { rmSync(staged.finalDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }

    // 仅在索引原子落盘后再清理被淘汰的旧快照目录
    if (evictedRevs.length) {
      const protectedDirs = new Set<string>([updatedEntry.relDir, ...keptRevs.map((r) => r.relDir)]);
      try {
        const realRoot = realpathSync(root);
        for (const ev of evictedRevs) {
          if (ev.relDir && !protectedDirs.has(ev.relDir)) {
            safeRemoveShareRelDir(realRoot, ev.relDir);
          }
        }
      } catch (err) {
        log(`share snapshot eviction cleanup failed [${cur.token}]: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const pathPart = sharePathFor(nextVis, updatedEntry.token);
    const plainUrl = opts.baseUrl ? `${opts.baseUrl.replace(/\/+$/, "")}${pathPart}` : workbenchUrl(pathPart);
    const url = shareDirectUrlFor(plainUrl, nextVis, plainPasscode);
    return {
      action: "updated",
      entry: updatedEntry,
      revision: nextRevision,
      previousRevision: prevRevision,
      revisionsCount: keptRevs.length,
      url,
      plainUrl,
      localPath: join(staged.finalDir, staged.entryName),
      visibilityLabel: shareVisibilityLabel(nextVis),
      visibilityChanged,
      passcodeChanged,
      ...(plainPasscode ? { passcode: plainPasscode } : {}),
    };
  }

  // ---- 新建分享 ----
  const title = String(input.title || "").trim().slice(0, 140);
  if (!title) throw new Error("title 不能为空");

  const defaultVis = normalizeDefaultShareVisibility(cfg.share?.defaultVisibility);
  const visibility: ShareVisibility = input.visibility !== undefined
    ? normalizeShareVisibility(input.visibility)
    : defaultVis;

  let plainPasscode: string | undefined;
  if (visibility === "passcode") {
    if (input.passcode !== undefined && input.passcode !== "") {
      const valid = validateSharePasscode(input.passcode);
      if (!valid) throw new Error("访问码长度须为 4–32 位，且仅限可见 ASCII 字符（不含空格）");
      plainPasscode = valid;
    } else {
      plainPasscode = generateSharePasscode(6);
    }
  }

  const dt = new Date(nowMs);
  const ym = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}`;
  const ymd = `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, "0")}${String(dt.getDate()).padStart(2, "0")}`;
  const slug = sanitizeShareSlug(input.slug || title);
  let token = randomBytes(16).toString("base64url"); // 22 chars, 128-bit entropy
  while (token.startsWith("-")) token = randomBytes(16).toString("base64url");
  const shortId = randomBytes(4).toString("hex");
  const containerRel = `${ym}/${ymd}-${slug}-${shortId}`;
  const relDir = `${containerRel}/r1`;

  // 先校验现有索引可读，避免索引文件损坏时先写出孤儿分享目录再报错
  const index = readIndex(root);

  let staged: ReturnType<typeof stageShareContent>;
  try {
    staged = stageShareContent(join(root, containerRel), "r1", input, title);
  } catch (err) {
    try {
      const realRoot = realpathSync(root);
      safeRemoveShareRelDir(realRoot, relDir);
    } catch { /* ignore */ }
    throw err;
  }

  const explicitSummary = typeof input.summary === "string"
    ? input.summary.replace(/\s+/g, " ").trim().slice(0, 280)
    : "";
  const summary = explicitSummary || staged.extractedSummary;

  let expiresAt: string | null;
  if (input.expiresAt !== undefined || input.expiresDays !== undefined) {
    const expRes = resolveShareExpiryPatch(
      {
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.expiresDays !== undefined ? { expiresDays: input.expiresDays } : {}),
      },
      null,
      nowMs,
      opts.timeZone,
    );
    if (expRes.ok === false) {
      try {
        const realRoot = realpathSync(root);
        safeRemoveShareRelDir(realRoot, relDir);
      } catch { /* ignore */ }
      throw new Error(expRes.msg);
    }
    expiresAt = expRes.expiresAt ?? null;
  } else {
    const rawExpire = typeof cfg.share?.defaultExpireDays === "number" ? cfg.share.defaultExpireDays : 30;
    const expiresDays = Number.isFinite(rawExpire) ? rawExpire : 30;
    expiresAt = expiresDays > 0 ? new Date(nowMs + expiresDays * DAY_MS).toISOString() : null;
  }
  const source = normalizeSource(input.source, input.roleId, input.taskId);

  const entry: ShareEntry = {
    token,
    title,
    slug,
    relDir,
    entry: staged.entryName,
    visibility,
    ...(staged.isDir ? { isDir: true } : {}),
    ...(summary ? { summary } : {}),
    ...(plainPasscode ? {
      passcodeHash: hashSharePasscode(plainPasscode),
      passcodeCipher: encryptSharePasscode(plainPasscode, token, opts.dataRoot),
      passcodeVersion: 1,
    } : {
      passcodeVersion: 0,
    }),
    ...(source ? { source } : {}),
    ...(source?.roleId ? { roleId: source.roleId } : {}),
    ...(source?.taskId ? { taskId: source.taskId } : {}),
    createdAt: nowIso,
    expiresAt,
    bytes: staged.bytes,
    revision: 1,
    ...(changeNote ? { changeNote } : {}),
  };

  index.items.unshift(entry);
  try {
    writeIndex(root, index);
  } catch (err) {
    try {
      const realRoot = realpathSync(root);
      safeRemoveShareRelDir(realRoot, relDir);
    } catch { /* ignore */ }
    throw err;
  }

  const pathPart = sharePathFor(visibility, token);
  const plainUrl = opts.baseUrl ? `${opts.baseUrl.replace(/\/+$/, "")}${pathPart}` : workbenchUrl(pathPart);
  const url = shareDirectUrlFor(plainUrl, visibility, plainPasscode);
  return {
    action: "created",
    entry,
    revision: 1,
    revisionsCount: 0,
    url,
    plainUrl,
    localPath: join(staged.finalDir, staged.entryName),
    visibilityLabel: shareVisibilityLabel(visibility),
    ...(plainPasscode ? { passcode: plainPasscode } : {}),
  };
}

// 对照确认时所见的版本和权限，归档不更改正文时间、排序或令牌。
function shareStateTag(e: ShareEntry): string {
  return createHash("sha256").update(JSON.stringify([
    e.token, e.createdAt, e.updatedAt, e.revision, e.title, e.visibility, e.passcodeVersion,
    e.expiresAt, !!e.archived, e.source?.taskId, e.source?.threadId,
  ])).digest("hex");
}

function buildAdminItem(
  entry: ShareEntry,
  opts: { root: string; dataRoot?: string; now: number; base: string },
): ShareAdminItem {
  const visibility = normalizeShareVisibility(entry.visibility);
  const expired = isShareExpired(entry, opts.now);
  const pathPart = sharePathFor(visibility, entry.token);
  const plainUrl = opts.base ? `${opts.base}${pathPart}` : workbenchUrl(pathPart);
  let dirFlag = entry.isDir === true || entry.entry.includes("/");
  if (entry.isDir === undefined && !dirFlag) {
    try {
      const dirPath = join(opts.root, entry.relDir);
      if (existsSync(dirPath)) dirFlag = isDirectoryShare(entry, realpathSync(dirPath));
    } catch { /* ignore */ }
  }
  const previewPath = `${pathPart}${dirFlag ? "/" : ""}?preview=1`;
  const hasPasscode = Boolean(entry.passcodeHash);
  const passcode = hasPasscode ? decryptSharePasscode(entry.passcodeCipher, entry.token, opts.dataRoot) : null;
  const url = shareDirectUrlFor(plainUrl, visibility, passcode);
  const revision = normalizeShareRevision(entry.revision);
  const revisions: ShareRevisionAdminItem[] = (entry.revisions ?? []).map((r) => ({
    revision: normalizeShareRevision(r.revision),
    archivedAt: r.archivedAt,
    createdAt: r.createdAt,
    bytes: r.bytes,
    isDir: Boolean(r.isDir || r.entry.includes("/")),
    ...(r.title ? { title: r.title } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    ...(r.changeNote ? { changeNote: r.changeNote } : {}),
    ...(r.restoredFromRevision !== undefined ? { restoredFromRevision: r.restoredFromRevision } : {}),
  }));
  const storageBytes = entry.bytes + revisions.reduce((sum, r) => sum + (r.bytes || 0), 0);
  return {
    id: entry.token,
    archived: !!entry.archived,
    stateTag: shareStateTag(entry),
    token: entry.token,
    title: entry.title,
    summary: entry.summary || "",
    slug: entry.slug,
    visibility,
    visibilityLabel: shareVisibilityLabel(visibility),
    url,
    plainUrl,
    path: pathPart,
    previewPath,
    isDir: dirFlag,
    hasPasscode,
    passcode,
    passcodeVersion: entry.passcodeVersion,
    source: entry.source ?? null,
    ...(entry.roleId ? { roleId: entry.roleId } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    createdAt: entry.createdAt,
    ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
    expiresAt: entry.expiresAt ?? null,
    expired,
    bytes: entry.bytes,
    storageBytes,
    revision,
    ...(entry.changeNote ? { changeNote: entry.changeNote } : {}),
    ...(entry.restoredFromRevision !== undefined ? { restoredFromRevision: entry.restoredFromRevision } : {}),
    revisions,
  };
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
      return { ...entry, revision: normalizeShareRevision(entry.revision), visibility, url, visibilityLabel: shareVisibilityLabel(visibility), expired };
    })
    .filter((item) => opts.includeExpired || !item.expired)
    .sort((a, b) => (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0));
}

/** 供任务/续聊上下文注入使用：列出当前任务或当前对话卡片已发布的有效分享摘要。 */
export function listSharesForContext(opts: {
  taskIds?: readonly string[];
  threadId?: string;
  sessionId?: string;
  roleId?: string;
  shareIds?: readonly string[];
  root?: string;
  now?: number;
  baseUrl?: string;
  limit?: number;
} = {}): ShareContextBrief[] {
  const taskSet = new Set((opts.taskIds ?? []).map((x) => x.trim()).filter(Boolean));
  const shareSet = new Set((opts.shareIds ?? []).map((x) => x.trim()).filter(Boolean));
  const threadId = opts.threadId?.trim() || "";
  const sessionId = opts.sessionId?.trim() || "";
  const roleId = opts.roleId?.trim() || "";
  if (!taskSet.size && !shareSet.size && !threadId && !sessionId) return [];
  const root = shareRoot(opts.root);
  if (!existsSync(indexFilePath(root))) return [];
  const limit = Math.max(1, Math.min(20, opts.limit ?? 8));
  const all = listShares({ root, includeExpired: false, now: opts.now, baseUrl: opts.baseUrl });
  const matched = all.filter((item) => {
    if (shareSet.size && shareSet.has(item.token)) return true;
    const src = item.source;
    const itemTaskId = src?.taskId || item.taskId || "";
    const itemThreadId = src?.threadId || "";
    const itemRoleId = src?.roleId || item.roleId || "";
    if (roleId && itemRoleId && itemRoleId !== roleId) return false;
    if (taskSet.size && itemTaskId && taskSet.has(itemTaskId)) return true;
    if (threadId && itemThreadId && itemThreadId === threadId) return true;
    if (!taskSet.size && !threadId && sessionId && src?.sessionId === sessionId) return true;
    return false;
  });
  return matched.slice(0, limit).map((item) => ({
    shareId: item.token,
    title: item.title,
    url: item.url,
    visibility: item.visibility,
    visibilityLabel: item.visibilityLabel,
    revision: normalizeShareRevision(item.revision),
  }));
}

/** 管理员列表接口投影：附带已解密的访问码（严禁匿名接口调用），支持关键词搜索、按权限筛选与过期过滤。 */
export function listAdminShares(opts: {
  root?: string;
  dataRoot?: string;
  q?: string;
  visibility?: string;
  includeArchived?: boolean;
  includeExpired?: boolean;
  now?: number;
  baseUrl?: string;
} = {}): { shares: ShareAdminItem[]; counts: ShareListCounts } {
  const root = shareRoot(opts.root);
  const now = opts.now ?? Date.now();
  const base = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : "";
  const all = readIndex(root).items
    .filter(entry => opts.includeArchived !== false || !entry.archived)
    .map((entry) => buildAdminItem(entry, { root, dataRoot: opts.dataRoot, now, base }))
    .sort((a, b) => {
      const diff = (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0);
      return diff !== 0 ? diff : (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
    });

  const counts: ShareListCounts = {
    total: all.length,
    active: 0,
    expired: 0,
    private: 0,
    passcode: 0,
    link: 0,
  };
  for (const item of all) {
    if (item.expired) counts.expired++;
    else counts.active++;
    counts[item.visibility]++;
  }

  const visFilter = opts.visibility && ["private", "passcode", "link"].includes(opts.visibility)
    ? opts.visibility as ShareVisibility
    : null;
  const q = (opts.q || "").trim().toLowerCase();
  const shares = all.filter((item) => {
    if (!opts.includeExpired && item.expired) return false;
    if (visFilter && item.visibility !== visFilter) return false;
    if (q) {
      const hay = [
        item.title,
        item.summary,
        item.slug,
        item.token,
        item.source?.roleName,
        item.source?.roleId,
        item.source?.taskId,
      ].filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return { shares, counts };
}

export function updateShare(
  token: string,
  patch: UpdateShareInput,
  opts: { root?: string; dataRoot?: string; now?: number; baseUrl?: string; timeZone?: string } = {},
): { ok: true; share: ShareAdminItem; generatedPasscode?: boolean } | { ok: false; status: number; msg: string } {
  if (!SHARE_TOKEN_RE.test(token)) return { ok: false, status: 400, msg: "无效的分享 ID" };
  const root = shareRoot(opts.root);
  const now = opts.now ?? Date.now();
  let index: ShareIndexFile;
  try {
    index = readIndex(root);
  } catch (e) {
    return { ok: false, status: 500, msg: e instanceof Error ? e.message : String(e) };
  }
  const idx = index.items.findIndex((x) => x.token === token);
  if (idx < 0) return { ok: false, status: 404, msg: "分享不存在" };

  const cur = { ...index.items[idx]! };
  const prevVis = normalizeShareVisibility(cur.visibility);
  let generatedPasscode = false;

  if (patch.title !== undefined) {
    const t = String(patch.title || "").trim().slice(0, 140);
    if (!t) return { ok: false, status: 400, msg: "标题不能为空" };
    cur.title = t;
  }

  if (patch.summary !== undefined) {
    const s = String(patch.summary || "").replace(/\s+/g, " ").trim().slice(0, 280);
    if (s) cur.summary = s;
    else delete cur.summary;
  }

  let nextVis = prevVis;
  if (patch.visibility !== undefined) {
    if (patch.visibility !== "private" && patch.visibility !== "passcode" && patch.visibility !== "link") {
      return { ok: false, status: 400, msg: "无效的可见性档位（仅支持 private / passcode / link）" };
    }
    nextVis = patch.visibility;
    cur.visibility = nextVis;
  }

  let versionBumped = false;
  const bumpVersion = () => {
    if (!versionBumped) {
      cur.passcodeVersion = (cur.passcodeVersion || 0) + 1;
      versionBumped = true;
    }
  };

  // 从凭码切出（如切回 private 或 link）：立即递增 passcodeVersion 令历史访客 Cookie 彻底作废
  if (prevVis === "passcode" && nextVis !== "passcode") {
    bumpVersion();
  }

  if (patch.passcode !== undefined) {
    const valid = validateSharePasscode(patch.passcode);
    if (!valid) return { ok: false, status: 400, msg: "访问码长度须为 4–32 位，且仅限可见 ASCII 字符（不含空格）" };
    cur.passcodeHash = hashSharePasscode(valid);
    cur.passcodeCipher = encryptSharePasscode(valid, cur.token, opts.dataRoot);
    bumpVersion();
  } else if (patch.resetPasscode === true) {
    const code = generateSharePasscode(6);
    cur.passcodeHash = hashSharePasscode(code);
    cur.passcodeCipher = encryptSharePasscode(code, cur.token, opts.dataRoot);
    bumpVersion();
    generatedPasscode = true;
  } else if (nextVis === "passcode" && !cur.passcodeHash) {
    const code = generateSharePasscode(6);
    cur.passcodeHash = hashSharePasscode(code);
    cur.passcodeCipher = encryptSharePasscode(code, cur.token, opts.dataRoot);
    bumpVersion();
    generatedPasscode = true;
  }

  const expRes = resolveShareExpiryPatch(patch, cur.expiresAt, now, opts.timeZone);
  if (expRes.ok === false) return expRes;
  if (expRes.changed) cur.expiresAt = expRes.expiresAt ?? null;

  cur.updatedAt = new Date(now).toISOString();
  index.items[idx] = cur;
  writeIndex(root, index);

  const base = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : "";
  return {
    ok: true,
    share: buildAdminItem(cur, { root, dataRoot: opts.dataRoot, now, base }),
    ...(generatedPasscode ? { generatedPasscode: true } : {}),
  };
}

/** 原子回滚到指定历史快照：不改变 share_id / token / URL / 可见性 / 访问码与 passcodeVersion，
 *  回滚前将当前生效版本写入历史快照环（遵守最近 3 版上限），使误点回滚可随时切回。 */
export function rollbackShare(
  token: string,
  targetRevision: number,
  opts: { root?: string; dataRoot?: string; now?: number; baseUrl?: string } = {},
): RollbackShareResult {
  if (!SHARE_TOKEN_RE.test(token)) return { ok: false, status: 400, msg: "无效的分享 ID" };
  if (typeof targetRevision !== "number" || !Number.isInteger(targetRevision) || targetRevision < 1) {
    return { ok: false, status: 400, msg: "无效的目标版本号" };
  }
  const root = shareRoot(opts.root);
  const now = opts.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  let index: ShareIndexFile;
  try {
    index = readIndex(root);
  } catch (e) {
    return { ok: false, status: 500, msg: e instanceof Error ? e.message : String(e) };
  }
  const idx = index.items.findIndex((x) => x.token === token);
  if (idx < 0) return { ok: false, status: 404, msg: "分享不存在" };

  const cur = index.items[idx]!;
  const curRev = normalizeShareRevision(cur.revision);
  if (targetRevision === curRev) {
    return { ok: false, status: 409, msg: `当前已是 v${targetRevision}，无需回滚` };
  }
  const existingRevs = cur.revisions ?? [];
  const snap = existingRevs.find((r) => normalizeShareRevision(r.revision) === targetRevision);
  if (!snap) {
    return { ok: false, status: 404, msg: `未找到历史快照 v${targetRevision}` };
  }

  // 回滚前校验目标快照目录与入口文件完好且严格在 root 内，避免切到残缺或越界目录
  try {
    const realRoot = realpathSync(root);
    const snapSegs = safeSubPathSegments(snap.relDir);
    const entrySegs = safeSubPathSegments(snap.entry);
    if (!snapSegs?.length || !entrySegs?.length) {
      return { ok: false, status: 409, msg: `历史快照 v${targetRevision} 路径非法，无法回滚` };
    }
    const snapDir = join(realRoot, ...snapSegs);
    if (!existsSync(snapDir) || lstatSync(snapDir).isSymbolicLink()) {
      return { ok: false, status: 409, msg: `历史快照 v${targetRevision} 文件已缺失，无法回滚` };
    }
    const realSnapDir = realpathSync(snapDir);
    if (!isStrictlyWithin(realRoot, realSnapDir)) {
      return { ok: false, status: 409, msg: `历史快照 v${targetRevision} 目录越界，无法回滚` };
    }
    const snapEntry = join(realSnapDir, ...entrySegs);
    if (!existsSync(snapEntry) || !isStrictlyWithin(realSnapDir, realpathSync(snapEntry)) || !statSync(snapEntry).isFile()) {
      return { ok: false, status: 409, msg: `历史快照 v${targetRevision} 入口文件缺失，无法回滚` };
    }
  } catch {
    return { ok: false, status: 409, msg: `历史快照 v${targetRevision} 不可读取，无法回滚` };
  }

  const maxKnownRev = Math.max(curRev, ...existingRevs.map((r) => normalizeShareRevision(r.revision)));
  const nextRevision = maxKnownRev + 1;

  const currentArchived: ShareRevisionSnapshot = {
    revision: curRev,
    relDir: cur.relDir,
    entry: cur.entry,
    ...(cur.isDir !== undefined ? { isDir: cur.isDir } : {}),
    bytes: cur.bytes,
    title: cur.title,
    ...(cur.summary ? { summary: cur.summary } : {}),
    ...(cur.changeNote ? { changeNote: cur.changeNote } : {}),
    ...(cur.restoredFromRevision !== undefined ? { restoredFromRevision: cur.restoredFromRevision } : {}),
    createdAt: cur.updatedAt || cur.createdAt,
    archivedAt: nowIso,
  };

  const remaining = existingRevs.filter((r) => normalizeShareRevision(r.revision) !== targetRevision && r.relDir !== snap.relDir);
  const allRevs = [currentArchived, ...remaining];
  const keptRevs = allRevs.slice(0, MAX_SHARE_REVISIONS);
  const evictedRevs = allRevs.slice(MAX_SHARE_REVISIONS);

  const rolledBack: ShareEntry = {
    ...(cur.archived ? { archived: true } : {}),
    token: cur.token,
    title: cur.title,
    slug: cur.slug,
    relDir: snap.relDir,
    entry: snap.entry,
    visibility: normalizeShareVisibility(cur.visibility),
    ...(snap.isDir !== undefined ? { isDir: snap.isDir } : { isDir: snap.entry.includes("/") }),
    ...(snap.summary ?? cur.summary ? { summary: snap.summary ?? cur.summary } : {}),
    ...(cur.passcodeHash ? { passcodeHash: cur.passcodeHash } : {}),
    ...(cur.passcodeCipher ? { passcodeCipher: cur.passcodeCipher } : {}),
    passcodeVersion: cur.passcodeVersion,
    ...(cur.source ? { source: cur.source } : {}),
    ...(cur.roleId ? { roleId: cur.roleId } : {}),
    ...(cur.taskId ? { taskId: cur.taskId } : {}),
    createdAt: cur.createdAt,
    updatedAt: nowIso,
    expiresAt: cur.expiresAt,
    bytes: snap.bytes,
    revision: nextRevision,
    changeNote: `回滚至 v${targetRevision}`,
    restoredFromRevision: targetRevision,
    revisions: keptRevs,
  };

  index.items[idx] = rolledBack;
  writeIndex(root, index);

  if (evictedRevs.length) {
    const protectedDirs = new Set<string>([rolledBack.relDir, ...keptRevs.map((r) => r.relDir)]);
    try {
      const realRoot = realpathSync(root);
      for (const ev of evictedRevs) {
        if (ev.relDir && !protectedDirs.has(ev.relDir)) {
          safeRemoveShareRelDir(realRoot, ev.relDir);
        }
      }
    } catch { /* ignore */ }
  }

  const base = opts.baseUrl ? opts.baseUrl.replace(/\/+$/, "") : "";
  return {
    ok: true,
    share: buildAdminItem(rolledBack, { root, dataRoot: opts.dataRoot, now, base }),
    rolledBackTo: targetRevision,
    revision: nextRevision,
  };
}

export function deleteShare(token: string, opts: { root?: string } = {}): boolean {
  return deleteShares([token], opts).deletedIds.length === 1;
}

/** 批量删除多条分享（供资料库「清理旧版」显式确认后调用）：单次原子更新索引并连带回收全部历史快照目录。 */
export function deleteShares(tokens: readonly string[], opts: { root?: string } = {}): BatchDeleteSharesResult {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const tok = raw.trim();
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    unique.push(tok);
  }
  if (!unique.length) return { deletedIds: [], notFoundIds: [], freedBytes: 0 };

  const root = shareRoot(opts.root);
  const index = readIndex(root);
  const byToken = new Map(index.items.map((x) => [x.token, x]));
  const toDelete: ShareEntry[] = [];
  const notFoundIds: string[] = [];
  for (const tok of unique) {
    if (!SHARE_TOKEN_RE.test(tok)) {
      notFoundIds.push(tok);
      continue;
    }
    const found = byToken.get(tok);
    if (found) toDelete.push(found);
    else notFoundIds.push(tok);
  }
  if (!toDelete.length) return { deletedIds: [], notFoundIds, freedBytes: 0 };

  // 旧版客户端不识别归档。其缓存的单删、同源清理不能越过归档边界。
  if (toDelete.some(x => x.archived)) throw new ShareConflictError("分享已归档，请在已归档列表中核对后删除");
  return deleteSelectedShares(root, index, toDelete, notFoundIds);
}

function deleteSelectedShares(root: string, index: ShareIndexFile, toDelete: ShareEntry[], notFoundIds: string[]): BatchDeleteSharesResult {
  const delSet = new Set(toDelete.map((x) => x.token));
  index.items = index.items.filter((x) => !delSet.has(x.token));
  writeIndex(root, index);

  let freedBytes = 0;
  let cleanupFailedCount = 0;
  try {
    const realRoot = realpathSync(root);
    for (const entry of toDelete) {
      if (!removeShareStorage(realRoot, entry)) { cleanupFailedCount++; continue; }
      freedBytes += entry.bytes + (entry.revisions ?? []).reduce((s, r) => s + (r.bytes || 0), 0);
    }
  } catch (err) {
    cleanupFailedCount = toDelete.length;
    log(`share batch delete cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return {
    deletedIds: toDelete.map((x) => x.token),
    notFoundIds,
    freedBytes,
    ...(cleanupFailedCount ? { cleanupFailedCount } : {}),
  };
}

/** 工作台显式选中的分享。整批先校验再一次提交，不接受关键词、路径或来源作为写入范围。 */
export function organizeShares(
  input: { action?: unknown; items?: unknown } | null,
  opts: { root?: string } = {},
): { ok: true; count: number; tags?: Record<string, string>; cleanupFailedCount?: number } | { ok: false; status: 400 | 409; msg: string } {
  const action = input?.action;
  const items = input?.items;
  if ((action !== "archive" && action !== "restore" && action !== "delete")
    || !Array.isArray(items) || items.length < 1 || items.length > 200) {
    return { ok: false, status: 400, msg: "请选择 1–200 份分享并指定操作" };
  }
  const root = shareRoot(opts.root);
  const index = readIndex(root);
  const byId = new Map(index.items.map(entry => [entry.token, entry]));
  const selected = new Set<ShareEntry>();
  for (const item of items) {
    if (typeof item?.id !== "string" || !SHARE_TOKEN_RE.test(item.id) || typeof item.stateTag !== "string") {
      return { ok: false, status: 400, msg: "分享标识或版本无效" };
    }
    const entry = byId.get(item.id);
    if (!entry || shareStateTag(entry) !== item.stateTag
      || (action !== "delete" && !!entry.archived !== (action === "restore"))) {
      return { ok: false, status: 409, msg: "所选分享已变更或移除，本次未操作，请重新核对" };
    }
    if (selected.has(entry)) return { ok: false, status: 400, msg: "请勿重复选择同一分享" };
    selected.add(entry);
  }
  if (action === "delete") {
    const { cleanupFailedCount } = deleteSelectedShares(root, index, [...selected], []);
    return { ok: true, count: selected.size, ...(cleanupFailedCount ? { cleanupFailedCount } : {}) };
  }
  for (const entry of selected) {
    if (action === "archive") entry.archived = true;
    else delete entry.archived;
  }
  writeIndex(root, index);
  const tags = Object.fromEntries([...selected].map(e => [e.token, shareStateTag(e)]));
  return { ok: true, count: selected.size, tags };
}

function encodeSubPath(segs: string[]): string {
  return segs.map((s) => encodeURIComponent(s)).join("/");
}

export function normalizeSafeNextSubPath(rawSubPath: string | undefined, hasTrailingSlash = false): string | undefined {
  if (!rawSubPath) return hasTrailingSlash ? "" : undefined;
  try {
    const decoded = decodeURIComponent(rawSubPath);
    if (decoded.endsWith("//")) return undefined;
    const trailing = decoded.endsWith("/");
    const trimmed = trailing ? decoded.slice(0, -1) : decoded;
    if (!trimmed) return trailing ? "" : undefined;
    const segs = safeSubPathSegments(trimmed);
    if (!segs || !segs.length) return undefined;
    return `${encodeSubPath(segs)}${trailing ? "/" : ""}`;
  } catch {
    return undefined;
  }
}

function isDirectoryShare(entry: ShareEntry, realShareDir: string): boolean {
  if (entry.isDir === true) return true;
  if (entry.entry.includes("/")) return true;
  if (entry.isDir === false) return false;
  try {
    const names = readdirSync(realShareDir).filter((n) => !n.startsWith("."));
    return names.length > 1 || (names.length === 1 && names[0] !== entry.entry);
  } catch {
    return false;
  }
}

/** 处理访问码 POST 解锁：先查 (IP + token) 限速，再校验访问码（不在验码前暴露是否过期），通过后签发单页 Cookie。 */
export function verifyShareUnlock(
  token: string,
  rawPasscode: string,
  opts: { ip: string; root?: string; dataRoot?: string; now?: number } = { ip: "" },
): VerifyUnlockResult {
  if (!SHARE_TOKEN_RE.test(token)) return { kind: "not-found" };
  const now = opts.now ?? Date.now();
  const limit = checkPasscodeRateLimit(opts.ip, token, now);
  if (limit.blocked) return { kind: "rate-limited", retryAfterSec: limit.retryAfterSec };

  const root = shareRoot(opts.root);
  const entry = readIndex(root).items.find((x) => x.token === token);
  if (!entry) {
    const fail = recordPasscodeFailure(opts.ip, token, now);
    return fail.blocked ? { kind: "rate-limited", retryAfterSec: fail.retryAfterSec } : { kind: "not-found" };
  }
  const realVisibility = normalizeShareVisibility(entry.visibility);
  if (realVisibility !== "passcode") {
    const fail = recordPasscodeFailure(opts.ip, token, now);
    return fail.blocked ? { kind: "rate-limited", retryAfterSec: fail.retryAfterSec } : { kind: "invalid" };
  }

  const candidate = String(rawPasscode || "").trim();
  if (!verifySharePasscodeHash(candidate, entry.passcodeHash)) {
    const fail = recordPasscodeFailure(opts.ip, token, now);
    return fail.blocked ? { kind: "rate-limited", retryAfterSec: fail.retryAfterSec } : { kind: "invalid" };
  }

  clearPasscodeRateLimit(opts.ip, token);
  if (isShareExpired(entry, now)) return { kind: "expired", entry };

  const signed = signPasscodeCookie(entry, { dataRoot: opts.dataRoot, now });
  let dirFlag = entry.isDir === true || entry.entry.includes("/");
  if (entry.isDir === undefined && !dirFlag) {
    try {
      const segs = safeSubPathSegments(entry.relDir);
      if (segs?.length) {
        const realRoot = realpathSync(root);
        const dirPath = join(realRoot, ...segs);
        if (existsSync(dirPath) && isStrictlyWithin(realRoot, realpathSync(dirPath))) {
          dirFlag = isDirectoryShare(entry, realpathSync(dirPath));
        }
      }
    } catch { /* ignore */ }
  }
  return { kind: "ok", entry, cookieValue: signed.value, maxAgeSec: signed.maxAgeSec, isDir: dirFlag };
}

export function resolveShareRequest(
  token: string,
  subPath: string | undefined,
  opts: {
    root?: string;
    dataRoot?: string;
    /** 兼容旧参数名 authed，等价于 ownerAuthed（已登录工作台本人） */
    authed?: boolean;
    ownerAuthed?: boolean;
    passcodeCookie?: string;
    previewMode?: boolean;
    browserDocument?: boolean;
    publicOrigin?: string;
    desktop?: boolean;
    assetGrant?: { kind: "a" | "p"; grant: string };
    now?: number;
    requestOrigin?: string;
    routeMode?: ShareRouteMode;
    hasTrailingSlash?: boolean;
  } = {},
): ResolveShareResult {
  if (!SHARE_TOKEN_RE.test(token)) return { kind: "not-found" };
  const routeMode: ShareRouteMode = opts.routeMode ?? "legacy";
  const ownerAuthed = Boolean(opts.ownerAuthed ?? opts.authed);
  const now = opts.now ?? Date.now();
  const root = shareRoot(opts.root);
  const entry = readIndex(root).items.find((x) => x.token === token);
  if (!entry) {
    // 未登录访问 /share/private/<token> 或历史 /share/auth/<token> 不暴露 token 存在性
    if ((routeMode === "private" || routeMode === "auth") && !ownerAuthed) return { kind: "private-denied" };
    return { kind: "not-found" };
  }

  const realVisibility = normalizeShareVisibility(entry.visibility);
  const canonicalBasePath = sharePathFor(realVisibility, token);
  const hasTrailingSlash = opts.hasTrailingSlash ?? (subPath === "" || Boolean(subPath && subPath.endsWith("/")));
  const previewAllowed = Boolean(opts.previewMode && ownerAuthed)
    || Boolean(opts.assetGrant?.kind === "p" && verifyShareAssetGrant(opts.assetGrant.grant, "p", entry, { dataRoot: opts.dataRoot, now }));

  const validAssetGrant = Boolean(
    opts.assetGrant && verifyShareAssetGrant(opts.assetGrant.grant, opts.assetGrant.kind, entry, { dataRoot: opts.dataRoot, now }),
  );
  // 若携带了失效/伪造的子资源签名，直接拒绝，不降级
  if (opts.assetGrant && !validAssetGrant) {
    if (realVisibility === "private" && !ownerAuthed) return { kind: "private-denied", entry };
    if (realVisibility === "passcode") {
      return { kind: "passcode-required", entry, canonicalPath: sharePathFor("passcode", token) };
    }
    return { kind: "not-found" };
  }

  // 严格按记录实时 visibility 鉴权：
  if (realVisibility === "private") {
    if (!ownerAuthed && !validAssetGrant) {
      return { kind: "private-denied", entry };
    }
  } else if (realVisibility === "passcode") {
    const cookieOk = verifyPasscodeCookie(opts.passcodeCookie, entry, { dataRoot: opts.dataRoot, now }).ok;
    if (!ownerAuthed && !cookieOk && !validAssetGrant) {
      const nextSubPath = normalizeSafeNextSubPath(subPath, hasTrailingSlash);
      return {
        kind: "passcode-required",
        entry,
        canonicalPath: sharePathFor("passcode", token),
        ...(nextSubPath ? { nextSubPath } : {}),
      };
    }
  }

  if (isShareExpired(entry, now)) return { kind: "expired", entry };

  const relDirSegments = safeSubPathSegments(entry.relDir);
  if (!relDirSegments || !relDirSegments.length) return { kind: "not-found" };

  try {
    const realRoot = realpathSync(root);
    const shareDir = join(root, ...relDirSegments);
    if (!existsSync(shareDir)) return { kind: "not-found" };
    const realShareDir = realpathSync(shareDir);
    if (!isStrictlyWithin(realRoot, realShareDir)) return { kind: "not-found" };

    const isDir = isDirectoryShare(entry, realShareDir);
    const modeMismatch = routeMode !== realVisibility;
    const isAssetReq = Boolean(opts.assetGrant && validAssetGrant);

    let realTarget: string;
    let targetRelSegs: string[] = [];
    let targetDirSegs: string[] = [];
    let servedAsDirIndex = false;

    if (!subPath) {
      const entrySegs = safeSubPathSegments(entry.entry);
      if (!entrySegs || !entrySegs.length) return { kind: "not-found" };
      const entryCandidate = join(realShareDir, ...entrySegs);
      if (!existsSync(entryCandidate)) return { kind: "not-found" };
      const realEntry = realpathSync(entryCandidate);
      if (!isStrictlyWithin(realShareDir, realEntry) || !statSync(realEntry).isFile()) return { kind: "not-found" };

      if (!isAssetReq) {
        if (entrySegs.length > 1) {
          return {
            kind: "redirect",
            location: `${canonicalBasePath}/${encodeSubPath(entrySegs)}`,
            reason: modeMismatch ? "visibility-mismatch" : "trailing-slash",
            entry,
          };
        }
        if (isDir) {
          if (modeMismatch || !hasTrailingSlash) {
            return {
              kind: "redirect",
              location: `${canonicalBasePath}/`,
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
      }
      realTarget = realEntry;
      targetRelSegs = entrySegs;
      targetDirSegs = entrySegs.slice(0, -1);
      servedAsDirIndex = entrySegs.length === 1 && isDir;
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
        if (!isAssetReq && (modeMismatch || !wantDirIndex)) {
          return {
            kind: "redirect",
            location: `${canonicalBasePath}/${encodeSubPath(segs)}/`,
            reason: modeMismatch ? "visibility-mismatch" : "trailing-slash",
            entry,
          };
        }
        realTarget = realDirIndex;
        targetRelSegs = [...segs, "index.html"];
        targetDirSegs = segs;
        servedAsDirIndex = true;
      } else if (st.isFile()) {
        if (wantDirIndex) return { kind: "not-found" };
        if (!isAssetReq && modeMismatch) {
          return {
            kind: "redirect",
            location: `${canonicalBasePath}/${encodeSubPath(segs)}`,
            reason: "visibility-mismatch",
            entry,
          };
        }
        realTarget = realCandidate;
        targetRelSegs = segs;
        targetDirSegs = segs.slice(0, -1);
      } else {
        return { kind: "not-found" };
      }
    }

    const ext = extname(realTarget).toLowerCase();
    const mime = SHARE_MIME[ext];
    if (!mime) return { kind: "not-found" };
    const isHtml = ext === ".html" || ext === ".htm";

    // 普通访客点击目录内子页面链接命中 ~a/<grant>/docs/ 时，302 回干净规范路径（地址栏永不露签名，顶层 GET 自动带 Cookie）
    if (isHtml && isAssetReq && opts.assetGrant!.kind === "a") {
      const cleanSub = servedAsDirIndex
        ? (targetDirSegs.length ? `/${encodeSubPath(targetDirSegs)}/` : "/")
        : `/${encodeSubPath(targetRelSegs)}`;
      return {
        kind: "redirect",
        location: `${canonicalBasePath}${cleanSub}`,
        reason: "asset-html",
        entry,
      };
    }

    // 路径、文件、权限、过期和规范地址全都核过，才给浏览器外层。预览和签名资源永远不套壳。
    if (isHtml && realVisibility === "private" && ownerAuthed && opts.browserDocument && !previewAllowed && !isAssetReq) {
      return { kind: "private-viewer", title: entry.title || "私密分享" };
    }
    const origin = opts.requestOrigin ? opts.requestOrigin.replace(/\/+$/, "") : "";
    const needsAssetGrant = isHtml && isDir && (realVisibility !== "link" || previewAllowed);
    let csp: string | undefined;
    let bin: Uint8Array;

    if (isHtml) {
      let html = injectShareBrandHead(readFileSync(realTarget, "utf8"), { title: entry.title, origin: opts.requestOrigin });
      if (needsAssetGrant) {
        // 私密分享的子页另走可信外层和本人鉴权，资源签名不授予阅读子页的权限。
        const grantKind: "a" | "p" = previewAllowed && realVisibility !== "private" ? "p" : "a";
        const grant = signShareAssetGrant(entry, grantKind, { dataRoot: opts.dataRoot, now });
        const grantRootPath = `${canonicalBasePath}/~${grantKind}/${grant}/`;
        const baseHref = `${grantRootPath}${targetDirSegs.length ? `${encodeSubPath(targetDirSegs)}/` : ""}`;
        html = injectDirectoryAssetBase(html, baseHref);
        const assetPrefix = origin ? `${origin}${grantRootPath}` : undefined;
        csp = buildShareHtmlCsp(assetPrefix, {
          desktop: opts.desktop,
          allowFrame: previewAllowed,
          allowBaseUri: true,
          allowAssetConnect: true,
        });
      } else {
        const assetPrefix = origin ? `${origin}${canonicalBasePath}/` : undefined;
        csp = buildShareHtmlCsp(assetPrefix, {
          desktop: opts.desktop,
          allowFrame: previewAllowed,
          allowAssetConnect: isDir,
        });
      }
      if (realVisibility === "private" && previewAllowed && ownerAuthed && !isAssetReq) {
        html += privateShareBridge(opts.publicOrigin);
      }
      bin = Buffer.from(opts.desktop ? html + DESKTOP_PRINT_HINT : html, "utf8");
    } else {
      csp = ext === ".svg" ? buildShareSvgCsp() : undefined;
      bin = readFileSync(realTarget);
    }

    // 同一 HTML 的直链和预览策略不同；沙箱变更时也不能 304 复用旧 CSP。
    const hash = createHash("sha256").update(bin);
    if (isHtml && csp) hash.update("\0").update(csp);
    const etag = `"sh-r${normalizeShareRevision(entry.revision)}-${hash.digest("hex").slice(0, 16)}"`;
    const noStore = isAssetReq || needsAssetGrant;

    return {
      kind: "file",
      bin,
      mime,
      isHtml,
      entry,
      etag,
      ...(csp ? { csp } : {}),
      ...(previewAllowed ? { allowFrame: true } : {}),
      ...(noStore ? { noStore: true } : {}),
    };
  } catch {
    return { kind: "not-found" };
  }
}

async function captureCallerContext(caller: ToolCaller): Promise<{ source?: ShareSource; isOrgMain: boolean; allowedTaskIds: string[]; allowedShareIds: string[] }> {
  const source: ShareSource = {};
  const allowedTaskIds = new Set<string>();
  const allowedShareIds = new Set<string>();
  if (caller.sessionId) source.sessionId = caller.sessionId;
  const isOrgMain = caller.kind === "org-main" || caller.mainTask?.kind === "org-main";
  if (isOrgMain) {
    source.roleName = assistantName();
    try {
      const [{ turnUser }, { readThread, resolveCurrentThreadRoot, threadParents }] = await Promise.all([
        import("./org-main.ts"),
        import("./assistant.ts"),
      ]);
      const all = readThread();
      const user = await turnUser(caller);
      if (user) {
        const rawTid = user.threadId || user.id;
        source.threadId = resolveCurrentThreadRoot(all, rawTid, user.id) || rawTid;
        for (const sid of extractShareTokensFromText(user.text)) allowedShareIds.add(sid);
      } else if (caller.mainTask?.orgCardKey?.startsWith("card:")) {
        source.threadId = caller.mainTask.orgCardKey.slice("card:".length).split("|")[0];
      }
      if (source.threadId) {
        const { rootOf } = threadParents(all);
        for (const m of all) {
          if (m.divider || !m.dispatch?.taskId) continue;
          const k = rootOf(m.role === "user" ? m.id : (m.replyTo || m.id));
          if (k === source.threadId) allowedTaskIds.add(m.dispatch.taskId);
        }
        try {
          for (const rec of readLedger()) {
            if (rec.threadId === source.threadId && rec.taskId) allowedTaskIds.add(rec.taskId);
          }
        } catch { /* best-effort */ }
      }
    } catch { /* best-effort */ }
  } else {
    if (caller.mainTask?.id) {
      source.taskId = caller.mainTask.id;
      allowedTaskIds.add(caller.mainTask.id);
    }
    if (caller.mainTask?.roleId) source.roleId = caller.mainTask.roleId;
    if (caller.mainTask?.roleName) source.roleName = caller.mainTask.roleName;
    if (source.roleId && !source.roleName) {
      try {
        const role = getRole(source.roleId);
        if (role?.name) source.roleName = role.name;
      } catch { /* best-effort */ }
    }
    if (source.taskId) {
      try {
        const ledger = readLedger();
        const hits = ledger.filter((r) => r.taskId === source.taskId || (caller.mainTask?.mainRequestId && r.id === caller.mainTask.mainRequestId));
        const hitWithThread = hits.find((r) => r.threadId);
        if (hitWithThread?.threadId) source.threadId = hitWithThread.threadId;
        for (const r of hits) {
          for (const sid of r.shareIds ?? []) allowedShareIds.add(sid);
        }
      } catch { /* best-effort */ }
    }
  }
  return {
    source: Object.keys(source).length > 0 ? source : undefined,
    isOrgMain,
    allowedTaskIds: [...allowedTaskIds],
    allowedShareIds: [...allowedShareIds],
  };
}

export function registerShareTools(): void {
  registerAgentTool({
    name: "publish_share",
    kinds: ["task", "org-main"],
    description: [
      "将非项目类产出（调研报告、数据对比、专题分析、复盘简报、可视化展示等）以自包含 HTML 发布到 Ownward share 目录，返回按权限档位区分的分享链接：",
      "- passcode（默认）：凭码访问（直达链接 /share/code/<token>#code=<passcode>，点击一步自动解锁并清理地址栏，同时保留纯链 /share/code/<token> 与明文访问码用于兼容场景；单页隔离，不暴露 Ownward 主令牌）；",
      "- link：持链免登（/share/link/<token>），适合公开或直接外发；",
      "- private：私密分享（/share/private/<token>），仅工作台本人已登录可查看。",
      "【重要·修改默认原地更新】：",
      "- 修改本对话/本任务已发布过的 HTML 分享时，**默认传入原 share_id 原地更新**（复用原 URL、权限档位、访问码与有效访客 Cookie，系统自动将上一版归档为历史快照，最多保留最近 3 版并支持在资料库一键回滚）；",
      "- **仅当用户明确要求「另出一版 / 保留旧版 / 单独新链」时**，才省略 share_id 新建链接；",
      "- 若不记得原 share_id，先调 list_shares({ scope: \"current\" }) 获取，绝不要瞎猜或传其他任务的 share_id。",
      "与具体代码项目直接相关的文档/设计仍应写入对应项目目录或项目知识库的 .md 文件，不要滥用此工具。",
      "请提供 html（完整自包含 HTML 字符串，内联 CSS/JS 且适配手机与桌面端）或 source_path（工作区内已生成的 .html 文件或静态站点目录）。回传给用户时：原地更新请标明「已更新原链接（vN）」；新建请直接附上工具返回的带码直达链接 url，并注明可见性（「凭码」「免登」或「私密」；凭码一并附上访问码与有效期，点链自动填入无需手输）。",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        share_id: { type: "string", description: "可选：要原地更新的已有分享 ID（token）。修改本对话/本任务已发布的 HTML 时默认传入以复用原链接、权限与访问码；仅明确要求「另出一版 / 保留旧版 / 单独新链」时省略" },
        title: { type: "string", description: "页面标题（新建时必填；传入 share_id 原地更新时可选，省略则保留原标题）" },
        html: { type: "string", description: "自包含 HTML 内容（与 source_path 二选一）" },
        source_path: { type: "string", description: "已生成的本地 .html 文件或静态目录绝对路径（与 html 二选一）" },
        summary: { type: "string", description: "可选：一句话内容摘要，供资料库列表预览与搜索（原地更新时省略则保留原摘要）" },
        change_note: { type: "string", description: "可选：本次更新的版本说明（如「修正图表数值与暗色对比度」），用于历史版本与回滚提示" },
        slug: { type: "string", description: "可选：英文/拼音短名，用于本地目录命名（新建时生效，如 q4-pricing-review）" },
        entry: { type: "string", description: "可选：source_path 为目录时的入口文件名，默认 index.html" },
        visibility: {
          type: "string",
          enum: ["passcode", "link", "private"],
          description: "可选：新建时默认 passcode；原地更新时建议省略以保持原权限与访问码不变，仅在明确要求切换权限时传入",
        },
        passcode: { type: "string", description: "可选：仅 visibility=passcode 时生效，自定义 4–32 位访问码；原地更新时不传则保留原访问码与访客会话" },
        expires_days: { type: "integer", description: "可选：从当前起算的有效天数（新建默认 30，0 表示永久有效；原地更新时直接覆盖原有效期，不传则保留）" },
        expires_at: { type: "string", description: "可选：直接指定到期日期或 ISO 时间（如 2027-01-15 或 2027-01-15T18:00:00+08:00；传 permanent 表示永久有效；须晚于当前时间）" },
      },
      additionalProperties: false,
    },
    handler: async (caller, args) => {
      try {
        const ctx = await captureCallerContext(caller);
        const rawVis = args.visibility;
        const visibility = rawVis === "passcode" || rawVis === "link" || rawVis === "private" || rawVis === "auth"
          ? rawVis
          : undefined;
        const shareId = typeof args.share_id === "string" ? args.share_id.trim() : "";
        const rawExpiresAt = args.expires_at;
        const parsedExpiresAt = rawExpiresAt === null
          ? null
          : typeof rawExpiresAt === "string"
            ? (rawExpiresAt.trim().toLowerCase() === "permanent" ? null : rawExpiresAt)
            : undefined;
        const res = publishShare({
          ...(shareId ? { shareId } : {}),
          ...(typeof args.title === "string" ? { title: args.title } : {}),
          ...(typeof args.html === "string" ? { html: args.html } : {}),
          ...(typeof args.source_path === "string" ? { sourcePath: args.source_path } : {}),
          ...(typeof args.summary === "string" ? { summary: args.summary } : {}),
          ...(typeof args.change_note === "string" ? { changeNote: args.change_note } : {}),
          ...(typeof args.slug === "string" ? { slug: args.slug } : {}),
          ...(typeof args.entry === "string" ? { entry: args.entry } : {}),
          ...(visibility ? { visibility } : {}),
          ...(typeof args.passcode === "string" ? { passcode: args.passcode } : {}),
          ...(typeof args.expires_days === "number" ? { expiresDays: args.expires_days } : {}),
          ...(parsedExpiresAt !== undefined ? { expiresAt: parsedExpiresAt } : {}),
          ...(ctx.source ? { source: ctx.source, callerSource: ctx.source } : {}),
          callerIsOrgMain: ctx.isOrgMain,
          allowedTaskIds: ctx.allowedTaskIds,
          allowedShareIds: ctx.allowedShareIds,
        });
        const expText = res.entry.expiresAt ? `有效期至 ${formatShareDateInTz(res.entry.expiresAt)}` : "永久有效";
        const codePart = res.passcode
          ? `（访问码：${res.passcode}，点链免输，${expText}）`
          : res.entry.visibility === "passcode"
            ? `（历史访问码仅存哈希，需手动输入或重置，${expText}）`
            : `（${expText}）`;
        const revTag = `v${res.revision}`;
        const unchangedNote = !res.visibilityChanged && !res.passcodeChanged ? "，原链接、权限与访问码保持不变" : "";
        const updateNotice = res.action === "updated"
          ? `已更新原链接（${revTag}${unchangedNote}）`
          : `已新建分享（${revTag}）`;
        return {
          ok: true,
          action: res.action,
          revision: res.revision,
          ...(res.previousRevision !== undefined ? { previous_revision: res.previousRevision } : {}),
          history_count: res.revisionsCount,
          id: res.entry.token,
          share_id: res.entry.token,
          token: res.entry.token,
          url: res.url,
          plain_url: res.plainUrl,
          direct_url: res.url,
          local_path: res.localPath,
          visibility: res.entry.visibility,
          visibility_label: res.visibilityLabel,
          passcode: res.passcode ?? null,
          access_hint: shareVisibilityHint(res.entry.visibility),
          share_summary: `[${res.visibilityLabel}] ${res.entry.title} (${revTag}) — ${res.url}${codePart}`,
          update_notice: updateNotice,
          expires_at: res.entry.expiresAt,
          updated_at: res.entry.updatedAt ?? res.entry.createdAt,
          source: res.entry.source ?? null,
        };
      } catch (err) {
        throw new MainError(err instanceof Error ? err.message : String(err));
      }
    },
  });

  registerAgentTool({
    name: "list_shares",
    kinds: ["task", "org-main"],
    annotations: { readOnlyHint: true },
    description: "列出近期发布到 Ownward share 目录的 HTML 分享页（share_id、标题、版本号、链接、权限档位「凭码/免登/私密」、来源、更新时间与有效期）。传 scope=\"current\" 可仅查看当前任务/当前对话卡片已发布的分享，便于获取 share_id 原地更新。",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["current", "all"], description: "可选：current=仅返回当前任务/当前对话卡片的分享；all=全部近期分享（默认）" },
        task_id: { type: "string", description: "可选：按来源 task_id 筛选" },
        thread_id: { type: "string", description: "可选：按来源 thread_id 筛选" },
        role_id: { type: "string", description: "可选：按来源 role_id 筛选" },
        q: { type: "string", description: "可选：按标题/摘要/ID 关键词筛选" },
        limit: { type: "integer", description: "可选：最多返回条数，默认 20（上限 50）" },
      },
      additionalProperties: false,
    },
    handler: async (caller, args) => {
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 20));
      const scope = args.scope === "current" ? "current" : "all";
      const filterTaskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
      const filterThreadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
      const filterRoleId = typeof args.role_id === "string" ? args.role_id.trim() : "";
      const q = typeof args.q === "string" ? args.q.trim().toLowerCase() : "";

      let ctx: Awaited<ReturnType<typeof captureCallerContext>> | null = null;
      if (scope === "current") {
        ctx = await captureCallerContext(caller);
      }

      const raw = listShares().filter((x) => {
        const src = x.source;
        const itemTaskId = src?.taskId || x.taskId || "";
        const itemThreadId = src?.threadId || "";
        const itemRoleId = src?.roleId || x.roleId || "";

        if (scope === "current" && ctx) {
          const allowedSet = new Set(ctx.allowedTaskIds);
          const allowedShareSet = new Set(ctx.allowedShareIds);
          if (allowedShareSet.has(x.token)) {
            // 用户原话显式贴出的分享页，允许在 scope=current 下查到并原地更新
          } else if (ctx.isOrgMain) {
            const byThread = Boolean(ctx.source?.threadId && itemThreadId === ctx.source.threadId);
            const byTask = Boolean(itemTaskId && allowedSet.has(itemTaskId));
            const bySession = Boolean(!ctx.source?.threadId && !itemThreadId && !itemTaskId && ctx.source?.sessionId && src?.sessionId === ctx.source.sessionId);
            if (!byThread && !byTask && !bySession) return false;
          } else {
            if (ctx.source?.roleId && itemRoleId && itemRoleId !== ctx.source.roleId) return false;
            const byTask = Boolean(ctx.source?.taskId && itemTaskId === ctx.source.taskId);
            const byThread = Boolean(ctx.source?.threadId && itemThreadId === ctx.source.threadId);
            const bySession = Boolean(ctx.source?.sessionId && src?.sessionId === ctx.source.sessionId && (!itemTaskId || !ctx.source.taskId || itemTaskId === ctx.source.taskId));
            if (!byTask && !byThread && !bySession) return false;
          }
        }
        if (filterTaskId && itemTaskId !== filterTaskId) return false;
        if (filterThreadId && itemThreadId !== filterThreadId) return false;
        if (filterRoleId && itemRoleId !== filterRoleId) return false;
        if (q) {
          const hay = [x.title, x.summary, x.slug, x.token, src?.roleName, itemRoleId, itemTaskId, itemThreadId].filter(Boolean).join(" ").toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const items = raw.slice(0, limit).map((x) => ({
        id: x.token,
        share_id: x.token,
        token: x.token,
        title: x.title,
        summary: x.summary || "",
        url: x.url,
        visibility: x.visibility,
        visibility_label: x.visibilityLabel,
        revision: normalizeShareRevision(x.revision),
        history_count: (x.revisions ?? []).length,
        has_passcode: Boolean(x.passcodeHash),
        access_hint: shareVisibilityHint(x.visibility),
        role_id: x.source?.roleId || x.roleId || null,
        role_name: x.source?.roleName || null,
        task_id: x.source?.taskId || x.taskId || null,
        thread_id: x.source?.threadId || null,
        source: x.source ?? null,
        created_at: x.createdAt,
        updated_at: x.updatedAt ?? x.createdAt,
        expires_at: x.expiresAt ?? null,
      }));
      return { ok: true, scope, count: items.length, shares: items };
    },
  });
}

registerShareTools();

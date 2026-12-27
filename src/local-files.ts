// 对话本地文件访问服务：为工作台提供安全受控的本地文件元信息、就地预览、流式下载、
// 访达定位（Reveal）与默认应用打开（Open）。
//
// 安全边界（多层纵深防御）：
// 1. 仅限已登录本人会话：远程模式需通过 apiToken，本机模式需持当前 daemon 签发的
//    HttpOnly SameSite=Strict `ownward_ui_session` cookie；拒绝跨站 / 沙箱来源；
//    open/reveal 额外要求人工页面写门（Origin + Sec-Fetch-Site: same-origin）且仅限宿主机本机。
// 2. 路径规范化与允许目录白名单：解析 file:// URI（拒绝远程主机、控制字符与相对路径），
//    经 realpathSync 消除 symlink / `..` 穿越，再用 path-within 分隔符边界校验必须落在白名单根内
//    （工作区 allowedRoots、worktreeRoot、vault、share、角色工作区、data/uploads、
//    ~/.gemini/antigravity(-cli)/brain、/tmp 与 os.tmpdir()）；绝不把 `/`、`$HOME` 或 `DATA` 本身列入白名单。
// 3. 敏感文件与目录黑名单：即便落在工作区内，也一律拦截 .env*、SSH/TLS 私钥、凭据文件、
//    .git/、.ssh/、Ownward data/secrets 与 config.json 等；open 额外拦截可执行/安装包后缀。
import { closeSync, openSync, readSync, realpathSync, statSync } from "fs";
import { homedir, tmpdir } from "os";
import { basename, dirname, extname, isAbsolute, join, normalize, parse, resolve, sep } from "path";
import { canonicalRealpathSync, isWithin } from "./path-within.ts";
import { CONFIGURED_VAULT_ROOT } from "./paths.ts";
import { cfg, CONFIG_ROOT, DATA, expandHome, SOURCE_ROOT } from "./util.ts";

export const LOCAL_FILE_PREVIEW_MAX_BYTES = 512 * 1024;          // 文本/MD/JSON 预览上限 512 KB
export const LOCAL_FILE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;      // 位图就地预览上限 20 MB
const BINARY_SNIFF_BYTES = 8 * 1024;
const OPEN_TIMEOUT_MS = 5_000;

export type LocalFileKind = "markdown" | "json" | "text" | "image" | "pdf" | "archive" | "binary" | "directory";

export type LocalFileErrorCode =
  | "INVALID_PATH"
  | "NOT_FOUND"
  | "OUTSIDE_ALLOWED_ROOTS"
  | "SENSITIVE_PATH"
  | "UNSUPPORTED_TYPE"
  | "OPEN_BLOCKED"
  | "TOO_LARGE"
  | "FORBIDDEN_ORIGIN"
  | "SESSION_REQUIRED"
  | "SESSION_EXPIRED"
  | "LOCAL_ONLY"
  | "OPEN_FAILED";

export interface LocalFileInfo {
  path: string;
  displayPath: string;
  name: string;
  dir: string;
  ext: string;
  kind: LocalFileKind;
  mime: string;
  bytes: number;
  mtime: number;
  isDirectory: boolean;
  canPreview: boolean;
  canDownload: boolean;
  canReveal: boolean;
  canOpen: boolean;
  openBlockedReason?: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface LocalFileResolveOptions {
  /** 显式覆盖允许根目录（供单测与隔离环境注入；传入后不再读取全局 cfg） */
  allowedRoots?: readonly string[];
  homeDir?: string;
  dataRoot?: string;
  configRoot?: string;
  sourceRoot?: string;
  isLocal?: boolean;
  platform?: NodeJS.Platform;
}

export type LocalFileResolveResult =
  | { ok: true; info: LocalFileInfo; realPath: string; mode: number }
  | { ok: false; status: number; code: LocalFileErrorCode; msg: string };

export interface ParsedLocalInput {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

const COMPOUND_EXTS = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz4", ".d.ts"] as const;

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const JSON_EXTS = new Set([".json", ".jsonc"]);
const ARCHIVE_EXTS = new Set([
  ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tar.lz4",
  ".tgz", ".tbz2", ".txz", ".zip", ".tar", ".gz", ".bz2", ".xz", ".zst", ".7z", ".rar", ".dmg", ".pkg", ".iso",
]);

const TEXT_EXTS = new Set([
  ".txt", ".log", ".csv", ".tsv", ".jsonl", ".ndjson",
  ".yml", ".yaml", ".toml", ".ini", ".conf", ".cfg", ".properties",
  ".xml", ".html", ".htm", ".css", ".scss", ".less", ".svg",
  ".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".swift",
  ".c", ".h", ".cpp", ".hpp", ".cc", ".cs", ".php", ".lua", ".r", ".m", ".mm", ".dart",
  ".ex", ".exs", ".erl", ".zig", ".nim", ".vue", ".svelte", ".astro",
  ".sh", ".bash", ".zsh", ".fish", ".command", ".sql", ".graphql", ".gql", ".proto",
  ".diff", ".patch", ".rst", ".tex", ".org", ".plist", ".gradle", ".cmake", ".mk",
]);

const TEXT_BASENAMES = new Set([
  "makefile", "dockerfile", "readme", "license", "changelog", "procfile",
  "gemfile", "rakefile", "justfile", "brewfile", "vagrantfile", "cmakelists.txt",
]);

// 敏感目录段（任意一层命中即拒）
const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh", ".gnupg", ".aws", ".kube", ".docker", ".git",
  ".password-store", ".terraform", ".gcloud", ".azure", ".1password", "keychains",
]);

// 敏感文件名（不区分大小写）
const SENSITIVE_FILENAMES = new Set([
  ".env", ".envrc", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pypirc", ".netrc",
  ".git-credentials", ".pgpass", ".my.cnf", ".htpasswd", ".secrets",
  ".bash_history", ".zsh_history", ".sh_history", ".mysql_history", ".psql_history",
  ".rediscli_history", ".python_history", ".node_repl_history",
  "authorized_keys", "known_hosts", "api-token.txt", "credentials", "credentials.json",
  "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml", "secrets.env",
  "master.key", "cookies.sqlite", "login data", "key4.db", "logins.json",
]);

const SAFE_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist"]);

// 敏感扩展名（私钥、证书私钥容器、密码库、钥匙串）
const SENSITIVE_EXTS = new Set([
  ".pem", ".key", ".p12", ".pfx", ".p8", ".jks", ".keystore", ".ppk",
  ".kdbx", ".ovpn", ".gpg", ".pgp", ".keychain", ".keychain-db", ".mobileprovision",
]);

const SSH_KEY_RE = /^id_(?:rsa|dsa|ecdsa|ed25519|xmss)(?:_sk)?(?:\.[a-z0-9._-]+)?$/i;
const CLOUD_SECRET_FILE_RE = /^(?:client_secret[a-z0-9._-]*|service[-_]account[a-z0-9._-]*)\.json$/i;

// 系统默认打开（open）禁止触发的可执行体 / 安装包 / 启动器后缀
const OPEN_BLOCKED_EXTS = new Set([
  ".app", ".command", ".tool", ".pkg", ".mpkg", ".dmg", ".iso",
  ".workflow", ".action", ".terminal", ".inetloc", ".webloc", ".url", ".desktop",
  ".scpt", ".applescript", ".jar", ".jnlp",
  ".exe", ".msi", ".bat", ".cmd", ".ps1", ".vbs", ".scr", ".com",
]);

const LINE_FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?$/i;

function parseLineRange(fragment: string): { lineStart?: number; lineEnd?: number } {
  const m = LINE_FRAGMENT_RE.exec(fragment.trim());
  if (!m) return {};
  const start = Number.parseInt(m[1]!, 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isFinite(start) || start < 1 || start > 1_000_000) return {};
  const clampedEnd = Number.isFinite(end) && end >= start ? Math.min(end, 1_000_000) : start;
  return { lineStart: start, lineEnd: clampedEnd };
}

/** 解析用户输入（file:///...、file://localhost/... 或绝对路径），拒绝远程主机、相对路径与控制字符。 */
export function parseLocalFileInput(raw: unknown, homeDir = homedir()): { ok: true; parsed: ParsedLocalInput } | { ok: false; msg: string } {
  if (typeof raw !== "string") return { ok: false, msg: "缺少文件路径参数" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, msg: "文件路径为空" };
  if (trimmed.length > 4096) return { ok: false, msg: "文件路径过长" };
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return { ok: false, msg: "文件路径包含非法控制字符" };

  let lineStart: number | undefined;
  let lineEnd: number | undefined;
  let pathPart = trimmed;

  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7); // 去掉 "file://"
    const hashIdx = rest.indexOf("#");
    if (hashIdx >= 0) {
      const range = parseLineRange(rest.slice(hashIdx + 1));
      lineStart = range.lineStart;
      lineEnd = range.lineEnd;
      rest = rest.slice(0, hashIdx);
    }
    const qIdx = rest.indexOf("?");
    if (qIdx >= 0) rest = rest.slice(0, qIdx);

    // 仅放行空主机（file:///abs）、localhost（file://localhost/abs）或本机 Windows 盘符（file://C:/abs），拒绝远程主机 SMB/UNC
    if (rest.startsWith("/")) {
      pathPart = rest.replace(/^\/+/, "/");
    } else if (/^localhost\//i.test(rest)) {
      pathPart = rest.slice("localhost".length).replace(/^\/+/, "/");
    } else if (/^[A-Za-z]:(?:[\\/]|%5[Cc]|%2[Ff])/.test(rest)) {
      pathPart = rest;
    } else {
      return { ok: false, msg: "仅支持本机 file:/// 路径，不支持远程主机文件链接" };
    }
    try {
      pathPart = decodeURIComponent(pathPart);
    } catch {
      return { ok: false, msg: "file:// 链接包含无效的百分号编码" };
    }
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(pathPart)) {
      pathPart = pathPart.slice(1);
    }
  } else {
    const hashMatch = /#(L\d+(?:-L?\d+)?)$/i.exec(pathPart);
    if (hashMatch) {
      const range = parseLineRange(hashMatch[1]!);
      lineStart = range.lineStart;
      lineEnd = range.lineEnd;
      pathPart = pathPart.slice(0, hashMatch.index);
    }
    if (pathPart.startsWith("~/") || pathPart.startsWith("~\\") || pathPart === "~") {
      pathPart = pathPart === "~" ? homeDir : join(homeDir, pathPart.slice(2));
    }
  }

  // eslint-disable-next-line no-control-regex
  if (!pathPart || /[\x00-\x1f\x7f]/.test(pathPart)) {
    return { ok: false, msg: "解码后的路径包含非法字符" };
  }
  if (!isAbsolute(pathPart)) {
    return { ok: false, msg: "仅支持绝对路径" };
  }
  return {
    ok: true,
    parsed: {
      path: normalize(pathPart),
      ...(lineStart !== undefined ? { lineStart, lineEnd } : {}),
    },
  };
}

function tryRealpath(p: string): string | null {
  try {
    return canonicalRealpathSync(resolve(p));
  } catch {
    return null;
  }
}

function isAnyFilesystemRoot(p: string): boolean {
  const root = parse(p).root;
  return (!!root && root.toLowerCase() === p.toLowerCase()) || dirname(p) === p;
}

/** 计算允许访问的规范化目录白名单（跳过不存在的目录，并强制排除 /、任意盘符根、$HOME 与 DATA 根）。 */
export function resolveAllowedLocalRoots(opts: LocalFileResolveOptions = {}): string[] {
  const home = tryRealpath(opts.homeDir ?? homedir()) ?? resolve(opts.homeDir ?? homedir());
  const dataRoot = opts.dataRoot ?? DATA;
  const realData = tryRealpath(dataRoot);

  const unsafeRoots = new Set<string>([home]);
  if (realData) unsafeRoots.add(realData);
  const isUnsafe = (p: string) =>
    isAnyFilesystemRoot(p)
    || unsafeRoots.has(p)
    || (process.platform === "win32" && [...unsafeRoots].some((u) => u.toLowerCase() === p.toLowerCase()));

  const candidates: string[] = [];
  if (opts.allowedRoots) {
    candidates.push(...opts.allowedRoots);
  } else {
    const configured = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
    for (const r of configured) if (typeof r === "string" && r.trim()) candidates.push(r);
    if (typeof cfg.dispatch?.worktreeRoot === "string" && cfg.dispatch.worktreeRoot.trim()) {
      candidates.push(cfg.dispatch.worktreeRoot);
    } else {
      candidates.push(join(home, ".ownward-worktrees"));
    }
    if (CONFIGURED_VAULT_ROOT) candidates.push(CONFIGURED_VAULT_ROOT);
    if (typeof cfg.share?.root === "string" && cfg.share.root.trim()) {
      candidates.push(cfg.share.root);
    } else {
      candidates.push(join(home, ".ownward", "share"));
    }
    candidates.push(
      join(home, ".ownward", "workspaces"),
      join(dataRoot, "uploads"),
      join(home, ".gemini", "antigravity-cli", "brain"),
      join(home, ".gemini", "antigravity", "brain"),
      "/tmp",
      tmpdir(),
    );
  }

  const roots: string[] = [];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const expanded = raw.startsWith("~") ? join(home, raw.slice(1)) : expandHome(raw);
    const actual = tryRealpath(expanded);
    if (!actual || isUnsafe(actual)) continue;
    try {
      if (!statSync(actual).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!roots.includes(actual)) roots.push(actual);
  }
  return roots;
}

/** 判断路径是否命中敏感文件或敏感目录黑名单（返回拒绝原因；null 表示放行）。 */
export function sensitivePathReason(targetPath: string, opts: LocalFileResolveOptions = {}): string | null {
  const norm = resolve(targetPath);
  const segments = norm.split(sep).filter(Boolean);
  const lowerSegs = segments.map((s) => s.toLowerCase());
  const base = (segments.at(-1) || "").toLowerCase();

  // 1. Ownward 自身的凭据与本机配置文件（即使仓库位于工作区白名单内，也严禁读取）
  const dataRoot = resolve(opts.dataRoot ?? DATA);
  const configRoot = resolve(opts.configRoot ?? CONFIG_ROOT);
  const sourceRoot = resolve(opts.sourceRoot ?? SOURCE_ROOT);
  const blockedExact = [
    join(configRoot, "config.json"),
    join(sourceRoot, "config.json"),
    join(sourceRoot, "prompts", "owner.md"),
  ].flatMap((p) => {
    const r = tryRealpath(p);
    return r && r !== p ? [p, r] : [p];
  });
  if (blockedExact.includes(norm)) return "出于安全边界，禁止访问 Ownward 本机配置文件";

  const libraries = [join(dataRoot, "library-files"), join(sourceRoot, "data", "library-files")];
  if (libraries.some(p => isWithin(p, norm) || isWithin(tryRealpath(p) ?? p, norm))) {
    return "请通过资料库访问私人文件";
  }
  const blockedTrees = [
    join(dataRoot, "secrets"),
    join(sourceRoot, "data", "secrets"),
  ].flatMap((p) => {
    const r = tryRealpath(p);
    return r && r !== p ? [p, r] : [p];
  });
  if (blockedTrees.some((tree) => isWithin(tree, norm))) {
    return "出于安全边界，禁止访问 Ownward 密钥目录";
  }

  // 2. 任意层路径命中敏感目录段（如 .ssh / .aws / .gnupg / .git / data/secrets）
  for (let i = 0; i < lowerSegs.length; i++) {
    const seg = lowerSegs[i]!;
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return `出于安全边界，禁止访问敏感目录（${segments[i]}）`;
    }
    if (seg === "secrets" && i > 0 && lowerSegs[i - 1] === "data") {
      return "出于安全边界，禁止访问 data/secrets 敏感目录";
    }
  }

  // 3. 敏感文件名（.env*、凭据文件、历史记录、SSH 私钥、云账号密钥）
  if (SENSITIVE_FILENAMES.has(base)) {
    return `出于安全边界，禁止访问敏感文件（${segments.at(-1)}）`;
  }
  if ((base === ".env" || base.startsWith(".env.")) && !SAFE_ENV_TEMPLATES.has(base)) {
    return "出于安全边界，禁止读取环境变量密钥文件（.env）";
  }
  if (SSH_KEY_RE.test(base) && !base.endsWith(".pub")) {
    return "出于安全边界，禁止读取 SSH 私钥文件";
  }
  if (CLOUD_SECRET_FILE_RE.test(base)) {
    return "出于安全边界，禁止读取凭据密钥文件";
  }

  // 4. 敏感扩展名（.pem/.key/.p12/.pfx/.kdbx 等）
  const ext = extname(base).toLowerCase();
  if (SENSITIVE_EXTS.has(ext)) {
    return `出于安全边界，禁止读取密钥或凭据文件（${ext}）`;
  }

  return null;
}

export function extractExt(name: string): string {
  const lower = name.toLowerCase();
  for (const ce of COMPOUND_EXTS) {
    if (lower.endsWith(ce) && lower.length > ce.length) return ce;
  }
  const ext = extname(lower);
  return ext;
}

function classifyLocalFile(name: string, isDirectory: boolean, bytes: number): {
  ext: string;
  kind: LocalFileKind;
  mime: string;
  canPreview: boolean;
} {
  if (isDirectory) {
    return { ext: "", kind: "directory", mime: "inode/directory", canPreview: false };
  }
  const ext = extractExt(name);
  const badgeExt = ext ? ext.slice(1).toUpperCase() : "";
  const lowerName = name.toLowerCase();

  if (MARKDOWN_EXTS.has(ext)) {
    return { ext: badgeExt, kind: "markdown", mime: "text/markdown; charset=utf-8", canPreview: true };
  }
  if (JSON_EXTS.has(ext)) {
    return { ext: badgeExt, kind: "json", mime: "application/json; charset=utf-8", canPreview: true };
  }
  if (IMAGE_MIME[ext]) {
    return { ext: badgeExt, kind: "image", mime: IMAGE_MIME[ext]!, canPreview: bytes <= LOCAL_FILE_IMAGE_MAX_BYTES };
  }
  if (ext === ".pdf") {
    return { ext: badgeExt, kind: "pdf", mime: "application/pdf", canPreview: false };
  }
  if (ARCHIVE_EXTS.has(ext)) {
    return { ext: badgeExt, kind: "archive", mime: "application/octet-stream", canPreview: false };
  }
  if (TEXT_EXTS.has(ext) || TEXT_BASENAMES.has(lowerName)) {
    return { ext: badgeExt, kind: "text", mime: "text/plain; charset=utf-8", canPreview: true };
  }
  return { ext: badgeExt, kind: "binary", mime: "application/octet-stream", canPreview: false };
}

function openBlockedReason(
  name: string,
  isDirectory: boolean,
  mode: number,
  kind: LocalFileKind,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (isDirectory) return undefined;
  const isWin = platform === "win32";
  const ext = extractExt(name);
  if (OPEN_BLOCKED_EXTS.has(ext)) {
    return isWin
      ? "出于安全限制，不支持直接通过系统打开可执行文件或安装包，请在资源管理器中查看"
      : "出于安全限制，不支持直接通过系统打开可执行文件或安装包，请在访达中查看";
  }
  // 无扩展名且带执行权限位的二进制/脚本不直接交给系统 open
  if (!ext && kind === "binary" && (mode & 0o111) !== 0) {
    return isWin
      ? "出于安全限制，不支持直接通过系统打开可执行二进制文件，请在资源管理器中查看"
      : "出于安全限制，不支持直接通过系统打开可执行二进制文件，请在访达中查看";
  }
  return undefined;
}

export function shortenHomePath(p: string, homeDir = homedir()): string {
  const realHome = tryRealpath(homeDir) ?? resolve(homeDir);
  if (p === realHome) return "~";
  if (p.startsWith(realHome + sep)) return "~/" + p.slice(realHome.length + sep.length).replace(/\\/g, "/");
  if (p === homeDir) return "~";
  if (p.startsWith(homeDir + sep)) return "~/" + p.slice(homeDir.length + sep.length).replace(/\\/g, "/");
  return p;
}

/** 校验并解析本地文件路径：解析 → 词法敏感检查 → realpath → 白名单检查 → 真实路径敏感检查 → 类型检查。 */
export function resolveLocalFile(raw: unknown, opts: LocalFileResolveOptions = {}): LocalFileResolveResult {
  const homeDir = opts.homeDir ?? homedir();
  const parsedRes = parseLocalFileInput(raw, homeDir);
  if (parsedRes.ok === false) {
    return { ok: false, status: 400, code: "INVALID_PATH", msg: parsedRes.msg };
  }
  const { path: lexicalPath, lineStart, lineEnd } = parsedRes.parsed;

  // 先对词法路径做一次敏感检查，避免通过 404/403 差异探测敏感文件是否存在
  const lexicalSensitive = sensitivePathReason(lexicalPath, opts);
  if (lexicalSensitive) {
    return { ok: false, status: 403, code: "SENSITIVE_PATH", msg: lexicalSensitive };
  }

  let realPath: string;
  try {
    realPath = canonicalRealpathSync(lexicalPath);
  } catch (e: unknown) {
    const code = (e as { code?: string })?.code;
    if (code === "EACCES" || code === "EPERM") {
      return { ok: false, status: 403, code: "OUTSIDE_ALLOWED_ROOTS", msg: "文件不可访问（权限不足）" };
    }
    return { ok: false, status: 404, code: "NOT_FOUND", msg: "文件不存在或已被移动" };
  }

  // realpath 解析后再检敏感黑名单（拦截经符号链接指向 .env / ~/.ssh/id_rsa 的逃逸）
  const realSensitive = sensitivePathReason(realPath, opts);
  if (realSensitive) {
    return { ok: false, status: 403, code: "SENSITIVE_PATH", msg: realSensitive };
  }

  const allowedRoots = resolveAllowedLocalRoots(opts);
  if (!allowedRoots.some((root) => isWithin(root, realPath))) {
    return { ok: false, status: 403, code: "OUTSIDE_ALLOWED_ROOTS", msg: "路径不在允许访问的目录范围内（仅限工作区、Agent 产出目录与临时目录）" };
  }

  let st;
  try {
    st = statSync(realPath);
  } catch {
    return { ok: false, status: 404, code: "NOT_FOUND", msg: "文件不存在或已被移动" };
  }

  if (!st.isFile() && !st.isDirectory()) {
    return { ok: false, status: 403, code: "UNSUPPORTED_TYPE", msg: "不支持访问特殊设备或管道文件" };
  }

  const isDirectory = st.isDirectory();
  const name = basename(realPath) || realPath;
  const cls = classifyLocalFile(name, isDirectory, st.size);
  const isLocal = opts.isLocal !== false;
  const openBlock = openBlockedReason(name, isDirectory, st.mode, cls.kind, opts.platform);

  const info: LocalFileInfo = {
    path: realPath,
    displayPath: shortenHomePath(realPath, homeDir),
    name,
    dir: shortenHomePath(dirname(realPath), homeDir),
    ext: cls.ext,
    kind: cls.kind,
    mime: cls.mime,
    bytes: isDirectory ? 0 : st.size,
    mtime: Math.floor(st.mtimeMs),
    isDirectory,
    canPreview: cls.canPreview,
    canDownload: !isDirectory,
    canReveal: isLocal,
    canOpen: isLocal && !openBlock,
    ...(openBlock ? { openBlockedReason: openBlock } : {}),
    ...(lineStart !== undefined ? { lineStart, lineEnd } : {}),
  };

  return { ok: true, info, realPath, mode: st.mode };
}

/** 构造安全的 RFC 5987 Content-Disposition attachment 响应头（保留中文文件名，防头注入）。 */
export function attachmentContentDisposition(filename: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = (filename || "download").replace(/[\x00-\x1f\x7f\\/]/g, "_").trim() || "download";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "download";
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 有界读取文件前 maxBytes 字节，并嗅探前 8KB 是否含 NUL 字节（避免把二进制误当文本吐出）。 */
export function readBoundedPreview(realPath: string, totalBytes: number, maxBytes = LOCAL_FILE_PREVIEW_MAX_BYTES): {
  isBinary: boolean;
  content: string;
  shownBytes: number;
  truncated: boolean;
} {
  const toRead = Math.min(totalBytes, maxBytes);
  if (toRead <= 0) return { isBinary: false, content: "", shownBytes: 0, truncated: false };
  const buf = Buffer.allocUnsafe(toRead);
  const fd = openSync(realPath, "r");
  let bytesRead = 0;
  try {
    while (bytesRead < toRead) {
      const n = readSync(fd, buf, bytesRead, toRead - bytesRead, bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const slice = buf.subarray(0, bytesRead);
  const sniffLen = Math.min(slice.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < sniffLen; i++) {
    if (slice[i] === 0) {
      return { isBinary: true, content: "", shownBytes: 0, truncated: false };
    }
  }
  const content = new TextDecoder("utf-8", { fatal: false }).decode(slice);
  return {
    isBinary: false,
    content,
    shownBytes: bytesRead,
    truncated: totalBytes > bytesRead,
  };
}

async function runSystemCommand(cmd: string[], opts: { allowExitCodes?: readonly number[] } = {}): Promise<{ ok: true } | { ok: false; msg: string }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  } catch (err) {
    return { ok: false, msg: `调用系统命令失败：${err instanceof Error ? err.message : String(err)}` };
  }
  const stderrPromise = proc.stderr && typeof proc.stderr !== "number"
    ? new Response(proc.stderr).text().catch(() => "")
    : Promise.resolve("");
  const exited = await Promise.race([
    proc.exited.then((code) => ({ timedOut: false as const, code })),
    Bun.sleep(OPEN_TIMEOUT_MS).then(() => ({ timedOut: true as const, code: -1 })),
  ]);
  if (exited.timedOut) {
    try { proc.kill(); } catch { /* 忽略 */ }
    return { ok: false, msg: "系统打开操作超时" };
  }
  const allowed = opts.allowExitCodes ?? [0];
  if (!allowed.includes(exited.code)) {
    const errText = (await stderrPromise).trim().slice(0, 200);
    return { ok: false, msg: errText || `系统打开命令失败（退出码 ${exited.code}）` };
  }
  return { ok: true };
}

export function revealInSystemFileManager(realPath: string, isDirectory: boolean): Promise<{ ok: true } | { ok: false; msg: string }> {
  if (process.platform === "darwin") {
    return runSystemCommand(["open", "-R", realPath]);
  }
  if (process.platform === "win32") {
    // Windows explorer.exe /select,... 成功唤起资源管理器窗口时也常返回退出码 1
    return runSystemCommand(
      isDirectory ? ["explorer.exe", realPath] : ["explorer.exe", `/select,${realPath}`],
      { allowExitCodes: [0, 1] },
    );
  }
  return runSystemCommand(["xdg-open", isDirectory ? realPath : dirname(realPath)]);
}

export function openInSystemDefaultApp(realPath: string): Promise<{ ok: true } | { ok: false; msg: string }> {
  if (process.platform === "darwin") {
    return runSystemCommand(["open", realPath]);
  }
  if (process.platform === "win32") {
    return runSystemCommand(["cmd", "/c", "start", "", realPath]);
  }
  return runSystemCommand(["xdg-open", realPath]);
}

export interface LocalFilesRouteContext {
  isLocal: boolean;
  tokenAuthed: boolean;
  expectedHost?: string;
  ownsBrowserSession: (req: Request) => boolean;
  hasBrowserSessionCookie: (req: Request) => boolean;
  issuedHumanDenial: (req: Request, tokenAuthed: boolean) => string | null;
  resolveOpts?: LocalFileResolveOptions;
  /** 可选注入命令执行器（供测试替身验证，不拉起真实 Finder/应用） */
  reveal?: (realPath: string, isDirectory: boolean) => Promise<{ ok: true } | { ok: false; msg: string }>;
  open?: (realPath: string) => Promise<{ ok: true } | { ok: false; msg: string }>;
}

const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

function checkReadAuth(req: Request, ctx: LocalFilesRouteContext): Response | null {
  const origin = req.headers.get("origin");
  const fetchSite = req.headers.get("sec-fetch-site");
  if (origin === "null") {
    return jsonRes({ ok: false, code: "FORBIDDEN_ORIGIN", msg: "禁止沙箱来源访问本地文件" }, 403);
  }
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return jsonRes({ ok: false, code: "FORBIDDEN_ORIGIN", msg: "禁止跨站访问本地文件" }, 403);
  }
  if (origin) {
    try {
      const fromHost = new URL(origin).host;
      const toHost = ctx.expectedHost || req.headers.get("host") || new URL(req.url).host;
      if (fromHost !== toHost) {
        return jsonRes({ ok: false, code: "FORBIDDEN_ORIGIN", msg: "来源与工作台地址不一致" }, 403);
      }
    } catch {
      return jsonRes({ ok: false, code: "FORBIDDEN_ORIGIN", msg: "非法 Origin 请求头" }, 403);
    }
  }
  if (ctx.tokenAuthed || ctx.ownsBrowserSession(req)) return null;
  const expired = ctx.hasBrowserSessionCookie(req);
  return jsonRes({
    ok: false,
    code: expired ? "SESSION_EXPIRED" : "SESSION_REQUIRED",
    msg: expired ? "页面会话已失效，请刷新工作台后重试" : "仅限已登录的工作台本人会话访问本地文件",
  }, 401);
}

/** 处理 /api/local-files/* 路由（不匹配返回 null）。 */
export async function routeLocalFiles(req: Request, url: URL, ctx: LocalFilesRouteContext): Promise<Response | null> {
  const p = url.pathname;
  if (!p.startsWith("/api/local-files/")) return null;

  const resolveOpts: LocalFileResolveOptions = {
    ...(ctx.resolveOpts ?? {}),
    isLocal: ctx.isLocal,
  };
  const isWin = (resolveOpts.platform ?? process.platform) === "win32";

  if ((req.method === "GET" || req.method === "HEAD") && p === "/api/local-files/info") {
    const denied = checkReadAuth(req, ctx);
    if (denied) return denied;
    const res = resolveLocalFile(url.searchParams.get("path"), resolveOpts);
    if (res.ok === false) return jsonRes({ ok: false, code: res.code, msg: res.msg }, res.status);
    return req.method === "HEAD" ? new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } }) : jsonRes({ ok: true, info: res.info });
  }

  if (req.method === "GET" && p === "/api/local-files/preview") {
    const denied = checkReadAuth(req, ctx);
    if (denied) return denied;
    const res = resolveLocalFile(url.searchParams.get("path"), resolveOpts);
    if (res.ok === false) return jsonRes({ ok: false, code: res.code, msg: res.msg }, res.status);
    const { info, realPath } = res;
    if (info.isDirectory) {
      return jsonRes({ ok: true, mode: "directory", info });
    }
    if (info.kind === "image") {
      if (!info.canPreview) {
        return jsonRes({ ok: true, mode: "binary", info });
      }
      return jsonRes({
        ok: true,
        mode: "image",
        info,
        imageUrl: `/api/local-files/raw?path=${encodeURIComponent(info.path)}`,
      });
    }
    if (info.kind === "markdown" || info.kind === "json" || info.kind === "text") {
      try {
        const read = readBoundedPreview(realPath, info.bytes, LOCAL_FILE_PREVIEW_MAX_BYTES);
        if (read.isBinary) {
          return jsonRes({ ok: true, mode: "binary", info: { ...info, kind: "binary", canPreview: false } });
        }
        return jsonRes({
          ok: true,
          mode: info.kind,
          info,
          content: read.content,
          truncated: read.truncated,
          totalBytes: info.bytes,
          shownBytes: read.shownBytes,
        });
      } catch {
        return jsonRes({ ok: false, code: "NOT_FOUND", msg: "读取文件失败，文件可能已被移除或无读权限" }, 404);
      }
    }
    return jsonRes({ ok: true, mode: "binary", info });
  }

  if ((req.method === "GET" || req.method === "HEAD") && p === "/api/local-files/raw") {
    const denied = checkReadAuth(req, ctx);
    if (denied) return denied;
    const res = resolveLocalFile(url.searchParams.get("path"), resolveOpts);
    if (res.ok === false) return jsonRes({ ok: false, code: res.code, msg: res.msg }, res.status);
    const { info, realPath } = res;
    if (info.isDirectory || info.kind !== "image" || !IMAGE_MIME[extractExt(info.name)]) {
      return jsonRes({ ok: false, code: "UNSUPPORTED_TYPE", msg: "该接口仅支持安全位图预览" }, 415);
    }
    if (info.bytes > LOCAL_FILE_IMAGE_MAX_BYTES) {
      return jsonRes({ ok: false, code: "TOO_LARGE", msg: "图片体积超过页内预览上限，请改用下载" }, 413);
    }
    const headers = {
      "Content-Type": info.mime,
      "Content-Length": String(info.bytes),
      "Content-Disposition": "inline",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "no-store",
    };
    return new Response(req.method === "HEAD" ? null : Bun.file(realPath), { status: 200, headers });
  }

  if ((req.method === "GET" || req.method === "HEAD") && p === "/api/local-files/download") {
    const denied = checkReadAuth(req, ctx);
    if (denied) return denied;
    const res = resolveLocalFile(url.searchParams.get("path"), resolveOpts);
    if (res.ok === false) return jsonRes({ ok: false, code: res.code, msg: res.msg }, res.status);
    const { info, realPath } = res;
    if (info.isDirectory) {
      return jsonRes({
        ok: false,
        code: "UNSUPPORTED_TYPE",
        msg: isWin ? "不支持直接下载目录，请在资源管理器中查看" : "不支持直接下载目录，请在访达中查看",
      }, 400);
    }
    const headers = {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(info.bytes),
      "Content-Disposition": attachmentContentDisposition(info.name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    };
    return new Response(req.method === "HEAD" ? null : Bun.file(realPath), { status: 200, headers });
  }

  if (req.method === "POST" && (p === "/api/local-files/reveal" || p === "/api/local-files/open")) {
    const why = ctx.issuedHumanDenial(req, ctx.tokenAuthed);
    if (why) return jsonRes({ ok: false, code: "SESSION_EXPIRED", errorCode: "HUMAN_ONLY", msg: why }, 403);
    if (!ctx.isLocal) {
      return jsonRes({
        ok: false,
        code: "LOCAL_ONLY",
        msg: isWin
          ? "仅支持在宿主机本机调用系统打开或资源管理器定位，远程会话请使用预览或下载"
          : "仅支持在宿主机本机调用系统打开或访达定位，远程会话请使用预览或下载",
      }, 403);
    }
    let body: { path?: unknown };
    try {
      body = await req.json() as { path?: unknown };
    } catch {
      return jsonRes({ ok: false, code: "INVALID_PATH", msg: "请求体不是合法 JSON" }, 400);
    }
    const res = resolveLocalFile(body?.path, resolveOpts);
    if (res.ok === false) return jsonRes({ ok: false, code: res.code, msg: res.msg }, res.status);

    if (p === "/api/local-files/reveal") {
      const run = await (ctx.reveal ?? revealInSystemFileManager)(res.realPath, res.info.isDirectory);
      if (run.ok === false) return jsonRes({ ok: false, code: "OPEN_FAILED", msg: run.msg }, 500);
      return jsonRes({ ok: true, msg: isWin ? "已在资源管理器中显示" : "已在访达中显示", info: res.info });
    }

    if (!res.info.canOpen) {
      return jsonRes({ ok: false, code: "OPEN_BLOCKED", msg: res.info.openBlockedReason || "出于安全限制，不支持直接通过系统打开该文件" }, 403);
    }
    const run = await (ctx.open ?? openInSystemDefaultApp)(res.realPath);
    if (run.ok === false) return jsonRes({ ok: false, code: "OPEN_FAILED", msg: run.msg }, 500);
    return jsonRes({ ok: true, msg: "已用默认应用打开", info: res.info });
  }

  return jsonRes({ ok: false, code: "INVALID_PATH", msg: "不支持的本地文件操作" }, 405);
}

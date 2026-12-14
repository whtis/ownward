import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join, win32 } from "path";

export interface SpawnResolveOptions {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** 测试钩子：覆盖文件存在判断，便于在非 Windows 宿主校验真实 C:\ 路径解析 */
  fileExists?: (filePath: string) => boolean;
  /** 测试钩子：覆盖文本读取 */
  readText?: (filePath: string) => string;
}

function defaultFileExists(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultReadText(filePath: string): string {
  return readFileSync(filePath, "utf8");
}

function isWindowsStylePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function joinTarget(base: string, ...parts: string[]): string {
  return isWindowsStylePath(base) ? win32.join(base, ...parts) : join(base, ...parts);
}

function dirOfTarget(filePath: string): string {
  return isWindowsStylePath(filePath) ? win32.dirname(filePath) : dirname(filePath);
}

export function readEnvPath(env: Record<string, string | undefined> = process.env): string {
  if (typeof env.PATH === "string") return env.PATH;
  if (typeof env.Path === "string") return env.Path;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === "path" && typeof v === "string") return v;
  }
  return "";
}

export function parseWinPathExts(env: Record<string, string | undefined> = process.env): string[] {
  let raw = "";
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === "pathext" && typeof v === "string" && v.trim()) {
      raw = v;
      break;
    }
  }
  const defaults = [".exe", ".cmd", ".bat", ".com"];
  if (!raw) return defaults;
  const parsed = raw
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith(".") && ext.length > 1);
  // 优先保证 .exe 在 .cmd/.bat 之前，避免同名原生二进制被批处理抢占
  const ordered = [".exe", ...parsed, ...defaults];
  return [...new Set(ordered)];
}

export function hasWinExecutableExt(filePath: string, exts: readonly string[]): boolean {
  const lower = filePath.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

export function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function findWinExecutableInDirs(
  name: string,
  dirs: readonly string[],
  exts: readonly string[],
  fileExists: (p: string) => boolean,
): string | null {
  const hasExt = hasWinExecutableExt(name, exts);
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "");
    if (!dir) continue;
    const base = joinTarget(dir, name);
    if (hasExt) {
      if (fileExists(base)) return base;
    } else {
      for (const ext of exts) {
        const candidate = `${base}${ext}`;
        if (fileExists(candidate)) return candidate;
      }
    }
  }
  return null;
}

function resolveWinBinaryForSpawn(
  rawBin: string,
  env: Record<string, string | undefined>,
  fileExists: (p: string) => boolean,
): string | null {
  const trimmed = rawBin.trim();
  if (!trimmed) return null;
  const exts = parseWinPathExts(env);
  const hasSep = isWindowsStylePath(trimmed) || trimmed.includes("/") || trimmed.includes("\\");
  if (hasSep) {
    if (hasWinExecutableExt(trimmed, exts)) {
      return fileExists(trimmed) ? trimmed : null;
    }
    for (const ext of exts) {
      const candidate = `${trimmed}${ext}`;
      if (fileExists(candidate)) return candidate;
    }
    return null;
  }
  const dirs = readEnvPath(env).split(";").filter(Boolean);
  return findWinExecutableInDirs(trimmed, dirs, exts, fileExists);
}

function resolveNodeForShim(
  shimDir: string,
  env: Record<string, string | undefined>,
  fileExists: (p: string) => boolean,
): string | null {
  const siblingNode = joinTarget(shimDir, "node.exe");
  if (fileExists(siblingNode)) return siblingNode;
  const dirs = readEnvPath(env).split(";").filter(Boolean);
  const fromPath = findWinExecutableInDirs("node", dirs, [".exe"], fileExists);
  if (fromPath) return fromPath;
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const standardNode = joinTarget(programFiles, "nodejs", "node.exe");
  if (fileExists(standardNode)) return standardNode;
  return null;
}

/**
 * 解析 npm / pnpm / VS Code / Antigravity 在 Windows 下生成的 `.cmd` 包装脚本，
 * 优先还原成原生 `[node.exe, cli.js, ...fixedArgs]` 或 `[target.exe, ...fixedArgs]` 直接送入 CreateProcess，
 * 避免套一层 cmd.exe / powershell.exe 导致 stdin 管道断流、特殊字符被批处理二次解释或进程树断裂。
 */
export function parseCmdShim(cmdFilePath: string, opts: SpawnResolveOptions = {}): string[] | null {
  const fileExists = opts.fileExists ?? defaultFileExists;
  const readText = opts.readText ?? defaultReadText;
  let content: string;
  try {
    content = readText(cmdFilePath);
  } catch {
    return null;
  }
  const shimDir = dirOfTarget(cmdFilePath);
  const normRel = (rel: string): string => {
    const clean = rel.replace(/^[\\/]+/, "");
    return isWindowsStylePath(shimDir)
      ? win32.normalize(win32.join(shimDir, clean.replace(/\//g, "\\")))
      : join(shimDir, clean.replace(/\\/g, "/"));
  };

  // 1. npm / pnpm / corepack JS 入口："%dp0%\node_modules\...\cli.js" %* 或 "%~dp0\...\cli.mjs" %*
  const jsMatch = content.match(/"%(?:~?dp0)%[\\/]([^"\r\n]+?\.(?:m?js|cjs))"\s*(?:([^\r\n]*?)\s+)?%\*/i)
    ?? content.match(/%(?:~?dp0)%?[\\/]([^\s"\r\n]+?\.(?:m?js|cjs))\s*(?:([^\r\n]*?)\s+)?%\*/i);
  if (jsMatch?.[1]) {
    const scriptPath = normRel(jsMatch[1]);
    if (fileExists(scriptPath)) {
      const nodeExe = resolveNodeForShim(shimDir, opts.env ?? process.env, fileExists);
      if (nodeExe) {
        const extraFlags = (jsMatch[2] ?? "").trim().split(/\s+/).filter((t) => t && !/[%"]/.test(t));
        return [nodeExe, scriptPath, ...extraFlags];
      }
    }
  }

  // 2. 原生 .exe 包装（如 Antigravity / VS Code CLI: "%~dp0\...\Antigravity.exe" --cli %*）
  const exeMatch = content.match(/"%(?:~?dp0)%[\\/]([^"\r\n]+?\.exe)"\s*(?:([^\r\n]*?)\s+)?%\*/i)
    ?? content.match(/%(?:~?dp0)%?[\\/]([^\s"\r\n]+?\.exe)\s*(?:([^\r\n]*?)\s+)?%\*/i);
  if (exeMatch?.[1]) {
    const exePath = normRel(exeMatch[1]);
    if (fileExists(exePath)) {
      const extraFlags = (exeMatch[2] ?? "").trim().split(/\s+/).filter((t) => t && !/[%"]/.test(t));
      return [exePath, ...extraFlags];
    }
  }

  return null;
}

/**
 * 将跨平台 CLI 命令数组转换为可直接传给 `Bun.spawn` 的 argv：
 * - POSIX 原样返回，不改变任何现有行为与错误语义；
 * - Windows 自动解析 PATHEXT（跳过无扩展名的 Git Bash 脚本文本），将 npm `.cmd` 还原为 `[node.exe, script.js, ...args]`，
 *   无法还原的自定义 `.cmd`/`.bat` 走 PowerShell 单引号字面量包装以防含空格路径与特殊字符注入。
 */
export function resolveSpawnCommand(command: readonly string[], opts: SpawnResolveOptions = {}): string[] {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32" || !command.length || !command[0]) return [...command];

  const env = opts.env ?? process.env;
  const fileExists = opts.fileExists ?? defaultFileExists;
  const resolvedBin = resolveWinBinaryForSpawn(command[0], env, fileExists);
  if (!resolvedBin) return [...command];

  const rest = command.slice(1);
  if (/\.(cmd|bat)$/i.test(resolvedBin)) {
    const unwrapped = parseCmdShim(resolvedBin, { ...opts, env, fileExists });
    if (unwrapped) return [...unwrapped, ...rest];
    const invoked = [resolvedBin, ...rest].map(quotePowerShellLiteral).join(" ");
    return ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `& ${invoked}`];
  }
  return [resolvedBin, ...rest];
}

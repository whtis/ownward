import { accessSync, constants, existsSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, win32 } from "path";
import { hasWinExecutableExt, parseWinPathExts, readEnvPath } from "../spawn-command.ts";
import { cfg, expandHome } from "../util.ts";

export type ProbedCliId = "agy" | "claude" | "codex" | "codebuddy" | "pi";

export interface DetectedCli {
  id: ProbedCliId;
  installed: boolean;
  bin: string | null;
}

export interface CliProbeSnapshot {
  agy: DetectedCli;
  claude: DetectedCli;
  codex: DetectedCli;
  codebuddy: DetectedCli;
  pi: DetectedCli;
  installedProviders: ProbedCliId[];
  recommendedProvider: ProbedCliId | "";
  probedAt: string;
}

function isWinStyle(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

function joinPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  return platform === "win32" && isWinStyle(base) ? win32.join(base, ...parts) : join(base, ...parts);
}

export function extraSearchDirs(
  home = homedir(),
  pathEnv?: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const effectivePath = pathEnv ?? readEnvPath(env);
  const delim = platform === "win32" ? ";" : ":";
  const dirs: string[] = [];
  const pushUnique = (...items: string[]) => {
    for (const item of items) {
      if (item && !dirs.includes(item)) dirs.push(item);
    }
  };

  if (platform === "win32") {
    const appData = env.APPDATA || joinPath(platform, home, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || joinPath(platform, home, "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    pushUnique(
      joinPath(platform, appData, "npm"),
      joinPath(platform, localAppData, "Programs", "Ownward", "bin"),
      joinPath(platform, localAppData, "Programs", "Antigravity", "resources", "app", "bin"),
      joinPath(platform, localAppData, "Volta", "bin"),
      joinPath(platform, localAppData, "pnpm"),
      joinPath(platform, localAppData, "fnm", "aliases", "default"),
      joinPath(platform, appData, "fnm", "aliases", "default"),
      joinPath(platform, home, ".bun", "bin"),
      joinPath(platform, home, ".local", "bin"),
      joinPath(platform, home, ".antigravity", "antigravity", "bin"),
      joinPath(platform, home, ".volta", "bin"),
      joinPath(platform, home, ".cargo", "bin"),
    );
    for (const entry of effectivePath.split(delim).filter(Boolean)) {
      if (/(?:nvm|fnm|volta|npm|pnpm|bun|antigravity)/i.test(entry)) pushUnique(entry);
    }
    try {
      const nvmWin = env.NVM_SYMLINK || joinPath(platform, appData, "nvm");
      if (existsSync(nvmWin)) pushUnique(nvmWin);
    } catch {}
    pushUnique(
      joinPath(platform, programFiles, "nodejs"),
      joinPath(platform, programFiles, "Git", "cmd"),
    );
    return dirs;
  }

  pushUnique(
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".antigravity", "antigravity", "bin"),
    "/Applications/Antigravity.app/Contents/Resources/app/bin",
    join(home, ".npm-global", "bin"),
    join(home, ".volta", "bin"),
  );
  for (const entry of effectivePath.split(delim).filter(Boolean)) {
    if (/(?:nvm|fnm|volta)/i.test(entry)) pushUnique(entry);
  }
  try {
    const nvmNodes = join(home, ".nvm", "versions", "node");
    if (existsSync(nvmNodes)) {
      const versions = readdirSync(nvmNodes).sort();
      const latest = versions.at(-1);
      if (latest) pushUnique(join(nvmNodes, latest, "bin"));
    }
  } catch {}
  pushUnique(
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
    join(home, ".fnm", "aliases", "default", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  );
  return dirs;
}

function isExecutable(file: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeCandidateInFileOrPath(
  baseFile: string,
  platform: NodeJS.Platform,
  winExts: readonly string[],
): string | null {
  if (platform !== "win32") {
    return isExecutable(baseFile, platform) ? baseFile : null;
  }
  // Windows 下 npm 全局目录同时存在无扩展名的 POSIX shell 脚本（如 `claude`）与 `.cmd` 包装器；
  // 无扩展名文件无法被 Win32 CreateProcess 直接执行，必须按 PATHEXT 匹配可执行扩展名。
  if (hasWinExecutableExt(baseFile, winExts)) {
    return isExecutable(baseFile, platform) ? baseFile : null;
  }
  for (const ext of winExts) {
    const withExt = `${baseFile}${ext}`;
    if (isExecutable(withExt, platform)) return withExt;
  }
  return null;
}

export interface CliResolveOptions {
  pathEnv?: string;
  extraDirs?: string[];
  platform?: NodeJS.Platform;
  home?: string;
  env?: Record<string, string | undefined>;
}

export function resolveCliBinary(candidate: string, opts: CliResolveOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const trimmed = candidate.trim();
  const raw = trimmed.startsWith("~") ? joinPath(platform, home, trimmed.slice(1).replace(/^[\\/]+/, "")) : expandHome(trimmed);
  if (!raw) return null;
  const winExts = platform === "win32" ? parseWinPathExts(env) : [];
  const hasExplicitPath = isAbsolute(raw) || isWinStyle(raw) || raw.includes("/") || (platform === "win32" && raw.includes("\\"));
  if (hasExplicitPath) {
    return probeCandidateInFileOrPath(raw, platform, winExts);
  }
  const delim = platform === "win32" ? ";" : ":";
  if (opts.pathEnv === undefined && opts.platform === undefined && opts.env === undefined) {
    const hit = Bun.which(raw);
    if (hit && (platform !== "win32" || hasWinExecutableExt(hit, winExts))) return hit;
  }
  const effectivePath = opts.pathEnv ?? readEnvPath(env);
  if (opts.pathEnv !== undefined || platform === "win32" || opts.env !== undefined) {
    for (const dir of effectivePath.split(delim).filter(Boolean)) {
      const cleanDir = dir.trim().replace(/^"+|"+$/g, "");
      if (!cleanDir) continue;
      const hit = probeCandidateInFileOrPath(joinPath(platform, cleanDir, raw), platform, winExts);
      if (hit) return hit;
    }
  }
  for (const dir of opts.extraDirs ?? extraSearchDirs(home, effectivePath, platform, env)) {
    const hit = probeCandidateInFileOrPath(joinPath(platform, dir, raw), platform, winExts);
    if (hit) return hit;
  }
  return null;
}

let cachedProbe: { at: number; data: CliProbeSnapshot } | null = null;
const PROBE_TTL_MS = 15_000;

function configuredBinary(c: Record<string, any>, providerKey: string, fallbackKey: string, defaultBin: string): string {
  const arr = c?.providers?.[providerKey]?.command;
  const fromProvider = Array.isArray(arr) && typeof arr[0] === "string" && arr[0].trim() ? arr[0].trim() : "";
  const fromLlm = typeof c?.llm?.[fallbackKey] === "string" && c.llm[fallbackKey].trim() ? c.llm[fallbackKey].trim() : "";
  if (fromProvider && fromProvider !== defaultBin) return fromProvider;
  if (fromLlm && fromLlm !== defaultBin) return fromLlm;
  return fromProvider || fromLlm || defaultBin;
}

// 后台 -p 和安装探测共用路径选择。内置 agy 命令不应盖过单独设置的后台程序。
export function agyBackgroundBinary(config: Record<string, any>): string {
  return configuredBinary(config, "agy", "agyBin", "agy");
}

export function probeInstalledClis(
  opts: CliResolveOptions & { force?: boolean; config?: Record<string, any> } = {},
): CliProbeSnapshot {
  const useCache = !opts.force && !opts.config && opts.pathEnv === undefined && !opts.extraDirs && !opts.platform && !opts.home && !opts.env;
  if (useCache && cachedProbe && Date.now() - cachedProbe.at < PROBE_TTL_MS) return cachedProbe.data;
  const c = opts.config ?? cfg;
  const agyBin = resolveCliBinary(agyBackgroundBinary(c), opts);
  const claudeBin = resolveCliBinary(configuredBinary(c, "claude-code", "claudeBin", "claude"), opts);
  const codexBin = resolveCliBinary(configuredBinary(c, "codex", "codexBin", "codex"), opts);
  const codebuddyBin = resolveCliBinary(configuredBinary(c, "codebuddy", "codebuddyBin", "codebuddy"), opts);
  const piBin = resolveCliBinary(configuredBinary(c, "pi", "piBin", "pi"), opts);
  const agy: DetectedCli = { id: "agy", installed: !!agyBin, bin: agyBin };
  const claude: DetectedCli = { id: "claude", installed: !!claudeBin, bin: claudeBin };
  const codex: DetectedCli = { id: "codex", installed: !!codexBin, bin: codexBin };
  const codebuddy: DetectedCli = { id: "codebuddy", installed: !!codebuddyBin, bin: codebuddyBin };
  const pi: DetectedCli = { id: "pi", installed: !!piBin, bin: piBin };
  // claude 已安装时保持既有默认兼容；未安装 claude 的机器自动推荐 agy -> codex -> codebuddy -> pi。
  // codebuddy / pi 均为显式 opt-in（与 runner/entry.ts、provider-catalog.ts 保持同一口径：必须 enabled === true 才进自动推荐）
  const candidates = [
    claude,
    agy,
    codex,
    ...(c?.providers?.codebuddy?.enabled === true ? [codebuddy] : []),
    ...(c?.providers?.pi?.enabled === true ? [pi] : []),
  ];
  const installedProviders = candidates.filter((x) => x.installed).map((x) => x.id);
  const recommendedProvider = installedProviders[0] ?? "";
  const data: CliProbeSnapshot = {
    agy,
    claude,
    codex,
    codebuddy,
    pi,
    installedProviders,
    recommendedProvider,
    probedAt: new Date().toISOString(),
  };
  if (useCache) cachedProbe = { at: Date.now(), data };
  return data;
}

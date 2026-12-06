import { accessSync, constants, existsSync, readdirSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join } from "path";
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

export function extraSearchDirs(home = homedir(), pathEnv = process.env.PATH ?? ""): string[] {
  const dirs: string[] = [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".antigravity", "antigravity", "bin"),
    "/Applications/Antigravity.app/Contents/Resources/app/bin",
    join(home, ".npm-global", "bin"),
    join(home, ".volta", "bin"),
  ];
  for (const entry of pathEnv.split(":").filter(Boolean)) {
    if (/(?:nvm|fnm|volta)/i.test(entry) && !dirs.includes(entry)) dirs.push(entry);
  }
  try {
    const nvmNodes = join(home, ".nvm", "versions", "node");
    if (existsSync(nvmNodes)) {
      const versions = readdirSync(nvmNodes).sort();
      const latest = versions.at(-1);
      if (latest) dirs.push(join(nvmNodes, latest, "bin"));
    }
  } catch {}
  for (const fnmAlias of [
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"),
    join(home, ".fnm", "aliases", "default", "bin"),
  ]) {
    if (!dirs.includes(fnmAlias)) dirs.push(fnmAlias);
  }
  dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin");
  return dirs;
}

function isExecutable(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCliBinary(candidate: string, opts: { pathEnv?: string; extraDirs?: string[] } = {}): string | null {
  const raw = expandHome(candidate.trim());
  if (!raw) return null;
  if (isAbsolute(raw) || raw.includes("/")) return isExecutable(raw) ? raw : null;
  if (opts.pathEnv === undefined) {
    const hit = Bun.which(raw);
    if (hit) return hit;
  } else {
    for (const dir of opts.pathEnv.split(":").filter(Boolean)) {
      const full = join(dir, raw);
      if (isExecutable(full)) return full;
    }
  }
  for (const dir of opts.extraDirs ?? extraSearchDirs(homedir(), opts.pathEnv ?? process.env.PATH ?? "")) {
    const full = join(dir, raw);
    if (isExecutable(full)) return full;
  }
  return null;
}

let cachedProbe: { at: number; data: CliProbeSnapshot } | null = null;
const PROBE_TTL_MS = 15_000;

export function probeInstalledClis(opts: { force?: boolean; config?: Record<string, any>; pathEnv?: string; extraDirs?: string[] } = {}): CliProbeSnapshot {
  const useCache = !opts.force && !opts.config && opts.pathEnv === undefined && !opts.extraDirs;
  if (useCache && cachedProbe && Date.now() - cachedProbe.at < PROBE_TTL_MS) return cachedProbe.data;
  const c = opts.config ?? cfg;
  const cmdOf = (providerKey: string, fallbackKey: string | null, defaultBin: string): string => {
    const arr = c?.providers?.[providerKey]?.command;
    const fromProvider = Array.isArray(arr) && typeof arr[0] === "string" && arr[0].trim() ? arr[0].trim() : "";
    const fromLlm = fallbackKey && typeof c?.llm?.[fallbackKey] === "string" && c.llm[fallbackKey].trim() ? c.llm[fallbackKey].trim() : "";
    if (fromProvider && fromProvider !== defaultBin) return fromProvider;
    if (fromLlm && fromLlm !== defaultBin) return fromLlm;
    return fromProvider || fromLlm || defaultBin;
  };
  const agyBin = resolveCliBinary(cmdOf("agy", "agyBin", "agy"), opts);
  const claudeBin = resolveCliBinary(cmdOf("claude-code", "claudeBin", "claude"), opts);
  const codexBin = resolveCliBinary(cmdOf("codex", "codexBin", "codex"), opts);
  const codebuddyBin = resolveCliBinary(cmdOf("codebuddy", "codebuddyBin", "codebuddy"), opts);
  const piBin = resolveCliBinary(cmdOf("pi", "piBin", "pi"), opts);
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

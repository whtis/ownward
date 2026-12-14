import { statSync } from "fs";
import { homedir } from "os";
import { dirname, join, parse, resolve } from "path";
import { canonicalRealpathSync } from "./path-within.ts";

export type TaskRootSource = { projectDir?: unknown; cwd?: unknown };

export const STANDARD_HOME_WORKSPACE_DIRS = ["workspace", "projects", "code", "Developer", "repos"] as const;

function isFilesystemRoot(p: string): boolean {
  const root = parse(p).root;
  return (!!root && root.toLowerCase() === p.toLowerCase()) || dirname(p) === p;
}

export function computeSafeAllowedRoots(
  repoRoot: string,
  tasks: readonly TaskRootSource[] = [],
  homeDir: string = homedir(),
): string[] {
  const repo = canonicalRealpathSync(resolve(repoRoot)), parent = dirname(repo);
  const home = canonicalRealpathSync(resolve(homeDir));
  const isHome = (p: string) => (process.platform === "win32" ? p.toLowerCase() === home.toLowerCase() : p === home);
  const isUnsafe = (p: string) => isFilesystemRoot(p) || isHome(p);
  const roots: string[] = [];
  const add = (candidate: unknown) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    try {
      const actual = canonicalRealpathSync(resolve(candidate));
      if (!isUnsafe(actual) && statSync(actual).isDirectory() && !roots.includes(actual)) roots.push(actual);
    } catch {}
  };
  if (!isUnsafe(parent)) {
    add(parent);
  } else {
    add(repo);
    if (isHome(parent)) {
      for (const sub of STANDARD_HOME_WORKSPACE_DIRS) {
        add(join(home, sub));
      }
    }
  }
  for (const task of tasks) {
    add(task.projectDir);
    add(task.cwd);
  }
  return roots;
}

export function defaultAllowedRoots(
  repoRoot: string,
  homeDirOrOpts: string | { homeDir?: string; tasks?: readonly TaskRootSource[] } = homedir(),
  tasks: readonly TaskRootSource[] = [],
): string[] {
  if (typeof homeDirOrOpts === "string") {
    return computeSafeAllowedRoots(repoRoot, tasks, homeDirOrOpts);
  }
  return computeSafeAllowedRoots(repoRoot, homeDirOrOpts?.tasks ?? tasks, homeDirOrOpts?.homeDir ?? homedir());
}

export function effectiveAllowedRoots(rawConfig: any, _repoRoot: string, _tasks: readonly TaskRootSource[]): string[] {
  if (rawConfig?.architecture && Object.prototype.hasOwnProperty.call(rawConfig.architecture, "allowedRoots")) {
    return Array.isArray(rawConfig.architecture.allowedRoots) ? rawConfig.architecture.allowedRoots : [];
  }
  return [];
}

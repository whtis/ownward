import { realpathSync, statSync } from "fs";
import { homedir } from "os";
import { dirname, join, parse, resolve } from "path";

export type TaskRootSource = { projectDir?: unknown; cwd?: unknown };

export const STANDARD_HOME_WORKSPACE_DIRS = ["workspace", "projects", "code", "Developer", "repos"] as const;

export function computeSafeAllowedRoots(
  repoRoot: string,
  tasks: readonly TaskRootSource[] = [],
  homeDir: string = homedir(),
): string[] {
  const repo = realpathSync(resolve(repoRoot)), parent = dirname(repo);
  const home = realpathSync(resolve(homeDir));
  const unsafe = new Set([home, parse(repo).root]);
  const roots: string[] = [];
  const add = (candidate: unknown) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    try {
      const actual = realpathSync(resolve(candidate));
      if (!unsafe.has(actual) && statSync(actual).isDirectory() && !roots.includes(actual)) roots.push(actual);
    } catch {}
  };
  if (!unsafe.has(parent)) {
    add(parent);
  } else {
    add(repo);
    if (parent === home) {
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

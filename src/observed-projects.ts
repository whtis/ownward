import { existsSync, statSync } from "fs";
import { dirname, isAbsolute, join, resolve } from "path";
import { canonicalRealpathSync, isWithin } from "./path-within.ts";
import { projectIdentity } from "./project-identity.ts";
import type { Role } from "./roles.ts";

function canonical(dir: string) {
  if (!dir || !isAbsolute(dir)) return "";
  try { return canonicalRealpathSync(dir); } catch { return resolve(dir); } // Historical checkout may no longer exist.
}

/** The most specific project directory wins. Equal claims are ambiguous and stay unassigned. */
export function observedProjectMatcher(roles: Role[]) {
  const roots = roles.filter((r) => r.status === "active" && r.type === "project" && !r.conflict)
    .flatMap((role) => role.dirs.map((dir) => ({ role, dir: canonical(dir) })))
    .filter(({ dir }) => dir).sort((a, b) => b.dir.length - a.dir.length);
  const cache = new Map<string, Role | null>();
  function match(path: string): Role | null {
    const matches = roots.filter((root) => isWithin(root.dir, path));
    const first = matches[0];
    return first && !matches.some((x) => x.dir === first.dir && x.role.id !== first.role.id) ? first.role : null;
  }
  // Only linked checkouts need Git resolution. Avoid a Git subprocess for every
  // unowned terminal cwd in the global observation list.
  function liveRole(cwd: string): Role | null {
    const direct = match(cwd);
    if (direct || !roots.length) return direct;
    for (let dir = cwd; dir; dir = dirname(dir)) {
      try {
        const git = statSync(join(dir, ".git"), { throwIfNoEntry: false });
        if (git) return git.isFile() ? match(projectIdentity(cwd)?.root ?? "") : null;
      } catch { return null; }
      if (dir === dirname(dir)) break;
    }
    return null;
  }
  return (cwd: string, historicalRoot?: string): Role | null => {
    if (!cwd || !isAbsolute(cwd)) return null;
    if (!cache.has(cwd)) cache.set(cwd, liveRole(canonical(cwd)));
    // A removed worktree can still be read in the role that imported its history.
    return cache.get(cwd) ?? (historicalRoot && !existsSync(cwd) ? match(canonical(historicalRoot)) : null);
  };
}

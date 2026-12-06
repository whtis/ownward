// 任务 Git 有效基线解析（Watcher / Diffstat / RepoPanel 共用）：
// 优先使用派发时冻结的 startHead（校验为 HEAD 祖先）；
// 当任务分支合入了比 startHead 更新的上游默认分支提交（例如本地 main 落后于 origin/main，
// agent 在 worktree 中执行 `git merge --ff-only origin/main`）时，推进到 merge-base(HEAD, <upstream>)，
// 避免把上游数百个提交与文件误算为当前任务改动。
// 无远端 / 离线 / 纯本地提交 / 原地默认分支开发（当前分支即上游默认分支）均安全保持原 startHead 逻辑不退化。

export type GitBaseExec = (args: string[]) => Promise<{ code: number; stdout: string }>;

export interface ResolvedGitBase {
  /** 实际比较基线：有效 startHead / 推进后的 merge-base / 回退的 "HEAD" */
  base: string;
  /** startHead 是否合法且仍是 HEAD 的祖先 */
  validStartHead: boolean;
  /** 是否因合入上游默认分支更新而从 startHead 推进到了 merge-base */
  advancedFromStartHead: boolean;
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

/** 只读探测本地已跟踪的 origin 默认分支引用（不联网）：origin/HEAD > origin/main > origin/master */
async function findUpstreamDefaultBranch(
  cwd: string,
  git: GitBaseExec,
): Promise<{ ref: string; branch: string } | null> {
  const candidates: { ref: string; branch: string }[] = [];
  const seen = new Set<string>();
  const push = (branch: string) => {
    if (!branch || seen.has(branch)) return;
    seen.add(branch);
    candidates.push({ ref: `refs/remotes/origin/${branch}`, branch });
  };

  const sym = await git(["-C", cwd, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (sym.code === 0) {
    const name = sym.stdout.trim();
    if (name.startsWith("origin/")) push(name.slice("origin/".length));
  }
  push("main");
  push("master");

  for (const cand of candidates) {
    const check = await git(["-C", cwd, "rev-parse", "--verify", "--quiet", `${cand.ref}^{commit}`]);
    if (check.code === 0 && check.stdout.trim()) return cand;
  }
  return null;
}

/**
 * 解析任务工作区的有效比较基线（单任务内 git 命令串行执行，保持 diffstat 并发上限语义）。
 */
export async function resolveTaskGitBase(
  cwd: string,
  startHead: string | undefined,
  git: GitBaseExec,
): Promise<ResolvedGitBase> {
  if (!startHead || !SHA_RE.test(startHead)) {
    return { base: "HEAD", validStartHead: false, advancedFromStartHead: false };
  }
  const anc = await git(["-C", cwd, "merge-base", "--is-ancestor", startHead, "HEAD"]);
  if (anc.code !== 0) {
    return { base: "HEAD", validStartHead: false, advancedFromStartHead: false };
  }

  const upstream = await findUpstreamDefaultBranch(cwd, git);
  if (!upstream) {
    return { base: startHead, validStartHead: true, advancedFromStartHead: false };
  }

  // 原地默认分支开发（当前检出分支就是上游默认分支本身，如 main / master）：
  // 不向 origin/<default> 推进基线，避免本地提交推送后把任务自己的提交从基线里抹平。
  const curBranch = await git(["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (curBranch.code === 0 && curBranch.stdout.trim() === upstream.branch) {
    return { base: startHead, validStartHead: true, advancedFromStartHead: false };
  }

  const mbRes = await git(["-C", cwd, "merge-base", "HEAD", upstream.ref]);
  const mb = mbRes.code === 0 ? mbRes.stdout.trim() : "";
  if (!mb || !SHA_RE.test(mb)) {
    return { base: startHead, validStartHead: true, advancedFromStartHead: false };
  }

  // 仅当 startHead 是 merge-base 的严格祖先时，才采用 merge-base。
  const startLower = startHead.toLowerCase();
  const mbLower = mb.toLowerCase();
  if (startLower === mbLower) {
    return { base: startHead, validStartHead: true, advancedFromStartHead: false };
  }
  if (mbLower.startsWith(startLower)) {
    const resolved = await git(["-C", cwd, "rev-parse", "--verify", "--quiet", `${startHead}^{commit}`]);
    if (resolved.code === 0 && resolved.stdout.trim().toLowerCase() === mbLower) {
      return { base: startHead, validStartHead: true, advancedFromStartHead: false };
    }
  }
  const strict = await git(["-C", cwd, "merge-base", "--is-ancestor", startHead, mb]);
  if (strict.code === 0) {
    return { base: mb, validStartHead: true, advancedFromStartHead: true };
  }
  return { base: startHead, validStartHead: true, advancedFromStartHead: false };
}

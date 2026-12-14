// 从多领域仓库拆出来的领域角色，worktree 从 origin 默认分支开，不从主检出的当前分支开。
//
// 单体仓库的主检出常年停在某个功能分支上（2026-10-30 实测落后 origin 177 个提交，连自己一周前的提交都看不到）。
// 普通 Owner 任务暂时还从本地 HEAD 开：人可能就是想接着手上的分支干，这里不替人改。
import { run } from "./util.ts";

export interface WorktreeBase {
  /** origin/<默认分支>；null = 找不到远端默认分支，只能从本地当前分支开 */
  ref: string | null;
  /** 没拿到最新时的说明，调用方要让人看见（规则 9）；拿到了就是空串 */
  note: string;
}

/** 手机端 /api/work 读超时 20s，超时重试会派出重复任务。手机点名提交不用等模型，这里加 checkout 还留得出余量 */
const DEADLINE_MS = 8_000;
const NO_PROMPT = { GIT_TERMINAL_PROMPT: "0" };   // 要密码就直接失败，别挂到超时
const firstLine = (s: string) => s.trim().split("\n")[0].slice(0, 120);

export async function remoteWorktreeBase(dir: string, deadlineMs = DEADLINE_MS): Promise<WorktreeBase> {
  const git = (args: string[], timeoutMs: number, env?: Record<string, string>) => run(["git", "-C", dir, ...args], { timeoutMs, ...(env ? { env } : {}) });
  // 写全 refspec：clone 时收窄过 fetch 配置的仓库，`git fetch origin x` 退出 0 却只动 FETCH_HEAD，origin/x 原地不动
  const fetchBranch = (b: string, timeoutMs: number) => git(["fetch", "--quiet", "origin", `+refs/heads/${b}:refs/remotes/origin/${b}`], timeoutMs, NO_PROMPT);
  const hasRef = async (ref: string) => (await git(["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`], 3_000)).code === 0;
  const local = (await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], 3_000)).stdout.trim();
  const localBranch = local.startsWith("origin/") ? local.slice("origin/".length) : "";
  const started = Date.now();
  // 默认分支以远端说的为准：本地 origin/HEAD 是克隆时记的，远端改过默认分支它不会跟着变（旧分支还能 fetch 成功，就成了假的「最新」）。
  // 一次 SSH 连接就要 3.5s（2026-10-30 实测 GitHub），串行问完再拉就超预算：并行做，通常本地记的就是对的
  const [remote, fetched] = await Promise.all([
    git(["ls-remote", "--symref", "origin", "HEAD"], deadlineMs, NO_PROMPT),
    localBranch ? fetchBranch(localBranch, deadlineMs) : Promise.resolve(null),
  ]);
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(remote.stdout)?.[1] || localBranch;
  if (!branch) return { ref: null, note: `找不到 origin 的默认分支（${remote.code === 124 ? "连 origin 超时" : firstLine(remote.stderr) || "origin 没说"}），这次从本地当前分支开` };
  const ref = `origin/${branch}`;
  const f = branch === localBranch && fetched ? fetched : await fetchBranch(branch, Math.max(1_000, deadlineMs - (Date.now() - started)));
  if (f.code === 0) return { ref, note: "" };
  const why = f.code === 124 ? "连 origin 超时" : firstLine(f.stderr) || "fetch 失败";
  if (await hasRef(ref)) return { ref, note: `没拉到最新（${why}），这次基于上次拉到的 ${ref}` };
  return { ref: null, note: `拉不到 ${ref}（${why}），这次从本地当前分支开` };
}

/** --no-track：从 origin/x 开分支默认会跟踪 origin/x，之后 ahead/behind 全算错，push 还会被 push.default=simple 拒绝；
 *  Windows 额外加 `-c core.longpaths=true` 防止深层 worktree 路径触发 260 字符 MAX_PATH 失败。 */
export function worktreeAddArgs(dir: string, cwd: string, branch: string, ref: string | null, platform: NodeJS.Platform = process.platform): string[] {
  return [
    "git",
    ...(platform === "win32" ? ["-c", "core.longpaths=true"] : []),
    "-C",
    dir,
    "worktree",
    "add",
    ...(ref ? ["--no-track"] : []),
    "-b",
    branch,
    cwd,
    ...(ref ? [ref] : []),
  ];
}

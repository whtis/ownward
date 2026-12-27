// Repo 状态栏：引擎任务的验收落地面——看状态/diff、commit、push、开 PR、清 worktree。
// 全部在任务的 cwd 里执行；worktree 清理有脏检查。
import { comparisonBlock } from "./today/comparison-store.ts";
import { isStrictlyWithin } from "./path-within.ts";
import { existsSync } from "fs";
import { homedir } from "os";
import { join, normalize } from "path";
import { resolveCliBinary } from "./config/cli-probe.ts";
import { loadTasks, updateTask } from "./dispatch.ts";
import { resolveTaskGitBase } from "./git-base.ts";
import { DATA, log, run } from "./util.ts";
import { listTurns, turnDiff, type TurnDiff, type TurnSummary } from "./turn-snapshots.ts";

export interface RepoStatus {
  branch: string;
  dirty: number;         // 未提交文件数
  ahead: number;
  behind: number;
  statusShort: string;
  diffStat: string;
  recentLog: string;
  isWorktree: boolean;
  /** git status 跑通了没有：false = 不是 git 仓库 / git 出错，dirty 那个 0 不能读成「已全部提交」（规则 9） */
  gitOk: boolean;
  /** 当前分支有没有上游：false = 还没推送过，ahead 那个 0 不能读成「没有未推送的提交」 */
  upstream: boolean;
  /** 相对任务比较基线（base..HEAD）的本地提交数；未配置 upstream 时可用于判断分支是否已有可交付提交 */
  localAhead?: number;
  /** 当前分支的 PR（gh pr view）；没装 gh / 没登录 / 没有 PR 都是 null——不算错误，汇报卡就不画 PR 那一行 */
  pr: { number: number; state: string; url: string; isDraft: boolean; title: string } | null;
}

function taskCwd(id: string) {
  const t = loadTasks().find((x) => x.id === id);
  if (!t) throw new Error("任务不存在");
  if (t.workspaceKind === "scratch") throw new Error("这是非代码工作区，没有 Git 仓库");
  if (!existsSync(t.cwd)) throw new Error("工作目录已不存在（可能已清理）");
  return t;
}

/** 任务 diff 基线：优先派发时冻结的 startHead——agent 常自己 commit，只 diff HEAD 会把
 *  「已提交的活」全漏掉（用户看到的就是一句"工作区干净"）。若分支合入了更新的上游默认分支则推进到 merge-base，
 *  startHead 失效（rebase/换仓）回退 HEAD。 */
async function diffBase(cwd: string, id: string): Promise<string> {
  const sh = loadTasks().find((x) => x.id === id)?.startHead;
  if (!sh) return "HEAD";
  const { base } = await resolveTaskGitBase(cwd, sh, (args) => run(["git", ...args], { timeoutMs: 10_000 }));
  return base;
}

export async function repoStatus(id: string): Promise<RepoStatus> {
  const { cwd, projectDir } = taskCwd(id);
  const g = (args: string[]) => run(["git", "-C", cwd, ...args], { timeoutMs: 15_000 });
  const base = await diffBase(cwd, id);
  const [branch, status, diffStat, logR, count, localCount, prR] = await Promise.all([
    g(["branch", "--show-current"]),
    g(["status", "--short"]),
    g(["diff", "--stat", base]),
    g(["log", "--oneline", "-5"]),
    g(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
    base !== "HEAD" ? g(["rev-list", "--count", `${base}..HEAD`]) : Promise.resolve({ code: 0, stdout: "0", stderr: "" }),
    run(["gh", "pr", "view", "--json", "number,state,url,isDraft,title"], { timeoutMs: 10_000, cwd }).catch(() => null),
  ]);
  let pr: RepoStatus["pr"] = null;
  if (prR?.code === 0) try {
    const j = JSON.parse(prR.stdout);
    if (Number.isInteger(j?.number) && typeof j?.url === "string" && /^https:\/\//.test(j.url)) pr = { number: j.number, state: String(j.state || ""), url: j.url, isDraft: j.isDraft === true, title: String(j.title || "").slice(0, 200) };
  } catch { /* gh 输出不是 JSON：当没有 PR */ }
  const [behind, ahead] = count.code === 0
    ? count.stdout.trim().split(/\s+/).map((n) => parseInt(n, 10) || 0)
    : [0, 0];
  const localAhead = localCount.code === 0 ? (parseInt(localCount.stdout.trim(), 10) || 0) : 0;
  return {
    branch: branch.stdout.trim() || "(detached)",
    dirty: status.stdout.split("\n").filter(Boolean).length,
    ahead, behind,
    statusShort: status.stdout.slice(0, 2000),
    diffStat: diffStat.stdout.split("\n").slice(-3).join("\n").trim(),
    recentLog: logR.stdout.slice(0, 1000),
    isWorktree: cwd !== projectDir,
    gitOk: status.code === 0,
    upstream: count.code === 0,
    localAhead,
    pr,
  };
}

export async function repoDiff(id: string): Promise<string> {
  const { cwd } = taskCwd(id);
  const base = await diffBase(cwd, id);
  const r = await run(["git", "-C", cwd, "diff", base], { timeoutMs: 30_000 });
  const untracked = await run(["git", "-C", cwd, "ls-files", "--others", "--exclude-standard"], { timeoutMs: 15_000 });
  let out = base !== "HEAD" ? `=== 任务全量改动 ${base.slice(0, 8)}..工作区（含 agent 已提交部分）===\n${r.stdout}` : r.stdout;
  if (untracked.stdout.trim()) out += `\n\n=== 未跟踪的新文件 ===\n${untracked.stdout}`;
  const CAP = 200 * 1024;
  return out.length > CAP ? out.slice(0, CAP) + "\n…(截断)" : out || "(无改动)";
}

/** GET /api/dev/repo/turns?id=：按轮的改动（轮次树快照，turn-snapshots.ts）。没有快照的任务（老任务 / 原地 legacy 链路）turns: [] */
export function repoTurns(id: string): Promise<TurnSummary[]> {
  if (!loadTasks().some((x) => x.id === id)) throw new Error("任务不存在");
  return listTurns(DATA, id);
}
/** GET /api/dev/repo/diff?id=&turn=<n|commandId>：这一轮自己的 diff；null = 没有这一轮可比的快照（前端退回旧兜底） */
export function repoTurnDiff(id: string, turn: string): Promise<TurnDiff | null> {
  if (!loadTasks().some((x) => x.id === id)) throw new Error("任务不存在");
  return turnDiff(DATA, id, turn);
}

/** 在 VSCode 打开任务目录（worktree 任务开的就是 worktree）；带 file 时定位到具体文件。
 *  daemon 的 launchd PATH 不含 /usr/local/bin，code CLI 用绝对路径，LaunchServices 兜底。 */
export async function openInEditor(id: string, file?: string): Promise<string> {
  const { cwd } = taskCwd(id);
  let target = cwd;
  if (file) {
    target = normalize(join(cwd, file));
    if (!isStrictlyWithin(cwd, target)) throw new Error("非法文件路径");   // 防目录逃逸
  }
  const args = file ? ["-g", target] : [cwd];
  const candidates: string[][] = [];
  if (process.platform === "win32") {
    const resolved = resolveCliBinary("code");
    if (resolved) candidates.push([resolved, ...args]);
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    for (const p of [
      join(localAppData, "Programs", "Microsoft VS Code", "bin", "code.cmd"),
      join(localAppData, "Programs", "Microsoft VS Code", "Code.exe"),
      join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
      join(programFiles, "Microsoft VS Code", "Code.exe"),
    ]) {
      if (existsSync(p)) candidates.push([p, ...args]);
    }
  } else {
    const resolved = resolveCliBinary("code");
    if (resolved) candidates.push([resolved, ...args]);
    candidates.push(["/usr/local/bin/code", ...args]);
    if (process.platform === "darwin") {
      candidates.push(["open", "-a", "Visual Studio Code", target]);
    }
  }
  for (const cmd of candidates) {
    const r = await run(cmd, { timeoutMs: 10_000 });
    if (r.code === 0) return "已在 VSCode 打开";
  }
  throw new Error("VSCode 打不开（未检测到可用的 code CLI 或 Visual Studio Code 应用）");
}

export type RepoAction = "commit" | "push" | "pr" | "clean";

/** 从 gh pr create 的「already exists」报错输出中提取已存在的 PR/MR 链接；仅匹配明确已存在文案，避免误抓无关链接。 */
export function extractExistingPrUrl(output: string | undefined): string | null {
  if (!output || !/already exists/i.test(output)) return null;
  const m = /(https:\/\/[^\s)\]>]+(?:\/pull\/\d+|\/merge_requests\/\d+))/i.exec(output);
  return m?.[1] ?? null;
}

async function findOpenPrUrlForBranch(cwd: string, branch: string): Promise<string | null> {
  const viewR = await run(["gh", "pr", "view", branch, "--json", "number,state,url"], { timeoutMs: 10_000, cwd }).catch(() => null);
  if (viewR?.code === 0) {
    try {
      const j = JSON.parse(viewR.stdout);
      if (String(j?.state || "").toUpperCase() === "OPEN" && typeof j?.url === "string" && /^https:\/\//.test(j.url)) {
        return j.url;
      }
    } catch { /* 非法 JSON 回退继续创建 */ }
  }
  return null;
}

export async function repoAct(id: string, action: RepoAction, msg?: string): Promise<string> {
  const task = taskCwd(id);
  const { cwd, projectDir } = task;
  if (task.workflowAttemptId) throw new Error("研发工作流任务只能通过指定版本放行");
  if (task.comparisonId && action !== "clean") {
    const blocked = comparisonBlock(task, DATA);
    if (blocked) throw new Error(blocked);
    const branch = await run(["git", "-C", cwd, "branch", "--show-current"], { timeoutMs: 10_000 });
    if (branch.code !== 0 || branch.stdout.trim() !== task.branch) throw new Error("双方案工作树已切换分支，请先核对");
  }
  const g = (args: string[], t = 30_000) => run(["git", "-C", cwd, ...args], { timeoutMs: t });

  if (action === "commit") {
    if (!msg?.trim()) throw new Error("需要 commit message");
    await g(["add", "-A"]);
    const r = await g(["commit", "-m", msg.trim()]);
    if (r.code !== 0) throw new Error(r.stderr.slice(0, 200) || r.stdout.slice(0, 200));
    return "已提交";
  }
  if (action === "push") {
    const branch = (await g(["branch", "--show-current"])).stdout.trim();
    const r = await g(["push", "-u", "origin", branch], 60_000);
    if (r.code !== 0) throw new Error(r.stderr.slice(0, 300));
    return `已推送 ${branch}`;
  }
  if (action === "pr") {
    const branch = (await g(["branch", "--show-current"])).stdout.trim();
    const pushR = await g(["push", "-u", "origin", branch], 60_000); // pr 前确保远端已同步最新提交
    if (pushR.code !== 0) {
      throw new Error((pushR.stderr || pushR.stdout).slice(0, 300) || `推送分支 ${branch} 失败`);
    }
    const existingOpen = await findOpenPrUrlForBranch(cwd, branch);
    if (existingOpen) {
      log(`pr reused: ${existingOpen}`);
      void Promise.all([import("./pr-watch-runner.ts"), import("./pr-watch.ts")]).then(([w, k]) => w.subscribe(id, k.prThreadKey(existingOpen))).catch(() => {});
      return existingOpen;
    }
    const r = await run(["gh", "pr", "create", "--fill", "--head", branch], { timeoutMs: 60_000, cwd });
    if (r.code !== 0) {
      const existingUrl = extractExistingPrUrl(`${r.stderr}\n${r.stdout}`);
      if (existingUrl) {
        log(`pr reused (already exists): ${existingUrl}`);
        void Promise.all([import("./pr-watch-runner.ts"), import("./pr-watch.ts")]).then(([w, k]) => w.subscribe(id, k.prThreadKey(existingUrl))).catch(() => {});
        return existingUrl;
      }
      throw new Error((r.stderr || r.stdout).slice(0, 300));
    }
    const url = r.stdout.trim().split("\n").pop() || "";
    log(`pr created: ${url}`);
    // 订阅这个 PR：评论和 CI 结果直接回到这个任务（pr-watch-runner.ts）
    void Promise.all([import("./pr-watch-runner.ts"), import("./pr-watch.ts")]).then(([w, k]) => w.subscribe(id, k.prThreadKey(url))).catch(() => {});
    return url;
  }
  if (action === "clean") {
    if (cwd === projectDir) throw new Error("原地任务没有 worktree 可清");
    const dirty = await g(["status", "--porcelain"]);
    if (dirty.stdout.trim()) throw new Error("worktree 有未提交改动，先 commit 或明确放弃");
    let r = await run(["git", "-C", projectDir, "worktree", "remove", cwd], { timeoutMs: 30_000 });
    if (r.code !== 0 && process.platform === "win32" && /EBUSY|permission denied|used by another process|unlink/i.test(r.stderr)) {
      for (const waitMs of [350, 900]) {
        await Bun.sleep(waitMs);
        r = await run(["git", "-C", projectDir, "worktree", "remove", cwd], { timeoutMs: 30_000 });
        if (r.code === 0) break;
      }
    }
    if (r.code !== 0) throw new Error(r.stderr.slice(0, 200));
    updateTask(id, { status: "done" });
    void import("./turn-snapshots.ts").then((m) => m.removeTurnSnapshots(DATA, id)).catch(() => {});
    return "worktree 已清理";
  }
  throw new Error(`未知动作 ${action}`);
}

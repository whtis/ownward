// 人工发起的同题双方案。首轮的提交、回执、树和用量分别冻结，选定后继续使用原任务。
import { createHash } from "node:crypto";
import { join } from "node:path";
import { realCommandDeps, taskSnapshot, type TurnMsg } from "../command-report.ts";
import { probeInstalledClis } from "../config/cli-probe.ts";
import { durableLaunchReceipt, loadTasks, type WorkTask } from "../dispatch.ts";
import { getBreakerIncident } from "../heartbeat-breaker.ts";
import { approvalService } from "../kernel/approval/service.ts";
import { canonicalRealpathSync } from "../path-within.ts";
import { readTurnSnapshots, snapshotTree } from "../turn-snapshots.ts";
import { usageStore } from "../usage-stats.ts";
import { cfg, DATA, log, run } from "../util.ts";
import { QueueError, queueTarget } from "./dispatch-queue.ts";
import { ComparisonStore, type Comparison, type Engine, type Result, type Side } from "./comparison-store.ts";

const checks = ["./verify.sh", "bun test", "npm test", "pnpm test", "yarn test", "go test ./...", "cargo test", "python -m pytest", "make test"];
const git = (cwd: string, ...args: string[]) => run(["git", "-C", cwd, ...args], { timeoutMs: 15_000, env: { GIT_OPTIONAL_LOCKS: "0" } });
const conflict = () => new QueueError("方案或工作树已变化，请刷新后核对", 409);
const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 320) || "无法启动";

type Deps = {
  roots: () => string[];
  blocked: () => string;
  engines: () => Engine[];
  launch: (entry: Comparison, provider: Engine) => Promise<WorkTask>;
  tasks: () => WorkTask[];
  pending: () => Set<string>;
  messages: (task: WorkTask) => Promise<TurnMsg[]>;
};

async function freezeBase(dir: string, check: string) {
  const r = await git(dir, "rev-parse", "--show-toplevel", "HEAD^{commit}");
  const [root, sha] = r.stdout.trim().split("\n");
  if (r.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) || canonicalRealpathSync(root) !== dir)
    throw new QueueError("请指定已有提交的 Git 仓库根目录");
  if (check === "./verify.sh" && (await git(dir, "cat-file", "-e", sha + ":verify.sh")).code !== 0)
    throw new QueueError("当前提交里没有 verify.sh，请选择仓库已有的检查");
  return sha;
}

async function launch(entry: Comparison, provider: Engine) {
  const { scopedTasks } = await import("../dev-routes.ts");
  const { id, base, check, dir } = entry;
  const task = [
    "你在独立工作树中实现一个候选方案。仅改本工作树，不派发、不提交、不推送、不开 PR、不合并、不发布。即使项目默认自动交付，本轮也只做本地实现与验证。",
    entry.prompt,
    `基线为 ${base}。完成修改后在工作树根目录前台单独执行以下已有检查（原样运行，不加管道，不修改检查规避失败）\n${check}\n报告改动、失败项及未验证项，保留现场供人工选择。禁止执行发布命令。`,
  ].join("\n\n");
  return await scopedTasks(cfg.architecture?.allowedRoots ?? [], [], { ordinary: true, comparison: { id, base } })
    .startWork({ dir, task, bg: true, role: "none", provider, permission: "safe", worktree: true }) as WorkTask;
}

// 只认 Runner 对同一命令的结构化回执。模型正文、命令的部分匹配及被管道吞掉的失败均不能报通过。
export function checkReceipt(messages: TurnMsg[], check: string, start: number, end: number): Pick<Result, "checkStatus" | "checkDetail"> {
  const last = messages.findLast(m => m.role === "tool" && m.verify?.scope === check
    && Date.parse(m.ts || "") >= start && Date.parse(m.ts || "") <= end);
  const raw = last?.text?.trim() || "";
  const shell = /^(?:\/[^\s]*\/)?(?:sh|bash|zsh) -[a-z]*c (['"])([^'"\n]+)\1$/.exec(raw);
  const v = (shell?.[2] ?? raw) === check ? last?.verify : undefined;
  if (v?.trust === "exit" && typeof v.ok === "boolean") return {
    checkStatus: v.ok ? "passed" : "failed", checkDetail: v.ok ? "检查退出码为 0" : "检查失败，请查看执行记录",
  };
  return { checkStatus: "unknown", checkDetail: "没有相同检查的可信退出码，请在原会话复核" };
}

async function summarize(dir: string, base: string, tree: string, result: Result) {
  // 比较不可变的树（包含新文件），避免把后续评审时改的内容算到试跑里。
  const [stat, whitespace] = await Promise.all([
    git(dir, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", base, tree, "--"),
    git(dir, "diff", "--no-ext-diff", "--no-textconv", "--check", base, tree, "--"),
  ]);
  if (stat.code !== 0) { result.error = "无法比较首轮改动"; return; }
  let added = 0, removed = 0, fileCount = 0;
  const files: string[] = [];
  for (const line of stat.stdout.split("\0")) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!m) continue;
    fileCount++;
    if (files.length < 100) files.push(m[3].slice(0, 512));
    added += Number(m[1]) || 0;
    removed += Number(m[2]) || 0;
  }
  Object.assign(result, { files, fileCount, added, removed });
  if (whitespace.code !== 0) {
    result.checkStatus = whitespace.stdout ? "failed" : "unknown";
    result.checkDetail += " · git diff --check " + (whitespace.stdout.split("\n")[0].slice(0, 160) || "未确认");
  }
  if (files.length && result.state === "done") result.revision = tree;
}

export class Comparisons {
  private store: ComparisonStore;
  private launching = new Set<string>();
  constructor(private root: string, private deps: Deps) { this.store = new ComparisonStore(root); }

  async apply(body: unknown) {
    if (!body || typeof body !== "object") throw new QueueError("缺少操作");
    const { action, clientMutationId, prompt, providers, dir, check, id, taskId, revision } = body as Record<string, unknown>;
    if (action === "choose") {
      if (typeof id !== "string" || typeof taskId !== "string" || !taskId || typeof revision !== "string" || !revision) throw conflict();
      return this.choose(id, taskId, revision);
    }
    if (action !== "create" || typeof clientMutationId !== "string" || !/^[\w-]{8,96}$/.test(clientMutationId)
      || typeof prompt !== "string" || !prompt.trim() || prompt.length > 12000 || typeof dir !== "string"
      || !Array.isArray(providers) || providers.length !== 2 || providers[0] === providers[1]
      || typeof check !== "string" || !checks.includes(check)) throw new QueueError("请填写任务、选择两个不同的引擎和同一项已有检查");
    const digest = createHash("sha256").update(JSON.stringify([dir, prompt, providers, check])).digest("hex");
    const receipt = (row: Comparison) => {
      if (row.digest !== digest) throw conflict();
      return { ok: true, id: row.id };
    };
    const prior = this.store.read().find(r => r.clientMutationId === clientMutationId);
    if (prior) return receipt(prior);
    const engines = this.deps.engines();
    if (providers.some(p => !engines.includes(p))) throw new QueueError("引擎未启用或未安装");
    const target = queueTarget(dir.trim(), "", this.deps.roots()).dir;
    const base = await freezeBase(target, check);
    const entry: Comparison = { id: crypto.randomUUID(), createdAt: Date.now(), clientMutationId, digest, dir: target, base,
      prompt: prompt.trim(), check, sides: providers.map(provider => ({ provider })) };
    const rows = this.store.update(rows => {
      if (rows.some(r => r.clientMutationId === clientMutationId)) return false;
      const blocked = this.deps.blocked();
      if (blocked) throw new QueueError(blocked, 409);
      rows.unshift(entry);
      return true;
    });
    const saved = rows.find(r => r.clientMutationId === clientMutationId)!;
    if (saved.id === entry.id) {
      // 持久化后才分别启动，慢的一侧不阻塞另一侧。重启只按 comparisonId+provider 找回，永不重复投递。
      for (const side of entry.sides) void this.start(entry, side.provider).catch(e => log(`comparison launch: ${message(e)}`));
    }
    return receipt(saved);
  }

  private async start(entry: Comparison, provider: Engine) {
    const key = entry.id + provider;
    this.launching.add(key);
    try {
      let task: WorkTask | undefined, launchError: string | undefined;
      try { task = await this.deps.launch(entry, provider); }
      catch (e) { launchError = message(e); }
      this.store.update(rows => {
        const side = rows.find(r => r.id === entry.id)!.sides.find(s => s.provider === provider)!;
        if (task) Object.assign(side, { taskId: task.id, commandId: task.commandId, branch: task.branch });
        else side.launchError = launchError;
        return true;
      });
    } finally { this.launching.delete(key); }
  }

  private async choose(id: string, taskId: string, revision: string) {
    const entry = this.store.read().find(r => r.id === id);
    const side = entry?.sides.find(s => s.taskId === taskId);
    if (!entry || side?.result?.state !== "done" || side.result.revision !== revision) throw conflict();
    if (entry.pickedTaskId === taskId) return { ok: true, id };
    if (entry.pickedTaskId) throw conflict();
    const current = () => this.deps.tasks().find(t => t.comparisonId === id && t.id === taskId && t.branch === side.branch
      && t.startHead === entry.base && t.commandId === side.commandId && t.status !== "running" && t.exitCode === 0 && !t.uncertain);
    const task = current();
    if (!task || !task.branch) throw conflict();
    const live = await snapshotTree(task.cwd, join(this.root, "turn-snapshots"));
    const branch = await git(task.cwd, "branch", "--show-current");
    if (!("tree" in live) || live.tree !== revision || branch.code !== 0 || branch.stdout.trim() !== side.branch) throw conflict();
    this.store.update(rows => {
      const row = rows.find(r => r.id === id);
      if (row?.pickedTaskId === taskId) return false;
      if (!row || row.pickedTaskId || current()?.cwd !== task.cwd || this.deps.pending().has(taskId)
        || !row.sides.some(s => s.taskId === taskId && s.result?.revision === revision)) throw conflict();
      row.pickedTaskId = taskId;
      row.pickedAt = Date.now();
      row.changedChoice = taskId !== row.sides[0].taskId;
      return true;
    });
    return { ok: true, id };
  }

  private async project(row: Comparison, side: Side, task: WorkTask | undefined): Promise<Result> {

    const unknown: Result = { state: "unknown", checkStatus: "unknown", error: "首轮记录不完整，请核对原任务，系统不会重发" };
    if (!task) {
      if (side.launchError) return { state: "failed", error: side.launchError, checkStatus: "unknown" };
      return this.launching.has(row.id + side.provider) ? { state: "starting", checkStatus: "pending" } : unknown;
    }
    if (task.startHead !== row.base || task.projectDir !== row.dir || !task.branch || task.cwd === row.dir
      || (side.taskId && side.taskId !== task.id)) return unknown;
    side.taskId = task.id;
    side.branch = task.branch;
    if (!side.commandId && !side.launchError) {
      // tasks.json 的 commandId 会随追问改变。进程若在写入首轮回执前重启，只能靠 dispatch:<任务号> 找回。
      side.commandId = (await durableLaunchReceipt(this.root, task.id).catch(() => null))?.commandId;
      if (!side.commandId) return this.launching.has(row.id + side.provider) ? { state: "starting", checkStatus: "pending" } : unknown;
    }
    if (side.commandId && task.commandId && task.commandId !== side.commandId) {
      const first = await (await realCommandDeps(this.root)).terminal(side.commandId);
      if (!first || first.type === "unknown-outcome") return unknown;
      task = { ...task, status: "exited", exitCode: first.type === "completed" ? 0 : 1, uncertain: false, endedAt: first.at };
    }
    const start = Date.parse(task.startedAt), end = Date.parse(task.endedAt || "");
    const elapsedMs = Math.max(0, (end || Date.now()) - start);
    if (task.uncertain) return unknown;
    if (task.status === "running") return { state: "running", checkStatus: "pending", elapsedMs };
    if (task.exitCode === undefined) return unknown;
    const ok = task.exitCode === 0;
    const messages = await this.deps.messages(task).catch(() => []);
    const result: Result = { state: ok ? "done" : "failed", elapsedMs, ...checkReceipt(messages, row.check, start, end),
      ...(!ok ? { error: side.launchError || (task.exitCode === 130 ? "任务已中断" : "执行失败，请查看原会话") } : {}) };
    const shot = readTurnSnapshots(this.root, task.id).find(s => s.phase === "end" && s.commandId === side.commandId);
    if (shot?.tree && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(shot.tree)) {
      await summarize(row.dir, row.base, shot.tree, result);
      if (result.state === "done" && result.files?.length === 0) result.error = "首轮没有文件改动";
      if (result.files) side.result = result;
    } else if (ok) {
      if (!shot && Date.now() - end < 60_000) return { state: "running", checkStatus: "pending", elapsedMs, checkDetail: "正在读取改动快照" };
      return { ...unknown, error: "缺少首轮快照，请在原会话核对改动" };
    }
    return result;
  }

  async snapshot(limit = 20) {
    const rows = this.store.read().slice(0, Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 20);
    const base = { ok: true, providers: this.deps.engines(), checks, blocked: this.deps.blocked() };
    if (!rows.length) return { ...base, items: [] };
    const tasks = new Map(this.deps.tasks().filter(t => t.comparisonId).map(t => [t.comparisonId + t.mode, t]));
    const pending = this.deps.pending();
    const initial = JSON.stringify(rows);
    const items = [];
    for (const row of rows) {
      const sides = await Promise.all(row.sides.map(async s => {
        const task = tasks.get(row.id + s.provider + "-bg");
        let result = s.result ?? await this.project(row, s, task);
        if (task && pending.has(task.id) && !s.result) result = { state: "waiting", checkStatus: "pending", elapsedMs: result.elapsedMs };
        if (!row.pickedTaskId && result.revision && (!task || task.commandId !== s.commandId || task.status === "running" || task.uncertain || pending.has(task.id))) {
          result = { ...result, revision: undefined, error: "任务已变化或仍有待答，保留首轮记录，不可直接入选" };
        }
        return { provider: s.provider, branch: s.branch, taskId: s.taskId, ...result };
      }));
      const { id, prompt, dir, base, check, createdAt, pickedAt, pickedTaskId } = row;
      items.push({ id, prompt, dir, base, check, createdAt, pickedAt, pickedTaskId, sides });
    }
    const ids = rows.flatMap(r => r.sides.flatMap(s => s.commandId && s.result?.tokens === undefined ? [s.commandId] : []));
    if (ids.length) try {
      const usage = new Map(usageStore(this.root).byCommands(ids).map(u => [u.commandId, u]));
      rows.forEach((r, i) => r.sides.forEach((s, j) => {
        const u = usage.get(s.commandId || "");
        if (!u) return;
        const cost = { tokens: u.tokens, ...(u.costUsd !== null ? { costUsd: u.costUsd } : {}) };
        Object.assign(items[i].sides[j], cost);
        if (s.result) Object.assign(s.result, cost);
      }));
    } catch (e) { log(`comparison usage: ${message(e)}`); }
    // 仅缓存不可变首轮，逐字段合并，不覆盖同时到达的派发回执或用户选择。
    if (initial !== JSON.stringify(rows)) this.store.update(current => {
      for (const row of rows) {
        const r = current.find(item => item.id === row.id);
        if (!r) continue;
        row.sides.forEach((side, i) => {
          const dest = r.sides[i];
          if (side.taskId && (!dest.taskId || dest.taskId === side.taskId)) {
            dest.taskId ||= side.taskId;
            dest.commandId ||= side.commandId;
            dest.branch ||= side.branch;
            dest.result ||= side.result;
            if (dest.result && side.result?.tokens !== undefined) Object.assign(dest.result, { tokens: side.result.tokens, costUsd: side.result.costUsd });
          }
        });
      }
      return true;
    });
    return { ...base, items };
  }
}

export const comparisons = new Comparisons(DATA, {
  roots: () => cfg.architecture?.allowedRoots ?? [],
  blocked: () => cfg.prerelease?.enabled ? "预发布环境不派发双方案" : getBreakerIncident() ? "后台 AI 已暂停，请先在工作台恢复" : "",
  engines: () => {
    const cli = probeInstalledClis();
    return (["claude", "codex", "agy"] as const).filter(p => cli[p].installed &&
      (p === "agy" ? cfg.providers?.agy?.enabled === true : cfg.providers?.[p === "claude" ? "claude-code" : p]?.enabled !== false));
  },
  tasks: loadTasks, launch,
  pending: () => new Set(approvalService().list({ state: "pending" }).map(d => d.taskId)),
  messages: async t => (await taskSnapshot(t)).messages || [],
});

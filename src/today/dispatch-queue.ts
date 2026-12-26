// 今日看板的待派发队列只启动新任务。运行中会话的追问仍由 Kernel 的输入队列处理。
import { createHash } from "crypto";
import { existsSync, readFileSync, statSync } from "fs";
import { isAbsolute, join } from "path";
import { dispatchTask, loadTasks, type WorkTask } from "../dispatch.ts";
import { writeFileAtomic } from "../fs-durable.ts";
import { getBreakerIncident } from "../heartbeat-breaker.ts";
import { approvalService } from "../kernel/approval/service.ts";
import { canonicalRealpathSync, isWithin } from "../path-within.ts";
import type { Scope } from "../paths.ts";
import { getRole } from "../roles.ts";
import { withRunnerFileLock } from "../runner/durable-journal.ts";
import { cfg, DATA, expandHome, log } from "../util.ts";

export class QueueError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type Target = { dir: string; roleId: string; scope: Scope; roleName?: string };
type Entry = Target & {
  id: string; prompt: string; state: "queued" | "starting" | "running" | "failed" | "unknown";
  taskId?: string; error?: string; waiting?: boolean;
};
type Queue = {
  revision: number; paused: boolean; limit: number; items: Entry[];
  receipts: { id: string; digest: string }[];
};
type Deps = {
  target: (dir: string, roleId: string) => Target;
  launch: (item: Entry) => Promise<Pick<WorkTask, "id">>;
  tasks: () => readonly Pick<WorkTask, "id" | "dispatchQueueId" | "status" | "exitCode" | "uncertain">[];
  pending: () => Set<string>;
  blocked: () => string;
};

export function queueTarget(raw: string, roleId: string, roots: string[] = cfg.architecture?.allowedRoots || []): Target {
  const path = expandHome(raw);
  if (!path || !isAbsolute(path)) throw new QueueError("请指定工作目录的绝对路径");
  let dir: string;
  try {
    dir = canonicalRealpathSync(path);
    if (!statSync(dir).isDirectory()) throw new Error();
  } catch { throw new QueueError("工作目录不存在"); }
  if (!roots.some((r) => {
    try { return !!r && isWithin(canonicalRealpathSync(expandHome(r)), dir); }
    catch { return false; }
  })) throw new QueueError("工作目录未授权", 403);
  if (!roleId) return { dir, roleId, scope: "" };
  if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(roleId) || ["auto", "none"].includes(roleId)) throw new QueueError("角色无效");
  const role = getRole(roleId);
  if (!role || role.status !== "active") throw new QueueError("角色已不可用", 409);
  if (!role.dirs.some((d) => {
    try { return !!d && canonicalRealpathSync(expandHome(d)) === dir; }
    catch { return false; }
  })) throw new QueueError("角色工作目录已变更，请重新选择", 409);
  return { dir, roleId, roleName: role.name, scope: role.scope };
}

const validLimit = (n: number) => Number.isInteger(n) && n >= 1 && n <= 6;
const occupiesSlot = (x: Entry) => x.state === "starting" || x.state === "running" || x.state === "unknown";
const conflict = () => new QueueError("队列已变化，请刷新后再操作", 409);
const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 400) || "派发失败";

export class DispatchQueue {
  private readonly file: string;
  private draining = false;
  private stopping = false;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private root: string, private deps: Deps) {
    this.file = join(root, "dispatch-queue.json");
  }

  private read(): Queue {
    if (!existsSync(this.file)) return { revision: 0, paused: true, limit: 2, items: [], receipts: [] };
    const q: Queue = JSON.parse(readFileSync(this.file, "utf8"));
    const ids = new Set<string>();
    if (!q || !Number.isSafeInteger(q.revision) || !validLimit(q.limit) || typeof q.paused !== "boolean"
      || !Array.isArray(q.items) || !Array.isArray(q.receipts)) throw new Error("派发队列文件损坏");
    for (const x of q.items) {
      if (!x?.id || ids.has(x.id) || typeof x.prompt !== "string" || !x.prompt.trim()
        || typeof x.dir !== "string" || typeof x.roleId !== "string" || !["", "work", "private"].includes(x.scope)
        || !["queued", "starting", "running", "failed", "unknown"].includes(x.state)
        || (x.state === "queued" && x.taskId)) throw new Error("派发队列记录损坏");
      ids.add(x.id);
    }
    return q;
  }

  private update(change: (q: Queue) => boolean): Queue {
    return withRunnerFileLock(join(this.root, ".locks", "dispatch-queue"), (recheck) => {
      const q = this.read();
      if (change(q)) {
        q.revision++;
        recheck();
        writeFileAtomic(this.file, JSON.stringify(q) + "\n", { mode: 0o600 });
      }
      return q;
    }, 250);
  }

  snapshot(q = this.read()) {
    return { ok: true, revision: q.revision, paused: q.paused, limit: q.limit,
      blocked: this.deps.blocked(), items: q.items };
  }

  apply(body: unknown) {
    if (!body || typeof body !== "object") throw new QueueError("缺少队列操作");
    const { action, revision, id, limit, dir, roleId, prompts, clientMutationId } = body as Record<string, unknown>;
    const q = this.update((q) => {
      if (action === "add") {
        if (typeof dir !== "string" || typeof roleId !== "string" || typeof clientMutationId !== "string"
          || !/^[\w-]{8,100}$/.test(clientMutationId) || !Array.isArray(prompts) || !prompts.length || prompts.length > 20
          || prompts.some((p) => typeof p !== "string" || !p.trim() || p.length > 10000)) throw new QueueError("每批可加 1–20 件任务，每件限 10000 字");
        const digest = createHash("sha256").update(JSON.stringify([dir, roleId, prompts])).digest("hex");
        const prior = q.receipts.find((r) => r.id === clientMutationId);
        if (prior) {
          if (prior.digest !== digest) throw conflict();
          return false;
        }
        if (q.revision !== revision) throw conflict();
        if (q.items.length + prompts.length > 100) throw new QueueError("队列最多保留 100 件，请先处理已有任务");
        const target = this.deps.target(dir.trim(), roleId);
        for (const prompt of prompts) q.items.push({ ...target, id: crypto.randomUUID(), prompt: prompt.trim(), state: "queued" });
        q.receipts = [...q.receipts.slice(-255), { id: clientMutationId, digest }];
      } else if (action === "cancel" || action === "dismiss") {
        const item = q.items.find((x) => x.id === id);
        if (!item || (action === "cancel" ? item.state !== "queued" : !["failed", "unknown"].includes(item.state))) throw conflict();
        q.items = q.items.filter((x) => x.id !== id);
      } else if (action === "pause") {
        q.paused = true;
      } else if (action === "resume") {
        if (q.revision !== revision || !q.items.some((x) => x.state === "queued")) throw conflict();
        const reason = this.deps.blocked();
        if (reason) throw new QueueError(reason, 409);
        q.paused = false;
      } else if (action === "limit") {
        if (q.revision !== revision) throw conflict();
        if (typeof limit !== "number" || !validLimit(limit)) throw new QueueError("并发上限为 1–6");
        q.limit = limit;
      } else throw new QueueError("未知队列操作");
      return true;
    });
    return this.snapshot(q);
  }

  // 先落盘 starting，再调用派发。崩溃后只认同一个 dispatchQueueId，绝不按文字猜测或重放。
  private reconcile() {
    const tasks = new Map(this.deps.tasks().filter((t) => t.dispatchQueueId).map((t) => [t.dispatchQueueId, t]));
    const pending = this.deps.pending();
    this.update((q) => {
      const before = JSON.stringify(q.items);
      q.items = q.items.filter((x) => {
        if (!occupiesSlot(x)) return true;
        const task = tasks.get(x.id);
        if (!task || (x.taskId && x.taskId !== task.id)) {
          delete x.waiting;
          x.state = "unknown";
          x.error = "未找到对应的执行记录，不会重发。请核对后释放名额";
          return true;
        }
        x.taskId = task.id;
        x.waiting = pending.has(task.id);
        if (x.waiting || (task.status === "running" && !task.uncertain)) {
          x.state = "running";
          delete x.error;
          return true;
        }
        if (task.uncertain || task.exitCode === undefined) {
          x.state = "unknown";
          x.error = "执行结果未知，请核对后释放名额";
        } else if (task.exitCode !== 0) {
          x.state = "failed";
          x.error ||= task.exitCode === 130 ? "任务已中断" : "执行失败，请查看原会话";
        } else return false; // 已有完整工作项，不在队列重复保留结果
        return true;
      });
      return before !== JSON.stringify(q.items);
    });
  }

  async tick() {
    if (this.stopping || this.draining || !existsSync(this.file)) return;
    this.draining = true;
    try {
      const initial = this.read();
      if (initial.items.some(occupiesSlot)) this.reconcile();
      if (initial.paused || !initial.items.some((x) => x.state === "queued")) return;
      // 目录失效等连续失败也受每轮上限约束，给暂停和关机留时间。
      for (let n = 0; n < initial.limit && !this.stopping && !this.deps.blocked(); n++) {
        let item: Entry | undefined;
        this.update((q) => {
          if (q.paused || q.items.filter(occupiesSlot).length >= q.limit) return false;
          item = q.items.find((x) => x.state === "queued");
          if (!item) return false;
          item.state = "starting";
          return true;
        });
        if (!item) return;
        const current = item;
        let taskId: string | undefined, error: string | undefined;
        try {
          const target = this.deps.target(current.dir, current.roleId);
          if (current.scope !== target.scope || current.dir !== target.dir) throw new QueueError("工作范围已变更，请重新加入");
          taskId = (await this.deps.launch(current)).id;
        } catch (e) {
          error = message(e);
          taskId = this.deps.tasks().find((t) => t.dispatchQueueId === current.id)?.id;
        }
        this.update((q) => {
          const x = q.items.find((r) => r.id === current.id);
          if (!x || x.state !== "starting") return false;
          if (taskId) { x.taskId = taskId; x.state = "running"; }
          else { x.state = "failed"; x.error = error; }
          return true;
        });
      }
    } finally { this.draining = false; }
  }

  start() {
    if (this.timer) return;
    this.stopping = false;
    const run = () => void this.tick().catch((e) => log(`dispatch queue: ${message(e)}`));
    this.timer = setInterval(run, 3000);
    run();
  }

  stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

export const dispatchQueue = new DispatchQueue(DATA, {
  target: queueTarget,
  tasks: loadTasks,
  pending: () => new Set(approvalService().list({ state: "pending" }).map((d) => d.taskId)),
  blocked: () => cfg.prerelease?.enabled ? "预发布环境不自动派发" : getBreakerIncident() ? "后台 AI 已暂停，请先在工作台恢复" : "",
  launch: (x) => dispatchTask({ dir: x.dir, prompt: x.prompt, role: x.roleId || "none",
    confirmedScope: x.roleId ? x.scope : undefined,
    permission: "safe", ordinary: true, isolateNonGit: true, dispatchQueueId: x.id }),
});

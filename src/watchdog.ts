// 看门狗推一把（P7，2026-11-03）。以前卡住只在今日页「注意力」里亮一下（attention.ts，8 分钟没动静），人不在就一直卡着。
// 现在：跑着的会话超过 stuckMinutes（缺省 8）没有任何动作、也没有正在跑的命令 → 推一把：
//   普通任务打断这一轮，接一句「汇报进度 / 提出需要的决定」；流水线任务打断后重跑这一段（同一段只重跑一次，不算「被人停掉」）。
// 推过还卡 → 开 Action + 通知人。在跑长命令的不推（那是在干活），超过 toolMinutes（缺省 30）才找人。看门狗不杀进程。
// 主会话（Ownward 主会话 org-main、角色主会话 role-main）也看：它们长期存在、任务状态一直是 exited，按「这一轮在跑」判。
// 推一把 = 只中断这一轮，不接那句「汇报进度」——那句话发进主会话会多出一轮不对应任何人话的回合，结果投影不到主对话；
// 中断后由现有投影给那句话一个「被打断」的下文（主对话 / consult「没等到」），人可以重发。
import { cfg, log } from "./util.ts";
import { loadTasks, mutateTasks, updateTask, type WorkTask } from "./dispatch.ts";

export interface WatchdogConf { enabled: boolean; stuckMs: number; toolMs: number }
export function watchdogConfig(raw: any): WatchdogConf {
  const n = (v: unknown, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return { enabled: raw?.enabled !== false, stuckMs: n(raw?.stuckMinutes, 8) * 60_000, toolMs: n(raw?.toolMinutes, 30) * 60_000 };
}
export interface WdSnapshot { turn?: string; lastActivityAt?: number; awaitingBackground?: boolean; pending?: unknown[]; messages?: { role: string; name?: string; ts?: string }[] }
export type Verdict = "ok" | "stuck" | "long-tool";
/** 最后一条是工具调用、后面还没有它的结果：在等命令跑完 */
export function toolInFlight(messages: readonly { role: string; name?: string }[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") return !String(m.name ?? "").startsWith("↳") && m.name !== "验证";
    if (m.role === "assistant" || m.role === "user") return false;
  }
  return false;
}
export function verdictOf(s: WdSnapshot, now: number, conf: WatchdogConf): Verdict {
  if (s.turn !== "running" || (s.pending ?? []).length || !s.lastActivityAt) return "ok";
  const idle = now - s.lastActivityAt;
  // 挂着等后台子代理汇报：和「命令在跑」同一档（toolMs）。8 分钟就打断会连后台任务一起停掉（2026-11-08 20261107-xjmi 实撞两次）
  if (s.awaitingBackground || toolInFlight(s.messages ?? [])) return idle > conf.toolMs ? "long-tool" : "ok";
  return idle > conf.stuckMs ? "stuck" : "ok";
}
export interface WdRecord { nudgedAt?: string; escalatedAt?: string }
/** 推一把还是找人：一小时内推过还卡就找人（同一回找一次） */
export function nextMove(v: Verdict, r: WdRecord | undefined, now: number): "none" | "nudge" | "escalate" {
  if (v === "ok") return "none";
  if (v === "long-tool") return r?.escalatedAt && now - Date.parse(r.escalatedAt) < 3_600_000 ? "none" : "escalate";
  const nudged = r?.nudgedAt ? Date.parse(r.nudgedAt) : 0;
  if (!nudged || now - nudged > 3_600_000) return "nudge";
  return r?.escalatedAt && Date.parse(r.escalatedAt) >= nudged ? "none" : "escalate";
}
/** 主会话：长期存在，状态一直是 exited，不按任务状态筛 */
export const isMainSession = (t: Pick<WorkTask, "kind">) => t.kind === "org-main" || t.kind === "role-main";
/** 卡和通知上的名字 */
export function stuckTitle(t: Pick<WorkTask, "kind" | "title" | "task" | "roleId"> & { roleName?: string }): string {
  if (t.kind === "org-main") return "主助手这一轮卡住了";
  if (t.kind === "role-main") return `角色「${t.roleName || t.roleId || "?"}」的主会话卡住了`;
  return `任务卡住了：${(t.title || t.task.split("\n")[0]).slice(0, 60)}`;
}
export const NUDGE_TEXT = (mins: number) => `（看门狗）你已经 ${mins} 分钟没有任何动作，这一轮被打断了。先汇报进度：做到哪了、卡在什么上；需要人决定的直接问，能接着做就接着做。`;

export interface WatchdogIO {
  state(t: WorkTask): Promise<WdSnapshot>;
  interrupt(t: WorkTask): Promise<void>;
  send(t: WorkTask, text: string, mutationId: string): Promise<void>;
  escalate(t: WorkTask, why: string): void;
  patch(id: string, p: Partial<WorkTask>): void;
  /** 流水线：重读最新的任务，若这一段还在跑就标 watchdogRetry 并落盘（同步一次读改写，不拿旧快照覆盖推进器的进度）。返回是否标上 */
  markRetry(id: string): boolean;
  now(): number;
}
/** 一个任务看一眼，返回做了什么（测试用） */
export async function watchOne(t: WorkTask, conf: WatchdogConf, io: WatchdogIO): Promise<"none" | "nudge" | "escalate"> {
  const now = io.now(), s = await io.state(t), v = verdictOf(s, now, conf), move = nextMove(v, t.watchdog, now);
  const mins = Math.floor((now - (s.lastActivityAt ?? now)) / 60_000);
  if (move === "nudge") {
    if (t.pipeline?.status === "running" && !io.markRetry(t.id)) return "none";
    io.patch(t.id, { watchdog: { ...(t.watchdog ?? {}), nudgedAt: new Date(now).toISOString() } });
    if (t.pipeline?.status === "running") {
      // 流水线：标记这一段是看门狗打断的，推进器据此重跑这一段，而不是当成「被人停掉」。
      // 扫描开头拿的是快照，中途推进器可能已经推进了——所以在 markRetry 里重读最新的再改；那一段已经结束就不打断
      await io.interrupt(t);
    } else if (isMainSession(t)) {
      await io.interrupt(t);
    } else {
      await io.interrupt(t);
      await io.send(t, NUDGE_TEXT(mins), `watchdog:${t.id}:${now}`);
    }
    log(`watchdog [${t.id}] ${mins} 分钟没动静，${isMainSession(t) ? "中断了这一轮（主会话不接话）" : "推了一把"}`);
  } else if (move === "escalate") {
    io.patch(t.id, { watchdog: { ...(t.watchdog ?? {}), escalatedAt: new Date(now).toISOString() } });
    io.escalate(t, v === "long-tool" ? `一条命令跑了 ${mins} 分钟还没结束` : `推过一把还是 ${mins} 分钟没动静`);
    log(`watchdog [${t.id}] 找人：${v}`);
  }
  return move;
}

let sweeping = false;
export async function sweepWatchdog(io?: WatchdogIO): Promise<number> {
  const conf = watchdogConfig(cfg.watchdog);
  if (!conf.enabled || sweeping) return 0;
  const list = loadTasks().filter((t) => t.engine && (t.status === "running" || isMainSession(t)));
  if (!list.length) return 0;
  sweeping = true; let n = 0;
  try {
    const x = io ?? realIO();
    for (const t of list) { const m = await watchOne(t, conf, x).catch((e) => { log(`watchdog [${t.id}]: ${e}`); return "none" as const; }); if (m !== "none") n++; }
  } finally { sweeping = false; }
  return n;
}
function realIO(): WatchdogIO {
  const svc = async (t: WorkTask) => (await import("./session-service.ts")).createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]);
  return {
    state: async (t) => (await svc(t)).state(t.id) as any,
    interrupt: async (t) => { await (await svc(t)).interrupt(t.id); },
    send: async (t, text, mutationId) => { await (await svc(t)).send(t.id, { text, images: [], clientMutationId: mutationId, solo: true }); },
    markRetry(id) {
      let ok = false;
      mutateTasks((tasks) => {
        const p = tasks.find((x) => x.id === id)?.pipeline, cur = p?.runs[p.runs.length - 1];
        if (p?.status === "running" && cur && !cur.endedAt) { cur.watchdogRetry = true; ok = true; }
        return tasks;
      });
      return ok;
    },
    escalate(t, why) {
      void (async () => {
        const { openAction } = await import("./actions.ts"), { notify } = await import("./notify.ts"), { taskLink } = await import("./util.ts");
        const { TASK_STUCK, optionsOf } = await import("./choice-options.ts");
        const title = stuckTitle(t as any);
        // 「中断本轮」= /api/dev/interrupt 同一条；「再等等」只关卡——escalatedAt 已记，一小时内 nextMove 不会再找人（choice-handlers.ts）
        openAction({ id: `watchdog:${t.id}`, kind: "decide", source: "dispatch", title, reason: `${why} · 要不要中断这一轮`, ref: { task_id: t.id }, options: optionsOf(TASK_STUCK) } as any, { revive: true });
        await notify(`⏳ ${title}\n${why}`, { source: "dispatch", level: "act", key: `watchdog:${t.id}`, link: taskLink(t.id) } as any);
      })().catch((e) => log(`watchdog escalate [${t.id}]: ${e}`));
    },
    patch: (id, p) => { updateTask(id, p); },
    now: () => Date.now(),
  };
}

// 看门狗推一把（P7，2026-11-03）。以前卡住只在今日页「注意力」里亮一下（attention.ts，8 分钟没动静），人不在就一直卡着。
// 现在：跑着的会话超过 stuckMinutes（缺省 8）没有任何动作、也没有正在跑的命令 → 推一把：
//   普通任务打断这一轮，接一句「汇报进度 / 提出需要的决定」。
// 推过还卡 → 开 Action + 通知人。在跑长命令的不推（那是在干活），超过 toolMinutes（缺省 30）才找人。
// 普通后台任务持续活跃但单轮连续运行超过 maxTurnMinutes（缺省 120，0 关闭）→ 开 Action 提示疑似长循环（不自动强杀），冷却 1 小时防刷屏。看门狗不杀进程。
// 主会话（Ownward 主会话 org-main、角色主会话 role-main）也看静默卡住：它们长期存在、任务状态一直是 exited，按「这一轮在跑」判，不触发 long-turn。
// 推一把 = 只中断这一轮，不接那句「汇报进度」——那句话发进主会话会多出一轮不对应任何人话的回合，结果投影不到主对话；
// 中断后由现有投影给那句话一个「被打断」的下文（主对话 / consult「没等到」），人可以重发。
import { cfg, log } from "./util.ts";
import { loadTasks, updateTask, type WorkTask } from "./dispatch.ts";

export const ESCALATE_COOLDOWN_MS = 3_600_000;

export interface WatchdogConf {
  enabled: boolean;
  stuckMs: number;
  toolMs: number;
  /** 单轮连续运行上限（ms）；0 表示关闭 */
  maxTurnMs: number;
}
export function watchdogConfig(raw: any): WatchdogConf {
  const pos = (v: unknown, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const nonNeg = (v: unknown, d: number) => {
    if (v === undefined || v === null || v === "") return d;
    const num = Number(v);
    return Number.isFinite(num) && num >= 0 ? num : d;
  };
  return {
    enabled: raw?.enabled !== false,
    stuckMs: pos(raw?.stuckMinutes, 8) * 60_000,
    toolMs: pos(raw?.toolMinutes, 30) * 60_000,
    maxTurnMs: nonNeg(raw?.maxTurnMinutes, 120) * 60_000,
  };
}
export interface WdSnapshot {
  turn?: string;
  lastActivityAt?: number;
  /** 本轮实际启动时刻（epoch ms）；严禁取任务创建时间 startedAt */
  turnStartedAt?: number;
  awaitingBackground?: boolean;
  pending?: unknown[];
  messages?: { role: string; name?: string; ts?: string }[];
}
export type Verdict = "ok" | "stuck" | "long-tool" | "long-turn";
export interface VerdictOptions {
  /** 排除长期常驻主会话（org-main / role-main）的 long-turn 判定 */
  excludeLongTurn?: boolean;
}
/** 最后一条是工具调用、后面还没有它的结果：在等命令跑完 */
export function toolInFlight(messages: readonly { role: string; name?: string }[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") return !String(m.name ?? "").startsWith("↳") && m.name !== "验证";
    if (m.role === "assistant" || m.role === "user") return false;
  }
  return false;
}
export function verdictOf(s: WdSnapshot, now: number, conf: WatchdogConf, opts: VerdictOptions = {}): Verdict {
  if (s.turn !== "running" || (s.pending ?? []).length) return "ok";
  if (s.lastActivityAt) {
    const idle = now - s.lastActivityAt;
    // 挂着等后台子代理汇报：和「命令在跑」同一档（toolMs）。8 分钟就打断会连后台任务一起停掉（2026-11-08 20261107-xjmi 实撞两次）
    if (s.awaitingBackground || toolInFlight(s.messages ?? [])) {
      if (idle > conf.toolMs) return "long-tool";
    } else if (idle > conf.stuckMs) {
      return "stuck";
    }
  }
  if (!opts.excludeLongTurn && conf.maxTurnMs > 0 && s.turnStartedAt && now - s.turnStartedAt > conf.maxTurnMs) {
    return "long-turn";
  }
  return "ok";
}
export interface WdRecord { nudgedAt?: string; escalatedAt?: string }
/** 推一把还是找人：一小时内推过还卡就找人（同一回找一次）；long-tool / long-turn 直接找人并冷却一小时防刷屏 */
export function nextMove(v: Verdict, r: WdRecord | undefined, now: number): "none" | "nudge" | "escalate" {
  if (v === "ok") return "none";
  if (v === "long-tool" || v === "long-turn") return r?.escalatedAt && now - Date.parse(r.escalatedAt) < ESCALATE_COOLDOWN_MS ? "none" : "escalate";
  const nudged = r?.nudgedAt ? Date.parse(r.nudgedAt) : 0;
  if (!nudged || now - nudged > ESCALATE_COOLDOWN_MS) return "nudge";
  return r?.escalatedAt && Date.parse(r.escalatedAt) >= nudged ? "none" : "escalate";
}
/** 主会话：长期存在，状态一直是 exited，不按任务状态筛 */
export const isMainSession = (t: Pick<WorkTask, "kind">) => t.kind === "org-main" || t.kind === "role-main";
/** 卡和通知上的名字 */
export function stuckTitle(t: Pick<WorkTask, "kind" | "title" | "task" | "roleId"> & { roleName?: string }, verdict?: Verdict): string {
  if (t.kind === "org-main") return "主助手这一轮卡住了";
  if (t.kind === "role-main") return `角色「${t.roleName || t.roleId || "?"}」的主会话卡住了`;
  const name = (t.title || t.task.split("\n")[0]).slice(0, 60);
  return verdict === "long-turn" ? `任务连续运行过久：${name}` : `任务卡住了：${name}`;
}
export const NUDGE_TEXT = (mins: number) => `（看门狗）你已经 ${mins} 分钟没有任何动作，这一轮被打断了。先汇报进度：做到哪了、卡在什么上；需要人决定的直接问，能接着做就接着做。`;

export interface WatchdogIO {
  state(t: WorkTask): Promise<WdSnapshot>;
  interrupt(t: WorkTask): Promise<void>;
  send(t: WorkTask, text: string, mutationId: string): Promise<void>;
  escalate(t: WorkTask, why: string, verdict?: Verdict): void;
  patch(id: string, p: Partial<WorkTask>): void;
  now(): number;
}
/** 一个任务看一眼，返回做了什么（测试用） */
export async function watchOne(t: WorkTask, conf: WatchdogConf, io: WatchdogIO): Promise<"none" | "nudge" | "escalate"> {
  const now = io.now(), s = await io.state(t);
  // 本轮启动时间优先级：Runner 投影出的当前轮 started 时刻 > 任务最近一次接单的 launchAcceptedAt；绝不退回任务首次创建时间 startedAt
  const launchAt = t.launchAcceptedAt ? Date.parse(t.launchAcceptedAt) : NaN;
  const turnStartedAt = Number.isFinite(s.turnStartedAt) && s.turnStartedAt! > 0
    ? s.turnStartedAt
    : (Number.isFinite(launchAt) && launchAt > 0 ? launchAt : undefined);
  const snap: WdSnapshot = turnStartedAt !== undefined && s.turnStartedAt !== turnStartedAt ? { ...s, turnStartedAt } : s;
  const v = verdictOf(snap, now, conf, { excludeLongTurn: isMainSession(t) });
  const move = nextMove(v, t.watchdog, now);
  const idleMins = Math.floor((now - (s.lastActivityAt ?? now)) / 60_000);
  if (move === "nudge") {
    io.patch(t.id, { watchdog: { ...(t.watchdog ?? {}), nudgedAt: new Date(now).toISOString() } });
    if (isMainSession(t)) {
      await io.interrupt(t);
    } else {
      await io.interrupt(t);
      await io.send(t, NUDGE_TEXT(idleMins), `watchdog:${t.id}:${now}`);
    }
    log(`watchdog [${t.id}] ${idleMins} 分钟没动静，${isMainSession(t) ? "中断了这一轮（主会话不接话）" : "推了一把"}`);
  } else if (move === "escalate") {
    io.patch(t.id, { watchdog: { ...(t.watchdog ?? {}), escalatedAt: new Date(now).toISOString() } });
    const why = v === "long-turn"
      ? `本轮已连续运行 ${Math.floor((now - (turnStartedAt ?? now)) / 60_000)} 分钟，疑似陷入长循环`
      : v === "long-tool"
        ? `一条命令跑了 ${idleMins} 分钟还没结束`
        : `推过一把还是 ${idleMins} 分钟没动静`;
    io.escalate(t, why, v);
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
    escalate(t, why, verdict) {
      void (async () => {
        const { openAction } = await import("./actions.ts"), { notify } = await import("./notify.ts"), { taskLink } = await import("./util.ts");
        const { TASK_STUCK, optionsOf } = await import("./choice-options.ts");
        const title = stuckTitle(t as any, verdict);
        // 「中断本轮」= /api/dev/interrupt 同一条；「再等等」关卡并刷新冷却——escalatedAt 已记，一小时内 nextMove 不会再找人（choice-handlers.ts）
        openAction({ id: `watchdog:${t.id}`, kind: "decide", source: "dispatch", title, reason: `${why} · 要不要中断这一轮`, ref: { task_id: t.id }, options: optionsOf(TASK_STUCK) } as any, { revive: true });
        await notify(`⏳ ${title}\n${why}`, {
          source: "dispatch",
          level: "act",
          key: `watchdog:${t.id}`,
          taskId: t.id,
          ...(t.roomId ? { roomId: t.roomId, route: `/?tab=work&item=${encodeURIComponent(`room:${t.roomId}`)}` } : { route: `/?tab=work&item=${encodeURIComponent(t.id)}` }),
          link: t.roomId ? `${taskLink(t.id).split("?")[0]}?tab=work&item=${encodeURIComponent(`room:${t.roomId}`)}` : taskLink(t.id),
        });
      })().catch((e) => log(`watchdog escalate [${t.id}]: ${e}`));
    },
    patch: (id, p) => { updateTask(id, p); },
    now: () => Date.now(),
  };
}

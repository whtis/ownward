// 长会话轮间自动压缩（双上限：min(模型窗口 × compactWindowPercent%, 引擎绝对上限)）。
// Runner 会话按绝对上限 + 窗口比例共同约束：既避免 1M 窗口按纯百分比拖到 85 万才压（生产曾烧出 9600 万输入 token），
// 也避免 128k/200k 小窗口按纯绝对值追不上引擎原生压缩。
// 轮间 /compact 覆盖 Claude / Antigravity / CodeBuddy（agy / codebuddy 须在 commands 中宣告支持 compact）；
// Codex 走无状态 exec，由 Runner 启动时透传 `--config model_auto_compact_token_limit` 接入同一套配置。
// 只压 Ownward 持有输入权、空闲（没在跑、没排队、没审批）的会话。
import { cfg, log } from "./util.ts";
import { loadTasks, updateTask, type WorkTask } from "./dispatch.ts";
import { appendCompactEvent } from "./insights/mcp-log.ts";
import {
  compactConfig,
  compactProviderFromMode,
  compactThresholdFor,
  ORG_MAIN_COMPACT_AT_TOKENS,
  type CompactConf,
} from "./compact-policy.ts";

export { compactConfig, compactThresholdFor, ORG_MAIN_COMPACT_AT_TOKENS, type CompactConf };
const AGAIN_AFTER_MS = 15 * 60_000;
export interface CompactState {
  turn?: string;
  queued?: unknown[];
  pending?: unknown[];
  ctxTokens?: number;
  ctxWindow?: number;
  control?: string;
  providerId?: string;
  commands?: string[];
}
/** 纯判定：这一刻该不该压 */
export function shouldCompact(
  s: CompactState,
  t: Pick<WorkTask, "lastCompactAt" | "lastCompactCtx" | "kind"> & { mode?: WorkTask["mode"] },
  conf: CompactConf,
  now = Date.now(),
): boolean {
  const providerId = s.providerId ?? compactProviderFromMode(t.mode);
  const threshold = compactThresholdFor({ kind: t.kind, providerId, ctxWindow: s.ctxWindow }, conf);
  if (threshold <= 0) return false;
  if ((s.control ?? "ownward") !== "ownward" || s.turn === "running" || (s.queued ?? []).length || (s.pending ?? []).length) return false;
  // agy / codebuddy 会话只在已宣告支持 compact 斜杠命令时才自动发 /compact，避免不支持时发成普通消息
  if ((providerId === "agy" || providerId === "codebuddy") && (!Array.isArray(s.commands) || !s.commands.includes("compact"))) return false;
  if ((s.ctxTokens ?? 0) < threshold) return false;
  // 压完之后上下文数字不会马上变：/compact 那一轮不报新的用量，要等下一轮真对话才刷新（2026-11-03 实测）。
  // 数字还是压的时候那个 = 这之后没有新对话，不再压；不然空闲会话每 15 分钟就白压一次。
  // 容差：只跳过 [lastCompactCtx, lastCompactCtx×1.05] 这一段——agy 的 /compact 那一轮会再报一次压缩前的占用
  // （比记下的略大几千，2026-12-01 实测 +1%~+2%）。比它小 = 压缩后的新读数，照常判；涨过 5% = 又聊了不少还没压下去，值得再压
  const ctx = s.ctxTokens ?? 0;
  if (t.lastCompactCtx !== undefined && ctx >= t.lastCompactCtx && ctx <= t.lastCompactCtx * 1.05) return false;
  return !t.lastCompactAt || now - (Date.parse(t.lastCompactAt) || 0) > AGAIN_AFTER_MS;
}
/** 候选：Claude / Antigravity / CodeBuddy 后台会话、最近一天动过（主会话长期存在，一直算）；Codex 走启动参数透传、pi 走原生压缩。
 *  顺序：主会话在前，其余按最近活动倒序——每轮巡检只发前几个（MAX_PER_SWEEP），最可能被接着用的先压 */
export function compactCandidates(tasks: readonly WorkTask[], now = Date.now()): WorkTask[] {
  const isMain = (t: WorkTask) => t.kind === "role-main" || t.kind === "org-main";
  const lastAt = (t: WorkTask) => Date.parse(t.endedAt || t.startedAt) || 0;
  return tasks.filter((t) => t.engine && (t.mode === "claude-bg" || t.mode === "agy-bg" || t.mode === "codebuddy-bg")
    && (isMain(t) || t.status === "running" || now - lastAt(t) < 86_400_000))
    .sort((a, b) => Number(isMain(b)) - Number(isMain(a)) || lastAt(b) - lastAt(a));
}
/** 每轮（120s）最多发几次 /compact：每次压缩都是一整轮大上下文模型调用（agy 还要冷起一个 acp 进程），
 *  2026-12-01 上线首轮一口气给 10 个 30–48 万上下文的 agy 会话同时发了 /compact——额度和本机负载都扛不住这种齐射 */
export const MAX_COMPACT_PER_SWEEP = 2;

let sweeping = false;
export async function sweepCompaction(io?: { state(t: WorkTask): Promise<CompactState>; compact(t: WorkTask, mutationId: string): Promise<void>; now?: () => number }): Promise<number> {
  if (sweeping) return 0;
  const conf = compactConfig(cfg.engine);
  if (!conf.enabled) return 0;
  const list = compactCandidates(loadTasks());
  if (!list.length) return 0;
  sweeping = true; let n = 0;
  const real = io ?? {
    async state(t: WorkTask) { const { createSessionService } = await import("./session-service.ts"); return await createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]).state(t.id) as any; },
    async compact(t: WorkTask, mutationId: string) { const { createSessionService } = await import("./session-service.ts"); await createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]).send(t.id, { text: "/compact", images: [], clientMutationId: mutationId, solo: true }); },
  };
  try {
    for (const t of list) {
      if (n >= MAX_COMPACT_PER_SWEEP) break;
      const now = (io?.now ?? Date.now)();
      let s: CompactState;
      try { s = await real.state(t); } catch { continue; }
      if (!shouldCompact(s, t, conf, now)) continue;
      // 发送前只落冷却时间戳 lastCompactAt（避免失败/结果未知时 15 分钟内刷屏）；
      // 确认发出去后再落 lastCompactCtx——否则发送失败会把同一个 ctxTokens 永久锁死，过了冷却期也不再重试。
      updateTask(t.id, { lastCompactAt: new Date(now).toISOString() });
      try {
        await real.compact(t, `compact:${t.id}:${now}`);
        updateTask(t.id, { lastCompactCtx: s.ctxTokens });
        appendCompactEvent({ at: new Date(now).toISOString(), taskId: t.id, ctxTokens: s.ctxTokens ?? 0, source: "auto" });
        n++;
        const providerId = s.providerId ?? compactProviderFromMode(t.mode);
        const threshold = compactThresholdFor({ kind: t.kind, providerId, ctxWindow: s.ctxWindow }, conf);
        const winHint = s.ctxWindow ? `，窗口 ${s.ctxWindow}` : "";
        log(`compact [${t.id}] (${providerId ?? "unknown"}) 上下文 ${s.ctxTokens} ≥ ${threshold}${winHint}，已发 /compact`);
      }
      catch (e) { log(`compact [${t.id}] 没发出去：${e instanceof Error ? e.message : e}`); }
    }
  } finally { sweeping = false; }
  return n;
}

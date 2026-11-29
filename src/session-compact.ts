// 长会话按绝对 token 压缩（P3，2026-11-03）。Runner 会话以前没有自动压缩（只有旧引擎有，还按窗口 85%：1M 窗口要到 85 万才压，
// 生产上 voice-bot 两个会话一天跑到 90 万上下文、9600 万累计输入 token）。现在：空闲的 Claude 会话上下文超过 engine.compactAtTokens
// （缺省 20 万）就发一次 /compact——CLI 自己压，压完同一会话接着用，结论和代码都还在。
// 只压 Ownward 持有输入权、空闲（没在跑、没排队、没审批）的；跑着的流水线不碰（每段本来就 /new）。
import { cfg, log } from "./util.ts";
import { loadTasks, updateTask, type WorkTask } from "./dispatch.ts";

export interface CompactConf { enabled: boolean; atTokens: number }
export function compactConfig(raw: any): CompactConf {
  const n = Number(raw?.compactAtTokens);
  return { enabled: raw?.autoCompact !== false, atTokens: Number.isFinite(n) && n >= 0 ? n : 200_000 };
}
const AGAIN_AFTER_MS = 15 * 60_000;
export interface CompactState { turn?: string; queued?: unknown[]; pending?: unknown[]; ctxTokens?: number; control?: string }
/** 纯判定：这一刻该不该压 */
export function shouldCompact(s: CompactState, t: Pick<WorkTask, "lastCompactAt" | "lastCompactCtx">, conf: CompactConf, now = Date.now()): boolean {
  if (!conf.enabled || conf.atTokens <= 0) return false;
  if ((s.control ?? "ownward") !== "ownward" || s.turn === "running" || (s.queued ?? []).length || (s.pending ?? []).length) return false;
  if ((s.ctxTokens ?? 0) < conf.atTokens) return false;
  // 压完之后上下文数字不会马上变：/compact 那一轮不报新的用量，要等下一轮真对话才刷新（2026-11-03 实测）。
  // 数字还是压的时候那个 = 这之后没有新对话，不再压；不然空闲会话每 15 分钟就白压一次
  if (t.lastCompactCtx !== undefined && s.ctxTokens === t.lastCompactCtx) return false;
  return !t.lastCompactAt || now - (Date.parse(t.lastCompactAt) || 0) > AGAIN_AFTER_MS;
}
/** 候选：Claude 后台会话、最近一天动过（主会话长期存在，一直算），跑着的流水线除外 */
export function compactCandidates(tasks: readonly WorkTask[], now = Date.now()): WorkTask[] {
  return tasks.filter((t) => t.engine && t.mode === "claude-bg" && !(t.pipeline?.status === "running")
    && (t.kind === "role-main" || t.kind === "org-main" || t.status === "running" || now - (Date.parse(t.endedAt || t.startedAt) || 0) < 86_400_000));
}

let sweeping = false;
export async function sweepCompaction(io?: { state(t: WorkTask): Promise<CompactState>; compact(t: WorkTask, mutationId: string): Promise<void>; now?: () => number }): Promise<number> {
  if (sweeping) return 0;
  const conf = compactConfig(cfg.engine);
  if (!conf.enabled || conf.atTokens <= 0) return 0;
  const list = compactCandidates(loadTasks());
  if (!list.length) return 0;
  sweeping = true; let n = 0;
  const real = io ?? {
    async state(t: WorkTask) { const { createSessionService } = await import("./session-service.ts"); return await createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]).state(t.id) as any; },
    async compact(t: WorkTask, mutationId: string) { const { createSessionService } = await import("./session-service.ts"); await createSessionService(t.id, [t.cwd, ...(t.extraDirs ?? [])]).send(t.id, { text: "/compact", images: [], clientMutationId: mutationId, solo: true }); },
  };
  try {
    for (const t of list) {
      const now = (io?.now ?? Date.now)();
      let s: CompactState;
      try { s = await real.state(t); } catch { continue; }
      if (!shouldCompact(s, t, conf, now)) continue;
      // 先记再发：发送结果未知也不会 15 分钟内再压一次
      updateTask(t.id, { lastCompactAt: new Date(now).toISOString(), lastCompactCtx: s.ctxTokens });
      try { await real.compact(t, `compact:${t.id}:${now}`); n++; log(`compact [${t.id}] 上下文 ${s.ctxTokens} ≥ ${conf.atTokens}，已发 /compact`); }
      catch (e) { log(`compact [${t.id}] 没发出去：${e instanceof Error ? e.message : e}`); }
    }
  } finally { sweeping = false; }
  return n;
}

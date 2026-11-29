// 面板「改动 · 本轮」：按轮的精确改动（GET /api/dev/repo/turns?id= 与 /api/dev/repo/diff?id=&turn=<commandId>；契约 src/contract/work.ts
// DevRepoTurnsResponse / DevRepoTurnDiffResponse，实现 src/turn-snapshots.ts）。只被 Drawer.tsx 引用，跟着面板的懒加载 chunk 走，不进 main.js。
//
// 对话段 → 轮：按时间窗对，不按下标对（排队合并会让一轮里有多条 user 消息，接力轮会让下标错位）——
//   取这一段第一条 user 消息的 ts，找 startedAt 落在 [ts − 5s, 下一段首条 user 的 ts) 里最早的那一轮。
// 对不上 / 这一轮 unavailable / 单轮 diff 回 400 TURN_DIFF_UNAVAILABLE → 退回旧兜底（会话里认出的编辑 × 任务 diff），并写明是推测（规则 9）。
// 老 daemon 没有这个接口（404 / 非 JSON / 没有 turns 数组）→ 静默退回，不报错。
import { signal } from "@preact/signals";
import { getJSON, type ApiError } from "../api.ts";
import { parseUnifiedDiff, type DiffFile } from "../conversation/diff.ts";
import type { Msg } from "../conversation/fold.ts";
import type { Segment } from "../conversation/split.ts";

/** src/contract/work.ts DevRepoTurnFile / DevRepoTurn 的手抄子集 */
export type TurnFile = { path: string; add: number; del: number; status: string };
export type TurnSummary = { n: number; commandId: string; startedAt: string; endedAt?: string; files: TurnFile[]; add: number; del: number; complete: boolean; unavailable?: string };

export const MATCH_SLACK_MS = 5_000;

const tsOf = (m: Msg | undefined) => { const v = Date.parse(m?.ts || ""); return Number.isFinite(v) ? v : null; };
/** 一段第一条 user 消息的时间（段首之前并进来的系统消息不算）；没有 / 时间戳坏了 = null */
export function firstUserTs(msgs: Msg[], seg: Pick<Segment, "main"> | undefined): number | null {
  for (const i of seg?.main || []) if (msgs[i]?.role === "user") return tsOf(msgs[i]);
  return null;
}

/** 第 k 段对应哪一轮：startedAt ∈ [本段首条 user ts − 5s, 下一段首条 user ts)；窗口里有几轮取最早的；对不上 = null */
export function turnForSegment(msgs: Msg[], segs: Pick<Segment, "main">[], k: number, turns: TurnSummary[] | null | undefined): TurnSummary | null {
  if (!turns?.length || k < 0 || k >= segs.length) return null;
  const from = firstUserTs(msgs, segs[k]);
  if (from === null) return null;
  let to = Infinity;
  for (let j = k + 1; j < segs.length; j++) { const v = firstUserTs(msgs, segs[j]); if (v !== null) { to = v; break; } }
  let best: TurnSummary | null = null, bestAt = Infinity;
  for (const tr of turns) {
    const at = Date.parse(tr.startedAt || "");
    if (!Number.isFinite(at) || at < from - MATCH_SLACK_MS || at >= to) continue;
    if (at < bestAt) { best = tr; bestAt = at; }
  }
  return best;
}

/** unavailable / 400 的原因 → 人话（i18n 键，调用方 t()） */
export function unavailableText(code: string): string {
  if (/^(START|END)_SNAPSHOT_MISSING$/.test(code)) return "快照缺失";
  if (code === "CWD_MISSING") return "工作目录已不存在";
  if (code === "TREE_GONE") return "对象已被清理";
  if (code === "TURN_DIFF_UNAVAILABLE") return "没有可比的快照";
  if (code === "NOT_GIT") return "不是 git 仓库";
  if (code === "GIT_TIMEOUT") return "读 git 超时";
  return "快照没拍成";
}

/** 本轮页怎么画：exact = 用这一轮的 files；guess = 退回推测（reason 是已经映射好的人话键，空 = 只是没对上 / 接口没有） */
export type TurnView = { mode: "exact"; turn: TurnSummary } | { mode: "guess"; reason: string };
export function turnView(turn: TurnSummary | null, diffErrorCode = ""): TurnView {
  if (!turn) return { mode: "guess", reason: "" };
  if (turn.unavailable) return { mode: "guess", reason: unavailableText(turn.unavailable) };
  if (diffErrorCode === "TURN_DIFF_UNAVAILABLE") return { mode: "guess", reason: unavailableText(diffErrorCode) };
  return { mode: "exact", turn };
}

/** 面板读的那一份：第 k 段 × 缓存里的 turns × 缓存里的单轮 diff 错误码。turns 还没拉回来 = null（载入中） */
export function turnViewFor(msgs: Msg[], segs: Pick<Segment, "main">[], k: number, sessionId: string): TurnView | null {
  const te = turnsOf(sessionId);
  if (!te) return null;
  const tr = turnForSegment(msgs, segs, k, te.turns);
  return turnView(tr, tr ? turnDiffOf(sessionId, tr.commandId)?.code || "" : "");
}

/* ---------------- 缓存（照 repo-state.ts：signal + 按会话 id；key 一变就重拉） ---------------- */
/** turns = null：接口不可用（老 daemon / 任务不存在 / 连不上）——静默退回旧兜底 */
export type TurnsEntry = { key: string; turns: TurnSummary[] | null };
export const turnsState = signal<Record<string, TurnsEntry>>({});
const inflight = new Map<string, Promise<void>>();

export function turnsOf(sessionId: string): TurnsEntry | null { return turnsState.value[sessionId] || null; }

export function loadTurns(sessionId: string, key: string): Promise<void> {
  if (!sessionId) return Promise.resolve();
  if (turnsState.peek()[sessionId]?.key === key) return Promise.resolve();
  const fk = `${sessionId}\n${key}`, running = inflight.get(fk);
  if (running) return running;
  const put = (turns: TurnSummary[] | null) => { turnsState.value = { ...turnsState.peek(), [sessionId]: { key, turns } }; };
  const p = getJSON<{ ok?: boolean; turns?: unknown }>(`/api/dev/repo/turns?id=${encodeURIComponent(sessionId)}`)
    .then((r) => put(r && r.ok === true && Array.isArray(r.turns) ? (r.turns as TurnSummary[]) : null), () => put(null))
    .finally(() => inflight.delete(fk));
  inflight.set(fk, p);
  return p;
}

/** 单轮 diff：code = 服务端 errorCode（TURN_DIFF_UNAVAILABLE 时整页退回推测）；err = 其它失败的原话（在文件行下面照实写） */
export type TurnDiffEntry = { key: string; files: DiffFile[]; err: string; code: string };
export const turnDiffState = signal<Record<string, TurnDiffEntry>>({});
/** 单轮 diff 什么时候要重拉：结束了的轮不会再变；还在跑的跟着 liveKey（仓库读数 / 段数）走 */
export const turnDiffKey = (tr: Pick<TurnSummary, "complete" | "endedAt">, liveKey: string) => tr.complete ? `done|${tr.endedAt || ""}` : `live|${liveKey}`;
export function turnDiffOf(sessionId: string, commandId: string): TurnDiffEntry | null { return turnDiffState.value[`${sessionId}|${commandId}`] || null; }

export function loadTurnDiff(sessionId: string, tr: TurnSummary, key: string): Promise<void> {
  const slot = `${sessionId}|${tr.commandId}`;
  if (turnDiffState.peek()[slot]?.key === key) return Promise.resolve();
  const fk = `${slot}\n${key}`, running = inflight.get(fk);
  if (running) return running;
  const put = (e: Omit<TurnDiffEntry, "key">) => { turnDiffState.value = { ...turnDiffState.peek(), [slot]: { key, ...e } }; };
  const p = getJSON<{ ok?: boolean; text?: string; files?: unknown; msg?: string; errorCode?: string }>(`/api/dev/repo/diff?id=${encodeURIComponent(sessionId)}&turn=${encodeURIComponent(tr.commandId)}`)
    .then((r) => {
      if (r && r.ok === true && Array.isArray(r.files)) put({ files: parseUnifiedDiff(r.text || ""), err: "", code: "" });
      else put({ files: [], err: String(r?.msg || "diff 获取失败"), code: String(r?.errorCode || "") });
    }, (e) => {
      const err = e as ApiError;
      let env: { msg?: string; errorCode?: string } = {};
      try { env = JSON.parse(err.body || "{}"); } catch { /* 纯文本错误 */ }
      put({ files: [], err: env.msg || err.message || "diff 获取失败", code: env.errorCode || "" });
    })
    .finally(() => inflight.delete(fk));
  inflight.set(fk, p);
  return p;
}

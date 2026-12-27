import type { AssistantState } from "../types.ts";
import { asThreadState, isThreadArchived, threadTaskIds, visibleTurnControls, type Thread } from "./model.ts";

/**
 * 唯一目标要按整个话题判定，触发动作则限本轮发言（或本次选角色的 ask）。
 * 等编排轮结束再认定单派，避免第二个派发尚未落盘时抢先跳走。
 */
export function singleHandoffTarget(g: Thread, st: AssistantState, id: string): string | undefined {
  if (!id || isThreadArchived(g, st) || st.breaker) return;
  const turn = g.turns.at(-1);
  if (!turn || turn.user?.quote || !turn.items.some((m) =>
    (m.dispatch && (turn.user?.id === id || m.resolves === id)) ||
    (m.roleProposal?.id === id && m.roleProposal.status === "dispatched" && m.roleProposal.taskId))) return;
  const tasks = threadTaskIds(g);
  if (tasks.length !== 1 || turn.items.some((m) => m.error)) return;
  const turns = new Set(g.turns.map((x) => x.key));
  if (visibleTurnControls(st, turns).length || st.busy?.some((key) => turns.has(key))) return;
  if (g.items.some((m) => m.roleProposal?.status === "preparing")) return;
  const state = asThreadState(g, st).key;
  return state === "run" || state === "done" ? tasks[0] : undefined;
}

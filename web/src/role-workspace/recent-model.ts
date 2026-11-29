// 快捷切换的纯排序 / 投影（只给 QuickMenu 用，跟着那个按需 chunk 走，不进首屏）。
// 顺序只认人主动打开过的（MRU）；还没有访问记录时按 lastAt 给候选。role-main 永不占位。
import type { WorkItem } from "../types.ts";
import { recentAsItem } from "../work/list-model.ts";
import type { RoleSession } from "./types.ts";

/** 快捷切换最多几件（角色聊天另算，固定第一行）。 */
export const RECENT_LIMIT = 5;

export function orderRecentIds(mru: readonly string[], candidates: readonly { id: string; lastAt: number }[], limit = RECENT_LIMIT): string[] {
  const ids = new Set(candidates.map((c) => c.id));
  const picked = mru.filter((id) => ids.has(id));
  if (picked.length) return picked.slice(0, limit);
  return [...candidates]
    .sort((a, b) => b.lastAt - a.lastAt || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1))
    .map((c) => c.id)
    .slice(0, limit);
}

export function recentOrder(mru: readonly string[], rows: readonly RoleSession[], mainTaskId: string, limit = RECENT_LIMIT): string[] {
  return orderRecentIds(mru, rows.filter((row) => row.id !== mainTaskId && row.kind !== "role-main"), limit);
}

/** 第一次种列表用的 id：已访问的排前面，再用未归档候选按 lastAt 补足。主会话（mainTaskId / role-main 行）
 *  先剔掉再截最近 5 个——不然 main 最新时会白占一个名额，只剩 4 个独立事项。 */
export function seedIdsFor(mru: readonly string[], rows: readonly RoleSession[], mainTaskId: string, limit = RECENT_LIMIT): string[] {
  const mainIds = new Set(rows.filter((row) => row.kind === "role-main").map((row) => row.id));
  const eligible = rows.filter((row) => row.id !== mainTaskId && row.kind !== "role-main").sort((a, b) => b.lastAt - a.lastAt);
  const visited = mru.filter((id) => id !== mainTaskId && !mainIds.has(id));
  return [...new Set([...visited, ...eligible.map((row) => row.id)])].slice(0, limit);
}

export interface QuickEntry { item: WorkItem; current: boolean }

/** 下拉里的行：标题 / 状态来自看板投影（有就覆盖），当前项标出来。
 *  extra = 不在候选页里、但已按 id 补齐并确认过角色归属与未归档的已访问任务。 */
export function quickEntries(rows: readonly RoleSession[], board: readonly WorkItem[], current: WorkItem | null, mainTaskId: string, mru: readonly string[], extra: readonly WorkItem[] = [], limit = RECENT_LIMIT): QuickEntry[] {
  const byId = new Map<string, WorkItem>();
  for (const row of rows) byId.set(row.id, recentAsItem(row));
  for (const it of board) if (byId.has(it.id)) byId.set(it.id, it);
  const mainIds = new Set(rows.filter((row) => row.kind === "role-main").map((row) => row.id));
  for (const it of extra) if (it.kind === "task" && !mainIds.has(it.id)) byId.set(it.id, it);
  if (current && current.kind === "task" && byId.has(current.id)) byId.set(current.id, current);
  const candidates = [...byId.values()].filter((it) => it.id !== mainTaskId && !mainIds.has(it.id));
  return orderRecentIds(mru, candidates, limit).flatMap((id) => {
    const item = byId.get(id);
    return item ? [{ item, current: current?.id === id }] : [];
  });
}

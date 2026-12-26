// 会话看板只投影 work + pending，打开时不读会话详情、不改未读。跨日沿用服务端窗口，
// 进行中、待决策和置顶不按「今天」截断。已读只决定结果是否仍属「新结果」。
import type { DecisionView } from "../types.ts";
import type { WorkItemX as WorkItem } from "../work/list-model.ts";
import { resolvePinnedItems } from "../work/triage-model.ts";
import { unmappedQueue } from "../work/needs-you.ts";
import type { PinnedView } from "../work/task-types.ts";
import { prFollowup } from "../work/pr-tracking.ts";

export const BOARD_VIEWS = ["active", "waiting", "failed", "review", "running", "external", "pinned", "read"] as const;
export type BoardView = typeof BOARD_VIEWS[number];
type Status = Exclude<BoardView, "active">;
export type BoardRow = {
  id: string; item?: WorkItem; state: Status; pinned: boolean; at: number;
  requests: DecisionView[]; waiting: number;
};
export type BoardGroup = { id: string; parent?: WorkItem; rows: BoardRow[] };

function compare(a: BoardRow, b: BoardRow) {
  // 仅这类请求缺少可回跳的原会话，优先给它们留出原地处理入口。
  return Number(b.requests[0]?.workItemId === null) - Number(a.requests[0]?.workItemId === null)
    || BOARD_VIEWS.indexOf(a.state) - BOARD_VIEWS.indexOf(b.state)
    || (a.state === "waiting" ? a.at - b.at : b.at - a.at);
}

export function boardMatches(row: BoardRow, view: BoardView) {
  if (view === "active") return row.state !== "read";
  if (view === "pinned") return row.pinned;
  return row.state === view;
}

/** 一条请求只能落到一个执行会话。thread 的请求属于当前轮，旧轮不能重复承接；
 *  Decision 比 work 先到、或三天窗口外仍有拍板时，也给原任务保留入口。 */
function indexRequests(pool: WorkItem[], decisions: readonly DecisionView[]) {
  const target = new Map<string, WorkItem>(), explicit = new Map<string, WorkItem>();
  for (const it of pool) {
    for (const id of it.decisionIds || []) explicit.set(id, it);
    const sid = it.links?.sessionId || it.id, prev = target.get(sid);
    if (!prev || (it.links?.threadIndex ?? -1) > (prev.links?.threadIndex ?? -1) || (
      it.links?.threadIndex === prev.links?.threadIndex && it.lastAt > prev.lastAt
    )) target.set(sid, it);
    if (it.id !== sid) target.set(it.id, it);
  }
  const byItem = new Map<string, DecisionView[]>(), used = new Set<string>();
  for (const d of decisions) {
    if (d.state !== "pending" || used.has(d.id)) continue;
    used.add(d.id);
    const owner = explicit.get(d.id) || target.get(d.taskId) || target.get(d.sessionId);
    const id = d.workItemId === null ? unmappedQueue(d) : d.workItemId || owner?.id || d.taskId || d.sessionId;
    if (!id) continue;
    const list = byItem.get(id) || [];
    list.push(d);
    byItem.set(id, list);
  }
  for (const list of byItem.values()) list.sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
  return byItem;
}

export function sessionBoard(items: readonly WorkItem[], pending: readonly DecisionView[], pins: readonly PinnedView[] = [], roomsEnabled = false) {
  const pool = items.filter((it) => it.kind !== "pr" && !it.unjudged && (roomsEnabled || (!it.room && !it.id.startsWith("room:"))));
  const pinned = resolvePinnedItems(pool, pins, { includeCc: false, roomsEnabled });
  pool.push(...pinned.items.filter((it) => it.unjudged));
  const requests = indexRequests(pool, pending);
  const byId = new Map(pool.map((it) => [it.id, it]));
  const childStatuses = new Map<string, Set<string>>();
  for (const it of pool) {
    const root = it.collaboration?.rootTaskId;
    if (!root || it.id === root) continue;
    const statuses = childStatuses.get(root) || new Set();
    statuses.add(it.column);
    if (it.pending || requests.has(it.id) || it.failed || it.nodes.some((n) => n.state === "failed")) statuses.add("needs-you");
    childStatuses.set(root, statuses);
  }

  const groups = new Map<string, BoardGroup>();
  for (const id of new Set([...byId.keys(), ...requests.keys()])) {
    if (!roomsEnabled && id.startsWith("room:")) continue;
    const it = byId.get(id), c = it?.collaboration, children = childStatuses.get(id);
    const ds = requests.get(id) || [], isPinned = pinned.claimedIds.has(id);
    // 父行的列、未读和失败可能来自孩子。恢复它自己的状态；子项缺失时保留唯一异常入口。
    const delegated = !!it && !!children?.has(it.column) && c?.ownColumn !== undefined && c.ownColumn !== it.column;
    const column = delegated ? c?.ownColumn : it?.column;
    const failed = (delegated ? c?.ownFailed : it?.failed) || (!delegated && it?.nodes.some((n) => n.state === "failed"));
    const waiting = Math.max(ds.length, it?.pending || 0, column === "needs-you" && !failed ? 1 : 0);
    const seen = (c?.ownSeen ?? it?.seen) && !it?.manualUnread;
    const state: Status = waiting ? "waiting" : failed ? "failed" : column === "running" ? "running"
      : prFollowup(it?.prTracking) ? "external" : !seen ? "review" : isPinned ? "pinned" : "read";
    // 多派发助手话题是事项入口，派发回执和转述不再计一次结果；话题自己仍在问或执行则保留。
    if (it?.kind === "ask" && children && (state === "review" || state === "read") && !it.manualUnread) continue;
    if (it?.automated && !isPinned && !waiting && !failed && !it.manualUnread) continue;

    const root = c?.rootTaskId || (it?.family?.key ? "family:" + it.family.key : id);
    const group = groups.get(root) || { id: root, parent: c ? byId.get(root) : undefined, rows: [] as BoardRow[] };
    group.rows.push({ id, item: it, state, pinned: isPinned, requests: ds, waiting,
      at: Date.parse(ds[0]?.requestedAt || "") || (it?.unjudged ? 0 : it?.lastAt || 0) });
    groups.set(root, group);
  }
  const all = [...groups.values()];
  for (const group of all) group.rows.sort(compare);
  all.sort((a, b) => compare(a.rows[0], b.rows[0]));
  const rows = all.flatMap((g) => g.rows);
  const counts = Object.fromEntries(BOARD_VIEWS.map((view) => [view, rows.filter((r) => boardMatches(r, view)).length])) as Record<BoardView, number>;
  const waiting = rows.reduce((n, r) => n + r.waiting, 0);
  return { groups: all, counts, waiting };
}

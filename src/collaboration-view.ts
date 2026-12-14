// 协作只投影事实，不把子任务退出或模型回报升级为验收/上线。
import type { WorkTask } from "./dispatch.ts";
import type { MainRequest } from "./agent-mcp.ts";
import type { WorkItem, WorkSeenStore } from "./work-items.ts";

export type CollaborationState = "running" | "waiting" | "reported" | "ended" | "failed" | "unknown" | "missing";
export interface CollaborationNode {
  id: string; taskId: string | null; parentTaskId: string | null; depth: number;
  title: string; roleName: string; purpose: "work" | "review" | "research";
  state: CollaborationState; summary: string; prUrl: string;
}
export interface CollaborationView {
  rootTaskId: string; nodes: CollaborationNode[]; truncated: boolean;
  running: number; needsAttention: number; reported: number; lastAt: number;
}
export function collaborationView(taskId: string, tasks: readonly WorkTask[], requests: readonly MainRequest[], cards: readonly WorkItem[] = []): CollaborationView | null {
  const selected = tasks.find((t) => t.id === taskId);
  if (!selected || selected.kind === "org-main") return null;
  const rootTaskId = selected.delegation?.rootTaskId || selected.id;
  const byId = new Map(tasks.map((t) => [t.id, t])), byCard = new Map(cards.map((c) => [c.id, c]));
  const byRequest = new Map(requests.filter((r) => r.taskId).map((r) => [r.taskId!, r]));
  const nodes: CollaborationNode[] = [], visited = new Set<string>();
  const queue: { id: string; parentTaskId: string | null; depth: number; request?: MainRequest }[] = [{ id: rootTaskId, parentTaskId: null, depth: 0 }];
  let truncated = false;
  while (queue.length) {
    if (nodes.length >= 33) { truncated = true; break; }
    const entry = queue.shift()!;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    const task = byId.get(entry.id), request = entry.request || byRequest.get(entry.id), card = byCard.get(entry.id);
    const ownColumn = card?.collaboration?.ownColumn ?? card?.column;
    const ownFailed = card?.collaboration?.ownFailed ?? card?.failed;
    let state: CollaborationState = !task ? request?.outcome === "failed" ? "failed" : "missing"
      : task.uncertain ? "unknown"
      : ownColumn === "needs-you" ? ownFailed ? "failed" : "waiting"
      : ownColumn === "running" || task.status === "running" ? "running"
      : request?.outcome === "unknown" ? "unknown"
      : request?.outcome && request.outcome !== "done" ? "failed"
      : task.exitCode !== undefined && task.exitCode !== 0 ? "failed"
      : request?.outcome === "done" ? "reported" : "ended";
    nodes.push({
      id: entry.id, taskId: task?.id ?? null, parentTaskId: entry.parentTaskId, depth: entry.depth,
      title: (task?.title || task?.task || request?.text || "原任务已不在").split("\n")[0].slice(0, 120),
      roleName: task?.roleName || request?.roleId || "原角色已不在", purpose: task?.delegation?.purpose ?? request?.delegationPurpose ?? "work", state,
      summary: (request?.report || card?.conclusion || (!task ? request?.outcome ? "派工未成功，查看回报" : "正在核对是否已派出，不会自动重派" : "")).slice(0, 6000),
      prUrl: card?.links.prUrl || "",
    });
    // 无论 tasks 中的顺序如何，每个请求/父子关系只走一次；旧数据没有 delegation 时沿用持久请求台账，但跳过 org-main 主会话。
    if (!task || task.kind !== "org-main") {
      for (const r of requests.filter((r) => r.mainTaskId === entry.id)) {
        queue.push({ id: r.taskId || `request:${r.id}`, parentTaskId: entry.id, depth: entry.depth + 1, request: r });
      }
      for (const child of tasks.filter((t) => t.delegation?.parentTaskId === entry.id && t.kind !== "org-main")) {
        if (!queue.some((q) => q.id === child.id)) queue.push({ id: child.id, parentTaskId: entry.id, depth: entry.depth + 1 });
      }
    }
  }
  if (nodes.length < 2 && !selected.delegation) return null;
  const lastAt = Math.max(0, ...nodes.flatMap((n) => { const t = n.taskId ? byId.get(n.taskId) : null, r = n.taskId ? byRequest.get(n.taskId) : null; return [Date.parse(t?.endedAt || t?.startedAt || "") || 0, Date.parse(r?.reportedAt || r?.at || "") || 0, byCard.get(n.taskId || "")?.lastAt || 0]; }));
  return { rootTaskId, nodes, truncated, lastAt, running: nodes.filter((n) => n.state === "running").length,
    needsAttention: nodes.filter((n) => ["waiting", "failed", "unknown", "missing"].includes(n.state)).length,
    reported: nodes.filter((n) => n.state === "reported").length };
}

/** 父这一轮已结束，但协作还在办，列表仍显示等待；子任务失败也不能被父的退出码 0 藏住。 */
export function withCollaboration(items: WorkItem[], tasks: readonly WorkTask[], requests: readonly MainRequest[], store?: WorkSeenStore): WorkItem[] {
  return items.map((item) => {
    if (item.kind !== "task") return item;
    const view = collaborationView(item.id, tasks, requests, items);
    if (!view) return item;
    const descendants = view.nodes.filter((n) => n.taskId !== item.id && n.depth > 0);
    const attention = descendants.filter((n) => ["waiting", "failed", "unknown", "missing"].includes(n.state));
    const running = descendants.filter((n) => n.state === "running");
    const isRoot = item.id === view.rootTaskId;
    const manuallyUnread = store?.unread?.[item.id] != null;
    const ownSeen = !manuallyUnread && (store ? (store.seen[item.id] ?? -1) >= item.lastAt : item.seen);
    const collaboration = { rootTaskId: view.rootTaskId, total: view.nodes.length, running: view.running, needsAttention: view.needsAttention, reported: view.reported, ownColumn: item.collaboration?.ownColumn ?? item.column, ownFailed: item.collaboration?.ownFailed ?? !!item.failed, ownSeen };
    // 只有根任务聚合整棵协作树的最新时间；子任务保留自身 lastAt，避免兄弟子任务新动态把已读子任务冲回未读
    const updated = { ...item, collaboration, lastAt: isRoot ? Math.max(item.lastAt, view.lastAt) : item.lastAt };
    const acknowledged = !manuallyUnread && (store ? (store.seen[item.id] ?? -1) >= updated.lastAt : item.seen && item.lastAt >= updated.lastAt);
    let result: WorkItem = updated;
    if (isRoot && attention.length && (!acknowledged || attention.some((n) => n.state === "waiting")) && (item.column !== "running" || attention.some((n) => n.state === "waiting"))) result = { ...updated, column: "needs-you", reason: `协作有 ${attention.length} 项需关注`, failed: attention.some((n) => n.state === "failed" || n.state === "unknown") ? true : item.failed };
    else if (isRoot && running.length && item.column !== "needs-you") result = { ...updated, column: "running", reason: `等待 ${running.length} 项协作回报` };
    return {
      ...result,
      seen: result.column === "done" && acknowledged,
      fresh: result.column === "done" && !acknowledged && (manuallyUnread || result.lastAt > (store?.since ?? 0)),
      ...(manuallyUnread && result.column === "done" && !result.failed ? { manualUnread: true as const } : {}),
    };
  });
}

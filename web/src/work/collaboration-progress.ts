// 主助手有派发/回报历史，工作看板有跨日实时态。合成与角色协作树相同的行，不向会话写一份重复汇报。
import type { AssistantMsg, CollaborationView, DecisionView, WorkItem } from "../types.ts";

type Node = CollaborationView["nodes"][number];

export function assistantProgress(rootTaskId: string, direct: readonly string[], messages: readonly AssistantMsg[], cards: readonly WorkItem[]): CollaborationView | null {
  const ids = new Set(direct);
  if (ids.size < 2) return null;
  const items = new Map<string, WorkItem>();
  for (const item of cards) {
    const root = item.collaboration?.rootTaskId;
    if (item.kind !== "task" || item.room || item.unjudged || (root?.startsWith("as:") && root !== rootTaskId)) {
      ids.delete(item.id);
      continue;
    }
    if (item.collaboration?.rootTaskId === rootTaskId) ids.add(item.id);
    items.set(item.id, item);
  }
  if (ids.size < 2) return null;
  const reports = new Map<string, AssistantMsg>(), dispatch = new Map<string, AssistantMsg["dispatch"]>();
  for (const m of messages) {
    if (m.dispatch) {
      dispatch.set(m.dispatch.taskId, m.dispatch);
      reports.delete(m.dispatch.taskId); // 追问后的新一轮不能继续拿上一轮回报当结论
    }
    if (m.report) reports.set(m.report.taskId, m);
  }
  const nodes: Node[] = [];
  let lastAt = 0;
  for (const id of ids) {
    const item = items.get(id), report = reports.get(id), meta = dispatch.get(id) || report?.report;
    // 归并后的列可能来自更深的子任务，避免把同一个等待或失败报两遍。
    const column = item?.collaboration?.ownColumn ?? item?.column;
    const failed = (item?.collaboration?.ownFailed ?? item?.failed) || item?.nodes.some((n) => n.state === "failed");
    const state = column === "running" ? "running"
      : failed ? "failed"
      : column === "needs-you" ? "waiting"
      : item?.conclusion ? "reported"
      : report?.report?.outcome === "unknown" ? "unknown"
      : report?.report && report.report.outcome !== "done" ? "failed"
      : report ? "reported" : column === "done" ? "ended" : "unknown";
    nodes.push({
      id, taskId: id, parentTaskId: rootTaskId, depth: 1, purpose: "work", state,
      title: item?.headline || item?.title || id,
      roleName: item?.who.roleName || meta?.roleName || item?.who.project || meta?.project || "",
      summary: (state === "running" || state === "waiting" ? item?.reason : item?.conclusion || report?.text || (!item?.prTracking && item?.reason)) || "",
      prUrl: item?.links.prUrl || "",
    });
    lastAt = Math.max(lastAt, item?.lastAt || 0);
  }
  return {
    rootTaskId, nodes, lastAt, truncated: false,
    needsAttention: nodes.filter((n) => n.state === "waiting" || n.state === "failed" || n.state === "unknown").length,
    reported: nodes.filter((n) => n.state === "reported").length,
    running: nodes.filter((n) => n.state === "running").length,
  };
}

/** 协作详情也可能是从兄弟会话打开的。沿实际父边找后代，不接受根、兄弟、旁支或共享会话的猜测归属。 */
export function childRequests(view: CollaborationView, selected: string, pending: readonly DecisionView[]) {
  // #n 只是角色主会话内的一问，不去后缀猜成整段会话。独立派发和协作的 taskId 不拆问。
  const children = new Set<string>([selected]);
  for (const node of [...view.nodes].sort((a, b) => a.depth - b.depth)) {
    if (node.depth > 0 && node.taskId && node.parentTaskId && children.has(node.parentTaskId)) children.add(node.taskId);
  }
  children.delete(selected);
  const requests = new Map<string, DecisionView[]>();
  for (const d of pending) {
    if (d.state !== "pending" || !d.id || !children.has(d.taskId)) continue;
    if (d.workItemId !== undefined && d.workItemId !== d.taskId) continue;
    const group = requests.get(d.taskId) || [];
    if (!group.some((e) => e.id === d.id)) group.push(d);
    requests.set(d.taskId, group);
  }
  for (const group of requests.values()) group.sort((a, b) => Date.parse(a.requestedAt) - Date.parse(b.requestedAt));
  return requests;
}

export function sameRequest(a: DecisionView, b: DecisionView) {
  return a.id === b.id && a.taskId === b.taskId && a.sessionId === b.sessionId && a.requestId === b.requestId && a.runId === b.runId
    && a.kind === b.kind && a.requestedAt === b.requestedAt && b.state === "pending"
    && a.origin === b.origin && a.gate === b.gate && a.actionId === b.actionId && a.risky === b.risky && a.rememberLimit === b.rememberLimit
    && JSON.stringify(a.subject) === JSON.stringify(b.subject)
    && (b.workItemId === undefined || b.workItemId === b.taskId);
}

// Web 的 ⌘K 逐条列消息；旧 /api/search 与移动端 history 仍按原契约投影。
import { assistantName, assistantSearchHistory } from "../assistant.ts";
import { SessionRunnerBridgeStore } from "../kernel/sessions/bridge-store.ts";
import { archivedSessions } from "../archived-sessions.ts";
import { loadTasks } from "../dispatch.ts";
import { isRoomsLabEnabled } from "../labs.ts";
import { foldedRoomTaskIds, listRooms, readTimeline } from "../rooms/store.ts";
import { sessionIndex, sweepSessionIndex } from "../session-index.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { cfg, DATA } from "../util.ts";
import { assistantGroupRawTitle, assistantGroups, isAssistantGroupAnchored } from "../work-items.ts";

type Target = { taskId: string; title: string; project: string; roleName: string; archived: boolean; lastAt: number };
type Match = Target & {
  field: "message" | "title" | "role" | "project" | "id" | "description";
  snippet: string; at: number; messageId?: string; ord?: number; indexKey?: string; role?: string; ts?: string;
};

// 接力后前序会话不再挂任务，重建索引会用它自己的 sessionId 作 task_id。
// 仅沿当前可见任务的双向接力记录回溯，不能靠 id 前缀推断归属，也不接管别的任务。
function handoffTargets(tasks: Map<string, Target>) {
  const sessions = new Map(new SessionRepository(DATA).list().map((s) => [s.id, s]));
  const targets = new Map<string, Target>();
  for (const current of sessions.values()) {
    const target = tasks.get(current.taskIds.at(-1) || "");
    if (!target) continue;
    let cursor = current;
    for (let depth = 1; cursor.handoff?.predecessorId && depth < 1000; depth++) {
      const prev = sessions.get(cursor.handoff.predecessorId);
      if (!prev || prev.handoff?.successorId !== cursor.id || prev.taskIds.length || targets.has(prev.id)) break;
      targets.set(prev.id, target);
      cursor = prev;
    }
  }
  return targets;
}

export async function paletteSearch(q: string, limit: number, source: string | null) {
  const messages: Match[] = [], items: Match[] = [];
  const needle = q.toLowerCase();
  const include = (kind: string) => !source || source === "all" || source === kind;
  const snippet = (text: string) => {
    if (!text) return "";
    const pos = text.toLowerCase().indexOf(needle);
    if (pos < 0) return "";
    const start = Math.max(0, pos - 12), end = pos + q.length + 64;
    return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
  };
  const metadata = (target: Target, extra: [Match["field"], string][] = []) => {
    const fields: [Match["field"], string][] = [
      ["title", target.title], ["role", target.roleName], ["project", target.project], ["id", target.taskId], ...extra,
    ];
    for (const [field, text] of fields) {
      const part = snippet(text);
      if (part) { items.push({ ...target, field, snippet: part, at: target.lastAt }); break; }
    }
  };
  const message = (target: Target, m: { text: string; role: string; ts: string; id?: string; ord?: number; indexKey?: string }) => {
    const part = snippet(m.text);
    if (part) messages.push({ ...target, field: "message", snippet: part, at: Date.parse(m.ts) || 0,
      role: m.role, ts: m.ts, ord: m.ord, indexKey: m.indexKey, messageId: m.id });
  };
  if (include("assistant")) {
    const st = assistantSearchHistory(), project = assistantName();
    for (const g of assistantGroups(st)) {
      if (!isAssistantGroupAnchored(g)) continue;
      const archivedAt = st.archivedThreads?.[g.key];
      const target = { taskId: `as:${g.key}`, title: assistantGroupRawTitle(g).replace(/\s+/g, " ").trim().slice(0, 80),
        project, roleName: "", lastAt: Date.parse(g.lastTs) || 0, archived: !!archivedAt && g.lastTs <= archivedAt };
      metadata(target);
      for (const turn of g.turns) {
        if (turn.user) message(target, turn.user);
        for (const m of turn.items) message(target, m);
      }
    }
  }
  const roomsOn = isRoomsLabEnabled();
  if (include("task")) {
    await sweepSessionIndex({ maxAgeMs: 5_000, roots: cfg.architecture?.allowedRoots ?? [] });
    const index = sessionIndex(), latest = index.taskLastAts(), hidden = foldedRoomTaskIds(DATA, roomsOn);
    const tasks = new Map<string, Target>(), archived = archivedSessions();
    const internal = new SessionRunnerBridgeStore(DATA).list()
      .filter((c) => c.clientMutationId?.startsWith("handoff:")).map((c) => `command:${c.commandId}`);
    for (const t of loadTasks()) {
      if (hidden.has(t.id) || t.kind === "org-main" || !latest.has(t.id)) continue;
      const lastAt = Math.floor(latest.get(t.id) || Date.parse(t.endedAt || t.startedAt || "") || 0);
      const target = { taskId: t.id, title: t.title || (t.modelInput ? "" : String(t.task || "").slice(0, 80)),
        project: t.project || "", roleName: t.roleName || "", lastAt, archived: lastAt <= archived[t.id] };
      tasks.set(t.id, target);
      metadata(target);
    }
    const predecessors = handoffTargets(tasks);
    for (const m of index.messageMatches(q, [...tasks.keys(), ...predecessors.keys()], limit, internal)) {
      const target = tasks.get(m.taskId) ?? (m.indexKey === `runner:${m.taskId}` && predecessors.get(m.taskId));
      if (target) message(target, m);
    }
  }
  if (roomsOn && include("room")) {
    for (const r of listRooms({ includeArchived: true, dataRoot: DATA })) {
      const target = { taskId: `room:${r.id}`, title: r.title, project: r.project || "", roleName: "",
        lastAt: Date.parse(r.updatedAt || r.createdAt) || 0, archived: !!r.archived };
      metadata(target, [["description", r.goal], ["description", r.summary || ""],
        ...r.participants.map((p): ["role", string] => ["role", p.roleName])]);
      for (const ev of readTimeline(r.id, { dataRoot: DATA })) {
        message(target, { id: ev.id, ts: ev.ts, text: ev.text, role: ev.actor.kind === "human" ? "user" : "assistant" });
      }
    }
  }
  const newest = (a: Match, b: Match) => b.at - a.at || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)
    || (b.ord ?? 0) - (a.ord ?? 0) || (a.messageId || a.indexKey || "").localeCompare(b.messageId || b.indexKey || "");
  return { ok: true, q, hits: [...messages.sort(newest).slice(0, limit), ...items.sort(newest).slice(0, limit)] };
}

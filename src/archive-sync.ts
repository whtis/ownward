// 主对话事卡（data/assistant/archived.json）与侧边栏会话（data/archived-sessions.json / 协作室 archived）的双向归档同步与对账。
//
// 规则：
// 1. 单任务事卡（g ↔ t1）：任一侧归档/恢复，另一侧同步归档/恢复；
// 2. 多任务事卡（g ↔ [t1, t2]）：
//    - 归档主卡片 g：若无活跃/待处理关联任务或协作室，同步归档全部关联任务/协作室；若任一关联会话仍在运行或有待处理请求（非失败），拒绝归档（409）；
//    - 仅在侧边栏归档 t1 而 t2 仍未归档：主卡片 g 保持活跃，直到全部现存关联任务均已归档且主对话侧无活跃/待处理轮次才自动归档 g；
//    - 在侧边栏恢复任意一条 t1：同步恢复主卡片 g（不改动其它兄弟任务的归档状态）；
//    - 在主卡片点击「恢复到工作中」：恢复主卡片 g 及其关联任务/协作室（撤销操作可携带本次同步归档的子集 taskIds/roomIds 实现精确回滚）；
// 3. 存量历史失步与直接续聊复活：assistantState() 读侧基于同一规则只读对账，不写盘且自动收敛历史单侧归档差异与任务新活动复活。
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { archivedSessions, archiveSession, isArchived, restoreSession } from "./archived-sessions.ts";
import { loadTasksAt, type WorkTask } from "./dispatch.ts";
import { isRoomsLabEnabled, labDisabledMessage } from "./labs.ts";
import { unpinSession } from "./pinned-sessions.ts";
import { getRoom, isValidRoomId, listRooms } from "./rooms/store.ts";
import type { Room } from "./rooms/types.ts";
import { normalizeLegacySessionState, sessionIndex } from "./session-index.ts";
import { DATA } from "./util.ts";
import {
  askWaiting,
  assistantGroups,
  clearManualUnread,
  invalidateWorkItemsCache,
  notifyWorkChanged,
  workItemsSnapshot,
  type WorkAssistantGroup,
  type WorkAssistantMsg,
} from "./work-items.ts";

export interface ThreadTaskLinks {
  tasksByThread: Map<string, string[]>;
  threadsByTask: Map<string, string[]>;
  groupsByThread: Map<string, WorkAssistantGroup>;
  memberToRoot: Map<string, string>;
}

/** 从主助手对话消息提取「主卡片 ↔ 关联任务」关系（包含 dispatch / report / roleProposal.taskId，排除 shift.taskId 定时通知引用）。 */
export function extractThreadTaskLinks(messages: readonly WorkAssistantMsg[]): ThreadTaskLinks {
  const groups = assistantGroups({ messages: [...messages] });
  const tasksByThread = new Map<string, string[]>();
  const threadsByTask = new Map<string, string[]>();
  const groupsByThread = new Map<string, WorkAssistantGroup>();
  const memberToRoot = new Map<string, string>();

  for (const g of groups) {
    groupsByThread.set(g.key, g);
    memberToRoot.set(g.key, g.key);
    for (const turn of g.turns) {
      memberToRoot.set(turn.key, g.key);
      if (turn.user?.id) memberToRoot.set(turn.user.id, g.key);
      for (const m of turn.items) {
        if (m.id) memberToRoot.set(m.id, g.key);
      }
    }
    const seen = new Set<string>();
    const linked: string[] = [];
    const addTask = (tid?: string) => {
      const id = String(tid || "").trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      linked.push(id);
    };
    for (const m of g.items) {
      addTask(m.dispatch?.taskId);
      addTask(m.report?.taskId);
      addTask(m.roleProposal?.taskId);
    }
    if (linked.length) {
      tasksByThread.set(g.key, linked);
      for (const tid of linked) {
        const owners = threadsByTask.get(tid);
        if (owners) {
          if (!owners.includes(g.key)) owners.push(g.key);
        } else {
          threadsByTask.set(tid, [g.key]);
        }
      }
    }
  }

  return { tasksByThread, threadsByTask, groupsByThread, memberToRoot };
}

/** 提取一个协作室关联的全部任务 ID（源任务 + 各席位任务）。 */
export function taskIdsOfRoom(room: Pick<Room, "sourceTaskId" | "participants"> | null | undefined): string[] {
  if (!room) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (id?: string) => {
    const v = String(id || "").trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    out.push(v);
  };
  add(room.sourceTaskId);
  for (const p of room.participants || []) add(p.taskId);
  return out;
}

type MainControlLike = {
  active?: { messageId: string; waiting?: boolean } | null;
  queued?: { messageId: string }[];
  stalled?: { messageId: string } | null;
};

/** 主对话卡片自身是否仍在处理或等待用户决策（不含子任务的运行态，子任务另判）。 */
export function isGroupMainActive(
  g: Pick<WorkAssistantGroup, "key" | "items" | "turns">,
  ctx: {
    allMessages: readonly WorkAssistantMsg[];
    busy?: readonly string[];
    control?: MainControlLike | null;
    controls?: readonly MainControlLike[];
    resolvedAsks?: readonly string[];
  },
): boolean {
  const memberIds = g.turns?.length ? g.turns.map((t) => t.key) : [g.key];
  const memberSet = new Set(memberIds);
  const busy = new Set(ctx.busy || []);
  const resolved = new Set(ctx.resolvedAsks || []);
  for (const m of ctx.allMessages) if (m.resolves) resolved.add(m.resolves);
  for (const m of g.items) if (m.resolves) resolved.add(m.resolves);
  const controls = ctx.controls?.length ? ctx.controls : (ctx.control ? [ctx.control] : []);
  for (const c of controls) {
    if (c.active?.messageId && memberSet.has(c.active.messageId)) return true;
    if (c.queued?.some((q) => memberSet.has(q.messageId))) return true;
  }
  if (memberIds.some((id) => busy.has(id))) return true;
  if (g.items.some((m) => m.ask && !resolved.has(m.id))) return true;
  if (g.items.some((m) => askWaiting(m, ctx.allMessages))) return true;
  if (g.items.some((m) => m.roleProposal && ["pending", "preparing", "retry"].includes(m.roleProposal.status))) return true;
  return false;
}

function readIndexTaskLastAts(root: string): Map<string, number> | null {
  const dbPath = join(root, "index", "sessions-v4.sqlite");
  if (!existsSync(dbPath)) return null;
  try {
    return sessionIndex(root).taskLastAts();
  } catch {
    return null;
  }
}

function readRoomsByTask(root: string): Map<string, Room> {
  const map = new Map<string, Room>();
  if (!isRoomsLabEnabled()) return map;
  if (!existsSync(join(root, "rooms", "index.json"))) return map;
  try {
    for (const room of listRooms({ includeArchived: true, dataRoot: root })) {
      for (const tid of taskIdsOfRoom(room)) {
        if (!map.has(tid)) map.set(tid, room);
      }
    }
  } catch { /* ignore unreadable rooms */ }
  return map;
}

function taskLastAtMs(task: WorkTask | undefined, indexLastAts: Map<string, number> | null, taskId: string): number {
  const fromTask = task
    ? Math.max(Date.parse(task.endedAt || "") || 0, Date.parse(task.startedAt || "") || 0)
    : 0;
  const fromIndex = indexLastAts?.get(taskId) || 0;
  return Math.max(fromTask, fromIndex);
}

function taskArchiveInfo(
  task: WorkTask,
  archivedMap: Readonly<Record<string, number>>,
  indexLastAts: Map<string, number> | null,
  roomByTask: ReadonlyMap<string, Room>,
): { archived: boolean; archMs: number; lastAt: number } {
  const room = roomByTask.get(task.id);
  const tLast = taskLastAtMs(task, indexLastAts, task.id);
  if (room) {
    const rUpdated = Date.parse(room.updatedAt || room.createdAt || "") || 0;
    if (room.archived) {
      const archMs = Date.parse(room.archivedAt || room.updatedAt || room.createdAt || "") || 1;
      return { archived: true, archMs, lastAt: Math.max(tLast, rUpdated) };
    }
    return { archived: false, archMs: 0, lastAt: Math.max(tLast, rUpdated) };
  }
  const archMs = archivedMap[task.id];
  const archived = archMs !== undefined && tLast <= archMs;
  return { archived, archMs: archMs ?? 0, lastAt: tLast };
}

/**
 * 同步只读对账：供 assistantState() 投影使用，不写盘。
 * - 若主卡片关联的全部现存任务均已归档、主卡片自身无活跃/待处理轮次，且卡片末条消息不晚于归档时刻，则投影为已归档（收敛存量单侧归档差异与 worktree 回收归档）；
 * - 若主卡片已归档但任一现存关联任务在归档之后产生了新活动并已回到未归档态，则自动解除归档投影（同步复活）。
 */
export function reconcileArchivedThreads(input: {
  messages: readonly WorkAssistantMsg[];
  rawArchived: Readonly<Record<string, string>>;
  busy?: readonly string[];
  control?: MainControlLike | null;
  controls?: readonly MainControlLike[];
  resolvedAsks?: readonly string[];
  root?: string;
}): Record<string, string> {
  const root = input.root ?? DATA;
  const out: Record<string, string> = { ...input.rawArchived };
  const links = extractThreadTaskLinks(input.messages);
  if (!links.tasksByThread.size) return out;

  const tasks = loadTasksAt(root);
  if (!tasks.length) return out;
  const tasksById = new Map(tasks.map((t) => [t.id, t] as const));
  let hasAnyExisting = false;
  for (const tids of links.tasksByThread.values()) {
    if (tids.some((id) => { const t = tasksById.get(id); return !!t && t.kind !== "role-main"; })) {
      hasAnyExisting = true;
      break;
    }
  }
  if (!hasAnyExisting) return out;

  const archivedMap = archivedSessions(root);
  const indexLastAts = readIndexTaskLastAts(root);
  const roomByTask = readRoomsByTask(root);

  for (const [threadId, taskIds] of links.tasksByThread) {
    const g = links.groupsByThread.get(threadId);
    if (!g) continue;
    const existing = taskIds
      .map((id) => tasksById.get(id))
      .filter((t): t is WorkTask => !!t && t.kind !== "role-main");
    if (!existing.length) continue;

    const states = existing.map((t) => taskArchiveInfo(t, archivedMap, indexLastAts, roomByTask));
    const rawIso = out[threadId];
    const rawArchivedNow = !!rawIso && (!g.lastTs || g.lastTs <= rawIso);

    if (!rawArchivedNow) {
      if (
        states.every((s) => s.archived)
        && !isGroupMainActive(g, {
          allMessages: input.messages,
          busy: input.busy,
          control: input.control,
          controls: input.controls,
          resolvedAsks: input.resolvedAsks,
        })
      ) {
        const maxArchMs = Math.max(...states.map((s) => s.archMs));
        const gLastMs = Date.parse(g.lastTs || "") || 0;
        if (maxArchMs > 0 && gLastMs <= maxArchMs) {
          out[threadId] = new Date(Math.max(maxArchMs, gLastMs)).toISOString();
        }
      }
    } else {
      const rawArchMs = Date.parse(rawIso) || 0;
      if (states.some((s) => !s.archived && s.lastAt > rawArchMs)) {
        delete out[threadId];
      }
    }
  }

  return out;
}

/** 对一批会话共用一次看板与索引检查。单卡遇到活跃关联即拒绝，多选只跳过命中的归档目标。 */
async function activeArchiveTargets(
  taskIds: readonly string[],
  roomIds: readonly string[],
  tasksById: ReadonlyMap<string, WorkTask>,
  roomByTask: ReadonlyMap<string, Room>,
  root: string,
  batch = false,
): Promise<Set<string>> {
  const blocked = new Set<string>();
  if (!taskIds.length && !roomIds.length) return blocked;
  const taskSet = new Set(taskIds);
  const roomSet = new Set(roomIds);

  // 1) 检查协作室状态
  for (const rid of roomSet) {
    const room = getRoom(rid, root);
    if (room && (room.status === "running" || room.status === "ready_to_deliver" || room.status === "halted")) {
      blocked.add(`room:${rid}`);
    }
  }
  for (const tid of taskSet) {
    const room = roomByTask.get(tid);
    if (room && (room.status === "running" || room.status === "ready_to_deliver" || room.status === "halted")) {
      blocked.add(tid);
    }
  }

  // 2) DATA 根优先对齐看板实时投影（含 pending approvals / pending signoffs）
  const checkedOnBoard = new Set<string>();
  if (root === DATA) {
    try {
      const snap = await workItemsSnapshot({ fresh: true });
      // 编排助手和协作室的审批可能挂在隐藏席位上，按已知的归属行保护。
      if (batch) {
        const { approvalService, resolveDecisionNotifyTarget } = await import("./kernel/approval/service.ts");
        const pending = approvalService().list({ state: "pending" });
        for (const d of pending) {
          const target = await resolveDecisionNotifyTarget(d, root, tasksById);
          blocked.add(target.itemId);
        }
      }
      for (const it of snap.items) {
        const sid = it.links?.sessionId || it.id;
        const hitTask = taskSet.has(it.id) || taskSet.has(sid);
        const hitRoom = Boolean(it.room && roomSet.has(it.room.id));
        const parent = it.collaboration?.rootTaskId;
        if (!hitTask && !hitRoom && !(batch && parent && taskSet.has(parent))) continue;
        if (hitTask) { checkedOnBoard.add(it.id); checkedOnBoard.add(sid); }
        if (it.column === "running" || it.pending > 0 || (it.column === "needs-you" && (batch || !it.failed))
            || (batch && ((it.failed && !it.seen) || it.collaboration?.running || it.collaboration?.needsAttention || blocked.has(it.id)))
            || (it.room && (it.room.status === "running" || it.room.status === "ready_to_deliver" || it.room.status === "halted"))) {
          blocked.add(it.id);
          blocked.add(sid);
          if (it.room) blocked.add(`room:${it.room.id}`);
          if (parent) blocked.add(parent);
        }
      }
    } catch (error) {
      // 批量操作不能在无法核对待办的情况下继续，旧的单卡路径仍可回退到索引。
      if (batch) throw error;
    }
  }

  // 3) 独立 dataRoot（测试）或不在 3 天看板窗口内的任务：检查派生索引 / legacy 文件 / tasks.json
  const idx = existsSync(join(root, "index", "sessions-v4.sqlite")) ? (() => { try { return sessionIndex(root); } catch { return null; } })() : null;
  const idxByTask = new Map<string, { kind: string; turn: string; pending: unknown[] }>();
  if (idx) {
    for (const r of idx.list()) {
      if (r.taskId && taskSet.has(r.taskId)) idxByTask.set(r.taskId, { kind: r.kind, turn: r.turn, pending: r.pending });
    }
  }
  for (const tid of taskSet) {
    // 多选即便有看板记录也要复核索引，最近会话的快照可能还没反映刚发起的续跑。
    if (!batch && checkedOnBoard.has(tid)) continue;
    const t = tasksById.get(tid);
    if (!t || t.kind === "role-main") continue;
    const row = idxByTask.get(tid);
    if (row) {
      const state = row.kind === "legacy"
        ? normalizeLegacySessionState(t, { turn: row.turn, pending: row.pending })
        : { turn: row.turn, pending: row.pending };
      if (state.pending.length > 0 || state.turn === "running") blocked.add(tid);
      continue;
    }
    if (checkedOnBoard.has(tid)) continue;
    const legacyFile = join(root, "tasks", `${tid}.session.json`);
    if (existsSync(legacyFile)) {
      try {
        const s = JSON.parse(readFileSync(legacyFile, "utf8"));
        const state = normalizeLegacySessionState(t, s);
        if (state.pending.length > 0 || state.turn === "running") blocked.add(tid);
        continue;
      } catch { /* ignore */ }
    }
    if (t.status === "running" && !t.uncertain) blocked.add(tid);
  }

  return blocked;
}

export interface SyncThreadArchiveResult {
  ok: boolean;
  status: number;
  errorCode?: string;
  threadId: string;
  archived: boolean;
  archivedAt?: string;
  syncedTaskIds: string[];
  syncedRoomIds: string[];
  msg: string;
}

/** 归档或恢复一张主对话事卡，并同步联动其关联任务与协作室。 */
export async function syncArchiveThread(
  threadId: string,
  archived: boolean,
  opts: {
    root?: string; taskIds?: readonly string[]; roomIds?: readonly string[]; skipNotify?: boolean;
    batch?: { blocked: ReadonlySet<string>; archivedThreads: Readonly<Record<string, string>> };
  } = {},
): Promise<SyncThreadArchiveResult> {
  const root = opts.root ?? DATA;
  const rawId = String(threadId || "").trim();
  if (!rawId || !/^[\w.:-]{1,128}$/.test(rawId)) {
    return { ok: false, status: 400, threadId: rawId, archived, syncedTaskIds: [], syncedRoomIds: [], msg: "无效的卡片 ID" };
  }

  const A = await import("./assistant.ts");
  const allMsgs = A.readThread(root);
  const links = extractThreadTaskLinks(allMsgs);
  const rootId = links.memberToRoot.get(rawId) ?? rawId;
  const rawLinkedTasks = links.tasksByThread.get(rootId) ?? [];

  const tasks = loadTasksAt(root);
  const tasksById = new Map(tasks.map((t) => [t.id, t] as const));
  const linkedTasks = rawLinkedTasks.filter((tid) => tasksById.get(tid)?.kind !== "role-main");
  const roomByTask = readRoomsByTask(root);
  const linkedRoomIds = [...new Set(linkedTasks.map((tid) => roomByTask.get(tid)?.id).filter((x): x is string => !!x))];

  if (archived) {
    if (opts.batch) {
      const prior = opts.batch.archivedThreads[rootId];
      const group = links.groupsByThread.get(rootId);
      if (!group || (prior && (!group.lastTs || group.lastTs <= prior))) {
        return { ok: false, status: 409, threadId: rootId, archived: true, syncedTaskIds: [], syncedRoomIds: [], msg: "该会话已归档或不存在" };
      }
    }
    const active = await activeArchiveTargets(linkedTasks, linkedRoomIds, tasksById, roomByTask, root);
    if (active.size || linkedTasks.some((tid) => opts.batch?.blocked.has(tid))
        || linkedRoomIds.some((rid) => opts.batch?.blocked.has(`room:${rid}`))) {
      return {
        ok: false,
        status: 409,
        errorCode: "LINKED_SESSION_ACTIVE",
        threadId: rootId,
        archived: true,
        syncedTaskIds: [],
        syncedRoomIds: [],
        msg: "关联会话正在进行中或有待处理请求，暂不可归档",
      };
    }
    const r = A.setThreadArchived(rootId, true, root);
    if (!r.ok) {
      return { ok: false, status: 400, threadId: rootId, archived: true, syncedTaskIds: [], syncedRoomIds: [], msg: r.msg };
    }
    const indexLastAts = readIndexTaskLastAts(root);
    const nowMs = Date.now();
    const syncedTaskIds: string[] = [];
    for (const tid of linkedTasks) {
      const t = tasksById.get(tid);
      const lastAt = taskLastAtMs(t, indexLastAts, tid);
      const wasArchived = isArchived(tid, lastAt, root);
      if (!wasArchived) {
        archiveSession(tid, Math.max(nowMs, lastAt), root);
        syncedTaskIds.push(tid);
      }
      unpinSession("task", tid, root);
      clearManualUnread([tid], root);
    }
    const syncedRoomIds: string[] = [];
    if (linkedRoomIds.length) {
      const { setRoomArchived } = await import("./rooms/engine.ts");
      for (const rid of linkedRoomIds) {
        const before = getRoom(rid, root);
        if (!before) continue;
        setRoomArchived(rid, true, root);
        unpinSession("room", rid, root);
        clearManualUnread([`room:${rid}`], root);
        if (!before.archived) syncedRoomIds.push(rid);
      }
    }
    if (root === DATA && !opts.skipNotify) {
      invalidateWorkItemsCache();
      notifyWorkChanged("archive");
    }
    return {
      ok: true,
      status: 200,
      threadId: rootId,
      archived: true,
      ...(r.archivedAt ? { archivedAt: r.archivedAt } : {}),
      syncedTaskIds,
      syncedRoomIds,
      msg: r.msg,
    };
  }

  // 恢复主卡片
  const r = A.setThreadArchived(rootId, false, root);
  if (!r.ok) {
    return { ok: false, status: 400, threadId: rootId, archived: false, syncedTaskIds: [], syncedRoomIds: [], msg: r.msg };
  }
  const allowedTaskFilter = Array.isArray(opts.taskIds) ? new Set(opts.taskIds) : null;
  const allowedRoomFilter = Array.isArray(opts.roomIds) ? new Set(opts.roomIds) : null;
  const archivedBefore = archivedSessions(root);
  const syncedTaskIds: string[] = [];
  for (const tid of linkedTasks) {
    if (allowedTaskFilter && !allowedTaskFilter.has(tid)) continue;
    const wasArchived = tid in archivedBefore;
    restoreSession(tid, root);
    if (wasArchived) syncedTaskIds.push(tid);
  }
  const syncedRoomIds: string[] = [];
  if (linkedRoomIds.length) {
    const { setRoomArchived } = await import("./rooms/engine.ts");
    for (const rid of linkedRoomIds) {
      if (allowedRoomFilter && !allowedRoomFilter.has(rid)) continue;
      const before = getRoom(rid, root);
      if (!before?.archived) continue;
      setRoomArchived(rid, false, root);
      syncedRoomIds.push(rid);
    }
  }
  if (root === DATA && !opts.skipNotify) {
    invalidateWorkItemsCache();
    notifyWorkChanged("archive");
  }
  return {
    ok: true,
    status: 200,
    threadId: rootId,
    archived: false,
    syncedTaskIds,
    syncedRoomIds,
    msg: r.msg,
  };
}

/**
 * 当一组任务或协作室在侧边栏/详情页/工作树清理被归档或恢复时，联动更新所属主对话事卡：
 * - archived=false（恢复/新活动）：只要所属主卡片处于归档态就立刻恢复（多任务卡片不改动其它兄弟任务）；
 * - archived=true（归档）：只有当主卡片自身不在活跃/待决策态、且其全部现存非主会话关联任务均已归档时，才同步归档主卡片。
 */
export async function syncMainCardsForTasks(
  taskIds: readonly string[],
  archived: boolean,
  root = DATA,
  undoThreads?: readonly string[],
): Promise<string[]> {
  const uniqueTasks = [...new Set(taskIds.filter(Boolean))];
  if (!uniqueTasks.length) return [];

  const A = await import("./assistant.ts");
  const rawArchived = !archived ? A.readArchivedThreads(root) : null;
  if (rawArchived && !Object.keys(rawArchived).length) return [];
  const allMsgs = A.readThread(root);
  if (!allMsgs.length) return [];
  const links = extractThreadTaskLinks(allMsgs);

  const candidateThreads = new Set<string>();
  for (const tid of uniqueTasks) {
    for (const owner of links.threadsByTask.get(tid) ?? []) candidateThreads.add(owner);
  }
  if (!candidateThreads.size) return [];

  const archivedThreadsMap = rawArchived ?? A.readArchivedThreads(root);
  const syncedThreadIds: string[] = [];

  if (!archived) {
    // 批量撤销按归档回执取交集。空数组表示没有联动主卡，未传则沿用主动恢复的行为。
    const allowed = undoThreads && new Set(undoThreads);
    for (const threadId of candidateThreads) {
      if (allowed && !allowed.has(threadId)) continue;
      if (!(threadId in archivedThreadsMap)) continue;
      const res = A.setThreadArchived(threadId, false, root);
      if (res.ok) syncedThreadIds.push(threadId);
    }
    return syncedThreadIds;
  }

  const tasks = loadTasksAt(root);
  const tasksById = new Map(tasks.map((t) => [t.id, t] as const));
  const archivedMap = archivedSessions(root);
  const indexLastAts = readIndexTaskLastAts(root);
  const roomByTask = readRoomsByTask(root);
  const st = A.assistantState(200, root);

  for (const threadId of candidateThreads) {
    const g = links.groupsByThread.get(threadId);
    if (!g) continue;
    const rawIso = archivedThreadsMap[threadId];
    if (rawIso && (!g.lastTs || g.lastTs <= rawIso)) continue;
    if (isGroupMainActive(g, {
      allMessages: allMsgs,
      busy: st.busy,
      control: (st as any).control,
      controls: (st as any).controls,
      resolvedAsks: st.resolvedAsks,
    })) continue;

    const linked = links.tasksByThread.get(threadId) ?? [];
    const existing = linked
      .map((id) => tasksById.get(id))
      .filter((t): t is WorkTask => !!t && t.kind !== "role-main");
    // 若任务表里没有这些任务记录（例如纯合成测试或已清理），按本次归档集合校验
    const allArchived = existing.length
      ? existing.every((t) => taskArchiveInfo(t, archivedMap, indexLastAts, roomByTask).archived)
      : linked.every((id) => {
          const at = archivedMap[id];
          return at !== undefined;
        });
    if (!allArchived) continue;

    const res = A.setThreadArchived(threadId, true, root);
    if (res.ok) syncedThreadIds.push(threadId);
  }

  return syncedThreadIds;
}

export interface SyncSessionsArchiveResult {
  ok: boolean;
  status: number;
  errorCode?: string;
  lab?: string;
  ids: string[];
  syncedThreadIds: string[];
  syncedTaskIds: string[];
  syncedRoomIds: string[];
  msg: string;
}

/** 统一会话归档/恢复入口（POST /api/sessions/archive）：支持普通任务、as:<key> 主对话事卡与 room:<id> 协作室，并双向同步主卡片与侧边栏状态。 */
export async function syncArchiveSessions(
  rawIds: readonly string[],
  restore: boolean,
  root = DATA,
  opts: { skipActive?: boolean; threadIds?: readonly string[]; taskIds?: readonly string[]; roomIds?: readonly string[] } = {},
): Promise<SyncSessionsArchiveResult> {
  const targetIds = [...new Set(rawIds.map((x) => x.trim()).filter(Boolean))];
  if (!targetIds.length) {
    return { ok: false, status: 400, ids: [], syncedThreadIds: [], syncedTaskIds: [], syncedRoomIds: [], msg: "缺会话 id" };
  }

  const hasRooms = targetIds.some((id) => id.startsWith("room:"));
  let roomsEnabled = false;
  if (hasRooms) {
    roomsEnabled = isRoomsLabEnabled();
    if (!roomsEnabled && targetIds.every((id) => id.startsWith("room:"))) {
      return {
        ok: false,
        status: 403,
        errorCode: "LAB_DISABLED",
        lab: "rooms",
        ids: [],
        syncedThreadIds: [],
        syncedTaskIds: [],
        syncedRoomIds: [],
        msg: labDisabledMessage("rooms"),
      };
    }
  }

  const roomEngine = hasRooms && roomsEnabled ? await import("./rooms/engine.ts") : null;
  const tasks = loadTasksAt(root);
  const tasksById = new Map(tasks.map((t) => [t.id, t] as const));
  const indexLastAts = readIndexTaskLastAts(root);
  const nowMs = Date.now();

  const processed: string[] = [];
  const touchedTaskIds: string[] = [];
  const syncedThreadIds: string[] = [];
  const syncedTaskIds: string[] = [];
  const syncedRoomIds: string[] = [];
  let firstError: { status: number; errorCode?: string; msg: string } | null = null;

  const guarded = !restore && opts.skipActive;
  const blocked = guarded ? await activeArchiveTargets(
    targetIds.filter((id) => !id.startsWith("room:")),
    targetIds.filter((id) => id.startsWith("room:")).map((id) => id.slice(5)),
    tasksById, readRoomsByTask(root), root, true,
  ) : null;
  const archivedThreads = guarded && targetIds.some((id) => id.startsWith("as:"))
    ? (await import("./assistant.ts")).assistantSearchHistory(root).archivedThreads : {};
  for (const id of targetIds) {
    // 角色长期会话在看板上按问分行，不能因勾选某一问就归档整条会话。
    if (guarded && tasksById.get(id)?.kind === "role-main") continue;
    if (blocked?.has(id)) {
      firstError ??= { status: 409, errorCode: "SESSION_ACTIVE", msg: "会话正在进行中或有待处理事项，已跳过归档" };
      continue;
    }
    if (id.startsWith("as:")) {
      const key = id.slice(3).trim();
      if (!key) continue;
      const r = await syncArchiveThread(key, !restore, {
        root, skipNotify: true, taskIds: opts.taskIds, roomIds: opts.roomIds,
        batch: blocked ? { blocked, archivedThreads } : undefined,
      });
      if (r.ok) {
        processed.push(id);
        for (const tid of r.syncedTaskIds) if (!syncedTaskIds.includes(tid)) syncedTaskIds.push(tid);
        for (const rid of r.syncedRoomIds) if (!syncedRoomIds.includes(rid)) syncedRoomIds.push(rid);
      } else if (!firstError) {
        firstError = { status: r.status, errorCode: r.errorCode, msg: r.msg };
      }
      continue;
    }
    if (id.startsWith("room:")) {
      if (!roomsEnabled) continue;
      const roomId = id.slice("room:".length).trim();
      if (!roomId || !isValidRoomId(roomId)) continue;
      if (guarded && getRoom(roomId, root)?.archived) continue;
      const updated = roomEngine?.setRoomArchived(roomId, !restore, root);
      if (!updated) continue;
      if (!restore) {
        unpinSession("room", roomId, root);
        clearManualUnread([id], root);
      }
      processed.push(id);
      for (const tid of taskIdsOfRoom(updated)) touchedTaskIds.push(tid);
      continue;
    }
    if (restore) {
      restoreSession(id, root);
    } else {
      const lastAt = taskLastAtMs(tasksById.get(id), indexLastAts, id);
      if (guarded && isArchived(id, lastAt, root)) continue;
      archiveSession(id, Math.max(nowMs, lastAt), root);
      unpinSession("task", id, root);
      clearManualUnread([id], root);
    }
    processed.push(id);
    touchedTaskIds.push(id);
  }

  if (!processed.length) {
    return {
      ok: false,
      status: firstError?.status ?? 404,
      ...(firstError?.errorCode ? { errorCode: firstError.errorCode } : {}),
      ids: [],
      syncedThreadIds: [],
      syncedTaskIds: [],
      syncedRoomIds: [],
      msg: firstError?.msg ?? "找不到要处理的会话",
    };
  }

  if (touchedTaskIds.length) {
    const syncedThreads = await syncMainCardsForTasks(touchedTaskIds, !restore, root, opts.threadIds);
    for (const th of syncedThreads) if (!syncedThreadIds.includes(th)) syncedThreadIds.push(th);
  }

  if (root === DATA) {
    invalidateWorkItemsCache();
    notifyWorkChanged("archive");
  }

  const msg = restore
    ? (processed.length > 1 ? `已恢复 ${processed.length} 条会话到工作中` : "已恢复到工作中")
    : (processed.length > 1 ? `已归档 ${processed.length} 条会话` : "已归档（会话保留，有新活动会自动回来）");

  return {
    ok: true,
    status: 200,
    ids: processed,
    syncedThreadIds,
    syncedTaskIds,
    syncedRoomIds,
    msg,
  };
}

/** 用户在已归档任务中直接发送新消息时，同步恢复该任务及所属主对话事卡。 */
export async function restoreTaskAndLinkedThreads(
  taskId: string,
  root = DATA,
  opts: { alreadyRestoredTask?: boolean } = {},
): Promise<{ restoredTask: boolean; syncedThreadIds: string[] }> {
  const id = String(taskId || "").trim();
  if (!id) return { restoredTask: false, syncedThreadIds: [] };
  const inArchived = id in archivedSessions(root);
  const wasArchived = opts.alreadyRestoredTask === true || inArchived;
  if (inArchived) restoreSession(id, root);
  const syncedThreadIds = await syncMainCardsForTasks([id], false, root);
  if ((wasArchived || syncedThreadIds.length > 0) && root === DATA) {
    invalidateWorkItemsCache();
    notifyWorkChanged("archive");
  }
  return { restoredTask: wasArchived, syncedThreadIds };
}

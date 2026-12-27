// 协作室持久化层：data/rooms/<roomId>/room.json + timeline.jsonl + blackboard/* + index.json。
// 原子写 room.json 与索引，追加写 timeline.jsonl，带严格 roomId 校验防路径穿越。
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { writeFileAtomic } from "../fs-durable.ts";
import { DATA, ensureDir, fmt, log } from "../util.ts";
import type {
  DevHandoffArtifact,
  QaReportArtifact,
  Room,
  RoomBlackboard,
  RoomSummary,
  RoomTimelineEvent,
} from "./types.ts";

export const ROOM_ID_RE = /^rm-\d{8}-[a-z0-9]{4,8}$/;
const MAX_BLACKBOARD_MD = 64 * 1024;
const MAX_TIMELINE_READ = 400;

export function isValidRoomId(id: string): boolean {
  return ROOM_ID_RE.test(id);
}

export function newRoomId(now = new Date()): string {
  const day = fmt(now, "date").replaceAll("-", "");
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 6);
  return `rm-${day}-${suffix}`;
}

export function roomsRoot(dataRoot = DATA): string {
  return join(dataRoot, "rooms");
}

export function roomDir(roomId: string, dataRoot = DATA): string {
  if (!isValidRoomId(roomId)) throw new Error(`非法的协作室 id: ${roomId}`);
  return join(roomsRoot(dataRoot), roomId);
}

function roomFile(roomId: string, dataRoot = DATA): string {
  return join(roomDir(roomId, dataRoot), "room.json");
}

function timelineFile(roomId: string, dataRoot = DATA): string {
  return join(roomDir(roomId, dataRoot), "timeline.jsonl");
}

function blackboardDir(roomId: string, dataRoot = DATA): string {
  return join(roomDir(roomId, dataRoot), "blackboard");
}

function indexFile(dataRoot = DATA): string {
  return join(roomsRoot(dataRoot), "index.json");
}

export function summarizeRoom(room: Room): RoomSummary {
  const activeP = room.activeSeat
    ? room.participants.find((p) => p.seat === room.activeSeat && (!room.activeRoleId || p.roleId === room.activeRoleId))
    : undefined;
  const devP = room.participants.find((p) => p.seat === "dev");
  return {
    id: room.id,
    title: room.title,
    scope: room.scope,
    project: room.project,
    stage: room.stage,
    status: room.status,
    activeSeat: room.activeSeat,
    ...(activeP ? { activeRoleName: activeP.roleName } : {}),
    participantCount: room.participants.length,
    seats: room.participants.map((p) => ({
      seat: p.seat,
      roleId: p.roleId,
      roleName: p.roleName,
      ...(p.color ? { color: p.color } : {}),
      ...(p.status ? { status: p.status } : {}),
    })),
    autoHops: room.budget.autoHops,
    maxAutoHops: room.budget.maxAutoHops,
    rejectLoops: room.budget.rejectLoops,
    maxRejectLoops: room.budget.maxRejectLoops,
    autoShipAfterQa: room.autoShipAfterQa,
    ...(room.archived ? { archived: true } : {}),
    ...(room.archivedAt ? { archivedAt: room.archivedAt } : {}),
    updatedAt: room.updatedAt,
    createdAt: room.createdAt,
    ...(room.summary ? { summary: room.summary } : {}),
    ...(devP?.taskId ? { devTaskId: devP.taskId } : {}),
    ...(devP?.branch ? { devBranch: devP.branch } : {}),
  };
}

function readIndex(dataRoot = DATA): RoomSummary[] | null {
  const f = indexFile(dataRoot);
  if (!existsSync(f)) return null;
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    return Array.isArray(parsed) ? (parsed as RoomSummary[]) : null;
  } catch {
    return null;
  }
}

function writeIndex(items: RoomSummary[], dataRoot = DATA): void {
  ensureDir(roomsRoot(dataRoot));
  const sorted = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  writeFileAtomic(indexFile(dataRoot), JSON.stringify(sorted, null, 2));
}

function rebuildIndex(dataRoot = DATA): RoomSummary[] {
  const root = roomsRoot(dataRoot);
  if (!existsSync(root)) return [];
  const out: RoomSummary[] = [];
  for (const name of readdirSync(root)) {
    if (!isValidRoomId(name)) continue;
    const r = getRoom(name, dataRoot);
    if (r) out.push(summarizeRoom(r));
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  try { writeIndex(out, dataRoot); } catch { /* 只读场景兜底 */ }
  return out;
}

function upsertIndex(room: Room, dataRoot = DATA): void {
  const cur = readIndex(dataRoot) ?? rebuildIndex(dataRoot);
  const sum = summarizeRoom(room);
  const idx = cur.findIndex((x) => x.id === room.id);
  if (idx >= 0) cur[idx] = sum;
  else cur.unshift(sum);
  writeIndex(cur, dataRoot);
}

export function saveRoom(room: Room, dataRoot = DATA): Room {
  const dir = roomDir(room.id, dataRoot);
  ensureDir(dir);
  ensureDir(blackboardDir(room.id, dataRoot));
  writeFileAtomic(roomFile(room.id, dataRoot), JSON.stringify(room, null, 2));
  upsertIndex(room, dataRoot);
  return room;
}

export function getRoom(roomId: string, dataRoot = DATA): Room | null {
  if (!isValidRoomId(roomId)) return null;
  const f = roomFile(roomId, dataRoot);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Room;
  } catch (e) {
    log(`rooms: 读取 ${roomId} 失败: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

export function updateRoom(
  roomId: string,
  mutate: (room: Room) => void,
  dataRoot = DATA,
  opts: { preserveUpdatedAt?: boolean } = {},
): Room {
  const cur = getRoom(roomId, dataRoot);
  if (!cur) throw new Error(`找不到协作室: ${roomId}`);
  const next = structuredClone(cur);
  mutate(next);
  if (!opts.preserveUpdatedAt) next.updatedAt = new Date().toISOString();
  return saveRoom(next, dataRoot);
}

export function listRoomSummaries(opts: { includeArchived?: boolean; dataRoot?: string } = {}): RoomSummary[] {
  const dataRoot = opts.dataRoot ?? DATA;
  const all = readIndex(dataRoot) ?? rebuildIndex(dataRoot);
  return opts.includeArchived ? all : all.filter((r) => !r.archived);
}

export function listRooms(opts: { includeArchived?: boolean; dataRoot?: string } = {}): Room[] {
  const dataRoot = opts.dataRoot ?? DATA;
  const sums = listRoomSummaries(opts);
  const out: Room[] = [];
  for (const s of sums) {
    const r = getRoom(s.id, dataRoot);
    if (r && (opts.includeArchived || !r.archived)) out.push(r);
  }
  return out;
}

export function findRoomByTaskId(taskId: string, dataRoot = DATA): Room | null {
  if (!taskId) return null;
  for (const r of listRooms({ includeArchived: true, dataRoot })) {
    if (r.workflowTaskIds?.includes(taskId) || r.activeTaskId === taskId || r.sourceTaskId === taskId || r.participants.some((p) => p.taskId === taskId)) {
      return r;
    }
  }
  return null;
}

export function findRoomBySourceTaskId(taskId: string, dataRoot = DATA): Room | null {
  if (!taskId) return null;
  for (const r of listRooms({ includeArchived: true, dataRoot })) {
    if (r.sourceTaskId === taskId) return r;
  }
  return null;
}

/** 协作室专属拍板卡的 actionId 前缀判定。 */
export function isRoomSignoffActionId(actionId: unknown): boolean {
  return /^(?:room-(?:plan|qa|halt)|workflow-release):/.test(String(actionId ?? ""));
}

/** 关闭实验室「协作室」时，需要从常规列表 / 历史 / 搜索 / 审批中隐藏的内部席位任务 id（保留由普通任务升级而来的 sourceTaskId）。 */
export function hiddenRoomTaskIds(dataRoot = DATA, roomsEnabled?: boolean): Set<string> {
  const out = new Set<string>();
  const enabled = roomsEnabled ?? false;
  if (enabled) return out;
  for (const r of listRooms({ includeArchived: true, dataRoot })) {
    for (const id of r.workflowTaskIds ?? []) out.add(id);
    for (const p of r.participants) {
      if (p.taskId && p.taskId !== r.sourceTaskId) out.add(p.taskId);
    }
  }
  return out;
}

/** 常规列表 / 历史 / 搜索中应被协作室收口的席位任务 id：
 *  协作室关闭时等同 hiddenRoomTaskIds（保留升级前的 sourceTaskId）；
 *  协作室开启时收口全部活跃及已归档协作室名下的席位任务，避免归档后子任务散落漏出。 */
export function foldedRoomTaskIds(dataRoot = DATA, roomsEnabled?: boolean): Set<string> {
  const enabled = roomsEnabled ?? false;
  if (!enabled) return hiddenRoomTaskIds(dataRoot, false);
  const out = new Set<string>();
  for (const r of listRooms({ includeArchived: true, dataRoot })) {
    for (const id of r.workflowTaskIds ?? []) out.add(id);
    for (const p of r.participants) {
      if (p.taskId) out.add(p.taskId);
    }
    if (r.activeTaskId) out.add(r.activeTaskId);
  }
  return out;
}

/** 判断一条待处理 Decision 在协作室关闭态下是否应隐藏（协作室拍板卡或隐藏协作室内部席位的审批；磁盘记录完整保留）。 */
export function isHiddenRoomDecision(
  d: { actionId?: unknown; taskId?: unknown },
  hiddenTasks: ReadonlySet<string>,
  roomsEnabled = false,
): boolean {
  if (roomsEnabled) return false;
  if (isRoomSignoffActionId(d.actionId)) return true;
  return !!d.taskId && hiddenTasks.has(String(d.taskId));
}

export function appendTimeline(
  roomId: string,
  ev: Omit<RoomTimelineEvent, "id" | "ts" | "roomId"> & { id?: string; ts?: string },
  dataRoot = DATA,
): RoomTimelineEvent {
  const dir = roomDir(roomId, dataRoot);
  ensureDir(dir);
  const full: RoomTimelineEvent = {
    id: ev.id || `ev-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
    ts: ev.ts || new Date().toISOString(),
    roomId,
    type: ev.type,
    actor: ev.actor,
    text: ev.text,
    ...(ev.meta ? { meta: ev.meta } : {}),
  };
  appendFileSync(timelineFile(roomId, dataRoot), JSON.stringify(full) + "\n", { mode: 0o600 });
  return full;
}

export function readTimeline(roomId: string, opts: { limit?: number; dataRoot?: string } = {}): RoomTimelineEvent[] {
  const dataRoot = opts.dataRoot ?? DATA;
  if (!isValidRoomId(roomId)) return [];
  const f = timelineFile(roomId, dataRoot);
  if (!existsSync(f)) return [];
  const lines = readFileSync(f, "utf8").split("\n").filter((l) => l.trim().length > 0);
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_TIMELINE_READ, 1000));
  const slice = lines.slice(-limit);
  const out: RoomTimelineEvent[] = [];
  for (const line of slice) {
    try {
      const parsed = JSON.parse(line) as RoomTimelineEvent;
      if (parsed && typeof parsed.id === "string" && typeof parsed.type === "string") out.push(parsed);
    } catch { /* 跳过损坏行 */ }
  }
  return out;
}

function readTextSafe(file: string): string {
  if (!existsSync(file)) return "";
  try { return readFileSync(file, "utf8"); } catch { return ""; }
}

function readJsonSafe<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return null; }
}

export function readBlackboard(roomId: string, dataRoot = DATA): RoomBlackboard {
  const dir = blackboardDir(roomId, dataRoot);
  return {
    brief: readTextSafe(join(dir, "brief.md")),
    spec: readTextSafe(join(dir, "spec.md")),
    devHandoff: readJsonSafe<DevHandoffArtifact>(join(dir, "dev-handoff.json")),
    qaReport: readJsonSafe<QaReportArtifact>(join(dir, "qa-report.json")),
  };
}

export function writeBlackboardMarkdown(roomId: string, kind: "brief" | "spec", content: string, dataRoot = DATA): string {
  const dir = blackboardDir(roomId, dataRoot);
  mkdirSync(dir, { recursive: true });
  const clipped = content.slice(0, MAX_BLACKBOARD_MD);
  const path = join(dir, `${kind}.md`);
  writeFileAtomic(path, clipped);
  return path;
}

export function writeDevHandoff(roomId: string, artifact: DevHandoffArtifact, dataRoot = DATA): string {
  const dir = blackboardDir(roomId, dataRoot);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "dev-handoff.json");
  writeFileAtomic(path, JSON.stringify(artifact, null, 2));
  return path;
}

export function writeQaReport(roomId: string, artifact: QaReportArtifact, dataRoot = DATA): string {
  const dir = blackboardDir(roomId, dataRoot);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "qa-report.json");
  writeFileAtomic(path, JSON.stringify(artifact, null, 2));
  return path;
}

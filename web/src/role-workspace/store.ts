import { signal } from "@preact/signals";
import { getJSON, postResult } from "../api.ts";
import type { DevRecentItem, WorkItem } from "../types.ts";
import { ASSISTANT, UNASSIGNED, mergePages, roleId } from "./model.ts";
import type { RoleSession, RoleSessionsResponse, RoleSummary } from "./types.ts";

export const nextRoleTab = signal<"sessions" | "profile" | null>(null);

export async function loadRoleEntry(role: string, signal: AbortSignal, cursor?: string, limit = cursor ? 20 : 5): Promise<RoleSessionsResponse> {
  const params = new URLSearchParams({ role, includeArchived: "1", limit: String(limit) });
  if (cursor) params.set("cursor", cursor);
  const data = await getJSON<RoleSessionsResponse>(`/api/work/role-sessions?${params}`, { signal });
  if (!data?.ok || !Array.isArray(data.items) || !Array.isArray(data.roles)) throw new Error("会话列表形状不对");
  return data;
}

export interface SessionListState {
  key: string; query: string; archived: boolean; items: RoleSession[]; nextCursor: string | null; total: number; independentTotal?: number;
  loading: boolean; loadingMore: boolean; loaded: boolean; error: string;
}
/** 一个空列表状态（测试与切筛选复用）：archived 是这次查询的一部分，切 tab 不能被当成「同一份列表」。 */
export const emptySessionListState = (key = "", query = "", archived = false): SessionListState =>
  ({ key, query, archived, items: [], nextCursor: null, total: 0, loading: false, loadingMore: false, loaded: false, error: "" });

/** One active list request. Switching roles / filters cancels it; request identity also protects against transports that ignore abort.
 *  summaries 只在「未归档、无搜索」的全量视图里写入：archive tab 与 q 的结果不能覆盖左栏角标 / mainTaskId。 */
export function createSessionStore(
  fetchPage: typeof getJSON = getJSON,
  summaries = signal<RoleSummary[]>([]),
  limit = 30,
  onFullView?: (next: SessionListState) => void,
) {
  const state = signal<SessionListState>(emptySessionListState());
  let request = 0, controller: AbortController | null = null;
  async function load(key: string, query = "", append = false, archived = false) {
    const previous = state.value;
    if (append && (previous.loading || previous.loadingMore || !previous.nextCursor || previous.key !== key || previous.query !== query || previous.archived !== archived)) return;
    controller?.abort(); controller = new AbortController();
    const mine = ++request;
    const same = previous.key === key && previous.query === query && previous.archived === archived;
    state.value = { ...(same ? previous : emptySessionListState(key, query, archived)), loading: !append, loadingMore: append, error: "" };
    // 未归档不传 includeArchived；已归档只传 archived=1。两个参数互斥，一栏只放半边。
    const params = new URLSearchParams({ limit: String(limit) });
    if (archived) params.set("archived", "1");
    if (key === UNASSIGNED) params.set("unassigned", "1");
    else if (key !== ASSISTANT) params.set("role", roleId(key));
    if (query.trim()) params.set("q", query.trim());
    if (append && previous.nextCursor) params.set("cursor", previous.nextCursor);
    try {
      let result = await fetchPage<RoleSessionsResponse>(`/api/work/role-sessions?${params}`, { signal: controller.signal });
      if (mine !== request) return;
      if (!result?.ok || !Array.isArray(result.items) || !Array.isArray(result.roles)) throw new Error("会话列表形状不对");
      if (!append && same && previous.items.length > 30) {
        // Revalidate the accumulated window, including an extra page for inserts or a deleted oldest row.
        // Publishing only after the chain finishes keeps the selected role and its scroll position stable.
        let refreshed = result.items;
        const oldest = previous.items.at(-1)?.id;
        while (result.nextCursor && refreshed.length < previous.items.length + 30 && (refreshed.length < previous.items.length || !refreshed.some((row) => row.id === oldest))) {
          params.set("cursor", result.nextCursor);
          const page = await fetchPage<RoleSessionsResponse>(`/api/work/role-sessions?${params}`, { signal: controller.signal });
          if (mine !== request) return;
          if (!page?.ok || !Array.isArray(page.items)) throw new Error("会话列表形状不对");
          refreshed = mergePages(refreshed, page.items);
          result = { ...page, items: refreshed };
        }
      }
      // 角色摘要 / mainTaskId 只认未归档、无搜索的全量视图（archive tab 或 q 的响应不能污染别的角色）
      const fullView = !query.trim() && !archived;
      if (fullView) summaries.value = result.roles;
      const nextState: SessionListState = { key, query, archived, items: key === ASSISTANT ? [] : append ? mergePages(previous.items, result.items) : result.items,
        total: result.total, independentTotal: result.independentTotal, nextCursor: key === ASSISTANT ? null : result.nextCursor, loading: false, loadingMore: false, loaded: true, error: "" };
      state.value = nextState;
      if (fullView && onFullView) onFullView({ ...nextState, items: nextState.items.slice(0, 1) });
    } catch (e) {
      if (mine !== request) return;
      const nextErr: SessionListState = { ...state.value, loading: false, loadingMore: false, error: (e as Error).message || "会话列表没拉到" };
      state.value = nextErr;
      if (!query.trim() && !archived && onFullView) onFullView({ ...nextErr, items: nextErr.items.slice(0, 1) });
    }
  }
  function cancel() { ++request; controller?.abort(); controller = null; }
  return { state, summaries, load, cancel };
}

/* ---------------- 归档状态（中间聊天顶部的「已归档，可恢复」与右栏之外的行） ---------------- */
/** 服务端的归档表（任务 id → 归档时刻）。判据和 src/archived-sessions.ts 一样：归档之后没有更新活动才算仍被归档。 */
export const archivedAt = signal<Record<string, number>>({});
/** 服务端的已归档协作室表（roomId → 归档时刻）；协作室归档为显式布尔态，发新消息或恢复才清。 */
export const archivedRooms = signal<Record<string, number>>({});
/** 拿到过一份完整的归档表：只有这时才敢拿看板卡往未归档栏里补（否则未知一律不当未归档）。 */
export const archivedReady = signal(false);
export const archivedError = signal("");
export const isArchivedNow = (id: string, lastAt: number): boolean => {
  const at = archivedAt.value[id];
  return at !== undefined && (lastAt || 0) <= at;
};
export const isRoomArchivedNow = (id: string): boolean => {
  const key = id.startsWith("room:") ? id.slice("room:".length) : id;
  return !!key && archivedRooms.value[key] !== undefined;
};
let archivedSeq = 0, archivedEpoch = 0, archivedFetchedAt = 0;
/** 读归档表：请求带版本号，mutation（归档 / 恢复）会把 epoch 推前——在那之前发出的 GET 回来一律作废。
 *  形状不对 / 值不是有限正数就整份不用（保留上一份已确认的表），错误可见、可重试。
 *  5 秒节流只对「已经有一份可用归档表」生效：还没确认 truth（ready=false）时不能被上次的时间戳挡住。 */
export async function loadArchivedIndex(force = false): Promise<void> {
  if (!force && archivedReady.value && !archivedError.value && Date.now() - archivedFetchedAt < 5_000) return;
  const seq = ++archivedSeq, epoch = archivedEpoch;
  try {
    const r = await getJSON<{ ok?: boolean; archived?: unknown; roomsArchived?: unknown }>("/api/sessions/archived");
    if (seq !== archivedSeq || epoch !== archivedEpoch) return;
    const raw = r?.archived;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("归档状态形状不对");
    const next: Record<string, number> = {};
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
      const ms = Number(at);
      if (!id || !Number.isFinite(ms) || ms <= 0) continue;
      next[id] = ms;
    }
    const nextRooms: Record<string, number> = {};
    if (r?.roomsArchived && typeof r.roomsArchived === "object" && !Array.isArray(r.roomsArchived)) {
      for (const [rid, at] of Object.entries(r.roomsArchived as Record<string, unknown>)) {
        const ms = Number(at);
        if (!rid || !Number.isFinite(ms) || ms <= 0) continue;
        nextRooms[rid] = ms;
      }
    }
    archivedAt.value = next; archivedRooms.value = nextRooms; archivedReady.value = true; archivedError.value = ""; archivedFetchedAt = Date.now();
  } catch (e) {
    if (seq !== archivedSeq || epoch !== archivedEpoch) return;
    archivedError.value = (e as Error)?.message || "归档状态没拉到";
  }
}

/** 测试重置：作废在飞的 GET / POST、清掉表与就绪 / 错误、把节流时间归零（别让上一个用例的「刚拉过」挡住这一轮）。 */
export function resetArchivedIndexForTests() {
  ++archivedSeq; ++archivedEpoch; archivedFetchedAt = 0;
  archivedAt.value = {}; archivedRooms.value = {}; archivedReady.value = false; archivedError.value = "";
}

/** 同步主对话归档/恢复接口返回的关联任务与协作室归档态到本地 signal，避免侧栏或角色工作区短暂滞留旧态。 */
export function applySyncedArchiveState(taskIds: readonly string[], roomIds: readonly string[], restore: boolean): void {
  if (!taskIds.length && !roomIds.length) return;
  ++archivedEpoch;
  const now = Date.now();
  if (taskIds.length) {
    const next = { ...archivedAt.value };
    for (const id of taskIds) {
      if (!id || id.startsWith("as:") || id.startsWith("room:")) continue;
      if (restore) delete next[id]; else next[id] = now;
    }
    archivedAt.value = next;
  }
  if (roomIds.length) {
    const nextRooms = { ...archivedRooms.value };
    for (const raw of roomIds) {
      const rid = raw.startsWith("room:") ? raw.slice("room:".length) : raw;
      if (!rid) continue;
      if (restore) delete nextRooms[rid]; else nextRooms[rid] = now;
    }
    archivedRooms.value = nextRooms;
  }
}

function syncAssistantAfterArchive(syncedThreadIds: readonly string[], hadAssistantTarget: boolean) {
  void import("../assistant/store.ts").then((m) => {
    if (m.assistant.value !== null || syncedThreadIds.length > 0 || hadAssistantTarget) {
      void m.refreshAssistant();
    }
  }, () => {});
}

/** POST /api/sessions/archive {id,restore}：只改可见性，不删聊天、不改角色归属。返回结果给界面说原因，不吞成成功。 */
export async function archiveMatter(id: string, restore: boolean): Promise<{ ok: boolean; msg: string; syncedThreadIds?: string[]; syncedTaskIds?: string[]; syncedRoomIds?: string[] }> {
  ++archivedEpoch;   // 之前发出的 GET 结果不再可信
  const r = await postResult<{ msg?: string; syncedThreadIds?: string[]; syncedTaskIds?: string[]; syncedRoomIds?: string[] }>("/api/sessions/archive", restore ? { id, restore: true } : { id });
  if (!r.ok) { void loadArchivedIndex(true); return { ok: false, msg: r.msg || (restore ? "没恢复成" : "没归档成") }; }
  const syncedThreads = Array.isArray(r.syncedThreadIds) ? r.syncedThreadIds : [];
  const syncedTasks = Array.isArray(r.syncedTaskIds) ? r.syncedTaskIds : [];
  const syncedRooms = Array.isArray(r.syncedRoomIds) ? r.syncedRoomIds : [];
  const taskTargets = id.startsWith("as:") || id.startsWith("room:") ? syncedTasks : [id, ...syncedTasks];
  const roomTargets = id.startsWith("room:") ? [id, ...syncedRooms] : syncedRooms;
  applySyncedArchiveState(taskTargets, roomTargets, restore);
  void loadArchivedIndex(true);   // 对齐服务端（别拿本地时刻当真相）
  if (archivedRecentLoaded.value) void refreshArchivedRecent(true);
  syncAssistantAfterArchive(syncedThreads, id.startsWith("as:"));
  return { ok: true, msg: r.msg || "", syncedThreadIds: syncedThreads, syncedTaskIds: syncedTasks, syncedRoomIds: syncedRooms };
}

/** 批量归档或恢复（同时支持普通任务 id、as:<key> 主助手事卡与 room:<id> 协作室） */
export async function archiveMatters(ids: readonly string[], restore: boolean): Promise<{ ok: boolean; ids: string[]; msg: string; syncedThreadIds?: string[]; syncedTaskIds?: string[]; syncedRoomIds?: string[] }> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return { ok: true, ids: [], msg: "", syncedThreadIds: [], syncedTaskIds: [], syncedRoomIds: [] };
  ++archivedEpoch;
  const r = await postResult<{ ids?: string[]; msg?: string; syncedThreadIds?: string[]; syncedTaskIds?: string[]; syncedRoomIds?: string[] }>("/api/sessions/archive", restore ? { ids: unique, restore: true } : { ids: unique });
  if (!r.ok) {
    void loadArchivedIndex(true);
    return { ok: false, ids: [], msg: r.msg || (restore ? "没恢复成" : "没归档成") };
  }
  const doneIds = Array.isArray(r.ids) ? r.ids : unique;
  const syncedThreads = Array.isArray(r.syncedThreadIds) ? r.syncedThreadIds : [];
  const syncedTasks = Array.isArray(r.syncedTaskIds) ? r.syncedTaskIds : [];
  const syncedRooms = Array.isArray(r.syncedRoomIds) ? r.syncedRoomIds : [];
  const taskTargets = [...doneIds.filter((x) => !x.startsWith("as:") && !x.startsWith("room:")), ...syncedTasks];
  const roomTargets = [...doneIds.filter((x) => x.startsWith("room:")), ...syncedRooms];
  applySyncedArchiveState(taskTargets, roomTargets, restore);
  void loadArchivedIndex(true);
  if (archivedRecentLoaded.value) void refreshArchivedRecent(true);
  syncAssistantAfterArchive(syncedThreads, doneIds.some((x) => x.startsWith("as:")));
  return { ok: true, ids: doneIds, msg: r.msg || "", syncedThreadIds: syncedThreads, syncedTaskIds: syncedTasks, syncedRoomIds: syncedRooms };
}

/** 侧栏「已归档」列表数据源（按需拉取 /api/dev/recent?archived=1） */
export const archivedRecent = signal<DevRecentItem[]>([]);
export const archivedRecentLoaded = signal(false);
export const archivedRecentLoading = signal(false);
export const archivedRecentError = signal("");
let archivedRecentAt = 0, archivedRecentInflight: Promise<void> | null = null;
export function refreshArchivedRecent(force = false): Promise<void> {
  if (archivedRecentInflight) return archivedRecentInflight;
  if (!force && archivedRecentLoaded.value && !archivedRecentError.value && Date.now() - archivedRecentAt < 5_000) return Promise.resolve();
  archivedRecentLoading.value = true;
  archivedRecentError.value = "";
  archivedRecentInflight = getJSON<DevRecentItem[]>("/api/dev/recent?archived=1")
    .then((rows) => {
      archivedRecent.value = Array.isArray(rows) ? rows.filter((x) => x.kind !== "role-main") : [];
      archivedRecentAt = Date.now();
      archivedRecentLoaded.value = true;
    })
    .catch((e) => { archivedRecentError.value = (e as Error)?.message || "已归档列表没拉到"; })
    .finally(() => { archivedRecentLoading.value = false; archivedRecentInflight = null; });
  return archivedRecentInflight;
}
export function resetArchivedRecentForTests() {
  archivedRecent.value = []; archivedRecentLoaded.value = false; archivedRecentLoading.value = false; archivedRecentError.value = ""; archivedRecentAt = 0;
}

/** 归档接口的目标 ID：主对话卡用 as:<key>，协作室用 room:<roomId>，其余普通任务/线程用 links.sessionId || id */
export function archiveTargetId(it: Pick<WorkItem, "id" | "kind" | "links" | "room">): string {
  if (it.kind === "ask" || Boolean(it.room) || it.id.startsWith("room:")) return it.id;
  return it.links?.sessionId || it.id;
}

/** 判断某条事项当前是否允许手动归档：进行中或存在明确待处理请求时禁止，已结束或失败可归档 */
export function canArchiveItem(it: Pick<WorkItem, "id" | "kind" | "column" | "pending" | "failed" | "room"> | null | undefined): boolean {
  if (!it?.id || it.kind === "pr" || it.id.startsWith("cc:")) return false;
  if (it.column === "running") return false;
  if (it.pending > 0) return false;
  if (it.room && (it.room.status === "running" || it.room.status === "ready_to_deliver" || it.room.status === "halted")) return false;
  if (it.column === "needs-you" && !it.failed) return false;
  return true;
}

const sharedSummaries = signal<RoleSummary[]>([]);
/** 左栏角色摘要 / mainTaskId 的来源：当前角色、未归档、无搜索（limit=1 就够——摘要按全量可见行算，不受分页影响）。 */
export const roleSummaries = createSessionStore(getJSON, sharedSummaries, 1);
export const roleSessions = createSessionStore(getJSON, sharedSummaries, 30, (full) => {
  roleSummaries.cancel();
  roleSummaries.state.value = full;
});
/** 快捷切换的候选：当前角色未归档的独立事项；不受右栏搜索 / 归档筛选影响，按需在打开快捷菜单时加载。 */
export const roleRecents = createSessionStore(getJSON, signal<RoleSummary[]>([]), 50);

/** 归档 / 恢复之后按当前视图重拉：当前筛选的列表、角色摘要（筛选/归档态才需另拉）、已打开过的最近候选一起刷新；全局列表由调用方一起刷。 */
export function reloadRoleViews() {
  const st = roleSessions.state.value;
  void loadArchivedIndex(true);
  if (!st.key) return;
  void roleSessions.load(st.key, st.query, false, st.archived);
  if (st.query.trim() || st.archived) void roleSummaries.load(st.key);
  const rec = roleRecents.state.value;
  if (st.key !== ASSISTANT && rec.key === st.key && rec.loaded) void roleRecents.load(st.key);
}

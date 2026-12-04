import { signal } from "@preact/signals";
import { getJSON, postResult } from "../api.ts";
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
/** 拿到过一份完整的归档表：只有这时才敢拿看板卡往未归档栏里补（否则未知一律不当未归档）。 */
export const archivedReady = signal(false);
export const archivedError = signal("");
export const isArchivedNow = (id: string, lastAt: number): boolean => {
  const at = archivedAt.value[id];
  return at !== undefined && (lastAt || 0) <= at;
};
let archivedSeq = 0, archivedEpoch = 0, archivedFetchedAt = 0;
/** 读归档表：请求带版本号，mutation（归档 / 恢复）会把 epoch 推前——在那之前发出的 GET 回来一律作废。
 *  形状不对 / 值不是有限正数就整份不用（保留上一份已确认的表），错误可见、可重试。
 *  5 秒节流只对「已经有一份可用归档表」生效：还没确认 truth（ready=false）时不能被上次的时间戳挡住。 */
export async function loadArchivedIndex(force = false): Promise<void> {
  if (!force && archivedReady.value && !archivedError.value && Date.now() - archivedFetchedAt < 5_000) return;
  const seq = ++archivedSeq, epoch = archivedEpoch;
  try {
    const r = await getJSON<{ ok?: boolean; archived?: unknown }>("/api/sessions/archived");
    if (seq !== archivedSeq || epoch !== archivedEpoch) return;
    const raw = r?.archived;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("归档状态形状不对");
    const next: Record<string, number> = {};
    for (const [id, at] of Object.entries(raw as Record<string, unknown>)) {
      const ms = Number(at);
      if (!id || !Number.isFinite(ms) || ms <= 0) continue;
      next[id] = ms;
    }
    archivedAt.value = next; archivedReady.value = true; archivedError.value = ""; archivedFetchedAt = Date.now();
  } catch (e) {
    if (seq !== archivedSeq || epoch !== archivedEpoch) return;
    archivedError.value = (e as Error)?.message || "归档状态没拉到";
  }
}

/** 测试重置：作废在飞的 GET / POST、清掉表与就绪 / 错误、把节流时间归零（别让上一个用例的「刚拉过」挡住这一轮）。 */
export function resetArchivedIndexForTests() {
  ++archivedSeq; ++archivedEpoch; archivedFetchedAt = 0;
  archivedAt.value = {}; archivedReady.value = false; archivedError.value = "";
}

/** POST /api/sessions/archive {id,restore}：只改可见性，不删聊天、不改角色归属。返回结果给界面说原因，不吞成成功。 */
export async function archiveMatter(id: string, restore: boolean): Promise<{ ok: boolean; msg: string }> {
  ++archivedEpoch;   // 之前发出的 GET 结果不再可信
  const r = await postResult<{ msg?: string }>("/api/sessions/archive", restore ? { id, restore: true } : { id });
  if (!r.ok) { void loadArchivedIndex(true); return { ok: false, msg: r.msg || (restore ? "没恢复成" : "没归档成") }; }
  const next = { ...archivedAt.value };
  if (restore) delete next[id]; else next[id] = Date.now();
  archivedAt.value = next;
  void loadArchivedIndex(true);   // 对齐服务端（别拿本地时刻当真相）
  return { ok: true, msg: r.msg || "" };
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

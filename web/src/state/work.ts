// 「工作」页的列表数据：看板投影（GET /api/work/items + SSE work 整份推送）、「全部」模式补的会话（/api/dev/recent）、
// 列表的筛选状态与壳状态（分组方式、组的开合、家族展开、peek、窄窗口的列表抽屉）。SSE 是主路，REST 只在首屏、SSE 断着、自己刚改过东西时拉。
// 壳状态只进 localStorage，不进地址（DESIGN §7：地址只有 tab / item / drawer）。
import { signal } from "@preact/signals";
import { getJSON, postResult, type ApiError } from "../api.ts";
import type { DevRecentItem, WorkItemsPayload } from "../types.ts";
import type { GroupMode } from "../work/list-model.ts";
import { toast } from "./toast.ts";
import { sseRetryDelayMs } from "../backoff.ts";
import { pinned } from "./pinned.ts";

export const workItems = signal<WorkItemsPayload | null>(null);
export const workError = signal<string>("");
export const recent = signal<DevRecentItem[]>([]);

/* ---------------- 壳状态（跟人走：localStorage；坏了 / 隐私模式就只管本次） ---------------- */
function readLS<T>(key: string, ok: (v: unknown) => v is T, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || "null"); return ok(v) ? v : fallback; } catch { return fallback; }
}
function writeLS(key: string, v: unknown) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* 存不住 */ } }

/** 分组方式：默认分组（status） / 按项目（project）（⌘G 切换；旧缓存值 "role" / "observe" 自动回退为 "status"） */
const GROUP_KEY = "ownward-next-work-group";
export type SidebarMode = GroupMode;
export function normalizeGroupMode(v: unknown): SidebarMode {
  return v === "project" ? "project" : "status";
}
export function readGroupMode(): SidebarMode {
  return readLS(GROUP_KEY, (v): v is SidebarMode => v === normalizeGroupMode(v), "status");
}
export const groupMode = signal<SidebarMode>(readGroupMode());
export function setGroupMode(m: SidebarMode) {
  const safe = normalizeGroupMode(m);
  groupMode.value = safe;
  writeLS(GROUP_KEY, safe);
  if (sidebarScope.value === "observe") {
    sidebarScope.value = "all";
    sidebarScopeAnchorItem = null;
  }
}
export const toggleGroupMode = () => {
  if (sidebarScope.value === "observe") {
    setSidebarScope("all");
    return;
  }
  setGroupMode(groupMode.value === "status" ? "project" : "status");
};

/** V4 侧栏会话范围（全部会话 / 协作室 / 外部旁观），与分组方式及关注筛选正交 */
export type SidebarScope = "all" | "room" | "observe";
export const sidebarScope = signal<SidebarScope>("all");
let sidebarScopeAnchorItem: string | null = null;
export function setSidebarScope(scope: SidebarScope, anchorItem: string | null = null) {
  const next: SidebarScope = scope === "room" || scope === "observe" ? scope : "all";
  sidebarScope.value = next;
  sidebarScopeAnchorItem = next === "all" ? null : anchorItem;
}

/** V4 侧栏关注筛选（全部 / 待处理 / 未读） */
export type SidebarKindFilter = "all" | "pending" | "unread";
export const sidebarKindFilter = signal<SidebarKindFilter>("all");
let sidebarKindAnchorItem: string | null = null;
export function setSidebarKindFilter(kind: SidebarKindFilter, anchorItem: string | null = null) {
  const next: SidebarKindFilter = kind === "unread" || kind === "pending" ? kind : "all";
  sidebarKindFilter.value = next;
  sidebarKindAnchorItem = next === "all" ? null : anchorItem;
}
/** 侧栏内主动点选事项时更新锚点，防止「待处理 / 未读 / 协作室 / 外部旁观」下逐条点开阅读时被意外弹回「全部」 */
export function touchSidebarFilterAnchor(itemId: string | null) {
  if (sidebarKindFilter.value !== "all") sidebarKindAnchorItem = itemId;
  if (sidebarScope.value !== "all") sidebarScopeAnchorItem = itemId;
}
/** 跨 Tab 重挂或外部跳转到不匹配事项时，自动退出筛选/限定范围让当前激活行可见；停留在锚点事项则不弹回 */
export function resetSidebarRoomFilterIfOtherItem(currentId: string | null) {
  if (!currentId) return;
  const curScope = sidebarScope.value;
  if (curScope === "room" && !currentId.startsWith("room:") && currentId !== sidebarScopeAnchorItem) {
    sidebarScope.value = "all";
    sidebarScopeAnchorItem = null;
  } else if (curScope === "observe" && !currentId.startsWith("cc:") && currentId !== sidebarScopeAnchorItem) {
    sidebarScope.value = "all";
    sidebarScopeAnchorItem = null;
  }
  const cur = sidebarKindFilter.value;
  if (cur !== "all" && currentId !== sidebarKindAnchorItem) {
    sidebarKindFilter.value = "all";
    sidebarKindAnchorItem = null;
  }
}
export function clearSidebarRoomFilterAnchor() {
  sidebarKindAnchorItem = null;
  sidebarScopeAnchorItem = null;
}

/** 左侧「已归档」列表视图开关（点击底部「已归档」切入，点「返回工作中」或「主对话」退回） */
export const sidebarArchiveOpen = signal(false);

/** V4 宽侧栏二级折叠组的开合（已读·更早 / 自动例行 / 各项目组，默认折叠） */
const SB_OPEN_KEY = "ownward-v4-sb-groups";
export const sidebarGroupsOpen = signal<Record<string, boolean>>(readLS(SB_OPEN_KEY, (v): v is Record<string, boolean> => !!v && typeof v === "object" && !Array.isArray(v), {}));
export const isSidebarGroupOpen = (key: string, defaultOpen = false): boolean => sidebarGroupsOpen.value[key] ?? defaultOpen;
export function setSidebarGroupOpen(key: string, open: boolean) {
  if (isSidebarGroupOpen(key, false) === open && key in sidebarGroupsOpen.value) return;
  const next = { ...sidebarGroupsOpen.value, [key]: open };
  sidebarGroupsOpen.value = next;
  writeLS(SB_OPEN_KEY, next);
}
export function toggleSidebarGroup(key: string, defaultOpen = false) {
  setSidebarGroupOpen(key, !isSidebarGroupOpen(key, defaultOpen));
}

/** 组的开合：没记过的按默认（已完成、7 天没动静的 PR 折叠，其余展开） */
const OPEN_KEY = "ownward-next-work-groups-open";
export const groupsOpen = signal<Record<string, boolean>>(readLS(OPEN_KEY, (v): v is Record<string, boolean> => !!v && typeof v === "object" && !Array.isArray(v), {}));
export const groupOpen = (key: string): boolean => groupsOpen.value[key] ?? (key !== "done" && key !== "pr");
export function toggleGroup(key: string) {
  const next = { ...groupsOpen.value, [key]: !groupOpen(key) };
  groupsOpen.value = next;
  writeLS(OPEN_KEY, next);
}

/** 展开了的家族（×n 芯片点过的）：本次会话内有效 */
export const expandedFamilies = signal<string[]>([]);
export function toggleFamily(key: string) {
  expandedFamilies.value = expandedFamilies.value.includes(key) ? expandedFamilies.value.filter((k) => k !== key) : [...expandedFamilies.value, key];
}

/** 原地 peek 的那一行（Space / 点第二行的状态文字）；同一时刻只开一个 */
export const peekItem = signal<string | null>(null);
export const sidebarPeek = signal(false);
export function togglePeek(id: string | null | undefined, sidebar = false) {
  const next = id && (peekItem.value !== id || sidebarPeek.value !== sidebar) ? id : null;
  sidebarPeek.value = sidebar;
  peekItem.value = next;
}
export function closePeek() { peekItem.value = null; }

/** 窗口 < 1100 时列表折成抽屉（⌘1）；选了一件事就收起 */
export const listOpen = signal(false);
const SIDEBAR_KEY = "ownward-role-sidebar-collapsed";
function readSidebarCollapsed() { try { return localStorage.getItem(SIDEBAR_KEY) === "true"; } catch { return false; } }
export const sidebarCollapsed = signal(readSidebarCollapsed());
export const toggleList = () => {
  if (typeof matchMedia === "function" && matchMedia("(min-width: 1100px)").matches) {
    sidebarCollapsed.value = !sidebarCollapsed.value;
    try { localStorage.setItem(SIDEBAR_KEY, String(sidebarCollapsed.value)); } catch { /* Storage may be unavailable. */ }
  } else listOpen.value = !listOpen.value;
};

/** 右侧「事项」栏：默认关，单独记人的开合（不复用左侧事项展开 map——那个默认按角色展开，会把它一进来就撑开）。
 *  宽屏是一列，窄屏是右侧浮层；开合不进地址，所以换角色 / 刷新 / 改窗口都不动当前任务。 */
const MATTERS_KEY = "ownward-role-matters-open";
function readMattersOpen() { try { return localStorage.getItem(MATTERS_KEY) === "true"; } catch { return false; } }
export const mattersOpen = signal(readMattersOpen());
/** 挂载时从 localStorage 取一次：刷新 / 换 tab 回来沿用上次开合，和「刷新记忆」同一条路。 */
export function syncMattersPreference() { mattersOpen.value = readMattersOpen(); }
export function setMattersOpen(open: boolean) {
  mattersOpen.value = open;
  try { localStorage.setItem(MATTERS_KEY, String(open)); } catch { /* Storage may be unavailable. */ }
}

let lastArchivedCount: number | undefined;
// HTTP 与 SSE 共用一份服务端快照。界面乐观改动另存于 signal，不能改变版本判断。
let lastSnapshot: WorkItemsPayload | undefined;
const retired = new Set<string>();
let received = 0, connection = 0, reconnecting = false;
export function reconnectWork() {
  ++connection;
  reconnecting = true;
  // 旧连接的请求可能无限挂起。新的刷新不应该与它共享 Promise。
  workInflight = null;
}
export function setWorkItems(p: unknown, requestStart?: number) {
  const d = p as WorkItemsPayload;
  if (!d || !Array.isArray(d.items)) return;
  const { instanceId, revision } = d;
  const late = requestStart !== undefined && requestStart !== received;
  const previous = lastSnapshot?.instanceId;
  const legacy = instanceId === undefined && revision === undefined;
  if (!legacy && (typeof instanceId !== "string" || !instanceId.trim() || !Number.isSafeInteger(revision) || revision! < 1)) return;
  // 新连接的第一份完整看板可校正实例归属，也能在服务回退时重新进入旧协议。
  const first = requestStart === undefined && reconnecting;
  if (first) reconnecting = false;
  if (previous !== instanceId) {
    if (late || (!first && (legacy || retired.has(instanceId!)))) return;
    if (previous) retired.add(previous);
    if (instanceId) retired.delete(instanceId);
  } else if (legacy) {
    if (late) return;
  } else {
    if (revision! < lastSnapshot!.revision!) return;
    if (revision === lastSnapshot!.revision) {
      // 同版只确认同步成功。失败的已读等操作可以用原快照回退，不采纳重复帧中的内容。
      if (requestStart === undefined) ++received;
      else if (!late) workItems.value = lastSnapshot!;
      clearStale();
      return;
    }
  }
  lastSnapshot = d;
  ++received;
  const prevArchivedCount = lastArchivedCount;
  if (typeof d.archivedCount === "number") lastArchivedCount = d.archivedCount;
  workItems.value = d; workError.value = ""; clearStale();
  if (Array.isArray(d.pinned)) pinned.value = d.pinned;
  if (recentLoaded.value) void refreshRecent();
  // 跨端/跨视图归档或恢复推送到来时，同步刷新本地归档索引、已归档列表与主对话卡片墙状态
  if (prevArchivedCount !== undefined && typeof d.archivedCount === "number" && d.archivedCount !== prevArchivedCount) {
    void import("../role-workspace/store.ts").then((m) => {
      if (m.archivedReady.value) void m.loadArchivedIndex(true);
      if (m.archivedRecentLoaded.value) void m.refreshArchivedRecent(true);
    }, () => {});
    void import("../assistant/store.ts").then((m) => {
      if (m.assistant.value !== null) void m.refreshAssistant();
    }, () => {});
  }
}

/** 手里已经有一份看板、这次刷新失败：不能不吭声地摆旧数据（规则 9 / 评审 L2）。workStale 非空 = 列表顶上那条「可能过期，正在重试」；
 *  失败后按 3s×n 封顶 30s 自己重拉，成功一次（REST 或 SSE work 推送）就清掉 */
export const workStale = signal<string>("");
let staleTries = 0, staleTimer: ReturnType<typeof setTimeout> | undefined;
function clearStale() { workStale.value = ""; staleTries = 0; clearTimeout(staleTimer); staleTimer = undefined; }

let workInflight: Promise<void> | null = null;
/** 拉一份看板。同一时刻只发一个（首屏 startLive 与 WorkPage 挂载各叫一次，4519 实测发了两遍）：在飞的那个就是答案 */
export function refreshWork(): Promise<void> {
  if (workInflight) return workInflight;
  const pull = doRefreshWork().finally(() => { if (workInflight === pull) workInflight = null; });
  return workInflight = pull;
}
async function doRefreshWork() {
  // 同代可比较版本。跨代响应和旧服务器保留发起请求时的接收顺序保护。
  const before = received, generation = connection;
  try {
    const data = await getJSON<WorkItemsPayload>("/api/work/items");
    if (generation === connection) setWorkItems(data, before);
  } catch (e) {
    if (generation !== connection || before !== received) return;
    const msg = (e as ApiError).message || "看板暂时载入不了";
    if (!workItems.value) { workError.value = msg; return; }
    workStale.value = msg;
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => void refreshWork(), sseRetryDelayMs(++staleTries));
  }
}

export const recentLoaded = signal(false);
export const recentLoading = signal(false);
let recentAt = 0, recentInflight: Promise<void> | null = null;
/** 按需拉取更早历史（点开侧栏「已读·更早」/「自动例行」或切项目视角时触发）；SSE work 一推就跟着刷，5 秒内防抖 */
export function refreshRecent(force = false): Promise<void> {
  if (recentInflight) return recentInflight;
  if (!force && recentLoaded.value && Date.now() - recentAt < 5_000) return Promise.resolve();
  recentLoading.value = true;
  recentInflight = getJSON<DevRecentItem[]>("/api/dev/recent")
    .then((r) => { recent.value = Array.isArray(r) ? r : []; recentAt = Date.now(); recentLoaded.value = true; })
    .catch((e) => { toast(`会话列表没拉到：${(e as ApiError).message}`, "bad"); })
    .finally(() => { recentLoading.value = false; recentInflight = null; });
  return recentInflight;
}
/** 仅供单测重置按需历史加载标记 */
export function resetRecentStateForTests() {
  recent.value = []; recentLoaded.value = false; recentLoading.value = false; recentAt = 0; lastArchivedCount = undefined;
}

const onMarkedSeenHooks = new Set<(ids: readonly string[]) => void>();
export function registerMarkedSeenHook(fn: (ids: readonly string[]) => void): () => void {
  onMarkedSeenHooks.add(fn);
  return () => onMarkedSeenHooks.delete(fn);
}

/** 标看过：先在本地标上（界面立刻收起），服务端回来再以 SSE / 重拉为准；一张都没对上（409 WORK_ITEM_GONE）不算错 */
export async function markSeen(ids: string[]) {
  if (!ids.length) return;
  for (const fn of onMarkedSeenHooks) fn(ids);
  const cur = workItems.value;
  if (cur) {
    const idSet = new Set(ids);
    workItems.value = {
      ...cur,
      items: cur.items.map((it) => (idSet.has(it.id) ? { ...it, seen: true, fresh: false, manualUnread: undefined, unreadCount: undefined } : it)),
    };
  }
  const r = await postResult<{ marked: string[]; missing: string[] }>("/api/work/items/seen", { ids });
  if (!r.ok && r.errorCode !== "WORK_ITEM_GONE") toast(r.msg || "没标上", "bad");
  if (ids.some((id) => id.startsWith("as:"))) {
    void import("../assistant/store.ts").then((m) => m.pollAssistant(), () => {});
  }
  await refreshWork();
}

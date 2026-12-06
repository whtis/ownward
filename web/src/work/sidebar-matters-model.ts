// V4 左侧 248px 宽栏事项区的纯逻辑模型：
// - 状态视角：需要你（置顶展开）→ 进行中/待看（人工活跃项直观展开，取消硬截 10 条）→ 已完成·更早（默认折叠，按需合并 /api/dev/recent）→ 自动例行（默认折叠，收纳 automated 任务）；空组自动隐藏；
// - 项目视角：原地二级折叠组（按最近活跃排序，点击展开/折叠）；
// - 当前选中事项保底可见：深链 / ⌘K / 今日页跳进折叠组或更早历史时，精准定位所在组并确保激活行可见。
import type { DevRecentItem } from "../types.ts";
import { bucketOf, headlineOf, mergeAll, NO_PROJECT, projectOf, roleColor, type Bucket, type GroupMode, type WorkItemX } from "./list-model.ts";

export const SIDEBAR_PAGE_SIZE = 20;

export type SidebarViewMode = GroupMode;
export type SidebarGroupKind = "needs-you" | "active" | "done" | "auto" | "project";

export interface SidebarMatterGroup {
  key: string;
  label: string;
  kind: SidebarGroupKind;
  collapsible: boolean;
  defaultOpen: boolean;
  color?: string;
  attentionCount: number;
  runningCount: number;
  items: WorkItemX[];
  /** 挂载在组内父事项下方的协作子任务（key = 父事项 id，按紧急度与最近活跃排序） */
  childrenByRoot?: Record<string, WorkItemX[]>;
}

const BUCKET_ORDER: Record<Bucket, number> = {
  "needs-you": 0,
  running: 1,
  review: 2,
  pr: 3,
  done: 4,
};

const byTimeDesc = (a: WorkItemX, b: WorkItemX) => (b.lastAt || 0) - (a.lastAt || 0);

/** 是否来自 TIS.ME（主助手事卡）：主助手事卡本身（kind=ask）或由主助手派发/关联跟进的普通事项（排除自动例行） */
export function isAssistantMatter(it: Pick<WorkItemX, "kind" | "fromAssistant" | "automated">): boolean {
  if (it.automated) return false;
  return it.kind === "ask" || it.fromAssistant === true;
}

const validMatter = (it: WorkItemX, isArchived?: (id: string, lastAt: number) => boolean): boolean => {
  if (headlineOf(it).startsWith("<ownward-")) return false;
  if (isArchived?.(it.links?.sessionId || it.id, it.lastAt || 0)) return false;
  return true;
};

/** 合并看板（3 天内）与按需拉取的 /api/dev/recent（排除 role-main 长期壳）及更早的主助手未派发事卡，并保底补入当前深链选中的未归档事项 */
export function mergeSidebarPool(
  board: readonly WorkItemX[],
  recentRows: readonly DevRecentItem[],
  includeHistory: boolean,
  selected?: WorkItemX | null,
  isArchived?: (id: string, lastAt: number) => boolean,
  olderAskItems?: readonly WorkItemX[],
): WorkItemX[] {
  const cleanRecent = includeHistory ? recentRows.filter((r) => r.kind !== "role-main") : [];
  const merged = (includeHistory && cleanRecent.length > 0 ? mergeAll([...board], cleanRecent) : [...board]) as WorkItemX[];
  if (includeHistory && olderAskItems?.length) {
    const existingIds = new Set(merged.map((it) => it.id));
    for (const ask of olderAskItems) {
      if (!existingIds.has(ask.id)) {
        existingIds.add(ask.id);
        merged.push(ask);
      }
    }
  }
  const pool = merged.filter((it) => validMatter(it, isArchived));
  if (selected && validMatter(selected, isArchived) && !pool.some((it) => it.id === selected.id)) {
    pool.push(selected);
  }
  return pool;
}

const byUrgencyAndTime = (a: WorkItemX, b: WorkItemX) =>
  (BUCKET_ORDER[bucketOf(a)] ?? 9) - (BUCKET_ORDER[bucketOf(b)] ?? 9) || byTimeDesc(a, b);

/** 判断父事项的子任务里是否有活跃/未读/待处理项或当前正被选中（有则左栏默认展开子行） */
export function hasActiveSubtask(children: readonly WorkItemX[], selectedId?: string | null): boolean {
  return children.some((c) => {
    if (selectedId && c.id === selectedId) return true;
    const b = bucketOf(c);
    return b === "needs-you" || b === "running" || b === "review";
  });
}

/** 收集全池中属于各父事项的非待处理协作子任务（needs-you 子任务始终独立置顶，绝不折入父行下） */
function buildPoolChildrenMap(pool: readonly WorkItemX[]): Map<string, WorkItemX[]> {
  const byRoot = new Map<string, WorkItemX[]>();
  for (const it of pool) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id) continue;
    if (bucketOf(it) === "needs-you") continue;
    let list = byRoot.get(rootId);
    if (!list) { list = []; byRoot.set(rootId, list); }
    list.push(it);
  }
  for (const list of byRoot.values()) list.sort(byUrgencyAndTime);
  return byRoot;
}

/** 组内 family 与协作主子卡去重；keepAllWaiting=true 时保留每一条需要你处理的事项；当前选中项若已挂在父行子列表下则不重复补到底部 */
export function dedupeSidebarItems(
  members: readonly WorkItemX[],
  selectedId?: string | null,
  keepAllWaiting = false,
): WorkItemX[] {
  if (keepAllWaiting) return [...members];
  const families = new Map<string, WorkItemX>();
  for (const it of members) {
    if (!it.family) continue;
    const prior = families.get(it.family.key);
    if (!prior || it.family.latest || (!prior.family?.latest && byTimeDesc(it, prior) < 0)) {
      families.set(it.family.key, it);
    }
  }
  const reps = members.filter((it) => !it.family || families.get(it.family.key) === it);
  const ids = new Set(reps.map((it) => it.id));
  const visible = reps.filter((it) => !it.collaboration || it.collaboration.rootTaskId === it.id || !ids.has(it.collaboration.rootTaskId));
  if (selectedId) {
    const exact = members.find((it) => it.id === selectedId);
    const coveredAsChild = Boolean(exact?.collaboration && exact.collaboration.rootTaskId !== exact.id && visible.some((v) => v.id === exact.collaboration!.rootTaskId));
    if (exact && !coveredAsChild && !visible.some((it) => it.id === exact.id)) visible.push(exact);
  }
  return visible;
}

function attachGroupChildren(
  parents: readonly WorkItemX[],
  poolChildren: ReadonlyMap<string, WorkItemX[]>,
  claimed: Set<string>,
  allowChild: (child: WorkItemX) => boolean = () => true,
): Record<string, WorkItemX[]> | undefined {
  let out: Record<string, WorkItemX[]> | undefined;
  for (const p of parents) {
    const raw = poolChildren.get(p.id);
    if (!raw?.length) continue;
    const picked = raw.filter((c) => !claimed.has(c.id) && allowChild(c));
    if (!picked.length) continue;
    for (const c of picked) claimed.add(c.id);
    if (!out) out = {};
    out[p.id] = picked;
  }
  return out;
}

/** 「状态」视角分组：空组一律隐藏 */
export function buildStatusSidebarGroups(pool: readonly WorkItemX[], selectedId?: string | null): SidebarMatterGroup[] {
  const out: SidebarMatterGroup[] = [];
  const poolChildren = buildPoolChildrenMap(pool);
  const claimed = new Set<string>();

  const needsMembers = pool.filter((it) => bucketOf(it) === "needs-you").sort(byTimeDesc);
  if (needsMembers.length > 0) {
    const needsItems = dedupeSidebarItems(needsMembers, selectedId, true);
    const childrenByRoot = attachGroupChildren(needsItems, poolChildren, claimed, (c) => !c.automated);
    out.push({
      key: "needs-you",
      label: "需要你",
      kind: "needs-you",
      collapsible: true,
      defaultOpen: true,
      attentionCount: needsMembers.length,
      runningCount: 0,
      items: needsItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  const activeMembers = pool.filter((it) => !it.automated && !claimed.has(it.id) && (bucketOf(it) === "running" || bucketOf(it) === "review"));
  const activeItems = dedupeSidebarItems(activeMembers, selectedId).sort(byUrgencyAndTime);
  if (activeItems.length > 0) {
    const childrenByRoot = attachGroupChildren(activeItems, poolChildren, claimed, (c) => !c.automated);
    out.push({
      key: "active",
      label: "活跃事项",
      kind: "active",
      collapsible: true,
      defaultOpen: true,
      attentionCount: 0,
      runningCount: activeItems.filter((it) => bucketOf(it) === "running").length,
      items: activeItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  const doneMembers = pool.filter((it) => !it.automated && !claimed.has(it.id) && (bucketOf(it) === "done" || bucketOf(it) === "pr"));
  const doneItems = dedupeSidebarItems(doneMembers, selectedId).sort(byTimeDesc);
  if (doneItems.length > 0) {
    const childrenByRoot = attachGroupChildren(doneItems, poolChildren, claimed, (c) => !c.automated && (bucketOf(c) === "done" || bucketOf(c) === "pr"));
    out.push({
      key: "done",
      label: "已完成 · 更早",
      kind: "done",
      collapsible: true,
      defaultOpen: false,
      attentionCount: 0,
      runningCount: 0,
      items: doneItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  const autoMembers = pool.filter((it) => !!it.automated && !claimed.has(it.id) && bucketOf(it) !== "needs-you");
  const autoItems = dedupeSidebarItems(autoMembers, selectedId).sort(byUrgencyAndTime);
  if (autoItems.length > 0) {
    const childrenByRoot = attachGroupChildren(autoItems, poolChildren, claimed, (c) => !!c.automated);
    out.push({
      key: "auto",
      label: "自动例行",
      kind: "auto",
      collapsible: true,
      defaultOpen: false,
      attentionCount: 0,
      runningCount: autoItems.filter((it) => bucketOf(it) === "running").length,
      items: autoItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  return out;
}

/** 「项目」视角：按最近活跃时间倒序排列二级折叠组，组内按紧急度与时间排 */
export function buildProjectSidebarGroups(
  pool: readonly WorkItemX[],
  selectedId?: string | null,
): SidebarMatterGroup[] {
  const poolChildren = buildPoolChildrenMap(pool);
  const waiting = pool.filter((it) => bucketOf(it) === "needs-you");
  const waitingIds = new Set(waiting.map((it) => it.id));
  const restPool = pool.filter((it) => bucketOf(it) !== "needs-you" && (!it.collaboration || it.collaboration.rootTaskId === it.id || !waitingIds.has(it.collaboration.rootTaskId)));
  const rest = dedupeSidebarItems(restPool, selectedId);
  const combined = [...waiting, ...rest];
  const claimed = new Set<string>();

  const byGroup = new Map<string, WorkItemX[]>();
  for (const it of combined) {
    const name = projectOf(it);
    let list = byGroup.get(name);
    if (!list) { list = []; byGroup.set(name, list); }
    list.push(it);
  }

  const groups: { group: SidebarMatterGroup; latestAt: number }[] = [];
  for (const [name, list] of byGroup) {
    if (!list.length) continue;
    list.sort(byUrgencyAndTime);
    const childrenByRoot = attachGroupChildren(list, poolChildren, claimed);
    const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
    const latestAt = Math.max(0, ...list.map((it) => it.lastAt || 0), ...childList.map((c) => c.lastAt || 0));
    groups.push({
      latestAt,
      group: {
        key: `project:${name}`,
        label: name,
        kind: "project",
        collapsible: true,
        defaultOpen: false,
        color: roleColor(undefined, name),
        attentionCount: list.filter((it) => bucketOf(it) === "needs-you").length,
        runningCount: list.filter((it) => bucketOf(it) === "running").length + childList.filter((c) => bucketOf(c) === "running").length,
        items: list,
        ...(childrenByRoot ? { childrenByRoot } : {}),
      },
    });
  }

  groups.sort((a, b) => b.latestAt - a.latestAt || a.group.label.localeCompare(b.group.label));
  return groups.map((x) => x.group);
}

export function buildSidebarGroups(
  pool: readonly WorkItemX[],
  mode: SidebarViewMode,
  selectedId?: string | null,
): SidebarMatterGroup[] {
  return mode === "project"
    ? buildProjectSidebarGroups(pool, selectedId)
    : buildStatusSidebarGroups(pool, selectedId);
}

/** 查找某个事项（或挂载在其父事项下的协作子任务）所在的二级分组（供深链 / ⌘K 跳转时自动展开折叠组） */
export function groupContainingItem(
  groups: readonly SidebarMatterGroup[],
  itemId: string | null | undefined,
): SidebarMatterGroup | null {
  if (!itemId) return null;
  return groups.find((g) =>
    g.items.some((it) => it.id === itemId)
    || Object.values(g.childrenByRoot || {}).some((list) => list.some((c) => c.id === itemId)),
  ) || null;
}

/** 计算单个组当前应渲染的事项切片：支持分批展开，且折叠时若组内含当前激活项（或其子任务）则保底保留该行 */
export function sliceVisibleGroupItems(
  group: SidebarMatterGroup,
  isOpen: boolean,
  limit = SIDEBAR_PAGE_SIZE,
  selectedId?: string | null,
): { shown: WorkItemX[]; remaining: number } {
  if (!group.collapsible) {
    return { shown: group.items, remaining: 0 };
  }
  const matchesSelected = (it: WorkItemX) =>
    !!selectedId && (it.id === selectedId || Boolean(group.childrenByRoot?.[it.id]?.some((c) => c.id === selectedId)));
  if (!isOpen) {
    const active = selectedId ? group.items.find(matchesSelected) : undefined;
    return { shown: active ? [active] : [], remaining: 0 };
  }
  const selIdx = selectedId ? group.items.findIndex(matchesSelected) : -1;
  const cap = Math.max(SIDEBAR_PAGE_SIZE, limit, selIdx >= 0 ? selIdx + 1 : 0);
  const shown = group.items.slice(0, cap);
  return { shown, remaining: Math.max(0, group.items.length - shown.length) };
}

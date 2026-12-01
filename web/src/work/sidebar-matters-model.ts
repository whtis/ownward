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

/** 组内 family 与协作主子卡去重；keepAllWaiting=true 时保留每一条需要你处理的事项；当前选中项若在组内则保底保留 */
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
    if (exact && !visible.some((it) => it.id === exact.id)) visible.push(exact);
  }
  return visible;
}

/** 「状态」视角分组：空组一律隐藏 */
export function buildStatusSidebarGroups(pool: readonly WorkItemX[], selectedId?: string | null): SidebarMatterGroup[] {
  const out: SidebarMatterGroup[] = [];

  const needsMembers = pool.filter((it) => bucketOf(it) === "needs-you").sort(byTimeDesc);
  if (needsMembers.length > 0) {
    out.push({
      key: "needs-you",
      label: "需要你",
      kind: "needs-you",
      collapsible: true,
      defaultOpen: true,
      attentionCount: needsMembers.length,
      runningCount: 0,
      items: dedupeSidebarItems(needsMembers, selectedId, true),
    });
  }

  const activeMembers = pool.filter((it) => !it.automated && (bucketOf(it) === "running" || bucketOf(it) === "review"));
  const activeItems = dedupeSidebarItems(activeMembers, selectedId).sort((a, b) => {
    const ra = BUCKET_ORDER[bucketOf(a)] ?? 9;
    const rb = BUCKET_ORDER[bucketOf(b)] ?? 9;
    return ra - rb || byTimeDesc(a, b);
  });
  if (activeItems.length > 0) {
    out.push({
      key: "active",
      label: "活跃事项",
      kind: "active",
      collapsible: true,
      defaultOpen: true,
      attentionCount: 0,
      runningCount: activeItems.filter((it) => bucketOf(it) === "running").length,
      items: activeItems,
    });
  }

  const doneMembers = pool.filter((it) => !it.automated && (bucketOf(it) === "done" || bucketOf(it) === "pr"));
  const doneItems = dedupeSidebarItems(doneMembers, selectedId).sort(byTimeDesc);
  if (doneItems.length > 0) {
    out.push({
      key: "done",
      label: "已完成 · 更早",
      kind: "done",
      collapsible: true,
      defaultOpen: false,
      attentionCount: 0,
      runningCount: 0,
      items: doneItems,
    });
  }

  const autoMembers = pool.filter((it) => !!it.automated && bucketOf(it) !== "needs-you");
  const autoItems = dedupeSidebarItems(autoMembers, selectedId).sort((a, b) => {
    const ra = BUCKET_ORDER[bucketOf(a)] ?? 9;
    const rb = BUCKET_ORDER[bucketOf(b)] ?? 9;
    return ra - rb || byTimeDesc(a, b);
  });
  if (autoItems.length > 0) {
    out.push({
      key: "auto",
      label: "自动例行",
      kind: "auto",
      collapsible: true,
      defaultOpen: false,
      attentionCount: 0,
      runningCount: autoItems.filter((it) => bucketOf(it) === "running").length,
      items: autoItems,
    });
  }

  return out;
}

/** 「项目」视角：按最近活跃时间倒序排列二级折叠组，组内按紧急度与时间排 */
export function buildProjectSidebarGroups(
  pool: readonly WorkItemX[],
  selectedId?: string | null,
): SidebarMatterGroup[] {
  const waiting = pool.filter((it) => bucketOf(it) === "needs-you");
  const rest = dedupeSidebarItems(pool.filter((it) => bucketOf(it) !== "needs-you"), selectedId);
  const combined = [...waiting, ...rest];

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
    list.sort((a, b) => BUCKET_ORDER[bucketOf(a)] - BUCKET_ORDER[bucketOf(b)] || byTimeDesc(a, b));
    const latestAt = Math.max(0, ...list.map((it) => it.lastAt || 0));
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
        runningCount: list.filter((it) => bucketOf(it) === "running").length,
        items: list,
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

/** 查找某个事项所在的二级分组（供深链 / ⌘K 跳转时自动展开折叠组） */
export function groupContainingItem(
  groups: readonly SidebarMatterGroup[],
  itemId: string | null | undefined,
): SidebarMatterGroup | null {
  if (!itemId) return null;
  return groups.find((g) => g.items.some((it) => it.id === itemId)) || null;
}

/** 计算单个组当前应渲染的事项切片：支持分批展开，且折叠时若组内含当前激活项则保底保留该行 */
export function sliceVisibleGroupItems(
  group: SidebarMatterGroup,
  isOpen: boolean,
  limit = SIDEBAR_PAGE_SIZE,
  selectedId?: string | null,
): { shown: WorkItemX[]; remaining: number } {
  if (!group.collapsible) {
    return { shown: group.items, remaining: 0 };
  }
  if (!isOpen) {
    const active = selectedId ? group.items.find((it) => it.id === selectedId) : undefined;
    return { shown: active ? [active] : [], remaining: 0 };
  }
  const selIdx = selectedId ? group.items.findIndex((it) => it.id === selectedId) : -1;
  const cap = Math.max(SIDEBAR_PAGE_SIZE, limit, selIdx >= 0 ? selIdx + 1 : 0);
  const shown = group.items.slice(0, cap);
  return { shown, remaining: Math.max(0, group.items.length - shown.length) };
}

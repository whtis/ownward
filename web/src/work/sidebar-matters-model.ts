// V4 左侧 248px 宽栏事项区的纯逻辑模型（方案 B+ 双视图同源 × Y 原行稳态）：
// - 状态视角：置顶（≤5 条软上限，空隐藏）→ 工作中（主对话 + 角色会话全话题平权统一分类，点开消未读/追问/待处理均原地更新不跳分类）→ 自动例行（默认折叠）；
// - 项目视角：置顶 → 原地二级折叠项目组（按最近活跃排序，点击展开/折叠）；
// - 全部 PR 移出工作侧栏（留今日页静默查看）；待处理（action）与普通未读（unread）正交拆分计数与筛选；
// - 提供闲置超过 7 天未动会话的建议归档筛选器（自动跳过置顶 / 进行中 / 待处理 / 未读失败 / 自动例行）；
// - 当前选中事项保底可见：深链 / ⌘K / 今日页跳进折叠组或分页之后时，精准定位所在组并确保激活行可见。
import type { DecisionView, DevRecentItem } from "../types.ts";
import type { SidebarKindFilter, SidebarScope } from "../state/work.ts";
import { archiveTargetId, canArchiveItem } from "./archive-model.ts";
import { bucketOf, headlineOf, mergeAll, projectOf, roleColor, type Bucket, type GroupMode, type WorkItemX } from "./list-model.ts";
import type { PinnedView } from "./task-types.ts";
import { compareNeedsYou, delegatedOnlyParentIds, effectiveBucket, resolvePinnedItems } from "./triage-model.ts";

export const SIDEBAR_PAGE_SIZE = 20;
export const SIDEBAR_PIN_CAP = 5;
export const IDLE_ARCHIVE_DAYS = 7;
export const SESSION_ARCHIVE_LIMIT = 200;

export type SidebarViewMode = GroupMode;
export type SidebarGroupKind = "pinned" | "working" | "auto" | "project";
export type SidebarSignalKind = "running" | "action" | "unread" | "read";
export type SidebarActionTone = "warn" | "danger";
export type SidebarActionLabel = "待回复" | "待确认" | "待拍板" | "待放行" | "出错";

export interface SidebarRowSignal {
  kind: SidebarSignalKind;
  /** action 态短动作标（待回复 / 待确认 / 待拍板 / 待放行 / 出错） */
  label?: SidebarActionLabel;
  tone?: SidebarActionTone;
  /** 可验证的真实新增未读条数（缺省时渲染轻量未读点，绝不伪造计数） */
  unreadCount?: number;
  manualUnread?: boolean;
}

export interface SubtasksAggregate {
  kind: "action" | "unread" | "running" | "none";
  actionCount: number;
  actionLabel?: SidebarActionLabel;
  actionTone?: SidebarActionTone;
  /** 子任务汇总未读数（来自真实未读子任务或真实未读条数） */
  unreadCount: number;
  unreadItemCount: number;
  runningCount: number;
}

export interface SidebarGroupBuildOpts {
  expandDone?: boolean;
  expandProjects?: boolean;
  expandAll?: boolean;
  pinned?: readonly PinnedView[];
  pendingRequestedAt?: ReadonlyMap<string, number>;
  roomsOnly?: boolean;
  pendingOnly?: boolean;
  unreadOnly?: boolean;
  roomsEnabled?: boolean;
  isArchived?: (id: string, lastAt: number) => boolean;
}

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

/** 是否为多角色协作室事项（id = "room:<id>" 或附带 room 元信息） */
export function isRoomMatter(it: Pick<WorkItemX, "id" | "room">): boolean {
  return Boolean(it.room) || it.id.startsWith("room:");
}

/** 找出池中拥有可见协作子任务的父任务 id（父行展开时按 ownSeen 呈现自身态，折叠时聚合子任务提示） */
function rootsWithVisibleChildren(pool: readonly WorkItemX[]): Set<string> {
  const out = new Set<string>();
  for (const it of pool) {
    const rootId = it.collaboration?.rootTaskId;
    if (rootId && rootId !== it.id) out.add(rootId);
  }
  return out;
}

/** 侧边栏四态层级判定（按优先级：明确待处理动作 > 进行中 > 普通未读 > 已读留白；PR 绝不进入待处理） */
export function sidebarRowSignal(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  pendingDecision?: Pick<DecisionView, "kind"> | null,
  opts: { hasVisibleChildren?: boolean } = {},
): SidebarRowSignal {
  if (it.kind === "pr") return { kind: "read" };
  const b = effectiveBucket(it, delegatedParents);
  const delegatedDoneWithKids = Boolean(
    opts.hasVisibleChildren
    && delegatedParents?.has(it.id)
    && it.collaboration?.ownColumn === "done",
  );
  const ownFailed = delegatedParents?.has(it.id)
    ? it.collaboration?.ownFailed === true
    : it.failed === true;
  const isFailed = ownFailed && !it.seen;
  if (b === "needs-you" || isFailed || (!delegatedParents?.has(it.id) && it.pending > 0)) {
    if (isFailed || it.room?.status === "halted") {
      return { kind: "action", label: "出错", tone: "danger" };
    }
    if (pendingDecision?.kind === "question" || /待答复|等你回答|待回复/.test(it.reason || "")) {
      return { kind: "action", label: "待回复", tone: "warn" };
    }
    if (it.room?.status === "ready_to_deliver" || /可交付|放行/.test(it.reason || "")) {
      return { kind: "action", label: "待放行", tone: "warn" };
    }
    if (pendingDecision?.kind === "signoff" || it.kind === "ask" || /拍板|选角色|确认角色/.test(it.reason || "")) {
      return { kind: "action", label: "待拍板", tone: "warn" };
    }
    return { kind: "action", label: "待确认", tone: "warn" };
  }
  if (b === "running" && !delegatedDoneWithKids) return { kind: "running" };
  const ownUnreadDone = delegatedDoneWithKids && !ownFailed && it.collaboration?.ownSeen !== true;
  if (((b === "review" || ownUnreadDone) && !ownFailed && !it.seen) || it.manualUnread === true) {
    // 父任务自身已读、仅因可见子任务有新动态被树时间推新时：展开态自身留白（折叠态由 effectiveParentSignal 聚合子任务提示）
    if (opts.hasVisibleChildren && !it.manualUnread && it.collaboration?.rootTaskId === it.id && it.collaboration.ownSeen === true) {
      return { kind: "read" };
    }
    const count = typeof it.unreadCount === "number" && it.unreadCount > 0 ? it.unreadCount : undefined;
    return {
      kind: "unread",
      ...(count ? { unreadCount: count } : {}),
      ...(it.manualUnread ? { manualUnread: true } : {}),
    };
  }
  return { kind: "read" };
}

const ACTION_PRIORITY: Record<SidebarActionLabel, number> = { "出错": 0, "待放行": 1, "待拍板": 2, "待回复": 3, "待确认": 4 };

/** 汇总父节点下子任务状态（折叠态向上透出：待处理优先于未读，再优先于进行中） */
export function aggregateSubtasksSignal(
  children: readonly WorkItemX[],
  delegatedParents?: ReadonlySet<string>,
  decisionFor?: (it: WorkItemX) => Pick<DecisionView, "kind"> | null | undefined,
): SubtasksAggregate {
  let actionCount = 0;
  let actionLabel: SidebarActionLabel | undefined;
  let actionTone: SidebarActionTone | undefined;
  let unreadCount = 0;
  let unreadItemCount = 0;
  let runningCount = 0;
  for (const c of children) {
    const sig = sidebarRowSignal(c, delegatedParents, decisionFor?.(c));
    if (sig.kind === "action" && sig.label) {
      actionCount++;
      if (!actionLabel || ACTION_PRIORITY[sig.label] < ACTION_PRIORITY[actionLabel]) {
        actionLabel = sig.label;
        actionTone = sig.tone;
      }
    } else if (sig.kind === "unread") {
      unreadItemCount++;
      unreadCount += sig.unreadCount && sig.unreadCount > 0 ? sig.unreadCount : 1;
    } else if (sig.kind === "running") {
      runningCount++;
    }
  }
  const kind = actionCount > 0 ? "action" : unreadItemCount > 0 ? "unread" : runningCount > 0 ? "running" : "none";
  return { kind, actionCount, actionLabel, actionTone, unreadCount, unreadItemCount, runningCount };
}

/** 计算父行最终呈现信号：展开时各自独立精确展示自身态；折叠时若子任务存在待处理或未读则向上透出汇总提示（待处理优先于未读） */
export function effectiveParentSignal(
  own: SidebarRowSignal,
  childrenAgg: SubtasksAggregate,
  subExpanded: boolean,
): SidebarRowSignal {
  if (subExpanded || childrenAgg.kind === "none") return own;
  if (own.kind === "action") return own;
  if (childrenAgg.kind === "action" && childrenAgg.actionLabel) {
    return { kind: "action", label: childrenAgg.actionLabel, tone: childrenAgg.actionTone };
  }
  if (own.kind === "running") return own;
  if (own.kind === "unread") {
    if (childrenAgg.kind === "unread" && childrenAgg.unreadCount > 0) {
      const ownN = own.unreadCount && own.unreadCount > 0 ? own.unreadCount : 1;
      return { kind: "unread", unreadCount: ownN + childrenAgg.unreadCount, ...(own.manualUnread ? { manualUnread: true } : {}) };
    }
    return own;
  }
  // own.kind === "read"
  if (childrenAgg.kind === "unread") {
    return { kind: "unread", ...(childrenAgg.unreadCount > 0 ? { unreadCount: childrenAgg.unreadCount } : {}) };
  }
  if (childrenAgg.kind === "running") return { kind: "running" };
  return own;
}

/** 是否属于「明确待处理」项（供顶部「待处理 N」计数与筛选使用；不含 PR 与普通未读） */
export function isPendingAttentionItem(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  rootsWithKids?: ReadonlySet<string>,
): boolean {
  const sig = sidebarRowSignal(it, delegatedParents, undefined, { hasVisibleChildren: rootsWithKids?.has(it.id) === true });
  return sig.kind === "action";
}

/** 是否属于「普通未读」项（供顶部「未读 M」计数与筛选使用；严格不含待处理项与背景成功自动例行） */
export function isPlainUnreadItem(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  rootsWithKids?: ReadonlySet<string>,
): boolean {
  const sig = sidebarRowSignal(it, delegatedParents, undefined, { hasVisibleChildren: rootsWithKids?.has(it.id) === true });
  return sig.kind === "unread" && (!it.automated || it.manualUnread === true);
}

/** 提取可安全纳入一键「全部已读」的普通未读事项 id（严格排除待处理/失败/进行中/PR/后台成功例行） */
export function plainUnreadIdsOf(pool: readonly WorkItemX[], delegatedParents?: ReadonlySet<string>): string[] {
  const delegated = delegatedParents ?? delegatedOnlyParentIds(pool);
  const rootsWithKids = rootsWithVisibleChildren(pool);
  const seenIds = new Set<string>();
  const out: string[] = [];
  for (const it of pool) {
    if (seenIds.has(it.id)) continue;
    if (!isPlainUnreadItem(it, delegated, rootsWithKids)) continue;
    if (!it.acts.includes("seen") && !it.manualUnread) continue;
    seenIds.add(it.id);
    out.push(it.id);
  }
  return out;
}

/** 已读按工作项，归档按会话。同会话的其它轮次或子任务可能在当前筛选之外。 */
export function sidebarBatchTargets(
  pool: readonly WorkItemX[],
  chosen: readonly WorkItemX[],
  plainUnreadIds: readonly string[],
) {
  const blocked = new Set<string>();
  const blockedParents = new Set<string>();
  for (const it of pool) {
    if (canArchiveItem(it) && it.column !== "needs-you" && !(it.failed && !it.seen)
        && !it.collaboration?.running && !it.collaboration?.needsAttention) continue;
    blocked.add(archiveTargetId(it));
    if (it.collaboration) blockedParents.add(it.collaboration.rootTaskId);
  }
  const unread = new Set(plainUnreadIds);
  const readIds: string[] = [];
  const archiveIds = new Set<string>();
  let skipped = 0;
  for (const it of chosen) {
    if (unread.has(it.id) && it.column === "done" && !it.pending && !it.failed) readIds.push(it.id);
    const id = archiveTargetId(it);
    if (it.kind === "thread" || blocked.has(id) || blockedParents.has(it.id) || (it.collaboration && it.collaboration.rootTaskId !== it.id)) {
      skipped++;
    } else {
      archiveIds.add(id);
    }
  }
  return { archiveIds: [...archiveIds], readIds, skipped };
}

function dedupeFamilyRepsForCount(pool: readonly WorkItemX[]): WorkItemX[] {
  const families = new Map<string, WorkItemX>();
  for (const it of pool) {
    if (!it.family) continue;
    const prior = families.get(it.family.key);
    if (!prior || it.family.latest || (!prior.family?.latest && byTimeDesc(it, prior) < 0)) {
      families.set(it.family.key, it);
    }
  }
  return pool.filter((it) => !it.family || families.get(it.family.key) === it);
}

/** 顶部「待处理 N」计数：仅统计明确待处理动作条目（不含 PR、不含普通未读） */
export function countPendingAttention(pool: readonly WorkItemX[], delegatedParents?: ReadonlySet<string>): number {
  const delegated = delegatedParents ?? delegatedOnlyParentIds(pool);
  const rootsWithKids = rootsWithVisibleChildren(pool);
  let count = 0;
  for (const it of dedupeFamilyRepsForCount(pool)) {
    if (isPendingAttentionItem(it, delegated, rootsWithKids)) count++;
  }
  return count;
}

/** 顶部「未读 M」计数：仅统计普通未读条目（与「待处理 N」正交，不含待处理动作项） */
export function countPlainUnread(pool: readonly WorkItemX[], delegatedParents?: ReadonlySet<string>): number {
  const delegated = delegatedParents ?? delegatedOnlyParentIds(pool);
  const rootsWithKids = rootsWithVisibleChildren(pool);
  let count = 0;
  for (const it of dedupeFamilyRepsForCount(pool)) {
    if (isPlainUnreadItem(it, delegated, rootsWithKids)) count++;
  }
  return count;
}

/** 兼容统计：待处理 + 普通未读总数 */
export function countUnreadAttention(pool: readonly WorkItemX[], delegatedParents?: ReadonlySet<string>): number {
  return countPendingAttention(pool, delegatedParents) + countPlainUnread(pool, delegatedParents);
}

/** 筛出超过指定天数未动且可安全建议归档的闲置会话（自动跳过置顶、进行中、待处理、未读失败、自动例行与子任务） */
export function idleArchiveCandidates(
  pool: readonly WorkItemX[],
  pinnedList?: readonly PinnedView[],
  nowMs = Date.now(),
  days = IDLE_ARCHIVE_DAYS,
): WorkItemX[] {
  const cutoff = nowMs - days * 86_400_000;
  const pinnedRefs = new Set<string>();
  for (const p of pinnedList || []) {
    if (!p?.ref) continue;
    pinnedRefs.add(p.kind === "room" ? `room:${p.ref}` : p.ref);
  }
  const delegated = delegatedOnlyParentIds(pool);
  const rootsWithKids = rootsWithVisibleChildren(pool);
  const out: WorkItemX[] = [];
  for (const it of dedupeFamilyRepsForCount(pool)) {
    if (!it.id || it.kind === "pr" || it.id.startsWith("cc:") || it.automated) continue;
    if (it.collaboration && it.collaboration.rootTaskId !== it.id) continue;
    if (pinnedRefs.has(it.id) || (it.links?.sessionId && pinnedRefs.has(it.links.sessionId))) continue;
    const sig = sidebarRowSignal(it, delegated, undefined, { hasVisibleChildren: rootsWithKids.has(it.id) });
    if (sig.kind === "running" || sig.kind === "action") continue;
    if (it.column === "running" || it.column === "needs-you" || it.pending > 0) continue;
    if (it.room && (it.room.status === "running" || it.room.status === "ready_to_deliver" || it.room.status === "halted")) continue;
    if (it.failed && !it.seen) continue;
    if (!it.lastAt || it.lastAt > cutoff) continue;
    out.push(it);
  }
  return out.sort((a, b) => (a.lastAt || 0) - (b.lastAt || 0));
}

/** 按侧栏会话范围裁剪事项池（all = 全部会话，room = 仅协作室，observe = 外部旁观不走事项池），与关注筛选正交 */
export function scopeSidebarPool(pool: readonly WorkItemX[], scope: SidebarScope): WorkItemX[] {
  if (scope === "observe") return [];
  if (scope === "room") return pool.filter((it) => isRoomMatter(it));
  return [...pool];
}

/** 按侧栏筛选项过滤事项池（all = 全部，pending = 仅待处理，unread = 仅普通未读，兼容旧 room 调用）；
 *  筛选模式下保留含命中子任务的置顶父节点，以及 pending 模式下含待处理子任务的父节点，确保父子层级完整可见。 */
export function filterSidebarPool(
  pool: readonly WorkItemX[],
  kindFilter: SidebarKindFilter | "room",
  opts: { pinned?: readonly PinnedView[]; delegatedParents?: ReadonlySet<string> } = {},
): WorkItemX[] {
  if (kindFilter === "room") return pool.filter((it) => isRoomMatter(it));
  if (kindFilter !== "pending" && kindFilter !== "unread") return [...pool];
  const delegated = opts.delegatedParents ?? delegatedOnlyParentIds(pool);
  const rootsWithKids = rootsWithVisibleChildren(pool);
  const pinnedRefs = new Set((opts.pinned || []).filter((p) => p.kind === "task" || p.kind === "room").map((p) => (p.kind === "room" ? `room:${p.ref}` : p.ref)));
  const match = kindFilter === "pending"
    ? (it: WorkItemX) => isPendingAttentionItem(it, delegated, rootsWithKids)
    : (it: WorkItemX) => isPlainUnreadItem(it, delegated, rootsWithKids);
  const direct = new Set<string>();
  const neededRoots = new Set<string>();
  for (const it of pool) {
    if (!match(it)) continue;
    direct.add(it.id);
    const rootId = it.collaboration?.rootTaskId;
    if (rootId && rootId !== it.id && (pinnedRefs.has(rootId) || kindFilter === "pending")) {
      neededRoots.add(rootId);
    }
  }
  return pool.filter((it) => direct.has(it.id) || neededRoots.has(it.id));
}

const validMatter = (it: WorkItemX, isArchived?: (id: string, lastAt: number) => boolean): boolean => {
  // PR 统一移出工作侧栏（留今日页静默查看）
  if (it.kind === "pr") return false;
  if (headlineOf(it).startsWith("<ownward-")) return false;
  const checkId = isRoomMatter(it) || it.kind === "ask" ? it.id : (it.links?.sessionId || it.id);
  if (isArchived?.(checkId, it.lastAt || 0)) return false;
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
  const cleanRecent = includeHistory ? recentRows.filter((r) => r.kind !== "role-main" && r.kind !== "room") : [];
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

/** 判断父事项的子任务里是否有活跃/未读/待处理项或当前正被选中（有则左栏默认展开子行） */
export function hasActiveSubtask(children: readonly WorkItemX[], selectedId?: string | null): boolean {
  return children.some((c) => {
    if (selectedId && c.id === selectedId) return true;
    const b = bucketOf(c);
    return b === "needs-you" || b === "running" || b === "review";
  });
}

/** 收集全池中属于各可见父事项的全部协作子任务（含 needs-you 弹卡子任务）：
 *  只要父任务在当前池中可见，子任务始终归属到父任务下形成清晰父子层级，绝不在弹卡时脱离父任务扁平展示；
 *  若父任务不在当前池中（如已归档或被过滤），子任务保留为独立顶层行不丢失。 */
function buildPoolChildrenMap(
  pool: readonly WorkItemX[],
  delegatedParents?: ReadonlySet<string>,
  pendingRequestedAt?: ReadonlyMap<string, number>,
): Map<string, WorkItemX[]> {
  const poolIds = new Set(pool.map((it) => it.id));
  const eff = (it: WorkItemX) => effectiveBucket(it, delegatedParents);
  const byRoot = new Map<string, WorkItemX[]>();
  for (const it of pool) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id || !poolIds.has(rootId)) continue;
    let list = byRoot.get(rootId);
    if (!list) { list = []; byRoot.set(rootId, list); }
    list.push(it);
  }
  for (const list of byRoot.values()) {
    list.sort((a, b) => {
      const ba = eff(a), bb = eff(b);
      if (ba !== bb) return (BUCKET_ORDER[ba] ?? 9) - (BUCKET_ORDER[bb] ?? 9);
      if (ba === "needs-you") return compareNeedsYou(a, b, pendingRequestedAt);
      return byTimeDesc(a, b);
    });
  }
  return byRoot;
}

function needsYouRepresentative(
  root: WorkItemX,
  children: readonly WorkItemX[] | undefined,
  eff: (it: WorkItemX) => Bucket,
  pendingRequestedAt?: ReadonlyMap<string, number>,
): WorkItemX {
  const waiting: WorkItemX[] = [];
  if (eff(root) === "needs-you") waiting.push(root);
  if (children?.length) {
    for (const c of children) {
      if (eff(c) === "needs-you") waiting.push(c);
    }
  }
  if (waiting.length <= 1) return waiting[0] ?? root;
  waiting.sort((a, b) => compareNeedsYou(a, b, pendingRequestedAt));
  return waiting[0]!;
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
  allowChild: (child: WorkItemX, parent: WorkItemX) => boolean = () => true,
): Record<string, WorkItemX[]> | undefined {
  let out: Record<string, WorkItemX[]> | undefined;
  for (const p of parents) {
    const raw = poolChildren.get(p.id);
    if (!raw?.length) continue;
    const picked = raw.filter((c) => !claimed.has(c.id) && allowChild(c, p));
    if (!picked.length) continue;
    for (const c of picked) claimed.add(c.id);
    if (!out) out = {};
    out[p.id] = picked;
  }
  return out;
}

/** 「状态」视角分组（Y 原行稳态 × 完整父子层级）：顶部置顶区 → 工作中（统一全话题工作分类，读态/追问/待处理原地更新不跳组，子任务弹卡保留父子层级）→ 自动例行（默认折叠）；空组隐藏 */
export function buildStatusSidebarGroups(
  pool: readonly WorkItemX[],
  selectedId?: string | null,
  opts: SidebarGroupBuildOpts = {},
): SidebarMatterGroup[] {
  const out: SidebarMatterGroup[] = [];
  const delegatedParents = delegatedOnlyParentIds(pool);
  const eff = (it: WorkItemX) => effectiveBucket(it, delegatedParents);
  const byEffUrgency = (a: WorkItemX, b: WorkItemX) =>
    (BUCKET_ORDER[eff(a)] ?? 9) - (BUCKET_ORDER[eff(b)] ?? 9) || byTimeDesc(a, b);
  const claimed = new Set<string>();
  const filteredMode = Boolean(opts.pendingOnly || opts.unreadOnly);

  const { items: pinnedItems, claimedIds: pinnedClaimed } = resolvePinnedItems(pool, opts.pinned, {
    includeCc: !opts.roomsOnly && !filteredMode,
    includeFallback: !filteredMode,
    roomsOnly: opts.roomsOnly,
    roomsEnabled: opts.roomsEnabled,
    isArchived: opts.isArchived,
  });
  const poolChildren = buildPoolChildrenMap(pool, delegatedParents, opts.pendingRequestedAt);
  if (pinnedItems.length > 0) {
    for (const id of pinnedClaimed) claimed.add(id);
    const childrenByRoot = attachGroupChildren(pinnedItems, poolChildren, claimed);
    const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
    out.push({
      key: "pinned",
      label: "置顶",
      kind: "pinned",
      collapsible: true,
      defaultOpen: true,
      attentionCount: pinnedItems.filter((it) => eff(it) === "needs-you" || ((delegatedParents.has(it.id) ? it.collaboration?.ownFailed === true : it.failed === true) && !it.seen)).length
        + childList.filter((c) => eff(c) === "needs-you" || (c.failed === true && !c.seen)).length,
      runningCount: pinnedItems.filter((it) => eff(it) === "running").length + childList.filter((c) => eff(c) === "running").length,
      items: pinnedItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  // 「工作中」：合并所有活跃人工会话（主对话事卡 + 角色会话，无论待处理/进行中/未读/已读）以及需人介入（含子任务弹卡）的异常自动任务
  const ownFailedOf = (it: WorkItemX) => (delegatedParents.has(it.id) ? it.collaboration?.ownFailed === true : it.failed === true);
  const hasOwnAction = (it: WorkItemX) =>
    eff(it) === "needs-you" || (ownFailedOf(it) && !it.seen) || (!delegatedParents.has(it.id) && it.pending > 0);
  const parentsWithActionChild = new Set<string>();
  for (const [rootId, kids] of poolChildren) {
    if (claimed.has(rootId)) continue;
    if (kids.some((c) => !claimed.has(c.id) && hasOwnAction(c))) {
      parentsWithActionChild.add(rootId);
    }
  }
  const isActionAuto = (it: WorkItemX) => !!it.automated && (hasOwnAction(it) || parentsWithActionChild.has(it.id));
  const workingMembers = pool.filter((it) => !claimed.has(it.id) && (!it.automated || isActionAuto(it)));
  const workingItems = dedupeSidebarItems(workingMembers, selectedId);
  if (workingItems.length > 0) {
    for (const it of workingItems) claimed.add(it.id);
    const childrenByRoot = attachGroupChildren(
      workingItems,
      poolChildren,
      claimed,
      (c, parent) => hasOwnAction(c) || !c.automated || !!parent.automated,
    );
    if (opts.pendingOnly) {
      workingItems.sort((a, b) =>
        compareNeedsYou(
          needsYouRepresentative(a, childrenByRoot?.[a.id], eff, opts.pendingRequestedAt),
          needsYouRepresentative(b, childrenByRoot?.[b.id], eff, opts.pendingRequestedAt),
          opts.pendingRequestedAt,
        ),
      );
    } else {
      workingItems.sort(byTimeDesc);
    }
    const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
    const attentionCount = workingItems.filter(hasOwnAction).length + childList.filter(hasOwnAction).length;
    const runningCount = workingItems.filter((it) => eff(it) === "running").length + childList.filter((c) => eff(c) === "running").length;
    out.push({
      key: "working",
      label: opts.pendingOnly ? "待处理" : opts.unreadOnly ? "未读" : "工作中",
      kind: "working",
      collapsible: true,
      defaultOpen: true,
      attentionCount,
      runningCount,
      items: workingItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  const autoMembers = pool.filter((it) => !!it.automated && !claimed.has(it.id) && !isActionAuto(it));
  const autoItems = dedupeSidebarItems(autoMembers, selectedId).sort(byEffUrgency);
  if (autoItems.length > 0) {
    for (const it of autoItems) claimed.add(it.id);
    const childrenByRoot = attachGroupChildren(autoItems, poolChildren, claimed, (c) => !!c.automated);
    out.push({
      key: "auto",
      label: "自动例行",
      kind: "auto",
      collapsible: true,
      defaultOpen: false,
      attentionCount: 0,
      runningCount: autoItems.filter((it) => eff(it) === "running").length,
      items: autoItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  return out;
}

/** 「项目」视角：顶部置顶区 → 按最近活跃时间倒序排列二级折叠组，组内按紧急度与时间排并保持完整父子层级 */
export function buildProjectSidebarGroups(
  pool: readonly WorkItemX[],
  selectedId?: string | null,
  opts: SidebarGroupBuildOpts = {},
): SidebarMatterGroup[] {
  const delegatedParents = delegatedOnlyParentIds(pool);
  const eff = (it: WorkItemX) => effectiveBucket(it, delegatedParents);
  const claimed = new Set<string>();
  const pinnedOut: SidebarMatterGroup[] = [];
  const filteredMode = Boolean(opts.pendingOnly || opts.unreadOnly);

  const { items: pinnedItems, claimedIds: pinnedClaimed } = resolvePinnedItems(pool, opts.pinned, {
    includeCc: !opts.roomsOnly && !filteredMode,
    includeFallback: !filteredMode,
    roomsOnly: opts.roomsOnly,
    roomsEnabled: opts.roomsEnabled,
    isArchived: opts.isArchived,
  });
  const poolChildren = buildPoolChildrenMap(pool, delegatedParents, opts.pendingRequestedAt);
  if (pinnedItems.length > 0) {
    for (const id of pinnedClaimed) claimed.add(id);
    const childrenByRoot = attachGroupChildren(pinnedItems, poolChildren, claimed);
    const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
    pinnedOut.push({
      key: "pinned",
      label: "置顶",
      kind: "pinned",
      collapsible: true,
      defaultOpen: true,
      attentionCount: pinnedItems.filter((it) => eff(it) === "needs-you" || ((delegatedParents.has(it.id) ? it.collaboration?.ownFailed === true : it.failed === true) && !it.seen)).length
        + childList.filter((c) => eff(c) === "needs-you" || (c.failed === true && !c.seen)).length,
      runningCount: pinnedItems.filter((it) => eff(it) === "running").length + childList.filter((c) => eff(c) === "running").length,
      items: pinnedItems,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  const remaining = pool.filter((it) => !claimed.has(it.id));
  const remainingIds = new Set(remaining.map((it) => it.id));
  const isAttachedChild = (it: WorkItemX) =>
    Boolean(it.collaboration?.rootTaskId && it.collaboration.rootTaskId !== it.id && remainingIds.has(it.collaboration.rootTaskId));
  const waiting = remaining.filter((it) => eff(it) === "needs-you" && !isAttachedChild(it));
  const restPool = remaining.filter((it) => eff(it) !== "needs-you" && !isAttachedChild(it));
  const rest = dedupeSidebarItems(restPool, selectedId);
  const combined = [...waiting, ...rest];

  const byGroup = new Map<string, WorkItemX[]>();
  for (const it of combined) {
    const name = projectOf(it);
    let list = byGroup.get(name);
    if (!list) { list = []; byGroup.set(name, list); }
    list.push(it);
  }

  const groups: { group: SidebarMatterGroup; latestAt: number }[] = [];
  const needsAttention = (it: WorkItemX) => isPendingAttentionItem(it, delegatedParents);
  for (const [name, list] of byGroup) {
    if (!list.length) continue;
    for (const it of list) claimed.add(it.id);
    const childrenByRoot = attachGroupChildren(list, poolChildren, claimed);
    const treeBucket = (it: WorkItemX): Bucket => {
      const own = eff(it);
      if (own === "needs-you") return "needs-you";
      if (childrenByRoot?.[it.id]?.some((c) => eff(c) === "needs-you")) return "needs-you";
      return own;
    };
    list.sort((a, b) => {
      const ba = treeBucket(a), bb = treeBucket(b);
      if (ba !== bb) return (BUCKET_ORDER[ba] ?? 9) - (BUCKET_ORDER[bb] ?? 9);
      if (ba === "needs-you") {
        return compareNeedsYou(
          needsYouRepresentative(a, childrenByRoot?.[a.id], eff, opts.pendingRequestedAt),
          needsYouRepresentative(b, childrenByRoot?.[b.id], eff, opts.pendingRequestedAt),
          opts.pendingRequestedAt,
        );
      }
      return byTimeDesc(a, b);
    });
    const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
    const latestAt = Math.max(0, ...list.map((it) => it.lastAt || 0), ...childList.map((c) => c.lastAt || 0));
    groups.push({
      latestAt,
      group: {
        key: `project:${name}`,
        label: name,
        kind: "project",
        collapsible: true,
        defaultOpen: Boolean(opts.expandProjects),
        color: roleColor(undefined, name),
        attentionCount: list.filter(needsAttention).length + childList.filter(needsAttention).length,
        runningCount: list.filter((it) => eff(it) === "running").length + childList.filter((c) => eff(c) === "running").length,
        items: list,
        ...(childrenByRoot ? { childrenByRoot } : {}),
      },
    });
  }

  groups.sort((a, b) => b.latestAt - a.latestAt || a.group.label.localeCompare(b.group.label));
  return [...pinnedOut, ...groups.map((x) => x.group)];
}

export function buildSidebarGroups(
  pool: readonly WorkItemX[],
  mode: SidebarViewMode,
  selectedId?: string | null,
  opts: SidebarGroupBuildOpts = {},
): SidebarMatterGroup[] {
  return mode === "project"
    ? buildProjectSidebarGroups(pool, selectedId, { ...opts, expandProjects: opts.expandProjects ?? opts.expandAll })
    : buildStatusSidebarGroups(pool, selectedId, { ...opts, expandDone: opts.expandDone ?? opts.expandAll });
}

/** 只有真实项目组可以隐藏。保留当前会话和待处理入口，避免深链选中行或审批跟着消失。 */
export function canDismissProject(g: SidebarMatterGroup, selected: SidebarMatterGroup | null): boolean {
  return g.kind === "project" && g !== selected && !g.attentionCount
    && g.items.every((it) => it.kind !== "ask" && !!it.who?.project);
}

/** 先分完组再隐藏，置顶始终独立。项目有新活动（包括被置顶、家族合并或挂在父行下的任务）就自动回来。 */
export function hiddenProjects(
  pool: readonly WorkItemX[],
  groups: readonly SidebarMatterGroup[],
  selected: SidebarMatterGroup | null,
  dismissed: Readonly<Record<string, number>>,
): Set<string> {
  const hidden = new Set<string>();
  for (const g of groups) {
    const at = dismissed[g.label];
    if (!Number.isFinite(at) || !(at > 0) || !canDismissProject(g, selected)) continue;
    // 跨项目协作的子任务挂在父组，不能只按它自己的项目名找更新。
    if (Object.values(g.childrenByRoot ?? {}).some((children) => children.some((c) => c.lastAt > at))) continue;
    hidden.add(g.label);
  }
  if (hidden.size) for (const it of pool) {
    const project = it.who?.project;
    if (project && hidden.has(project) && it.lastAt > dismissed[project]!) hidden.delete(project);
  }
  return hidden;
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

/** 计算单个组当前应渲染的事项切片：置顶默认 5 条软上限，其余按 SIDEBAR_PAGE_SIZE 分批，折叠时保底保留当前激活项 */
export function sliceVisibleGroupItems(
  group: SidebarMatterGroup,
  isOpen: boolean,
  limit?: number,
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
  const baseCap = group.kind === "pinned" ? SIDEBAR_PIN_CAP : SIDEBAR_PAGE_SIZE;
  const selIdx = selectedId ? group.items.findIndex(matchesSelected) : -1;
  const cap = Math.max(baseCap, limit ?? baseCap, selIdx >= 0 ? selIdx + 1 : 0);
  const shown = group.items.slice(0, cap);
  return { shown, remaining: Math.max(0, group.items.length - shown.length) };
}

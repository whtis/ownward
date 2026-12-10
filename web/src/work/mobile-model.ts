// 移动端 V4「事项」合一页的纯逻辑（与 ios UI/WorkModel.swift、android ui/WorkModel.kt 同一张预期表，SELF.md 规则 12）：
// 1. 顶部「置顶」（0 条隐藏，按 pinnedAt 倒序，跨来源稳定置顶、严格去重、滑出 3 天窗口用快照兜底）；
// 2. 「等你」（needs-you）固定在来源筛选之上，两级分层排序（硬阻塞按等待最久升序 > 异常按时间倒序），保留完整协作父子层级树；
// 3. 全部 GitHub PR 移出事项列表（交今日页静默查看，不占未读与红点徽标）；
// 4. 待处理（5 态动作标：出错 / 待放行 / 待拍板 / 待回复 / 待确认）与普通未读正交拆分计数与筛选；
// 5. 下半区按「手头（默认，!automated）| 自动运行（automated）| 全部来源」分流，空分组一律不画；
// 6. 输入搜索词时自动并入 /api/dev/recent 里的较早会话（同一 sessionId 已有任务卡或线程卡的不重复补）。
import type { DevRecentItem, WorkItem } from "../types.ts";
import { matchesQuery, recentAsItem, whoName, type WorkItemX } from "./list-model.ts";
import type { PinnedView } from "./task-types.ts";
import { compareNeedsYou, pinnedFallbackItem } from "./triage-model.ts";

export type MobileWorkSource = "hand" | "auto" | "all";
export type MobileAttentionFilter = "all" | "pending" | "unread";
export type MobileSignalKind = "running" | "action" | "unread" | "read";
export type MobileActionTag = "error" | "deliver" | "decide" | "reply" | "confirm";

export interface MobileRowSignal {
  kind: MobileSignalKind;
  actionTag?: MobileActionTag;
  unreadCount?: number;
  manualUnread?: boolean;
}

export interface MobileSubtasksAggregate {
  kind: "action" | "unread" | "running" | "none";
  actionCount: number;
  actionTag?: MobileActionTag;
  unreadCount: number;
  unreadItemCount: number;
  runningCount: number;
}

export type MobileWorkSection = {
  key: "pinned" | "needs-you" | "running" | "done";
  label: string;
  items: WorkItemX[];
  seen: WorkItemX[];
  /** 挂载在组内父事项下方的协作子任务（key = 父事项 id，按紧急度与最近活跃排序） */
  childrenByRoot?: Record<string, WorkItemX[]>;
};

export const MOBILE_PIN_CAP = 5;

export const isPrWorkItem = (it: Pick<WorkItemX, "kind" | "aged">): boolean =>
  it.kind === "pr" || it.aged === "pr";

const groupKeyOf = (it: WorkItemX): "needs-you" | "running" | "done" =>
  it.column as "needs-you" | "running" | "done";

const sessionKeyOf = (it: Pick<WorkItem, "id" | "links">): string => it.links?.sessionId || it.id;

/** 归档接口的目标 ID：主对话卡用 as:<key>，协作室用 room:<roomId>，其余普通任务/线程用 links.sessionId || id */
export function mobileArchiveTargetId(it: Pick<WorkItem, "id" | "kind" | "links" | "room">): string {
  if (it.kind === "ask" || Boolean(it.room) || it.id.startsWith("room:")) return it.id;
  return it.links?.sessionId || it.id;
}

/** 判断某条事项当前是否允许手动归档：进行中或存在明确待处理请求时禁止，已结束或失败可归档 */
export function canArchiveMobileItem(
  it: Pick<WorkItem, "id" | "kind" | "column" | "pending" | "failed" | "room"> | null | undefined,
): boolean {
  if (!it?.id || it.kind === "pr" || it.id.startsWith("cc:")) return false;
  if (it.column === "running") return false;
  if (it.pending > 0) return false;
  if (it.room && (it.room.status === "running" || it.room.status === "ready_to_deliver" || it.room.status === "halted")) return false;
  if (it.column === "needs-you" && !it.failed) return false;
  return true;
}

/** 今日页静默展示的未读 GitHub PR 列表（全部 PR 移出工作事项列表，留在今日页安静折叠查看） */
export function quietPrItems(items: readonly WorkItemX[]): WorkItemX[] {
  return items
    .filter((it) => isPrWorkItem(it) && !it.seen && (!it.family || it.family.latest))
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
}

/** 移动端列表行与详情页顶栏的一键「标为已读」/「点开自动消未读」判定：仅普通未读（done、非失败、非 PR），绝不碰待处理 */
export function canAutoMarkSeen(it: Pick<WorkItemX, "column" | "seen" | "failed" | "aged" | "kind" | "manualUnread">): boolean {
  if (it.column !== "done") return false;
  if (it.failed === true) return false;
  if (isPrWorkItem(it)) return false;
  return !it.seen || it.manualUnread === true;
}

/** 移动端列表行与详情页的手动「标为未读」判定：已读的普通事项可标为未读（PR / 失败 / 旁观 / 运行中 / 待处理除外） */
export function canMarkUnread(
  it: Pick<WorkItemX, "id" | "column" | "seen" | "failed" | "aged" | "kind" | "collaboration">,
  ownSignal?: MobileRowSignal,
): boolean {
  if (isPrWorkItem(it) || it.id.startsWith("cc:") || it.failed === true) return false;
  if (ownSignal) {
    return ownSignal.kind === "read" && (it.column === "done" || it.collaboration?.ownColumn === "done");
  }
  return it.column === "done" && it.seen;
}

/** 移动端列表行右侧的快捷忽略判定（失败任务 / PR 未读）：独立于 canQuickMarkSeen，不纳入「全部已读」 */
export function canQuickDismiss(it: Pick<WorkItemX, "seen" | "failed" | "kind">): boolean {
  return !it.seen && (it.failed === true || it.kind === "pr");
}

function mobileDelegatedOnlyParents(
  items: readonly WorkItemX[],
  isNeeds: (it: WorkItemX) => boolean,
): Set<string> {
  const rootsWithVisibleNeedsChild = new Set<string>();
  for (const it of items) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id) continue;
    if (isNeeds(it)) rootsWithVisibleNeedsChild.add(rootId);
  }
  const out = new Set<string>();
  for (const it of items) {
    if (
      it.collaboration?.rootTaskId === it.id
      && rootsWithVisibleNeedsChild.has(it.id)
      && it.pending === 0
      && it.collaboration.ownColumn !== undefined
      && it.collaboration.ownColumn !== "needs-you"
    ) {
      out.add(it.id);
    }
  }
  return out;
}

const effectiveGroupKeyOf = (it: WorkItemX, delegatedParents: ReadonlySet<string>): "needs-you" | "running" | "done" => {
  if (delegatedParents.has(it.id)) {
    const oc = it.collaboration?.ownColumn;
    return oc === "running" || (it.collaboration?.running ?? 0) > 0 ? "running" : "done";
  }
  return groupKeyOf(it);
};

function rootsWithVisibleChildren(items: readonly WorkItemX[]): Set<string> {
  const out = new Set<string>();
  for (const it of items) {
    const rootId = it.collaboration?.rootTaskId;
    if (rootId && rootId !== it.id) out.add(rootId);
  }
  return out;
}

/** 移动端四态层级判定（明确待处理动作[出错/待放行/待拍板/待回复/待确认] > 进行中 > 普通未读 > 已读留白；PR 绝不进入待处理） */
export function mobileRowSignal(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  pendingSet?: ReadonlySet<string>,
  hasVisibleChildren = false,
): MobileRowSignal {
  if (isPrWorkItem(it)) return { kind: "read" };
  const delegated = delegatedParents ?? new Set<string>();
  const gk = effectiveGroupKeyOf(it, delegated);
  const delegatedDoneWithKids = Boolean(
    hasVisibleChildren
    && delegated.has(it.id)
    && it.collaboration?.ownColumn === "done",
  );
  const ownFailed = delegated.has(it.id)
    ? it.collaboration?.ownFailed === true
    : it.failed === true;
  const isFailed = ownFailed && !it.seen;
  const isNeeds = (gk === "needs-you" && !it.seen)
    || (!delegated.has(it.id) && (it.pending > 0 || Boolean(pendingSet?.has(sessionKeyOf(it)))) && !it.seen);
  if (isNeeds || isFailed) {
    if (
      isFailed
      || it.room?.status === "halted"
      || (it.column === "needs-you" && /失败|没过/.test(it.reason || ""))
    ) {
      return { kind: "action", actionTag: "error" };
    }
    if (/待答复|等你回答|待回复/.test(it.reason || "")) {
      return { kind: "action", actionTag: "reply" };
    }
    if (it.room?.status === "ready_to_deliver" || /可交付|放行/.test(it.reason || "")) {
      return { kind: "action", actionTag: "deliver" };
    }
    if (it.kind === "ask" || /拍板|选角色|确认角色/.test(it.reason || "")) {
      return { kind: "action", actionTag: "decide" };
    }
    return { kind: "action", actionTag: "confirm" };
  }
  if (gk === "running" && !delegatedDoneWithKids) return { kind: "running" };
  const ownUnreadDone = delegatedDoneWithKids && !ownFailed && it.collaboration?.ownSeen !== true;
  if (((gk === "done" || ownUnreadDone) && !ownFailed && !it.seen) || it.manualUnread === true) {
    if (hasVisibleChildren && !it.manualUnread && it.collaboration?.rootTaskId === it.id && it.collaboration.ownSeen === true) {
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

const ACTION_TAG_PRIORITY: Record<MobileActionTag, number> = {
  error: 0,
  deliver: 1,
  decide: 2,
  reply: 3,
  confirm: 4,
};

/** 汇总父节点下子任务状态（折叠态向上透出：待处理 > 未读 > 进行中） */
export function aggregateMobileSubtasksSignal(
  children: readonly WorkItemX[],
  delegatedParents?: ReadonlySet<string>,
  pendingSet?: ReadonlySet<string>,
): MobileSubtasksAggregate {
  let actionCount = 0;
  let actionTag: MobileActionTag | undefined;
  let unreadCount = 0;
  let unreadItemCount = 0;
  let runningCount = 0;
  for (const c of children) {
    const sig = mobileRowSignal(c, delegatedParents, pendingSet, false);
    if (sig.kind === "action" && sig.actionTag) {
      actionCount++;
      if (!actionTag || ACTION_TAG_PRIORITY[sig.actionTag] < ACTION_TAG_PRIORITY[actionTag]) {
        actionTag = sig.actionTag;
      }
    } else if (sig.kind === "unread") {
      unreadItemCount++;
      unreadCount += sig.unreadCount && sig.unreadCount > 0 ? sig.unreadCount : 1;
    } else if (sig.kind === "running") {
      runningCount++;
    }
  }
  const kind = actionCount > 0 ? "action" : unreadItemCount > 0 ? "unread" : runningCount > 0 ? "running" : "none";
  return { kind, actionCount, ...(actionTag ? { actionTag } : {}), unreadCount, unreadItemCount, runningCount };
}

/** 计算父行最终呈现信号：展开时各自独立精确展示自身态；折叠时子任务待处理优先于父行运行态透出，未读次之 */
export function effectiveMobileParentSignal(
  own: MobileRowSignal,
  childrenAgg: MobileSubtasksAggregate,
  subExpanded: boolean,
): MobileRowSignal {
  if (subExpanded || childrenAgg.kind === "none") return own;
  if (own.kind === "action") return own;
  if (childrenAgg.kind === "action" && childrenAgg.actionTag) {
    return { kind: "action", actionTag: childrenAgg.actionTag };
  }
  if (own.kind === "running") return own;
  if (own.kind === "unread") {
    if (childrenAgg.kind === "unread" && childrenAgg.unreadCount > 0) {
      const ownN = own.unreadCount && own.unreadCount > 0 ? own.unreadCount : 1;
      return { kind: "unread", unreadCount: ownN + childrenAgg.unreadCount, ...(own.manualUnread ? { manualUnread: true } : {}) };
    }
    return own;
  }
  if (childrenAgg.kind === "unread") {
    return { kind: "unread", ...(childrenAgg.unreadCount > 0 ? { unreadCount: childrenAgg.unreadCount } : {}) };
  }
  if (childrenAgg.kind === "running") return { kind: "running" };
  return own;
}

function passMobileSourceForUnread(it: WorkItemX, source: MobileWorkSource): boolean {
  if (source === "all") return true;
  if (source === "auto") return !!it.automated;
  return !it.automated || it.manualUnread === true;
}

/** 是否属于「明确待处理」项（供顶部「待处理 N」计数与筛选；不含 PR 与普通未读） */
export function isMobilePendingAction(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  pendingSet?: ReadonlySet<string>,
  rootsWithKids?: ReadonlySet<string>,
): boolean {
  const sig = mobileRowSignal(it, delegatedParents, pendingSet, rootsWithKids?.has(it.id) === true);
  return sig.kind === "action";
}

/** 是否属于「普通未读」项（供顶部「未读 M」计数与筛选；严格不含待处理项、PR 与非当前来源自动例行） */
export function isMobilePlainUnread(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  pendingSet?: ReadonlySet<string>,
  rootsWithKids?: ReadonlySet<string>,
  source: MobileWorkSource = "hand",
): boolean {
  const sig = mobileRowSignal(it, delegatedParents, pendingSet, rootsWithKids?.has(it.id) === true);
  return sig.kind === "unread" && passMobileSourceForUnread(it, source);
}

/** 兼容辅助：待处理或普通未读 */
export function isMobileUnreadOrAction(
  it: WorkItemX,
  delegatedParents?: ReadonlySet<string>,
  pendingSet?: ReadonlySet<string>,
  rootsWithKids?: ReadonlySet<string>,
  source: MobileWorkSource = "hand",
): boolean {
  return isMobilePendingAction(it, delegatedParents, pendingSet, rootsWithKids)
    || isMobilePlainUnread(it, delegatedParents, pendingSet, rootsWithKids, source);
}

/** 移动端顶部「待处理 N」计数（严格仅统计明确待处理动作条目，不含 PR 与普通未读） */
export function countMobilePendingAttention(
  items: readonly WorkItemX[],
  pendingSessionIds: readonly string[] = [],
  query = "",
  role = "",
): number {
  const q = query.trim();
  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const rawNeeds = (it: WorkItemX) =>
    !isPrWorkItem(it) && ((groupKeyOf(it) === "needs-you" && !it.seen) || (pendingSet.has(sessionKeyOf(it)) && !it.seen));
  const scoped = items.filter((it) => !isPrWorkItem(it) && matchesQuery(it, q) && (!role || whoName(it) === role));
  const delegated = mobileDelegatedOnlyParents(scoped, rawNeeds);
  const rootsWithKids = rootsWithVisibleChildren(scoped);
  let count = 0;
  for (const it of scoped) {
    if (it.family && !it.family.latest) continue;
    if (isMobilePendingAction(it, delegated, pendingSet, rootsWithKids)) count++;
  }
  return count;
}

/** 移动端顶部「未读 M」计数（与「待处理 N」正交，严格仅统计当前来源下的普通未读条目） */
export function countMobilePlainUnread(
  items: readonly WorkItemX[],
  pendingSessionIds: readonly string[] = [],
  source: MobileWorkSource = "hand",
  query = "",
  role = "",
): number {
  const q = query.trim();
  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const rawNeeds = (it: WorkItemX) =>
    !isPrWorkItem(it) && ((groupKeyOf(it) === "needs-you" && !it.seen) || (pendingSet.has(sessionKeyOf(it)) && !it.seen));
  const scoped = items.filter((it) => !isPrWorkItem(it) && matchesQuery(it, q) && (!role || whoName(it) === role));
  const delegated = mobileDelegatedOnlyParents(scoped, rawNeeds);
  const rootsWithKids = rootsWithVisibleChildren(scoped);
  let count = 0;
  for (const it of scoped) {
    if (it.family && !it.family.latest) continue;
    if (isMobilePlainUnread(it, delegated, pendingSet, rootsWithKids, source)) count++;
  }
  return count;
}

/** 兼容统计：待处理 + 普通未读总数 */
export function countMobileUnreadAttention(
  items: readonly WorkItemX[],
  pendingSessionIds: readonly string[] = [],
  source: MobileWorkSource = "hand",
  query = "",
  role = "",
): number {
  return countMobilePendingAttention(items, pendingSessionIds, query, role)
    + countMobilePlainUnread(items, pendingSessionIds, source, query, role);
}

/** 移动端安全一键「全部已读」目标列表（严格只包含普通未读，保留待处理 / 失败 / PR / 进行中） */
export function mobilePlainUnreadIds(
  items: readonly WorkItemX[],
  pendingSessionIds: readonly string[] = [],
  source: MobileWorkSource = "hand",
  query = "",
  role = "",
): string[] {
  const q = query.trim();
  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const rawNeeds = (it: WorkItemX) =>
    !isPrWorkItem(it) && ((groupKeyOf(it) === "needs-you" && !it.seen) || (pendingSet.has(sessionKeyOf(it)) && !it.seen));
  const scoped = items.filter((it) => !isPrWorkItem(it) && matchesQuery(it, q) && (!role || whoName(it) === role));
  const delegated = mobileDelegatedOnlyParents(scoped, rawNeeds);
  const rootsWithKids = rootsWithVisibleChildren(scoped);
  const seenIds = new Set<string>();
  const out: string[] = [];
  for (const it of scoped) {
    if (seenIds.has(it.id)) continue;
    if (!isMobilePlainUnread(it, delegated, pendingSet, rootsWithKids, source)) continue;
    seenIds.add(it.id);
    out.push(it.id);
  }
  return out;
}

const childUrgency = (it: WorkItemX): number => {
  const gk = groupKeyOf(it);
  if (gk === "needs-you" && !it.seen) return 0;
  if (gk === "running") return 1;
  if (gk === "done" && !it.seen) return 2;
  return 4;
};

const byChildUrgency = (a: WorkItemX, b: WorkItemX) =>
  childUrgency(a) - childUrgency(b) || (b.lastAt || 0) - (a.lastAt || 0);

/** 判断父事项的子任务里是否有活跃/未读/待处理项或当前高亮项（有则列表默认展开子行） */
export function hasActiveSubtask(children: readonly WorkItemX[], selectedId?: string | null): boolean {
  return children.some((c) => {
    if (selectedId && c.id === selectedId) return true;
    const gk = groupKeyOf(c);
    if (gk === "running") return true;
    if (gk === "needs-you") return !c.seen;
    if (gk === "done") return !c.seen;
    return false;
  });
}

export function needsYouBadgeCount(items: readonly WorkItemX[], pendingSessionIds: readonly string[] = []): number {
  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const nonPr = items.filter((it) => !isPrWorkItem(it));
  const isNeeds = (it: WorkItemX) =>
    (groupKeyOf(it) === "needs-you" && !it.seen) || (pendingSet.has(sessionKeyOf(it)) && !it.seen);
  const delegatedParents = mobileDelegatedOnlyParents(nonPr, isNeeds);
  const seen = new Set<string>();
  for (const it of nonPr) {
    if (it.family && !it.family.latest) continue;
    if (delegatedParents.has(it.id)) continue;
    if (groupKeyOf(it) === "needs-you" && !it.seen) seen.add(sessionKeyOf(it));
  }
  for (const sid of pendingSessionIds) if (sid) seen.add(sid);
  return seen.size;
}

function needsYouRep(
  root: WorkItemX,
  children: readonly WorkItemX[] | undefined,
  isNeeds: (it: WorkItemX) => boolean,
  pendingRequestedAt?: ReadonlyMap<string, number>,
): WorkItemX {
  const waiting: WorkItemX[] = [];
  if (isNeeds(root)) waiting.push(root);
  if (children?.length) {
    for (const c of children) {
      if (isNeeds(c)) waiting.push(c);
    }
  }
  if (waiting.length <= 1) return waiting[0] ?? root;
  waiting.sort((a, b) => compareNeedsYou(a, b, pendingRequestedAt));
  return waiting[0]!;
}

export function v4WorkSections(
  items: readonly WorkItemX[],
  recent: readonly DevRecentItem[] = [],
  pendingSessionIds: readonly string[] = [],
  source: MobileWorkSource = "hand",
  query = "",
  role = "",
  pinnedList: readonly PinnedView[] = [],
  pendingRequestedAt?: ReadonlyMap<string, number>,
  attentionFilterOrLegacy: MobileAttentionFilter | boolean = "all",
): MobileWorkSection[] {
  const attentionFilter: MobileAttentionFilter = typeof attentionFilterOrLegacy === "boolean"
    ? (attentionFilterOrLegacy ? "unread" : "all")
    : attentionFilterOrLegacy;
  const q = query.trim();
  const boardNonPr = items.filter((it) => !isPrWorkItem(it));
  const covered = new Set(boardNonPr.map(sessionKeyOf));
  const merged: WorkItemX[] = q
    ? [...boardNonPr, ...recent.filter((r) => !covered.has(r.id)).map((r) => recentAsItem(r) as WorkItemX)]
    : [...boardNonPr];

  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const rawNeedsYou = (it: WorkItemX) =>
    (groupKeyOf(it) === "needs-you" && !it.seen)
    || (pendingSet.has(sessionKeyOf(it)) && !it.seen);

  const passRoleAndQuery = (it: WorkItemX) =>
    matchesQuery(it, q) && (!role || whoName(it) === role);

  const passSource = (it: WorkItemX) =>
    source === "all" ? true : source === "auto" ? !!it.automated : (!it.automated || it.manualUnread === true);

  const queryScoped = merged.filter(passRoleAndQuery);
  const scopedIds = new Set(queryScoped.map((x) => x.id));
  const delegatedParents = mobileDelegatedOnlyParents(queryScoped, rawNeedsYou);
  const rootsWithKids = rootsWithVisibleChildren(queryScoped);
  const isNeedsYou = (it: WorkItemX) => !delegatedParents.has(it.id) && rawNeedsYou(it);
  const matchesPending = (it: WorkItemX) => isMobilePendingAction(it, delegatedParents, pendingSet, rootsWithKids);
  const matchesPlainUnread = (it: WorkItemX) => isMobilePlainUnread(it, delegatedParents, pendingSet, rootsWithKids, source);
  const matchesFilter = (it: WorkItemX) =>
    attentionFilter === "pending" ? matchesPending(it) : attentionFilter === "unread" ? matchesPlainUnread(it) : true;
  const ownRead = (it: WorkItemX) =>
    delegatedParents.has(it.id) && !it.manualUnread && it.collaboration?.ownSeen !== undefined
      ? it.collaboration.ownSeen
      : it.seen;

  const placed = new Set<string>();
  const topLevel = (list: readonly WorkItemX[]): WorkItemX[] => {
    const ids = new Set(list.map((x) => x.id));
    return list.filter((x) => !x.collaboration?.rootTaskId || x.collaboration.rootTaskId === x.id || !ids.has(x.collaboration.rootTaskId));
  };

  const out: MobileWorkSection[] = [];

  // 0. 顶部独立「置顶」区：跨来源稳定置顶（按 pinnedAt 倒序），与下方严格去重；滑出 3 天窗口用快照兜底（筛选下排除不命中的父项与快照）
  const pinnedParentIds = new Set<string>();
  const pinnedItems: WorkItemX[] = [];
  if (pinnedList.length > 0) {
    const orderedPins = [...pinnedList].sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
    for (const p of orderedPins) {
      if (!p?.ref || p.kind === "cc") continue;
      const matches = queryScoped.filter((it) =>
        p.kind === "room"
          ? (it.room?.id === p.ref || it.id === `room:${p.ref}`)
          : (it.kind !== "pr" && it.kind !== "ask" && !it.room && !it.id.startsWith("room:") && (it.id === p.ref || it.links?.sessionId === p.ref)),
      );
      const best = matches.sort((a, b) => childUrgency(a) - childUrgency(b) || (b.lastAt || 0) - (a.lastAt || 0))[0];
      if (best) {
        if (attentionFilter !== "all") {
          const hasMatchingChild = queryScoped.some(
            (c) => c.collaboration?.rootTaskId === best.id && c.id !== best.id && matchesFilter(c),
          );
          if (!matchesFilter(best) && !hasMatchingChild) continue;
        }
        if (!placed.has(best.id)) {
          placed.add(best.id);
          pinnedItems.push(best);
          pinnedParentIds.add(best.id);
        }
      } else if (attentionFilter === "all") {
        const fb = pinnedFallbackItem(p);
        if (passRoleAndQuery(fb) && !placed.has(fb.id)) {
          placed.add(fb.id);
          pinnedItems.push(fb);
          pinnedParentIds.add(fb.id);
        }
      }
    }
  }

  // 收集协作子任务（完整父子层级树）：只要父任务在当前池中可见，子任务（含 needs-you 弹卡子任务）始终挂载在父任务下，不拆平脱离父行；
  // 若父任务不在当前池中（如被角色筛选过滤），子任务保留为独立顶层行不丢失。
  const poolChildren = new Map<string, WorkItemX[]>();
  for (const it of queryScoped) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id || !scopedIds.has(rootId)) continue;
    const isPinnedParent = pinnedParentIds.has(rootId);
    if (!isPinnedParent && !isNeedsYou(it) && !matchesPending(it) && !passSource(it)) continue;
    if (attentionFilter !== "all" && !matchesFilter(it)) continue;
    let list = poolChildren.get(rootId);
    if (!list) { list = []; poolChildren.set(rootId, list); }
    list.push(it);
  }
  for (const list of poolChildren.values()) {
    list.sort((a, b) => {
      const ua = childUrgency(a), ub = childUrgency(b);
      if (ua !== ub) return ua - ub;
      if (ua === 0) return compareNeedsYou(a, b, pendingRequestedAt);
      return (b.lastAt || 0) - (a.lastAt || 0);
    });
  }

  const attach = (
    parents: readonly WorkItemX[],
    allowChild: (child: WorkItemX) => boolean = () => true,
    into: Record<string, WorkItemX[]> = {},
  ): Record<string, WorkItemX[]> => {
    for (const p of parents) {
      const raw = poolChildren.get(p.id);
      if (!raw?.length) continue;
      const picked = raw.filter((c) => !placed.has(c.id) && allowChild(c));
      if (!picked.length) continue;
      for (const c of picked) placed.add(c.id);
      into[p.id] = picked;
    }
    return into;
  };

  if (pinnedItems.length > 0) {
    const childrenByRoot = attach(pinnedItems);
    out.push({
      key: "pinned",
      label: "置顶",
      items: pinnedItems,
      seen: [],
      ...(Object.keys(childrenByRoot).length > 0 ? { childrenByRoot } : {}),
    });
  }

  // 1. 置顶「等你」：跨来源无条件保留（两级分层排序 + 保留完整协作父子层级树 + 与置顶区去重），unread 筛选下跳过
  if (attentionFilter !== "unread") {
    const unclaimedIds = new Set(queryScoped.filter((it) => !placed.has(it.id)).map((it) => it.id));
    const parentsWithNeedsChild = new Set<string>();
    for (const [rootId, kids] of poolChildren) {
      if (!unclaimedIds.has(rootId)) continue;
      if (kids.some((c) => !placed.has(c.id) && isNeedsYou(c))) parentsWithNeedsChild.add(rootId);
    }
    const needsRoots = queryScoped.filter((it) => {
      if (placed.has(it.id)) return false;
      if (parentsWithNeedsChild.has(it.id)) return true;
      if (!isNeedsYou(it)) return false;
      const rootId = it.collaboration?.rootTaskId;
      if (rootId && rootId !== it.id && unclaimedIds.has(rootId) && poolChildren.get(rootId)?.some((c) => c.id === it.id)) {
        return false;
      }
      return true;
    });
    if (needsRoots.length > 0) {
      for (const it of needsRoots) placed.add(it.id);
      const childrenByRoot = attach(needsRoots);
      needsRoots.sort((a, b) =>
        compareNeedsYou(
          needsYouRep(a, childrenByRoot[a.id], isNeedsYou, pendingRequestedAt),
          needsYouRep(b, childrenByRoot[b.id], isNeedsYou, pendingRequestedAt),
          pendingRequestedAt,
        ),
      );
      out.push({
        key: "needs-you",
        label: "等你",
        items: needsRoots,
        seen: [],
        ...(Object.keys(childrenByRoot).length > 0 ? { childrenByRoot } : {}),
      });
    }
  }

  // 2. 其余分组（在跑 / 已完成）：按来源筛选 + 零空桶；PR 已移至今日页静默查看
  const nonNeeds = queryScoped.filter((it) => {
    if (placed.has(it.id)) return false;
    if (isNeedsYou(it)) return false;
    if (attentionFilter === "pending") return matchesPending(it) || Boolean(poolChildren.get(it.id)?.some((c) => !placed.has(c.id) && matchesPending(c)));
    return passSource(it);
  });

  const defs: { key: "running" | "done"; label: string }[] = [
    { key: "running", label: "在跑" },
    { key: "done", label: "已完成" },
  ];
  for (const d of defs) {
    const bucket = nonNeeds.filter((it) => {
      if (placed.has(it.id)) return false;
      if (attentionFilter !== "all") {
        const hasChildMatch = Boolean(poolChildren.get(it.id)?.some((c) => !placed.has(c.id) && matchesFilter(c)));
        if (!matchesFilter(it) && !hasChildMatch) return false;
      }
      const gk = effectiveGroupKeyOf(it, delegatedParents);
      if (gk === "needs-you") return d.key === "done"; // it.seen === true 的历史失败归入已完成已读
      return gk === d.key;
    });
    const unseenTop = topLevel(bucket.filter((it) => !ownRead(it)));
    for (const it of unseenTop) placed.add(it.id);
    const childrenByRoot = attach(unseenTop);

    const seenTop = attentionFilter !== "all"
      ? []
      : topLevel(bucket.filter((it) => ownRead(it) && !placed.has(it.id)));
    for (const it of seenTop) placed.add(it.id);
    if (seenTop.length > 0) attach(seenTop, (c) => ownRead(c), childrenByRoot);

    if (unseenTop.length > 0 || seenTop.length > 0) {
      out.push({
        key: d.key,
        label: d.label,
        items: unseenTop,
        seen: seenTop,
        ...(Object.keys(childrenByRoot).length > 0 ? { childrenByRoot } : {}),
      });
    }
  }
  return out;
}

export type RoutineReportRow = {
  key: string;
  item: WorkItemX;
  count: number;
};

/** 今日 · 例行回报：按「roleId + 标题」归并自动运行记录（同名不同角色分开计数，needs-you 已在事项顶上不重复） */
export function routineReports(items: readonly WorkItemX[]): RoutineReportRow[] {
  const autoItems = items
    .filter((it) => !!it.automated && it.column !== "needs-you")
    .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const map = new Map<string, RoutineReportRow>();
  for (const it of autoItems) {
    const title = it.headline || it.title || it.id;
    const key = `${it.who?.roleId || ""}::${title}`;
    const prev = map.get(key);
    if (prev) prev.count += 1;
    else map.set(key, { key, item: it, count: 1 });
  }
  return [...map.values()];
}

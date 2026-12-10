// 窄屏侧栏（SidebarGroups.tsx）的按状态分组、顶部置顶区与协作子任务挂载逻辑：
// 独立于 list-model.ts 拆成按需文件，避免主壳 app.tsx 静态引入 list-model.ts 时把本模块打进 main.js（SELF.md 分块规则）。
import { BUCKETS, DONE_SHOWN, visibleForList, type Bucket, type Group, type WorkItemX } from "./list-model.ts";
import type { PinnedView } from "./task-types.ts";
import { compareNeedsYou, delegatedOnlyParentIds, effectiveBucket, resolvePinnedItems } from "./triage-model.ts";

const RANK: Record<Bucket, number> = { "needs-you": 0, running: 1, review: 2, pr: 3, done: 4 };
const byTime = (a: WorkItemX, b: WorkItemX) => (b.lastAt || 0) - (a.lastAt || 0);

function statusGroup(
  b: (typeof BUCKETS)[number],
  list: WorkItemX[],
  selected?: string | null,
  childrenByRoot?: Record<string, WorkItemX[]>,
  countOverride?: number,
): Group {
  if (b.key === "done" || b.key === "pr") list.sort(byTime);
  const shown = b.key === "done" ? list.slice(0, DONE_SHOWN) : list;
  const current = selected && list.find((it) => it.id === selected || Boolean(childrenByRoot?.[it.id]?.some((c) => c.id === selected)));
  if (current && !shown.includes(current)) shown.push(current);
  const filteredChildren = childrenByRoot
    ? Object.fromEntries(shown.map((it) => [it.id, childrenByRoot[it.id]]).filter(([, v]) => v && v.length > 0))
    : undefined;
  return {
    key: b.key,
    label: b.label,
    bucket: b.key,
    items: shown,
    count: countOverride ?? list.length,
    hidden: list.length - shown.length,
    ...(filteredChildren && Object.keys(filteredChildren).length > 0 ? { childrenByRoot: filteredChildren } : {}),
  };
}

function needsYouRep(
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

/** 窄屏侧栏按状态分组：顶部「置顶」（0 条隐藏）→「需要你」（两级分层 + 保留父子层级树）→「在跑」→「待看」→「PR」→「已完成」。 */
export function sidebarGroups(
  items: WorkItemX[],
  selected: WorkItemX | null,
  pinnedList?: readonly PinnedView[],
  pendingRequestedAt?: ReadonlyMap<string, number>,
  opts: { isArchived?: (id: string, lastAt: number) => boolean; roomsEnabled?: boolean } = {},
): Group[] {
  const board = visibleForList(items, "status");
  if (selected && !board.some((it) => it.id === selected.id)) board.push(selected);
  const boardIds = new Set(board.map((it) => it.id));
  const delegatedParents = delegatedOnlyParentIds(board);
  const eff = (it: WorkItemX) => effectiveBucket(it, delegatedParents);
  const byUrgency = (a: WorkItemX, b: WorkItemX) => {
    const ba = eff(a), bb = eff(b);
    if (ba !== bb) return RANK[ba] - RANK[bb];
    if (ba === "needs-you") return compareNeedsYou(a, b, pendingRequestedAt);
    return byTime(a, b);
  };
  const poolChildren = new Map<string, WorkItemX[]>();
  for (const it of board) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id || !boardIds.has(rootId)) continue;
    let list = poolChildren.get(rootId);
    if (!list) { list = []; poolChildren.set(rootId, list); }
    list.push(it);
  }
  for (const list of poolChildren.values()) list.sort(byUrgency);

  const claimed = new Set<string>();
  const attach = (parents: readonly WorkItemX[], allow: (child: WorkItemX) => boolean = () => true) => {
    const out: Record<string, WorkItemX[]> = {};
    for (const p of parents) {
      const raw = poolChildren.get(p.id);
      if (!raw?.length) continue;
      const picked = raw.filter((c) => !claimed.has(c.id) && allow(c));
      if (!picked.length) continue;
      for (const c of picked) claimed.add(c.id);
      out[p.id] = picked;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  const pinnedGroups: Group[] = [];
  const { items: pinnedItems, claimedIds: pinnedClaimed } = resolvePinnedItems(board, pinnedList, {
    includeCc: true,
    roomsEnabled: opts.roomsEnabled,
    isArchived: opts.isArchived,
  });
  if (pinnedItems.length > 0) {
    for (const id of pinnedClaimed) claimed.add(id);
    const childrenByRoot = attach(pinnedItems);
    pinnedGroups.push({
      key: "pinned",
      label: "置顶",
      items: pinnedItems,
      count: pinnedItems.length,
      hidden: 0,
      ...(childrenByRoot ? { childrenByRoot } : {}),
    });
  }

  // 优先按紧迫度归属子任务（needs-you → running → review → pr → done），避免活跃子任务被吸进默认折叠的 done/pr 组
  const buildOrder = ["needs-you", "running", "review", "pr", "done"] as const;
  const built = new Map<Bucket, Group>();
  for (const key of buildOrder) {
    const bucket = BUCKETS.find((b) => b.key === key)!;
    if (key === "needs-you") {
      const unclaimedIds = new Set(board.filter((it) => !claimed.has(it.id)).map((it) => it.id));
      const parentsWithNeedsChild = new Set<string>();
      for (const [rootId, kids] of poolChildren) {
        if (!unclaimedIds.has(rootId)) continue;
        if (kids.some((c) => !claimed.has(c.id) && eff(c) === "needs-you")) parentsWithNeedsChild.add(rootId);
      }
      const needsRoots = board.filter((it) => {
        if (claimed.has(it.id)) return false;
        if (parentsWithNeedsChild.has(it.id)) return true;
        if (eff(it) !== "needs-you") return false;
        const rootId = it.collaboration?.rootTaskId;
        if (rootId && rootId !== it.id && unclaimedIds.has(rootId)) return false;
        return true;
      });
      for (const it of needsRoots) claimed.add(it.id);
      const childrenByRoot = attach(needsRoots);
      needsRoots.sort((a, b) =>
        compareNeedsYou(
          needsYouRep(a, childrenByRoot?.[a.id], eff, pendingRequestedAt),
          needsYouRep(b, childrenByRoot?.[b.id], eff, pendingRequestedAt),
          pendingRequestedAt,
        ),
      );
      const childList = childrenByRoot ? Object.values(childrenByRoot).flat() : [];
      const attentionCount = needsRoots.filter((it) => eff(it) === "needs-you").length
        + childList.filter((c) => eff(c) === "needs-you").length;
      built.set(key, statusGroup(bucket, needsRoots, selected?.id, childrenByRoot, attentionCount));
      continue;
    }
    const members = board.filter((it) => eff(it) === key && !claimed.has(it.id));
    const families = new Map<string, WorkItemX>();
    for (const it of members) {
      if (!it.family) continue;
      const prior = families.get(it.family.key);
      if (!prior || it.family.latest || (!prior.family?.latest && byTime(it, prior) < 0)) families.set(it.family.key, it);
    }
    const reps = members.filter((it) => !it.family || families.get(it.family.key) === it);
    const ids = new Set(reps.map((it) => it.id));
    const visible = reps.filter((it) => !it.collaboration || it.collaboration.rootTaskId === it.id || !ids.has(it.collaboration.rootTaskId));
    for (const it of visible) claimed.add(it.id);
    const allowChild = key === "done" || key === "pr"
      ? (c: WorkItemX) => eff(c) === "done" || eff(c) === "pr"
      : () => true;
    const childrenByRoot = attach(visible, allowChild);
    const current = members.find((it) => it.id === selected?.id);
    const coveredAsChild = Boolean(current && Object.values(childrenByRoot || {}).some((list) => list.some((c) => c.id === current.id)));
    if (current && !coveredAsChild && !visible.includes(current)) {
      visible.push(current);
      claimed.add(current.id);
    }
    built.set(key, statusGroup(bucket, visible, selected?.id, childrenByRoot));
  }

  // 与桌面侧栏及 iOS / Android 统一：需要你置前于在跑
  const displayOrder = ["needs-you", "running", "review", "pr", "done"] as const;
  return [...pinnedGroups, ...displayOrder.map((key) => built.get(key)!).filter((g) => g.key !== "pr" || g.count > 0)];
}

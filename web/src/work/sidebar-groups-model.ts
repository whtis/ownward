// 窄屏侧栏（SidebarGroups.tsx）的按状态分组与协作子任务挂载逻辑：
// 独立于 list-model.ts 拆成按需文件，避免主壳 app.tsx 静态引入 list-model.ts 时把本模块打进 main.js（SELF.md 分块规则）。
import { BUCKETS, bucketOf, DONE_SHOWN, visibleForList, type Bucket, type Group, type WorkItemX } from "./list-model.ts";

const RANK: Record<Bucket, number> = { "needs-you": 0, running: 1, review: 2, pr: 3, done: 4 };
const byTime = (a: WorkItemX, b: WorkItemX) => (b.lastAt || 0) - (a.lastAt || 0);

function statusGroup(
  b: (typeof BUCKETS)[number],
  list: WorkItemX[],
  selected?: string | null,
  childrenByRoot?: Record<string, WorkItemX[]>,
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
    count: list.length,
    hidden: list.length - shown.length,
    ...(filteredChildren && Object.keys(filteredChildren).length > 0 ? { childrenByRoot: filteredChildren } : {}),
  };
}

/** 侧栏按状态独立归并，并将非待处理的协作子任务挂载在可见父行下；needs-you 子任务仍独立置顶。 */
export function sidebarGroups(items: WorkItemX[], selected: WorkItemX | null): Group[] {
  const board = visibleForList(items, "status");
  if (selected && !board.some((it) => it.id === selected.id)) board.push(selected);
  const byUrgency = (a: WorkItemX, b: WorkItemX) => RANK[bucketOf(a)] - RANK[bucketOf(b)] || byTime(a, b);
  const poolChildren = new Map<string, WorkItemX[]>();
  for (const it of board) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id || bucketOf(it) === "needs-you") continue;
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

  // 优先按紧迫度归属子任务（needs-you → running → review → done → pr），避免活跃子任务被吸进默认折叠的 done/pr 组
  const buildOrder = ["needs-you", "running", "review", "done", "pr"] as const;
  const built = new Map<Bucket, Group>();
  for (const key of buildOrder) {
    const bucket = BUCKETS.find((b) => b.key === key)!;
    const members = board.filter((it) => bucketOf(it) === key && !claimed.has(it.id));
    if (key === "needs-you") {
      for (const it of members) claimed.add(it.id);
      const childrenByRoot = attach(members);
      built.set(key, statusGroup(bucket, members, selected?.id, childrenByRoot));
      continue;
    }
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
      ? (c: WorkItemX) => bucketOf(c) === "done" || bucketOf(c) === "pr"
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

  const displayOrder = ["running", "needs-you", "review", "done", "pr"] as const;
  return displayOrder.map((key) => built.get(key)!).filter((g) => g.key !== "pr" || g.count > 0);
}

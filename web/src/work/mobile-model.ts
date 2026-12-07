// 移动端 V4「事项」合一页的纯逻辑（与 ios UI/WorkModel.swift、android ui/WorkModel.kt 同一张预期表，SELF.md 规则 12）：
// 1. 「需要你」（needs-you）永远固定在来源筛选之上，0 件时整段隐藏；即便当前选「手头」（仅人工），自动任务卡在待批也必须置顶出现。
// 2. 下半区按「手头（默认，!automated）| 自动运行（automated）| 全部来源」分流，空分组一律不画。
// 3. 输入搜索词时自动并入 /api/dev/recent 里的较早会话（同一 sessionId 已有任务卡或线程卡的不重复补）。
import type { DevRecentItem, WorkItem } from "../types.ts";
import { matchesQuery, recentAsItem, whoName, type WorkItemX } from "./list-model.ts";

export type MobileWorkSource = "hand" | "auto" | "all";

export type MobileWorkSection = {
  key: "needs-you" | "running" | "done" | "pr";
  label: string;
  items: WorkItemX[];
  seen: WorkItemX[];
  /** 挂载在组内父事项下方的协作子任务（key = 父事项 id，按紧急度与最近活跃排序） */
  childrenByRoot?: Record<string, WorkItemX[]>;
};

const groupKeyOf = (it: WorkItemX): "needs-you" | "running" | "done" | "pr" =>
  it.aged === "pr" && !it.seen ? "pr" : (it.column as "needs-you" | "running" | "done");

const sessionKeyOf = (it: Pick<WorkItem, "id" | "links">): string => it.links?.sessionId || it.id;

const childUrgency = (it: WorkItemX): number => {
  const gk = groupKeyOf(it);
  if (gk === "needs-you" && !it.seen) return 0;
  if (gk === "running") return 1;
  if (gk === "done" && !it.seen) return 2;
  if (gk === "pr" && !it.seen) return 3;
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
  const seen = new Set<string>();
  for (const it of items) {
    if (groupKeyOf(it) === "needs-you" && !it.seen) seen.add(sessionKeyOf(it));
  }
  for (const sid of pendingSessionIds) if (sid) seen.add(sid);
  return seen.size;
}

export function v4WorkSections(
  items: readonly WorkItemX[],
  recent: readonly DevRecentItem[] = [],
  pendingSessionIds: readonly string[] = [],
  source: MobileWorkSource = "hand",
  query = "",
  role = "",
): MobileWorkSection[] {
  const q = query.trim();
  const covered = new Set(items.map(sessionKeyOf));
  const merged: WorkItemX[] = q
    ? [...items, ...recent.filter((r) => !covered.has(r.id)).map((r) => recentAsItem(r) as WorkItemX)]
    : [...items];

  const pendingSet = new Set(pendingSessionIds.filter(Boolean));
  const isNeedsYou = (it: WorkItemX) =>
    (groupKeyOf(it) === "needs-you" && !it.seen)
    || (pendingSet.has(sessionKeyOf(it)) && !it.seen);

  const passRoleAndQuery = (it: WorkItemX) =>
    matchesQuery(it, q) && (!role || whoName(it) === role);

  const passSource = (it: WorkItemX) =>
    source === "all" ? true : source === "auto" ? !!it.automated : !it.automated;

  const nonNeeds = merged.filter((it) => !isNeedsYou(it) && passRoleAndQuery(it) && passSource(it));
  // 收集全池中属于各父事项的非待处理协作子任务（needs-you 子任务始终独立置顶，绝不折入父行下）
  const poolChildren = new Map<string, WorkItemX[]>();
  for (const it of nonNeeds) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id) continue;
    let list = poolChildren.get(rootId);
    if (!list) { list = []; poolChildren.set(rootId, list); }
    list.push(it);
  }
  for (const list of poolChildren.values()) list.sort(byChildUrgency);

  const placed = new Set<string>();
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
  const topLevel = (list: readonly WorkItemX[]): WorkItemX[] => {
    const ids = new Set(list.map((x) => x.id));
    return list.filter((x) => !x.collaboration?.rootTaskId || x.collaboration.rootTaskId === x.id || !ids.has(x.collaboration.rootTaskId));
  };

  // 1. 置顶「需要你」：跨来源无条件保留（每条待批独立成行不折叠，仅受搜索词与角色筛选约束），0 件时整段不画
  const needsCandidates = merged.filter((it) => isNeedsYou(it) && passRoleAndQuery(it));
  const out: MobileWorkSection[] = [];
  if (needsCandidates.length > 0) {
    for (const it of needsCandidates) placed.add(it.id);
    const childrenByRoot = attach(needsCandidates);
    out.push({
      key: "needs-you",
      label: "等你",
      items: needsCandidates,
      seen: [],
      ...(Object.keys(childrenByRoot).length > 0 ? { childrenByRoot } : {}),
    });
  }

  // 2. 其余分组（在跑 / 有结论 / PR）：按来源筛选 + 零空桶；活跃/未读子任务挂载在可见父行下，绝不吸进默认折叠的「看过」组
  const defs: { key: "running" | "done" | "pr"; label: string }[] = [
    { key: "running", label: "在跑" },
    { key: "done", label: "有结论" },
    { key: "pr", label: "PR" },
  ];
  for (const d of defs) {
    const bucket = nonNeeds.filter((it) => {
      if (placed.has(it.id)) return false;
      const gk = groupKeyOf(it);
      if (gk === "needs-you") return d.key === "done"; // it.seen === true 的历史失败归入有结论已读
      return gk === d.key;
    });
    const unseenTop = topLevel(bucket.filter((it) => !it.seen));
    for (const it of unseenTop) placed.add(it.id);
    const childrenByRoot = attach(unseenTop);

    const seenAvail = bucket.filter((it) => it.seen && !placed.has(it.id));
    const seenTop = topLevel(seenAvail);
    for (const it of seenTop) placed.add(it.id);
    attach(seenTop, (c) => !!c.seen, childrenByRoot);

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

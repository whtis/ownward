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
};

const groupKeyOf = (it: WorkItemX): "needs-you" | "running" | "done" | "pr" =>
  it.aged === "pr" && !it.seen ? "pr" : (it.column as "needs-you" | "running" | "done");

const sessionKeyOf = (it: Pick<WorkItem, "id" | "links">): string => it.links?.sessionId || it.id;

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

  // 协作折叠：先在各自候选池内算
  const foldCollab = (pool: WorkItemX[]) => {
    const ids = new Set(pool.map((x) => x.id));
    return pool.filter((x) => !x.collaboration?.rootTaskId || x.collaboration.rootTaskId === x.id || !ids.has(x.collaboration.rootTaskId));
  };

  // 1. 置顶「需要你」：跨来源无条件保留（仅受搜索词与角色筛选约束），0 件时整段不画
  const needsCandidates = foldCollab(merged.filter((it) => isNeedsYou(it) && passRoleAndQuery(it)));
  const out: MobileWorkSection[] = [];
  if (needsCandidates.length > 0) {
    out.push({ key: "needs-you", label: "等你", items: needsCandidates, seen: [] });
  }

  // 2. 其余分组（在跑 / 有结论 / PR）：按来源筛选 + 零空桶；已看过的 needs-you（如已确认的失败）归入 done.seen
  const restPool = foldCollab(merged.filter((it) => !isNeedsYou(it) && passRoleAndQuery(it) && passSource(it)));
  const defs: { key: "running" | "done" | "pr"; label: string }[] = [
    { key: "running", label: "在跑" },
    { key: "done", label: "有结论" },
    { key: "pr", label: "PR" },
  ];
  for (const d of defs) {
    const list = restPool.filter((it) => {
      const gk = groupKeyOf(it);
      if (gk === "needs-you") return d.key === "done"; // it.seen === true 的历史失败归入有结论已读
      return gk === d.key;
    });
    const unseen = list.filter((it) => !it.seen);
    const seen = list.filter((it) => it.seen);
    if (unseen.length > 0 || seen.length > 0) {
      out.push({ key: d.key, label: d.label, items: unseen, seen });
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

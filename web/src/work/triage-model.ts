// 方案 A「需要你」分层排序、协作父子去双占、与顶部「置顶」解析的纯逻辑模块。
// 独立于 list-model.ts，避免 app.tsx（main.js）静态引入 list-model.ts 时把本模块打进首屏预算。
import type { DecisionView } from "../types.ts";
import { bucketOf, headlineOf, type Bucket, type WorkItemX } from "./list-model.ts";
import type { PinnedView } from "./task-types.ts";

/** 「需要你」两级分层：
 *  - Tier 0（硬阻塞，永远置前）：权限审批 / 会话提问 / signoff 拍板 / 主助手待答或选角色 / 协作室待交付或熔断；
 *  - Tier 1（次级异常，排在硬阻塞之后）：24h 内未读任务失败或状态待确认（含自动例行失败）、自己 PR 的 CI 失败/有冲突。 */
export function needsYouTier(it: Pick<WorkItemX, "pending" | "kind" | "failed" | "room">): 0 | 1 {
  if (it.room && (it.room.status === "ready_to_deliver" || it.room.status === "halted")) return 0;
  if (it.pending > 0) return 0;
  if (it.kind === "ask" && !it.failed) return 0;
  if (it.failed === true || it.kind === "pr") return 1;
  return 0;
}

/** 编排 Runner 和协作室席位的请求不一定在工作项快照中。仅提升已在侧栏的归属行，
 *  不创建隐藏会话入口，不把读状态写回原卡，也不更改审批的作答身份。 */
export function sidebarPendingProjection(decisions: readonly DecisionView[]) {
  const byItem = new Map<string, Set<string>>();
  for (const d of decisions) {
    if (d.state !== "pending" || !d.workItemId) continue;
    let ids = byItem.get(d.workItemId);
    if (!ids) byItem.set(d.workItemId, ids = new Set());
    ids.add(d.id);
  }
  return (it: WorkItemX): WorkItemX => {
    const ids = byItem.get(it.id);
    if (!ids) return it;
    // 快照可能已经计入协作室的拍板，按原审批 id 去重。
    const count = it.decisionIds ? new Set([...it.decisionIds, ...ids]).size : ids.size;
    return { ...it, pending: Math.max(it.pending, count), column: "needs-you", seen: false, fresh: false };
  };
}

/** 归属已知时只按工作项排序；老服务回退 sessionId / taskId，来源不可证的共享请求不参与。 */
export function pendingRequestedAtMap(decisions: readonly DecisionView[] | null | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of decisions || []) {
    if (d.state !== "pending") continue;
    const ms = Date.parse(d.requestedAt);
    if (!Number.isFinite(ms)) continue;
    for (const k of d.workItemId === undefined ? [d.sessionId, d.taskId] : [d.workItemId]) {
      if (!k) continue;
      const prev = out.get(k);
      if (prev === undefined || ms < prev) out.set(k, ms);
    }
  }
  return out;
}

/** 「需要你」组内排序：Tier 0（硬阻塞）在前且按等待最久升序；Tier 1（失败/PR）在后且按最近时间倒序 */
export function compareNeedsYou(
  a: WorkItemX,
  b: WorkItemX,
  pendingRequestedAt?: ReadonlyMap<string, number>,
): number {
  const ta = needsYouTier(a), tb = needsYouTier(b);
  if (ta !== tb) return ta - tb;
  if (ta === 0) {
    const waitOf = (it: WorkItemX) => {
      const sid = it.links?.sessionId || it.id;
      return pendingRequestedAt?.get(it.id) ?? pendingRequestedAt?.get(sid) ?? (it.lastAt || 0);
    };
    const wa = waitOf(a), wb = waitOf(b);
    if (wa !== wb) return wa - wb;
    return (b.lastAt || 0) - (a.lastAt || 0);
  }
  return (b.lastAt || 0) - (a.lastAt || 0);
}

/** 识别「仅因协作子任务待处理而被连带提升为 needs-you」的父任务 id：
 *  只要至少一个真实待处理子任务在当前池中可见，父任务就退回自身自然分组，避免同一件事在「需要你」里父+子双占两行。
 *  若子任务不可见（如 missing 缺失节点或被筛选隐藏），或父任务本身也有 pending / ownColumn=needs-you，则父任务仍保留在「需要你」。 */
export function delegatedOnlyParentIds(pool: readonly WorkItemX[]): Set<string> {
  const visibleNeedsChildRoots = new Set<string>();
  for (const it of pool) {
    const rootId = it.collaboration?.rootTaskId;
    if (!rootId || rootId === it.id) continue;
    if (bucketOf(it) === "needs-you") visibleNeedsChildRoots.add(rootId);
  }
  const out = new Set<string>();
  for (const it of pool) {
    if (
      it.collaboration?.rootTaskId === it.id
      && visibleNeedsChildRoots.has(it.id)
      && it.pending === 0
      && it.collaboration.ownColumn !== undefined
      && it.collaboration.ownColumn !== "needs-you"
    ) {
      out.add(it.id);
    }
  }
  return out;
}

/** 应用协作去双占后的有效桶位 */
export function effectiveBucket(it: WorkItemX, delegatedParents?: ReadonlySet<string>): Bucket {
  if (delegatedParents?.has(it.id)) {
    const oc = it.collaboration?.ownColumn;
    if (oc === "running" || (it.collaboration?.running ?? 0) > 0) return "running";
    const ownSeen = it.collaboration?.ownSeen ?? it.seen;
    return ownSeen && !it.manualUnread ? "done" : "review";
  }
  return bucketOf(it);
}

/** 父任务 id → 短标题映射，供「需要你」里的协作子任务行展示「父事项 ›」上下文 */
export function parentTitleMap(pool: readonly WorkItemX[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of pool) {
    if (it.collaboration?.rootTaskId === it.id) out.set(it.id, headlineOf(it));
  }
  return out;
}

/** 失败行与 PR 行支持悬停一键忽略（同一 seen 机制；严格不进「全部已读」，符合 DESIGN §1.10） */
export function canIgnoreRow(it: Pick<WorkItemX, "seen" | "failed" | "kind" | "acts">): boolean {
  return !it.seen && it.acts.includes("seen") && (it.failed === true || it.kind === "pr");
}

/** 为滑出 3 天看板窗口的置顶任务 / 协作室 / 旁观会话构造可点击兜底行（永不蒸发） */
export function pinnedFallbackItem(p: PinnedView): WorkItemX {
  const label = (p.title || p.project || p.ref).trim();
  if (p.kind === "cc") {
    return {
      id: `cc:${p.ref}`,
      kind: "task",
      title: label,
      headline: label,
      who: { roleName: "", project: p.project || "" },
      column: "done",
      reason: "旁观",
      pending: 0,
      nodes: [],
      conclusion: "",
      lastAt: p.pinnedAt || 0,
      links: { sessionId: "" },
      seen: true,
      fresh: false,
      acts: [],
      unjudged: true,
    };
  }
  if (p.kind === "room") {
    return {
      id: `room:${p.ref}`,
      kind: "task",
      title: label,
      headline: label,
      who: { roleName: "协作室", project: p.project || "" },
      column: "done",
      reason: "",
      pending: 0,
      nodes: [],
      conclusion: "",
      lastAt: p.pinnedAt || 0,
      links: { sessionId: "" },
      seen: true,
      fresh: false,
      acts: [],
      unjudged: true,
      room: { id: p.ref, stage: "dev", status: "open", activeSeat: null, participantCount: 0, autoHops: 0, maxAutoHops: 6 },
    };
  }
  return {
    id: p.ref,
    kind: "task",
    title: label,
    headline: label,
    who: { roleName: "", project: p.project || "" },
    column: "done",
    reason: "",
    pending: 0,
    nodes: [],
    conclusion: "",
    lastAt: p.pinnedAt || 0,
    links: { sessionId: p.ref },
    seen: true,
    fresh: false,
    acts: [],
    unjudged: true,
  };
}

const MATCH_RANK: Record<Bucket, number> = { "needs-you": 0, running: 1, review: 2, pr: 3, done: 4 };

/** 将后端 pinnedList（按 pinnedAt 倒序）解析为顶部置顶区的实际条目，并返回需要从下方普通分组严格去重的 id 集合 */
export function resolvePinnedItems(
  pool: readonly WorkItemX[],
  pinnedList: readonly PinnedView[] | undefined,
  opts: {
    includeCc?: boolean;
    roomsOnly?: boolean;
    roomsEnabled?: boolean;
    includeFallback?: boolean;
    isArchived?: (id: string, lastAt: number) => boolean;
  } = {},
): { items: WorkItemX[]; claimedIds: Set<string> } {
  const items: WorkItemX[] = [];
  const claimedIds = new Set<string>();
  if (!pinnedList?.length) return { items, claimedIds };

  const ordered = [...pinnedList].sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0));
  for (const p of ordered) {
    if (!p?.ref) continue;
    if (opts.roomsOnly && p.kind !== "room") continue;
    if (p.kind === "room" && opts.roomsEnabled === false) continue;

    if (p.kind === "cc") {
      if (opts.includeCc === false) continue;
      const fb = pinnedFallbackItem(p);
      if (claimedIds.has(fb.id)) continue;
      claimedIds.add(fb.id);
      items.push(fb);
      continue;
    }

    if (p.kind === "room") {
      const live = pool.find((it) => it.room?.id === p.ref || it.id === `room:${p.ref}`);
      if (live) {
        if (!claimedIds.has(live.id)) {
          claimedIds.add(live.id);
          items.push(live);
        }
      } else if (opts.includeFallback !== false && !opts.isArchived?.(`room:${p.ref}`, p.pinnedAt || 0)) {
        const fb = pinnedFallbackItem(p);
        if (!claimedIds.has(fb.id)) {
          claimedIds.add(fb.id);
          items.push(fb);
        }
      }
      continue;
    }

    // task：优先命中池中的最新实时卡（线程卡按紧迫度 > 时间挑一条），滑出窗口则用快照兜底
    const matches = pool
      .filter((it) => it.kind !== "pr" && it.kind !== "ask" && !it.room && !it.id.startsWith("room:") && (it.id === p.ref || it.links?.sessionId === p.ref))
      .sort((a, b) => MATCH_RANK[bucketOf(a)] - MATCH_RANK[bucketOf(b)] || (b.lastAt || 0) - (a.lastAt || 0));
    const best = matches[0];
    if (best) {
      if (!claimedIds.has(best.id)) {
        claimedIds.add(best.id);
        items.push(best);
      }
    } else if (opts.includeFallback !== false && !opts.isArchived?.(p.ref, p.pinnedAt || 0)) {
      const fb = pinnedFallbackItem(p);
      if (!claimedIds.has(fb.id)) {
        claimedIds.add(fb.id);
        items.push(fb);
      }
    }
  }
  return { items, claimedIds };
}

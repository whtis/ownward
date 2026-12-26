// 「需要你」计数与状态桶判定纯逻辑：从 list-model.ts 拆出，避免主壳（main.js）因轨徽标把列表分组 / headline-clip 带进首屏主包。
import type { DecisionView, WorkItem } from "../types.ts";

/** W6（DESIGN.md §10）：服务端投影加的 headline（模型一句话标题）与 family（同原话 24h 内重复派发归并）。
 *  还没合进来时按旧行为：标题退回原话前 24 字、不折家族。diffstat 同理——服务端给了才画，没有不编 */
export type WorkItemX = WorkItem & {
  headline?: string;
  family?: { key: string; count: number; ids: string[]; latest: boolean };
  diffstat?: { add: number; del: number };
};

/** 状态桶（DESIGN §6 分组头）：需要你 / 在跑 / 待看（有结论没看）/ PR（7 天没动静的，默认收起，空了不画）/ 已完成（看过了）。每件事恰好落一个桶。
 *  判列在服务端（src/work-items.ts：失败 24h、PR 7 天的老化都在那里），这里只按 column / seen / kind 分 */
export type Bucket = "needs-you" | "running" | "review" | "pr" | "done";

export function bucketOf(it: Pick<WorkItem, "column" | "seen"> & { aged?: WorkItem["aged"] }): Bucket {
  if (it.column === "running") return "running";
  // 需要你那一列「知道了」过的（失败已确认）等于收口了：和看过的结论一起进已完成
  if (it.column === "needs-you") return it.seen ? "done" : "needs-you";
  if (it.aged === "pr" && !it.seen) return "pr";   // 服务端标的：超过 7 天没动静、没点「不再提醒」的 PR
  return it.seen ? "done" : "review";
}

/** 家族（DESIGN §10 归并）：收件箱只摆代表条（family.latest），其余折在 ×n 里；没有 family 字段的每条都是自己 */
export const isRep = (it: Pick<WorkItemX, "family">) => !it.family || it.family.latest === true;

/** 列表上单独成行的卡：家族折起来只留代表条。pass 是搜索 / 筛选 */
export function listReps(items: readonly WorkItemX[], pass: (it: WorkItemX) => boolean = () => true, searching = false): WorkItemX[] {
  const matching = items.filter((it) => (searching || isRep(it)) && pass(it)), visible = new Set(matching.map((it) => it.id));
  return matching.filter((it) => !it.collaboration || it.collaboration.rootTaskId === it.id || !visible.has(it.collaboration.rootTaskId));
}

/** 「需要你」里的工作——轨徽标、工作页、今日页「工作 a」三处同一个函数（W8 评审 M9）：
 *  需要你的代表条（家族折起来只算一条）按 sessionId 合并（同一会话只算一件），pending Decision 对上了就并进那件事，
 *  对不上看板的 Decision 也算一件（它是真的在等你）。顺序：Decision 按等待时长 → 其余工作项按服务端顺序 */
export type NeedsWork = { sid: string; item: WorkItemX | null; decision: DecisionView | null };
const sessionKey = (it: Pick<WorkItem, "id" | "links">) => it.links?.sessionId || it.id;

// 缺失字段来自旧 daemon，允许按 sessionId 兼容。显式 null 表示没有证据指向任何话题。
export function unmappedQueue(d: DecisionView) {
  return `unmapped:${d.sessionId || d.taskId || d.id}`;
}

export function needsYouWork(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[] = []): NeedsWork[] {
  const bySession = new Map<string, WorkItemX>();
  const all = new Map((items || []).flatMap((it) => [[it.id, it], [sessionKey(it), it]] as [string, WorkItemX][]));
  for (const it of listReps(items || [])) {
    if (it.unjudged || it.kind === "pr" || bucketOf(it) !== "needs-you") continue;
    const sid = sessionKey(it);
    if (!bySession.has(sid)) bySession.set(sid, it);
  }
  const first = new Map<string, DecisionView>();
  for (const d of decisions) {
    if (d.state !== "pending") continue;
    const sid = d.workItemId === null ? unmappedQueue(d) : d.workItemId || d.sessionId || d.taskId, cur = first.get(sid);
    if (!cur || d.requestedAt < cur.requestedAt) first.set(sid, d);
  }
  const out: NeedsWork[] = [], taken = new Set<string>();
  for (const d of [...first.values()].sort((x, y) => (x.requestedAt < y.requestedAt ? -1 : x.requestedAt > y.requestedAt ? 1 : 0))) {
    if (d.workItemId === null) {
      out.push({ sid: unmappedQueue(d), item: null, decision: d });
      continue;
    }
    const original = d.workItemId ? all.get(d.workItemId) : all.get(d.sessionId || d.taskId) || all.get(d.taskId);
    const root = original?.collaboration ? all.get(original.collaboration.rootTaskId) : undefined;
    const own = d.workItemId ? original : bySession.get(d.sessionId || d.taskId) || bySession.get(d.taskId);
    const item = root && bySession.has(sessionKey(root)) ? root : own || null;
    const sid = item ? sessionKey(item) : d.workItemId || d.sessionId || d.taskId;
    if (taken.has(sid)) continue;
    taken.add(sid);
    out.push({ sid, item, decision: d });
  }
  for (const [sid, it] of bySession) if (!taken.has(sid)) { taken.add(sid); out.push({ sid, item: it, decision: null }); }
  return out;
}

/** 轨上「工作」的暖色徽标 = needsYouWork 的件数 */
export function needsYouCount(items: readonly WorkItemX[] | null | undefined, decisions: readonly DecisionView[] = []): number {
  return needsYouWork(items, decisions).length;
}

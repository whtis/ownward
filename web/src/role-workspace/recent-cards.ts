// 已访问过、但不在最近候选页里的任务（第 51 个之后、刷新后）：用现有 GET /api/work/items/:id 补齐，
// 只认真实角色归属（详情里的 item.roleId / 看板卡的 who.roleId）和 task 形状；历史主会话（role-main）永远不当独立事项。
// 取不到就记「试过了」，同一页面里不无限重试；每次最多发 6 个，靠 rev 让调用方接着补下一批（MRU 本身有上限）。
import { signal } from "@preact/signals";
import { getJSON } from "../api.ts";
import type { WorkItem, WorkItemDetailResponse } from "../types.ts";

export const recentCards = signal<Record<string, WorkItem>>({});
/** 一批补卡完成（成功或失败）：让还开着的菜单重算、接着补下一批 */
export const recentCardsRev = signal(0);
const inflight = new Map<string, Promise<void>>();
const attempted = new Set<string>();
/** 测试重置用的代号：重置前发出的请求晚回时不许写进新一轮的缓存 */
let generation = 0;

/** 这次页面里已经问过服务端（成功或失败都算）：失败的不再反复打，避免永远卡在同样几个 id 上 */
export const recentCardAttempted = (id: string): boolean => attempted.has(id);

/** 补最多 6 个（下拉只显示 5 个；MRU 总量有上限，分批就能全部确认一遍）。 */
export function ensureRecentCards(roleId: string, ids: readonly string[]): void {
  let started = 0;
  for (const id of ids) {
    if (started >= 6) break;
    if (!id || attempted.has(id) || inflight.has(id) || recentCards.value[id]) continue;
    attempted.add(id); started++;
    const mine = generation;
    const p = getJSON<WorkItemDetailResponse>(`/api/work/items/${encodeURIComponent(id)}`)
      .then((r) => {
        if (mine !== generation) return;                                 // 重置前发出的：晚回不写新缓存
        const card = r?.card, detail = r?.item;
        if (!card || card.kind !== "task") return;
        if (detail?.kind === "role-main") return;                        // 历史主会话不占独立事项
        if ((detail?.roleId || card.who?.roleId || "") !== roleId) return; // 角色归属不对的卡不拿来凑数
        recentCards.value = { ...recentCards.value, [id]: card };
      }, () => { /* 补不到就不显示这一条；候选列表本身照常 */ })
      .finally(() => { inflight.delete(id); if (mine === generation) recentCardsRev.value++; });
    inflight.set(id, p);
  }
}

export function resetRecentCardsForTests() {
  generation++;
  recentCards.value = {};
  inflight.clear();
  attempted.clear();
  recentCardsRev.value++;
}

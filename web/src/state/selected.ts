// 选中的那一件事：地址里的 item（route.ts）→ 看板投影里的卡（或「全部」模式补的会话行）→ 它的详情（GET /api/work/items/:id）。
// 详情只在换了一件事、或这张卡在 SSE 里变了（lastAt / 列 / 待批准数）时重拉——它要读会话尾部和流水线，别每帧都打。
import { computed, effect, signal } from "@preact/signals";
import { getJSON, type ApiError } from "../api.ts";
import { focusFor } from "../palette/focus.ts";
import { route } from "../router.ts";
import type { WorkItem, WorkItemDetailResponse } from "../types.ts";
import { recentAsItem } from "../work/list-model.ts";
import { paneKind } from "../new/route-kinds.ts";
import { recent, workItems } from "./work.ts";

/** 选中的卡：看板里有就用看板的（服务端判的列 / 标题）；没有就从 recent 补；都没有就等详情回来再说 */
export const selectedItem = computed<WorkItem | null>(() => {
  const id = route.value.item;
  if (route.value.tab !== "work" || !id) return null;
  // 全文命中指向完整会话。角色主会话拆成了多张 #n 卡，不能随意选第一张裁掉目标消息。
  const whole = !!focusFor(id);
  const onBoard = workItems.value?.items.find((x) => x.id === id || (!whole && x.links?.sessionId === id));
  if (onBoard) return onBoard;
  const row = recent.value.find((x) => x.id === id);
  if (row) return recentAsItem(row);
  const card = detail.value?.id === id ? detail.value.data?.card : null;
  if (card) return card;
  const it = detail.value?.id === id ? detail.value.data?.item : null;
  if (it) return { id: it.id || id, kind: "task", title: it.task || it.title, who: { roleName: it.roleName, roleId: it.roleId, project: it.project }, column: it.turn === "running" ? "running" : "done", reason: "", pending: it.pending, nodes: [], conclusion: "", lastAt: Date.parse(it.endedAt || it.startedAt) || 0, startedAt: it.startedAt, links: { sessionId: it.id }, seen: true, fresh: false, acts: [] };
  return null;
});

export const detail = signal<{ id: string; data: WorkItemDetailResponse | null; error: string; loading: boolean } | null>(null);

let reqSeq = 0;
let detailCtrl: AbortController | null = null;
export async function loadDetail(id: string) {
  detailCtrl?.abort();
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  detailCtrl = ctrl;
  const mine = ++reqSeq;
  const keep = detail.value?.id === id ? detail.value.data : null;
  detail.value = { id, data: keep, error: "", loading: true };
  try {
    const r = await getJSON<WorkItemDetailResponse>(`/api/work/items/${encodeURIComponent(id)}`, ctrl ? { signal: ctrl.signal } : {});
    if (mine !== reqSeq) return;
    // 服务端明确说没有（任务被删 / 不认这个 id）：清掉旧数据显示原因
    detail.value = r?.ok ? { id, data: r, error: "", loading: false } : { id, data: null, error: r?.msg || "这件事暂时载入不了", loading: false };
  } catch (e) {
    if (mine !== reqSeq || (e as ApiError)?.kind === "aborted") return;
    // 网络抖一下：留着上一份，只挂一句提示
    detail.value = { id, data: keep, error: (e as ApiError).message || "这件事暂时载入不了", loading: false };
  } finally {
    if (detailCtrl === ctrl) detailCtrl = null;
  }
}

/** 卡片的「版本」：这几样变了，详情里的结论 / 节点 / 线程才可能变 */
const cardSig = (it: WorkItem | null | undefined) => (it ? `${it.lastAt}|${it.column}|${it.pending}|${it.reason}|${it.nodes.map((n) => n.state).join(",")}|${JSON.stringify(it.collaboration)}` : "");

let started = false;
export function startSelected() {
  if (started) return;
  started = true;
  let lastId = "", lastSig = "";
  effect(() => {
    const r = route.value;
    if (r.tab !== "work") {
      if (lastId) { ++reqSeq; detailCtrl?.abort(); detailCtrl = null; }
      lastId = ""; lastSig = "";
      return;
    }
    const id = r.item || "";
    const card = workItems.value?.items.find((x) => x.id === id || x.links?.sessionId === id);
    const sig = cardSig(card);
    // 草稿 / 主助手 / 随便问 / 旁观（new/route-kinds.ts）不是看板上的一件事，没有详情可拉；ask 卡（as:）照旧拉
    if (!id || (paneKind(id) && !id.startsWith("as:"))) { lastId = ""; lastSig = ""; return; }
    // 地址先到、看板后到：卡第一次出现（lastSig 还是空）只记下版本，不重拉——那份详情正在路上（4519 实测同一件事拉了两遍）
    if (id !== lastId) { lastId = id; lastSig = sig; void loadDetail(id); }
    else if (sig && lastSig && sig !== lastSig) { lastSig = sig; void loadDetail(id); }
    else if (sig) lastSig = sig;
  });
}

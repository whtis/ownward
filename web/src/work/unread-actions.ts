// 仿飞书未读/已读动作与「点开自动消未读」守卫（按需随 WorkPage / SidebarMatters chunk 加载，不占 main.js 预算）：
// - 手动「标为未读」持久化至后端 /api/work/items/unread 并通过 SSE 同步多端；
// - 若对「当前正处于打开状态」的事项点击「标为未读」，写入 sessionStorage 守卫防止被本页自动 markSeen 覆写（含刷新后），
//   直到用户切走再切回、发送新消息或显式标为已读；
// - 一键「全部已读」走 /api/work/items/seen-all，严格保留待处理（needs-you / 失败 / PR）动作标记，并附带可一键撤销的提示。
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { route } from "../router.ts";
import { toast } from "../state/toast.ts";
import { markSeen, recent, refreshWork, registerMarkedSeenHook, workItems } from "../state/work.ts";
import type { WorkItem } from "../types.ts";
import { recentAsItem } from "./list-model.ts";

const GUARD_KEY = "ownward-v4-manual-unread-guard";

function readGuard(): Set<string> {
  try {
    const raw = JSON.parse(sessionStorage.getItem(GUARD_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && !!x) : []);
  } catch {
    return new Set();
  }
}

function writeGuard(set: ReadonlySet<string>): void {
  try {
    if (set.size === 0) sessionStorage.removeItem(GUARD_KEY);
    else sessionStorage.setItem(GUARD_KEY, JSON.stringify([...set]));
  } catch { /* 隐私模式忽略 */ }
}

let guardedIds = readGuard();
let lastObservedActiveId: string | null | undefined = undefined;

/** 判断某事项是否处于「当前已打开且刚被手动标为未读」的保护态 */
export function isManualUnreadGuarded(id: string | null | undefined): boolean {
  return !!id && guardedIds.has(id);
}

/** 保护当前已打开事项的手动未读标记（刷新页面仍有效，直到切走后再回来、发送消息或显式标为已读） */
export function guardManualUnread(id: string): void {
  if (!id) return;
  guardedIds.add(id);
  writeGuard(guardedIds);
}

/** 清除指定事项的手动未读保护 */
export function clearManualUnreadGuard(ids: readonly string[]): void {
  let changed = false;
  for (const id of ids) {
    if (guardedIds.delete(id)) changed = true;
  }
  if (changed) writeGuard(guardedIds);
}

/** 路由在工作页内切换时同步守卫：离开某事项时解除该事项守卫，使下次切回能正常「点开即消」；首次挂载/刷新保留当前项守卫 */
export function syncManualUnreadGuardOnRoute(activeItemId: string | null): void {
  if (lastObservedActiveId === undefined) {
    // 首次挂载 / 页面刷新：只保留当前打开项的守卫，清理其他遗留项
    let changed = false;
    for (const id of [...guardedIds]) {
      if (id !== activeItemId) { guardedIds.delete(id); changed = true; }
    }
    if (changed) writeGuard(guardedIds);
    lastObservedActiveId = activeItemId;
    return;
  }
  if (lastObservedActiveId !== activeItemId) {
    if (lastObservedActiveId && guardedIds.delete(lastObservedActiveId)) {
      writeGuard(guardedIds);
    }
    lastObservedActiveId = activeItemId;
  }
}

/** 仅供单测重置模块状态 */
export function resetUnreadGuardForTests(): void {
  guardedIds = new Set();
  lastObservedActiveId = undefined;
  writeGuard(guardedIds);
}

registerMarkedSeenHook((ids) => clearManualUnreadGuard(ids));

/** 是否允许在用户真正进入/阅读该事项时自动消除未读：
 *  仅限普通未读（done 且非失败、非 PR）；绝不自动消除任何待处理（needs-you / 失败 / PR）或进行中项 */
export function canAutoMarkSeen(
  it: Pick<WorkItem, "id" | "column" | "seen" | "failed" | "aged" | "kind" | "acts" | "manualUnread"> | null | undefined,
): boolean {
  if (!it) return false;
  if (it.column !== "done") return false;
  if (it.failed === true) return false;
  if (it.kind === "pr" || it.aged === "pr") return false;
  if (it.seen && !it.manualUnread) return false;
  if (!it.acts.includes("seen") && !it.manualUnread) return false;
  return true;
}

/** 当前是否应自动消除已进入事项的普通未读（单次访问去重，防止后台刷新或手动未读覆写） */
export function shouldAutoMarkSeenOnEntry(
  item: Pick<WorkItem, "id" | "column" | "seen" | "failed" | "aged" | "kind" | "acts" | "manualUnread"> | null | undefined,
  opts: { activeItemId: string | null; hidden?: boolean } = { activeItemId: null },
): boolean {
  if (!item || !opts.activeItemId || item.id !== opts.activeItemId) return false;
  if (opts.hidden) return false;
  if (isManualUnreadGuarded(item.id)) return false;
  return canAutoMarkSeen(item);
}

/** 单项或批量手动「标为未读」：立即乐观更新并持久化到后端（SSE 广播同步） */
export async function markUnread(ids: string[]): Promise<boolean> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return false;
  const rRoute = route.value;
  const openId = rRoute.tab === "work" ? rRoute.item : null;
  if (openId && unique.includes(openId)) {
    guardManualUnread(openId);
  }
  const cur = workItems.value;
  if (cur) {
    const idSet = new Set(unique);
    const existingIds = new Set(cur.items.map((x) => x.id));
    const updated = cur.items.map((it) => {
      if (!idSet.has(it.id)) return it;
      const acts = it.acts.includes("seen") ? it.acts : [...it.acts, "seen" as const];
      return { ...it, seen: false, fresh: true, manualUnread: true as const, unreadCount: undefined, acts };
    });
    const extras: WorkItem[] = [];
    for (const id of unique) {
      if (existingIds.has(id)) continue;
      const row = recent.value.find((x) => x.id === id);
      if (row) {
        extras.push({ ...recentAsItem(row), unjudged: undefined, seen: false, fresh: true, manualUnread: true, acts: ["seen"] });
      }
    }
    workItems.value = { ...cur, items: extras.length ? [...extras, ...updated] : updated };
  }
  const res = await postResult<{ marked?: string[]; missing?: string[]; msg?: string }>("/api/work/items/unread", { ids: unique });
  if (!res.ok && res.errorCode !== "WORK_ITEM_GONE") {
    toast(t(res.msg || "标为未读失败"), "bad");
  }
  if (unique.some((id) => id.startsWith("as:"))) {
    void import("../assistant/store.ts").then((m) => m.pollAssistant(), () => {});
  }
  await refreshWork();
  return res.ok;
}

/** 一键「全部已读」：仅清除普通未读项，绝不清除待处理（待回复/待确认/出错）动作标记；附带一键撤销提示 */
export async function markAllPlainUnread(ids?: string[]): Promise<{ marked: string[]; preservedActionCount: number }> {
  // 只有未指定范围才是全部已读。服务端把空数组也当作全部，必须在发请求前拦住。
  const scopeIds = ids && [...new Set(ids.filter(Boolean))];
  if (scopeIds && !scopeIds.length) return { marked: [], preservedActionCount: 0 };
  const cur = workItems.value;
  const optimisticIds = !scopeIds && cur
    ? cur.items.filter((it) => canAutoMarkSeen(it) && (!it.automated || it.manualUnread)).map((it) => it.id)
    : [];
  const applyMarked = (marked: string[]) => {
    if (!marked.length) return;
    clearManualUnreadGuard(marked);
    if (!cur || workItems.peek() !== cur) return;
    const idSet = new Set(marked);
    workItems.value = {
      ...cur,
      items: cur.items.map((it) => (idSet.has(it.id) ? { ...it, seen: true, fresh: false, manualUnread: undefined, unreadCount: undefined } : it)),
    };
  };
  applyMarked(optimisticIds);
  const res = await postResult<{ marked?: string[]; preservedActionCount?: number; msg?: string }>(
    "/api/work/items/seen-all",
    scopeIds ? { ids: scopeIds } : {},
  );
  if (!res.ok) {
    toast(t(res.msg || (scopeIds ? "标为已读失败" : "全部已读失败")), "bad");
    await refreshWork();
    return { marked: [], preservedActionCount: 0 };
  }
  const marked = Array.isArray(res.marked) ? res.marked : optimisticIds;
  // 局部选择要能在断网时原地重试，收到回执才清未读，不能覆盖更新的 SSE。
  if (scopeIds) applyMarked(marked);
  const preservedActionCount = Number(res.preservedActionCount || 0);
  if (marked.some((id) => id.startsWith("as:"))) {
    void import("../assistant/store.ts").then((m) => m.pollAssistant(), () => {});
  }
  await refreshWork();
  // preservedActionCount 是整个看板的计数，局部操作只报告实际标记的条数。
  if (marked.length > 0 && preservedActionCount > 0 && !scopeIds) {
    toast(t("已将 {0} 项标为已读，保留 {1} 项待处理", marked.length, preservedActionCount), "info", {
      label: t("撤销"),
      run: () => void markUnread(marked),
    });
  } else if (marked.length > 0) {
    toast(t("已将 {0} 项标为已读", marked.length), "info", {
      label: t("撤销"),
      run: () => void markUnread(marked),
    });
  } else if (scopeIds) {
    toast(t("所选会话已没有普通未读项"));
  } else if (preservedActionCount > 0) {
    toast(t("暂无普通未读项，已保留 {0} 项待处理", preservedActionCount), "info");
  }
  return { marked, preservedActionCount };
}

/** 进入事项后触发自动消未读（委托 markSeen） */
export function autoMarkItemSeen(id: string): void {
  void markSeen([id]);
}

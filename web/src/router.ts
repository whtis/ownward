// 路由：pushState + popstate，状态放一个 signal。不引路由库——只有一种地址形状（见 route.ts）。
// W10（DESIGN §8 回退一条链）：「来处」记在 history.state（route.ts Whence）——每条历史各自带着「我是从哪进来的、进来后又 push 了几条」，
// 浏览器前进后退、刷新都还原；goBack = history.go(-depth)，Esc / 头部「‹」/ 浏览器后退落到同一处。
import { signal } from "@preact/signals";
import { fromList, mergeRoute, nextWhence, parseRoute, readWhence, routeToPathname, routeToSearch, routeToUrl, sameRoute, type Route, type Whence } from "./route.ts";
import { isPhone } from "./viewport.ts";

export * from "./route.ts";

export const route = signal<Route>(parseRoute(location.search, location.pathname));
/** 当前这条历史的来处（没有 = 刷新 / 直接打开 / 列表里点的） */
export const whence = signal<Whence | null>(null);

/** 改地址：未给的字段沿用当前值；换 tab 时清掉 item/view（它们属于上一个 tab）。合并规则在 route.ts mergeRoute（有单测）。
 *  via = 来处的名字（默认按跳转前的地址推：主助手 / 今日 / 收件箱…；「全部」列表里点的行传 "全部"）；
 *  fresh = 这条历史不是人点进来的（WorkPage §11.1 默认选中那条 replace）——来处清掉，不然左轨换 tab 后默认选中的事会写「‹ 今日」、Esc 回今日 */
export function navigate(next: Partial<Route>, opts: { replace?: boolean; via?: string; fresh?: boolean } = {}) {
  const cur = route.value;
  const normalized = mergeRoute(cur, next);
  const url = routeToUrl(normalized, location.pathname);
  const curUrl = location.pathname + location.search;
  if (sameRoute(normalized, cur) && url === curUrl) return;
  const w = opts.fresh ? null : nextWhence(cur, normalized, whence.value, !!opts.replace, opts.via);
  if (opts.replace) history.replaceState(w, "", url);
  else history.pushState(w, "", url);
  whence.value = w; route.value = normalized;
}

/** 来处的名字（头部「‹ 主助手」、aria-label）："" = 没有来处。列表里点的行桌面上不算（列表一直在），手机上算（列表是一页） */
export function backPlace(phone = isPhone()): string {
  const w = whence.value;
  return w && (phone || !fromList(w)) ? w.via : "";
}
/** 回去（Esc / 头部「‹」）：有来处按历史退回去（地址、面板、定位都还原，和浏览器后退同一条路）；没有就回收件箱（手机 = 列表页） */
export function goBack() {
  const w = whence.value;
  if (w && history.length > w.depth) history.go(-w.depth);
  else navigate({ item: null });
}

/** 角色最近会话从目录打开时回到原历史项，书签就地关闭以免浏览器后退重新打开。 */
export function closeRoleHistory(): boolean {
  const r = route.value, w = whence.value;
  if (r.tab !== "roles" || !r.item?.startsWith("role-chat:")) return false;
  if (w?.from.tab === "roles" && !w.from.item && history.length > w.depth) goBack();
  else navigate({ item: null }, { replace: true, fresh: true });
  return true;
}

/** 日历详情没有 Work 面板。关闭时优先退回同一日历范围的清单，深链则就地移除详情。 */
export function closeCalendarDetail(): boolean {
  const r = route.value, w = whence.value, from = w?.from;
  if (r.tab !== "today" || r.todayView !== "calendar" || !r.item) return false;
  if (w && from?.todayView === "calendar" && !from.item && (from.date ?? null) === (r.date ?? null) && (from.calendarView ?? null) === (r.calendarView ?? null) && history.length > w.depth) goBack();
  else navigate({ item: null }, { replace: true });
  return true;
}

/** 直接按站内相对路径跳转（/?tab=... 或 ?tab=...）：供页内通知、浏览器 Notification 与 macOS 原生通知点击回调复用。
 *  若已在同一路由，仍派发 nx-route-refocus 事件让目标会话/事卡立刻刷新并定位。 */
export function navigateToPath(path: string, opts: { replace?: boolean; via?: string; fresh?: boolean } = {}): boolean {
  const raw = String(path || "").trim();
  if (!raw) return false;
  const qIdx = raw.indexOf("?");
  const rawPathname = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const search = qIdx >= 0 ? raw.slice(qIdx) : "";
  const normPathname = (rawPathname.replace(/\/+$/, "") || "/").replace(/^\/next(?=\/|$)/, "") || "/";
  if (!search && normPathname !== "/library" && normPathname !== "/notes") return false;
  let next = parseRoute(search, rawPathname || "/");
  if (!search && normPathname === "/library") next = applyPreferredLibTab(next);
  const cur = route.value;
  const url = routeToUrl(next, location.pathname);
  if (sameRoute(next, cur) && url === location.pathname + location.search) {
    dispatchEvent(new CustomEvent("nx-route-refocus", { detail: next }));
    return true;
  }
  const w = opts.fresh ? null : nextWhence(cur, next, whence.value, !!opts.replace, opts.via);
  if (opts.replace) history.replaceState(w, "", url);
  else history.pushState(w, "", url);
  whence.value = w;
  route.value = next;
  dispatchEvent(new CustomEvent("nx-route-refocus", { detail: next }));
  return true;
}

const onPop = (e: PopStateEvent) => { whence.value = readWhence(e.state); syncLocation(); };
let popTarget: { removeEventListener: typeof removeEventListener } | null = null;

/** 从当前 location 起一遍：读地址进 signal、挂 popstate、地址不规范（缺 tab、带了无效 view）就地改写（不新增历史记录）。
 *  模块加载时跑一次；happy-dom 冒烟整目录合跑时，后一个文件换了一套 window / location，模块却是缓存的——
 *  那边在 beforeAll 里调 resetRouteForTests() 重来一遍，不然 route 还停在上一个文件的地址（评审 L1） */
function init() {
  popTarget?.removeEventListener("popstate", onPop);
  whence.value = readWhence(history.state);
  syncLocation();
  addEventListener("popstate", onPop);
  popTarget = { removeEventListener };
  if (typeof window !== "undefined") {
    (window as unknown as { __ownwardNavigate?: (path: string) => boolean }).__ownwardNavigate = (path: string) => navigateToPath(path);
  }
}

export function preferredLibTab(): "shares" | "files" | null {
  try {
    const f = JSON.parse(localStorage.getItem("ownward-library-tabs-v1") || "[]")[0];
    if (f === "shares" || f === "files") return f;
  } catch { /* ignore */ }
  return null;
}

function applyPreferredLibTab(r: Route): Route {
  (globalThis as { __owBareLib?: boolean }).__owBareLib = true;
  const f = preferredLibTab();
  return f ? { ...r, libraryTab: f } : r;
}

function syncLocation() {
  const norm = (location.pathname.replace(/\/+$/, "") || "/").replace(/^\/next(?=\/|$)/, "") || "/";
  let next = parseRoute(location.search, location.pathname);
  if (norm === "/library" && !location.search) next = applyPreferredLibTab(next);
  route.value = next;
  // 规范化只改地址不改 state：刷新回来 history.state 里的来处要留着
  const expectedPath = routeToPathname(route.value, location.pathname);
  const search = routeToSearch(route.value);
  if (location.pathname !== expectedPath || location.search !== search) {
    history.replaceState(history.state, "", expectedPath + search);
  }
}
init();
export const resetRouteForTests = init;

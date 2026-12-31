// 地址形状的纯逻辑（不碰 DOM，route.test.ts 直接测）。
// 只认一种形状：?tab=<name>&item=<id>&drawer=<process|changes|task|off>&turn=<n>，别的 query 一律丢掉。
// drawer / turn 也进地址（W1a）：「点一件事 → 对话 → 过程 → 面板 → 后退」每一步都要能后退、刷新能回到原处。
// W6（DESIGN.md §7）：主区永远是「卡 + 对话」，旧的 view=conclusion|chat|process 三页签取消——
//   view 只保留解析做向后兼容：view=process 等价于打开面板过程页（drawer=process），其余 view 一律忽略；地址里不再写 view。
//   面板三页 process | changes | task；旧 drawer=repo 当 changes 的别名，旧 drawer=approval / checks 不再是面板页，解析到就丢掉。
//   drawer 没给 = 按默认规则（≥ 1440 且选中一件事时开过程页，否则关，见 resolveDrawer）；人手动关要写 drawer=off，刷新才不会又弹开。
// W4 加两个字段：path = 笔记 tab 打开的 vault 相对路径（深链 ?tab=notes&path=，只对 notes 有意义）；
// vet = 工作 tab 上开着的方案论证抽屉（?tab=work&vet=<id>，取代旧 web 的 #vet=），和 item 无关、换一件事不关。
// W10（DESIGN.md §8 回退一条链）：「来处」不进地址、进 history.state（Whence）——从别处点进一件事时记下跳转前的地址，回去就是 history.go(-depth)。
// 2026-11-09 设置页重排加 field：?tab=settings&item=<节>&field=<JSON Pointer> = 打开那一节后滚到这一项并短暂高亮（只对 settings 有意义）；
// 搜索结果、功能节里的「用的模型」只读行、⌘K 设置项都用它。
import { paneKind } from "./new/route-kinds.ts";

export const TABS = ["work", "today", "roles", "notes", "plugins", "settings"] as const;
export type Tab = (typeof TABS)[number];
/** 旧三页签的名字：只为向后兼容保留类型（navigate({ view }) 还能编译），parseRoute 永远不会把它放进地址 */
export const VIEWS = ["conclusion", "chat", "process"] as const;
export type View = (typeof VIEWS)[number];
export const DRAWERS = ["process", "changes", "task"] as const;
export type DrawerTab = (typeof DRAWERS)[number];
/** 面板状态：某一页 / "off"（人关了，刷新也别弹）/ null（没说，按默认规则） */
export type DrawerState = DrawerTab | "off" | null;
export type Route = { tab: Tab; item: string | null; /** @deprecated 永远是 null；只在 navigate 的入参里认 view=process → drawer=process */ view: View | null; drawer: DrawerState; turn: number | null; path: string | null; vet: string | null;
  /** 设置页要定位的那一项（JSON Pointer）；可省 = null，免得每个手写的 Route 字面量都要补 */
  field?: string | null; todayView?: "calendar" | "board" | null; date?: string | null; calendarView?: "week" | "month" | "list" | null;
  /** 今日页自动弹出的报告草稿标识（`<jobId>:<YYYY-MM-DD>`） */
  draft?: string | null;
  /** 资料库子页签（shares / files 时显式写入；缺省为 notes） */
  libraryTab?: "notes" | "shares" | "files" | null;
  /** 资料库 → 分享选中的分享 ID（/library?tab=shares&id=<id>） */
  shareId?: string | null };

export const TODAY_CALENDAR = { tab: "today", todayView: "calendar" } as const;
export const TODAY_BOARD = { tab: "today", todayView: "board" } as const;

export const DEFAULT_TAB: Tab = "work";
/** 面板默认开的视口宽度（DESIGN.md §7：≥ 1440 且选中一件事时默认开，否则默认关） */
export const PANEL_DEFAULT_MIN_WIDTH = 1440;

const isTab = (s: string | null): s is Tab => !!s && (TABS as readonly string[]).includes(s);
const isDrawer = (s: string | null): s is DrawerTab => !!s && (DRAWERS as readonly string[]).includes(s);
/** 旧名字 → 新页：repo 是改动页的前身；approval 没有对应页（坞取代），回 null 让默认规则接手 */
const DRAWER_ALIAS: Record<string, DrawerTab> = { repo: "changes" };

function drawerOf(drawer: string | null, view: string | null): DrawerState {
  if (drawer === "off") return "off";
  if (isDrawer(drawer)) return drawer;
  if (drawer && DRAWER_ALIAS[drawer]) return DRAWER_ALIAS[drawer]!;
  if (view === "process") return "process";
  return null;
}

export function parseRoute(search: string, pathname = "/"): Route {
  const q = new URLSearchParams(search);
  const tab = q.get("tab");
  const normPath = pathname.replace(/\/+$/, "").replace(/^\/next(?=\/|$)/, "") || "/";
  const isLibraryPath = normPath === "/library" || normPath === "/notes";
  if (tab === "sources") return parseRoute("?tab=plugins&item=sources");
  if (tab === "portfolio") return parseRoute("?tab=plugins&item=portfolio");
  if (tab === "insights") return parseRoute("?tab=plugins&item=insights");
  const rawItem = (q.get("item") || q.get("session") || "").trim();
  const threadId = (q.get("threadId") || "").trim();
  const roomId = (q.get("roomId") || "").trim();
  const item = rawItem && rawItem !== "assistant"
    ? rawItem
    : roomId
      ? `room:${roomId}`
      : threadId
        ? `as:${threadId}`
        : rawItem;
  const turnRaw = q.get("turn");
  const turn = turnRaw !== null && /^\d{1,7}$/.test(turnRaw) ? Number(turnRaw) : null;
  const isFiles = tab === "files";
  const isShares = tab === "shares" || (tab === "library" && q.get("sub") === "shares");
  const tabV: Tab = tab === "calendar"
    ? "today"
    : (isFiles || isShares || tab === "library")
      ? "notes"
      : isTab(tab)
        ? tab
        : isLibraryPath
          ? "notes"
          : DEFAULT_TAB;
  const calendar = tabV === "today" && (tab === "calendar" || q.get("todayView") === "calendar");
  const board = tabV === "today" && !calendar && q.get("todayView") === "board";
  if (tabV === "work" && item === "assistant-today") return parseRoute("?tab=today");
  if (tabV === "work" && item === "work-library") {
    const next = new URLSearchParams();
    next.set("tab", "work");
    next.set("item", "assistant");
    const vetKeep = (q.get("vet") || "").trim();
    if (/^[\w.:-]{1,80}$/.test(vetKeep)) next.set("vet", vetKeep);
    return parseRoute(`?${next.toString()}`);
  }
  // path 是 vault 相对路径：去掉开头的 /、拒绝 .. 段（服务端还会再校验一遍，这里只是不把明显的坏值放进 signal）
  const pathRaw = (q.get("path") || "").trim().replace(/^\/+/, "");
  const path = tabV === "notes" && !isFiles && !isShares && pathRaw && !pathRaw.split("/").includes("..") ? pathRaw.slice(0, 500) : null;
  const shareIdRaw = (q.get("id") || "").trim();
  const shareId = tabV === "notes" && isShares && /^[A-Za-z0-9_-]{1,128}$/.test(shareIdRaw) ? shareIdRaw : null;
  const vetRaw = (q.get("vet") || "").trim();
  const vet = tabV === "work" && /^[\w.:-]{1,80}$/.test(vetRaw) ? vetRaw : null;
  // field 是 JSON Pointer：/ 开头、不带空白 / 引号 / 尖括号（它会进 CSS 属性选择器）
  const fieldRaw = (q.get("field") || "").trim();
  const field = tabV === "settings" && /^(\/[^\s"'`<>\\]{1,80}){1,8}$/.test(fieldRaw) ? fieldRaw : null;
  const draftRaw = (q.get("draft") || "").trim();
  const draft = tabV === "today" && !calendar && !board && /^[A-Za-z0-9_-]{1,64}:\d{4}-\d{2}-\d{2}$/.test(draftRaw) ? draftRaw : null;
  // drawer / turn 只对某一件事有意义：没有 item 时丢掉，免得地址里挂着一个无主的面板
  const d = tabV === "work" && item ? drawerOf(q.get("drawer"), q.get("view")) : null;
  return {
    tab: tabV,
    item: item && (tabV !== "today" || calendar) && !isShares && !isFiles ? item.slice(0, 200) : null,
    view: null,
    drawer: d,
    // turn = 过程看的是哪一轮（段首消息在全量里的下标）；只有面板过程页开着时才有意义
    turn: item && d === "process" ? turn : null,
    path,
    vet,
    field,
    ...(draft ? { draft } : {}),
    ...(board ? TODAY_BOARD : {}),
    ...(isFiles ? { libraryTab: "files" as const } : {}),
    ...(isShares ? { libraryTab: "shares" as const, shareId } : {}),
    ...(calendar ? { todayView: "calendar" as const, date: /^\d{4}-\d{2}-\d{2}$/.test(q.get("date") || "") && !Number.isNaN(Date.parse(q.get("date")!)) && new Date(q.get("date")!).toISOString().slice(0, 10) === q.get("date") ? q.get("date") : null,
    calendarView: q.get("calendarView") === "month" ? "month" as const : q.get("calendarView") === "list" ? "list" as const : null } : {}),
  };
}

export function routeToSearch(r: Route): string {
  const q = new URLSearchParams();
  if (r.tab === "notes" && r.libraryTab === "files") return "?tab=files";
  if (r.tab === "notes" && r.libraryTab === "shares") {
    q.set("tab", "shares");
    if (r.shareId) q.set("id", r.shareId);
    return `?${q.toString()}`;
  }
  q.set("tab", r.tab);
  if (r.item) {
    q.set("item", r.item);
    if (r.drawer) q.set("drawer", r.drawer);
    if (r.turn !== null && r.turn !== undefined && r.drawer === "process") q.set("turn", String(r.turn));
  }
  if (r.path) q.set("path", r.path);
  if (r.vet) q.set("vet", r.vet);
  if (r.field) q.set("field", r.field);
  if (r.todayView) q.set("todayView", r.todayView);
  if (r.date) q.set("date", r.date);
  if (r.calendarView) q.set("calendarView", r.calendarView);
  if (r.draft) q.set("draft", r.draft);
  return `?${q.toString()}`;
}

/** 规范化地址路径：资料库（notes / shares / files）固定使用 /library（在 /next 下保持为 /next/library），其他 tab 回到 / 或 /next。 */
export function routeToPathname(r: Route, currentPathname = "/"): string {
  const norm = currentPathname.replace(/\/+$/, "") || "/";
  const pfx = /^\/next(?=\/|$)/.test(norm) ? "/next" : "";
  const sub = norm.slice(pfx.length) || "/";
  if (r.tab === "notes") return `${pfx}/library`;
  if (sub === "/library" || sub === "/notes" || pfx) return pfx || "/";
  return currentPathname || "/";
}

export function routeToUrl(r: Route, currentPathname = "/"): string {
  return routeToPathname(r, currentPathname) + routeToSearch(r);
}

/** 面板此刻开在哪页：地址说了算（某一页 / off）；没说就按默认规则——视口够宽（≥ 1440）且选中一件事时开过程页，否则关 */
export function resolveDrawer(r: Pick<Route, "item" | "drawer"> & Partial<Pick<Route, "tab">>, wideEnough: boolean): DrawerTab | null {
  if ((r.tab && r.tab !== "work") || !r.item) return null;
  if (r.drawer === "off") return null;
  if (r.drawer) return r.drawer;
  return wideEnough ? "process" : null;
}

/** 当前 tab 在左轨上的两个邻居（首屏之后预取它们的 chunk：最可能点的下一页） */
export function adjacentTabs(tab: Tab): Tab[] {
  const i = TABS.indexOf(tab);
  return [TABS[i - 1], TABS[i + 1]].filter((x): x is Tab => !!x);
}

export function sameRoute(a: Route, b: Route): boolean {
  return a.tab === b.tab && a.item === b.item && a.drawer === b.drawer && a.turn === b.turn && a.path === b.path && a.vet === b.vet && (a.field ?? null) === (b.field ?? null) && (a.todayView ?? null) === (b.todayView ?? null) && (a.date ?? null) === (b.date ?? null) && (a.calendarView ?? null) === (b.calendarView ?? null) && (a.draft ?? null) === (b.draft ?? null) && (a.libraryTab ?? null) === (b.libraryTab ?? null) && (a.shareId ?? null) === (b.shareId ?? null);
}

/** 合并一次跳转：未给的字段沿用当前值；换 tab 时清掉 item 及其附属；换了一件事时 turn 归零（面板开合 / 哪一页跟人走，保留）。
 *  入参里的 view 只认 process（= 开面板过程页），其余忽略 */
export function mergeRoute(cur: Route, next: Partial<Route>): Route {
  const tabChanged = next.tab !== undefined && next.tab !== cur.tab;
  const todayViewChanged = next.todayView !== undefined && next.todayView !== (cur.todayView ?? null);
  const inferredLibTab = next.libraryTab !== undefined
    ? next.libraryTab
    : next.shareId !== undefined && next.shareId !== null
      ? "shares"
      : next.path !== undefined && next.path !== null
        ? "notes"
        : tabChanged
          ? null
          : cur.libraryTab ?? null;
  const libTabChanged = (inferredLibTab ?? "notes") !== (cur.libraryTab ?? "notes");
  const reset = tabChanged || todayViewChanged;
  const item = next.item !== undefined ? next.item : reset || libTabChanged ? null : cur.item;
  const itemChanged = item !== cur.item;
  const keep = <K extends "turn" | "path" | "vet" | "field" | "todayView" | "date" | "calendarView" | "draft" | "shareId">(k: K, resetFlag: boolean): Route[K] => (next[k] !== undefined ? next[k]! : resetFlag ? null : cur[k] ?? null) as Route[K];
  const drawer: DrawerState = next.drawer !== undefined ? next.drawer : next.view === "process" ? "process" : tabChanged ? null : cur.drawer;
  const merged: Route = {
    tab: next.tab ?? cur.tab,
    item,
    view: null,
    drawer,
    turn: keep("turn", tabChanged || itemChanged),
    path: keep("path", tabChanged || libTabChanged),
    vet: keep("vet", tabChanged),
    // 换一节（或换 tab）不带着上一节的定位
    field: keep("field", tabChanged || itemChanged),
    todayView: keep("todayView", tabChanged),
    date: keep("date", reset),
    calendarView: keep("calendarView", reset),
    draft: keep("draft", reset),
    libraryTab: inferredLibTab === "notes" ? null : inferredLibTab,
    shareId: keep("shareId", tabChanged || libTabChanged),
  };
  // 过一遍 parse，保证 signal 里永远是规范化后的值（drawer 无 item 会被丢掉）
  return parseRoute(routeToSearch(merged));
}

/** 来处（W10）：从别处点进这一件事时记在 history.state 里——from = 点进来之前的地址；depth = 进来之后在同一件事里又 push 了几条（开面板 / 换轮），
 *  回去就是 history.go(-depth)，地址、面板、定位都还原；via = 来处的名字（头部「‹ 主助手」）。刷新 / 直接打开的地址没有来处 */
export type Whence = { from: Route; depth: number; via: string };

const PLACE: Record<Tab, string> = { work: "收件箱", today: "今日", roles: "角色", notes: "资料库", plugins: "插件", settings: "设置" };
const PANE_PLACE: Record<string, string> = { assistant: "主助手", cc: "旁观", roles: "角色", dir: "新建", draft: "新建", pr: "PR", today: "今日", "role-chat": "角色会话" };
/** 一个地址叫什么（来处的名字）：工作页按中间栏画的是哪种页，别的 tab 就是 tab 名 */
export function placeOf(r: Route): string {
  if (r.tab === "work" && r.item === "new:workflow") return "需求箱";
  if (r.tab === "work") return PANE_PLACE[paneKind(r.item) || ""] || "收件箱";
  if (r.todayView === "calendar") return "日历";
  if (r.todayView === "board") return "会话看板";
  if (r.tab === "plugins" && r.item === "sources") return "来源";
  if (r.tab === "plugins" && r.item === "portfolio") return "资产";
  if (r.tab === "plugins" && r.item === "insights") return "洞察";
  return PLACE[r.tab];
}
/** 来处是列表里点的行（工作页上普通的一件事 / 没选中）：桌面上列表一直在，不算来处；手机上列表是一页，算 */
export const WORK_SIDEBAR = "工作列表";
export const fromList = (w: Whence) => w.from.tab === "work" && (w.via === WORK_SIDEBAR || !paneKind(w.from.item));
/** 一次跳转之后的来处：换了一件事 / 换 tab = 新来处（from = 跳转前的地址）；同一件事里（开面板、换轮）depth +1；replace 不动（还是同一条历史） */
export function nextWhence(cur: Route, next: Route, w: Whence | null, replace: boolean, via?: string): Whence | null {
  if (replace) return w;
  if (next.item !== cur.item || next.tab !== cur.tab || (next.todayView ?? null) !== (cur.todayView ?? null)) return { from: cur, depth: 1, via: via || placeOf(cur) };
  return w && { ...w, depth: w.depth + 1 };
}
/** history.state 里读回来的（popstate / 刷新）：形状不对就当没有 */
export function readWhence(s: unknown): Whence | null {
  const o = s as Partial<Whence> | null;
  if (!o || !o.from || typeof o.depth !== "number" || !(o.depth > 0)) return null;
  return { from: parseRoute(routeToSearch({ ...o.from, tab: o.from.tab || DEFAULT_TAB })), depth: o.depth, via: typeof o.via === "string" ? o.via : "" };
}

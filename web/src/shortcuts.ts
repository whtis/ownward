// 键盘快捷键（W5 起；W6 按 DESIGN §8 合并）：一张表（SHORTCUTS，快捷键表弹窗与 ⌘K 面板都读它）+ 一个纯函数 resolveKey（shortcuts.test.ts 测）+ 绑定。
// 输入框 / 文本域 / 下拉 / contenteditable 里一律不触发（只认 Esc 让它失焦）；组字中、带 Alt 的不认；带 ⌘ / Ctrl 的只认 ⌘G（切分组）与 ⌘1（列表抽屉），
// ⌘K、⌘J 各有各的监听。a / d 只在焦点落在请求坞（.nx-dock，W6 请求坞那批的；坞的键是 .nx-btn[data-act=allow|deny]）里时生效：
// 手指一滑就批准一条命令太危险，必须先把坞聚焦（Tab 进去或点一下）。坞里的 Enter = 允许一次、Esc = 拒绝由坞自己监听（DESIGN §9.4）。
// End / Home（W8-F2）：对话主区跳到最新 / 回开头；焦点在列表 / 面板等别处、或页面上没有看得见的对话主区时放行。
// Space 只在焦点不在按钮 / 链接上时算 peek（按钮上的 Space 是它自己的点击）；↑ ↓ 只在焦点已经在列表里时算上下（别抢主区的滚动）。
import { signal } from "@preact/signals";
import { TABS, type Tab } from "./route.ts";
import { pickerOpen } from "./new/picker-open.ts";

export const SHORTCUTS: [keys: string, what: string][] = [
  ["?", "打开快捷键表"],
  ["⌘K / Ctrl+K", "搜索与命令"],
  ["1-6", "新建会话 · 今日 · 角色 · 资料库 · 插件 · 设置"],
  ["j / k", "列表下一项 / 上一项"],
  ["↓ / ↑", "列表下一项 / 上一项（焦点在列表里时）"],
  ["Space", "原地 peek 选中的那件事（需要你的行）"],
  ["Enter", "打开选中的一项；peek 里 = 允许一次"],
  ["Esc", "收起 peek / 关面板 / 关闭弹层 / 回到来处；手机上从一件事回列表"],
  ["坞里 Enter", "允许一次"],
  ["坞里 Esc", "拒绝"],
  ["⌘G / Ctrl+G", "侧栏切换分组视角（默认分组 / 按项目）"],
  ["⌘1 / Ctrl+1", "收起或展开左侧导航栏"],
  ["⌘J / Ctrl+J", "开关面板"],
  ["⌘\\ / Ctrl+\\", "展开或收起右侧标签分栏"],
  ["N", "指定角色或目录"],
  ["c", "指定角色或目录（同 N）"],
  ["g w", "新建会话"],
  ["g t", "去「今日」"],
  ["g c", "去「日历」"],
  ["g r", "去「角色」"],
  ["g n", "去「资料库」"],
  ["g p", "去「插件」"],
  ["g s", "去「设置」"],
  ["/", "聚焦搜索框"],
  ["End", "对话跳到最新消息"],
  ["Home", "对话回到开头"],
  ["a", "批准坞里的请求（坞聚焦时）"],
  ["d", "拒绝坞里的请求（坞聚焦时）"],
];

export type KeyAction =
  | { kind: "help" } | { kind: "next" } | { kind: "prev" } | { kind: "back" } | { kind: "search" } | { kind: "new" }
  | { kind: "peek" } | { kind: "group" } | { kind: "list" } | { kind: "sidePane" }
  | { kind: "approve" } | { kind: "deny" } | { kind: "go"; tab: Tab } | { kind: "calendar" } | { kind: "prefix" } | { kind: "jump"; to: "end" | "top" };

const GO: Record<string, Tab> = { w: "work", t: "today", r: "roles", n: "notes", l: "notes", p: "plugins", o: "plugins", s: "settings" };

export type KeyCtx = { inField: boolean; inCard: boolean; overlay: boolean; pendingG: boolean; inButton?: boolean; inList?: boolean };
/** 一次按键 → 动作（null = 不归快捷键管，放行给浏览器 / 组件） */
export function resolveKey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean }, c: KeyCtx): KeyAction | null {
  if (e.isComposing || e.altKey) return null;
  if (e.metaKey || e.ctrlKey) {
    if (e.shiftKey || c.overlay) return null;
    if (e.key === "g" || e.key === "G") return { kind: "group" };
    if (e.key === "1") return { kind: "list" };
    if (e.key === "\\") return { kind: "sidePane" };
    return null;
  }
  if (e.key === "Escape") return c.overlay || c.inField ? null : { kind: "back" };
  if (c.inField || c.overlay) return null;
  if (c.pendingG) return e.key === "c" ? { kind: "calendar" } : GO[e.key] ? { kind: "go", tab: GO[e.key]! } : null;
  if (/^[1-6]$/.test(e.key)) return { kind: "go", tab: TABS[Number(e.key) - 1]! };
  switch (e.key) {
    case "?": return { kind: "help" };
    case "j": return { kind: "next" };
    case "k": return { kind: "prev" };
    case "ArrowDown": return c.inList ? { kind: "next" } : null;
    case "ArrowUp": return c.inList ? { kind: "prev" } : null;
    case " ": return c.inButton ? null : { kind: "peek" };
    case "/": return { kind: "search" };
    // 焦点在列表里：End / Home 归列表（浏览器默认滚动），不抢
    case "End": return c.inList ? null : { kind: "jump", to: "end" };
    case "Home": return c.inList ? null : { kind: "jump", to: "top" };
    case "c": return { kind: "new" };
    case "g": return { kind: "prefix" };
    case "a": return c.inCard ? { kind: "approve" } : null;
    case "d": return c.inCard ? { kind: "deny" } : null;
  }
  return null;
}

export const shortcutsOpen = signal(false);

/** 列表里能 j/k 的行：工作页收件箱 / 「全部」、来源页消息、笔记树……统一认 [data-nav-row] 与 .nx-row */
export const NAV_ROW = '.nx-row,.nx-src-row-main,[data-nav-row]';
export const SEARCH_BOX = 'input[type="search"],[data-hotkey-search]';
/** 「焦点在列表里」：工作页列表、来源页列表这类容器 */
export const LIST_BOX = '.nx-list,[data-nav-list]';
/** End / Home 的目标：对话主区（work/follow.tsx 的 useFollow 挂 data-follow，并接 JUMP_EVENT） */
const FOLLOW_BOX = "[data-follow]";
/** 往对话主区发的事件名（work/follow.tsx 接；常量放这里而不是 follow.tsx：shortcuts.test.ts 在仓库根跑，引 .tsx 会找 react/jsx-dev-runtime） */
export const JUMP_EVENT = "nx-jump";

export type ShortcutHooks = {
  go: (tab: Tab) => void; goCalendar?: () => void; back: () => boolean; openNew: () => void; openSearch: () => void;
  /** Space：peek 焦点所在的那一行（没有焦点行就 undefined，由调用方退回选中的那件事） */
  peek?: (rowId: string | undefined, sidebar: boolean) => boolean | void;
  toggleGroup?: () => void;
  toggleList?: () => void;
  toggleSidePane?: () => boolean | void;
};

let bound = false;
export function bindShortcuts(h: ShortcutHooks, doc: Document = document) {
  if (bound) return;
  bound = true;
  let gAt = 0;
  doc.addEventListener("keydown", (e) => {
    if (e.defaultPrevented) return;
    const el = doc.activeElement as HTMLElement | null;
    const inField = !!el?.closest?.('input,textarea,select,[contenteditable=""],[contenteditable="true"]');
    // pickerOpen：＋ 选择器第一次打开、chunk 还在路上时也算弹层开着（lazy.tsx 那段载入框之外再兜一层）
    const overlay = !!doc.querySelector('[aria-modal="true"],dialog[open]') || shortcutsOpen.value || pickerOpen.value;
    const card = el?.closest?.(".nx-dock") as HTMLElement | null;
    const row = el?.closest?.(".nx-row,.nx-sb-matter") as HTMLElement | null;
    // 行本身是 role=button（Space 是 peek）；行里 / 别处的真按钮、链接上 Space 归它们自己
    const inButton = !!el && el !== row && !!el.closest?.('button,a[href],summary,[role="button"],[role="menuitem"]');
    const inList = !!row || !!el?.closest?.(LIST_BOX);
    const pendingG = Date.now() - gAt < 1_200;
    const a = resolveKey(e, { inField, inCard: !!card, overlay, pendingG, inButton, inList });
    if (pendingG && e.key !== "g") gAt = 0;
    if (!a) return;
    if (a.kind === "prefix") { gAt = Date.now(); return; }
    if (a.kind === "back") { if (h.back()) e.preventDefault(); return; }
    if (a.kind === "group") { if (!h.toggleGroup) return; e.preventDefault(); h.toggleGroup(); return; }
    if (a.kind === "list") { if (!h.toggleList) return; e.preventDefault(); h.toggleList(); return; }
    if (a.kind === "sidePane") { if (h.toggleSidePane?.() !== false) e.preventDefault(); return; }
    if (a.kind === "peek") {
      if (h.peek && h.peek(row?.dataset.id || undefined, !!el?.closest("[data-work-sidebar]")) !== false) e.preventDefault();
      return;
    }
    if (a.kind === "jump") {
      // 只在焦点没落在别处（body / 对话区里）时接管：焦点在面板长滚动区等地方，End / Home 归浏览器。
      // 没有看得见的对话主区（设置页、笔记页、隐藏的对话区）也放行
      if (el && el !== doc.body && !el.closest?.(FOLLOW_BOX)) return;
      const box = [...doc.querySelectorAll<HTMLElement>(FOLLOW_BOX)].find((x) => x.getClientRects().length > 0);
      if (!box) return;
      e.preventDefault();
      box.dispatchEvent(new CustomEvent(JUMP_EVENT, { detail: a.to }));
      return;
    }
    e.preventDefault();
    if (a.kind === "help") shortcutsOpen.value = true;
    else if (a.kind === "go") h.go(a.tab);
    else if (a.kind === "calendar") h.goCalendar?.();
    else if (a.kind === "new") h.openNew();
    else if (a.kind === "search") { const s = [...doc.querySelectorAll<HTMLElement>(SEARCH_BOX)].find((x) => x.offsetParent !== null || x.getClientRects().length); if (s) s.focus(); else h.openSearch(); }
    else if (a.kind === "next" || a.kind === "prev") moveRow(doc, a.kind === "next" ? 1 : -1);
    else if (a.kind === "approve" || a.kind === "deny") card?.querySelector<HTMLButtonElement>(`[data-act="${a.kind === "approve" ? "allow" : "deny"}"]:not([disabled])`)?.click();
  });
}

/** j / k：在可见的行里挪焦点（没有焦点行时从选中的那行或第一行开始） */
export function moveRow(doc: Document, dir: 1 | -1) {
  const active = doc.activeElement;
  const visible = [...doc.querySelectorAll<HTMLElement>(NAV_ROW)].filter((r) => r.getClientRects().length > 0);
  const focused = active?.closest(LIST_BOX);
  const list = (focused && visible.some((r) => focused.contains(r)) ? focused : null)
    || visible.find((r) => r.closest('.nx-work[data-list-open="true"] [data-work-sidebar]'))?.closest(LIST_BOX)
    || visible.find((r) => r.closest(".nx-rail.nx-sidebar [data-work-sidebar]"))?.closest(LIST_BOX)
    || visible[0]?.closest(LIST_BOX);
  const rows = list ? visible.filter((r) => r.closest(LIST_BOX) === list) : visible;
  if (!rows.length) return;
  const cur = rows.indexOf(active?.closest<HTMLElement>(NAV_ROW) as HTMLElement);
  const from = cur >= 0 ? cur : rows.findIndex((r) => r.getAttribute("aria-selected") === "true" || r.getAttribute("aria-current") === "true" || r.dataset.on === "true");
  const next = rows[from < 0 ? (dir > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, from + dir))]!;
  next.focus();
  next.scrollIntoView?.({ block: "nearest" });
}

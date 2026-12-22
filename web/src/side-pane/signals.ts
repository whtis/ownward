// 右侧多标签分栏的极简信号层（被 main.js 壳与 state/drawer.ts / Workspace.tsx 共用，刻意零重依赖以守住 main.js 80KB 预算）。
import { computed, signal } from "@preact/signals";

export interface SidePaneFileTab {
  id: string;
  kind: "file";
  path: string;
  output?: boolean;
  title: string;
  lineStart?: number;
  lineEnd?: number;
  /** 同一文件被再次点击新行号时递增，驱动预览区重新滚动并高亮目标行 */
  jumpSeq: number;
}

export interface SidePaneShareTab {
  id: string;
  kind: "share";
  url: string;
  previewPath: string;
  title: string;
}

export interface SidePaneWebTab {
  id: string;
  kind: "web";
  url: string;
  title: string;
  /** loopback = 一期本机回环页内 iframe；native = 二期桌面宿主原生 WebView 扩展点 */
  transport: "loopback" | "native";
}

export type SidePaneTab = SidePaneFileTab | SidePaneShareTab | SidePaneWebTab;

export interface SidePaneState {
  tabs: SidePaneTab[];
  activeId: string | null;
  open: boolean;
}

export const EMPTY_SIDE_PANE: SidePaneState = { tabs: [], activeId: null, open: false };

export const sidePaneState = signal<SidePaneState>(EMPTY_SIDE_PANE);
export const sidePaneOpen = computed(() => sidePaneState.value.open && sidePaneState.value.tabs.length > 0);
export const sidePaneCount = computed(() => sidePaneState.value.tabs.length);

let beforeOpenHook: (() => void) | null = null;

/** 由应用壳注册打开前互斥钩子（如收起「过程与改动」与「会话栏」），避免与 drawer/work 形成循环依赖。 */
export function registerSidePaneBeforeOpen(fn: (() => void) | null): void {
  beforeOpenHook = fn;
}

export function notifySidePaneOpening(): void {
  beforeOpenHook?.();
}

/** 仅收起分栏（保留已打开的标签页，供「过程与改动」/「会话栏」接管右侧位置或用户暂收） */
export function hideSidePane(): void {
  const s = sidePaneState.value;
  if (!s.open) return;
  sidePaneState.value = { ...s, open: false };
}

/** 展开已保留的标签页分栏 */
export function showSidePane(): void {
  const s = sidePaneState.value;
  if (!s.tabs.length) return;
  notifySidePaneOpening();
  sidePaneState.value = { ...s, open: true };
}

export function toggleSidePane(): boolean {
  const s = sidePaneState.value;
  if (!s.tabs.length) return false;
  if (s.open) hideSidePane();
  else showSidePane();
  return true;
}

export function closeAllSideTabs(): void {
  if (!sidePaneState.value.tabs.length && !sidePaneState.value.open) return;
  sidePaneState.value = EMPTY_SIDE_PANE;
}

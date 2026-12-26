// 全站可拖拽分栏与侧栏开合状态：统一宽窄护栏、localStorage 持久化与窄屏动态夹紧（不覆盖桌面偏好）。
import { signal } from "@preact/signals";

export type PaneId =
  | "rail"
  | "drawer"
  | "matters"
  | "sidePane"
  | "roomBoard"
  | "roles"
  | "notes"
  | "shares"
  | "files"
  | "pluginsNav"
  | "pluginInspector"
  | "sources"
  | "settingsNav"
  | "calDetail";

export interface PaneSpec {
  key: string;
  def: number;
  min: number;
  max: number;
  /** 相对父容器宽度的上限比例（例如 0.58） */
  maxRatio?: number;
  /** 必须留给相邻主工作区的最小像素宽度 */
  mainMin?: number;
  /** 拖窄越过此阈值并松手时自动折叠（仅支持手动折叠的侧栏使用） */
  snapCollapseBelow?: number;
}

export const SHELL_SLIM_W = 56;
export const SHELL_PAD_W = 6;
export const CHAT_MIN_W = 480;
export const DRAWER_FIT_W = 320;
export const MATTERS_FIT_W = 300;
export const SIDE_PANE_FIT_W = 340;
export const PLUGIN_INSP_FIT_W = 340;

const PREFIX = "ownward-v4-pane-";
const spec = (k: string, def: number, min: number, max: number, maxRatio?: number, mainMin?: number, snapCollapseBelow?: number): PaneSpec => ({
  key: PREFIX + k, def, min, max, maxRatio, mainMin, snapCollapseBelow,
});

export const PANE_SPECS: Record<PaneId, PaneSpec> = {
  rail: spec("rail-w", 248, 216, 420, undefined, CHAT_MIN_W, 148),
  drawer: spec("drawer-w", 420, 320, 760, 0.58, CHAT_MIN_W),
  matters: spec("matters-w", 300, 240, 460, 0.45, CHAT_MIN_W),
  sidePane: spec("side-pane-w", 480, 340, 880, 0.58, CHAT_MIN_W),
  roomBoard: spec("room-board-w", 360, 300, 640, 0.5, 420),
  roles: spec("roles-w", 284, 220, 460, 0.45, 420),
  notes: spec("notes-w", 280, 220, 460, 0.45, 420, 148),
  shares: spec("shares-w", 308, 240, 480, 0.45, 420, 148),
  files: spec("files-w", 308, 240, 480, 0.45, 420, 148),
  pluginsNav: spec("plugins-nav-w", 220, 180, 340, 0.36, CHAT_MIN_W, 116),
  pluginInspector: spec("plugin-insp-w", 420, 320, 680, 0.55, CHAT_MIN_W),
  sources: spec("sources-w", 300, 220, 460, 0.45, 380),
  settingsNav: spec("settings-nav-w", 220, 180, 340, 0.36, 440),
  calDetail: spec("cal-detail-w", 340, 280, 520, 0.45, 520),
};

const RAIL_COLLAPSED_KEY = PREFIX + "rail-collapsed";
const PLUGINS_NAV_COLLAPSED_KEY = PREFIX + "plugins-nav-collapsed";
const LIBRARY_NAV_COLLAPSED_KEY = PREFIX + "library-nav-collapsed";

export function paneBounds(id: PaneId, containerWidth?: number, overlay = false): { min: number; max: number } {
  const s = PANE_SPECS[id];
  let max = s.max;
  if (containerWidth && Number.isFinite(containerWidth) && containerWidth > 0) {
    if (overlay) {
      max = Math.min(max, Math.floor(containerWidth * 0.85));
    } else {
      if (s.maxRatio) max = Math.min(max, Math.floor(containerWidth * s.maxRatio));
      if (s.mainMin) max = Math.min(max, Math.floor(containerWidth - s.mainMin));
    }
  }
  max = Math.max(s.min, max);
  return { min: s.min, max };
}

export function clampPaneWidth(id: PaneId, raw: number, containerWidth?: number, overlay = false): number {
  const { min, max } = paneBounds(id, containerWidth, overlay);
  if (!Number.isFinite(raw)) return Math.max(min, Math.min(max, PANE_SPECS[id].def));
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function readNum(id: PaneId): number {
  try {
    const raw = localStorage.getItem(PANE_SPECS[id].key);
    if (!raw) return PANE_SPECS[id].def;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? clampPaneWidth(id, n) : PANE_SPECS[id].def;
  } catch {
    return PANE_SPECS[id].def;
  }
}

function writeRaw(key: string, val: string) {
  try { localStorage.setItem(key, val); } catch { /* 隐私模式 / 存储不可用 */ }
}

function readBool(key: string): boolean {
  try { return localStorage.getItem(key) === "true"; } catch { return false; }
}

function readAllWidths(): Record<PaneId, number> {
  const out = {} as Record<PaneId, number>;
  for (const id of Object.keys(PANE_SPECS) as PaneId[]) out[id] = readNum(id);
  return out;
}

export const paneWidths = signal<Record<PaneId, number>>(readAllWidths());
export const railCollapsed = signal<boolean>(readBool(RAIL_COLLAPSED_KEY));
export const pluginsNavCollapsed = signal<boolean>(readBool(PLUGINS_NAV_COLLAPSED_KEY));
export const libraryNavCollapsed = signal<boolean>(readBool(LIBRARY_NAV_COLLAPSED_KEY));

export function paneWidth(id: PaneId): number {
  return paneWidths.value[id];
}

export function effectivePaneWidth(id: PaneId, containerWidth?: number, overlay = false): number {
  return clampPaneWidth(id, paneWidths.value[id], containerWidth, overlay);
}

export function setPaneWidth(id: PaneId, raw: number): number {
  const next = clampPaneWidth(id, raw);
  if (paneWidths.value[id] !== next) {
    paneWidths.value = { ...paneWidths.value, [id]: next };
  }
  writeRaw(PANE_SPECS[id].key, String(next));
  return next;
}

export function resetPaneWidth(id: PaneId): number {
  return setPaneWidth(id, PANE_SPECS[id].def);
}

export function setRailCollapsed(collapsed: boolean) {
  if (railCollapsed.value !== collapsed) railCollapsed.value = collapsed;
  writeRaw(RAIL_COLLAPSED_KEY, String(collapsed));
}

export function toggleRailCollapsed() {
  setRailCollapsed(!railCollapsed.value);
}

export function setPluginsNavCollapsed(collapsed: boolean) {
  if (pluginsNavCollapsed.value !== collapsed) pluginsNavCollapsed.value = collapsed;
  writeRaw(PLUGINS_NAV_COLLAPSED_KEY, String(collapsed));
}

export function togglePluginsNavCollapsed() {
  setPluginsNavCollapsed(!pluginsNavCollapsed.value);
}

export function setLibraryNavCollapsed(collapsed: boolean) {
  libraryNavCollapsed.value = collapsed;
  writeRaw(LIBRARY_NAV_COLLAPSED_KEY, String(collapsed));
}

export function syncPanePreferences() {
  paneWidths.value = readAllWidths();
  railCollapsed.value = readBool(RAIL_COLLAPSED_KEY);
  pluginsNavCollapsed.value = readBool(PLUGINS_NAV_COLLAPSED_KEY);
  libraryNavCollapsed.value = readBool(LIBRARY_NAV_COLLAPSED_KEY);
}

/** 桌面外壳左侧实际占用的像素宽（含 .nx-shell 右边距 6px），用于实时判定右侧面板停靠还是浮层 */
export function shellRailFootprint(wideTab: boolean, phone: boolean): number {
  if (phone) return 0;
  if (wideTab && !railCollapsed.value) return paneWidths.value.rail + SHELL_PAD_W;
  return SHELL_SLIM_W + SHELL_PAD_W;
}

/** 可用舞台宽度减掉右侧栏底限宽度后，主工作区是否仍满足 ≥ mainMin（默认 480px） */
export function fitsRightColumn(availableWidth: number, fitMin: number, mainMin = CHAT_MIN_W): boolean {
  return availableWidth - fitMin >= mainMin;
}

// 可拖拽分栏与侧栏开合状态单测：护栏夹紧、窄屏不覆盖桌面偏好、停靠/浮层空间判定与持久化。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CHAT_MIN_W,
  DRAWER_FIT_W,
  MATTERS_FIT_W,
  PANE_SPECS,
  PLUGIN_INSP_FIT_W,
  clampPaneWidth,
  effectivePaneWidth,
  fitsRightColumn,
  libraryNavCollapsed,
  paneBounds,
  paneWidth,
  pluginsNavCollapsed,
  railCollapsed,
  resetPaneWidth,
  setLibraryNavCollapsed,
  setPaneWidth,
  setPluginsNavCollapsed,
  setRailCollapsed,
  shellRailFootprint,
  syncPanePreferences,
  togglePluginsNavCollapsed,
  toggleRailCollapsed,
} from "./panes.ts";

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  return storage;
}

const origStorage = (globalThis as { localStorage?: unknown }).localStorage;

beforeEach(() => {
  installMemoryStorage();
  syncPanePreferences();
});

afterEach(() => {
  if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
  else (globalThis as { localStorage?: unknown }).localStorage = origStorage;
});

describe("panes state & guardrails", () => {
  test("all panes start at defaults and persist independently", () => {
    expect(paneWidth("rail")).toBe(248);
    expect(paneWidth("drawer")).toBe(420);
    expect(paneWidth("matters")).toBe(300);
    expect(paneWidth("pluginsNav")).toBe(220);
    expect(paneWidth("pluginInspector")).toBe(420);

    setPaneWidth("rail", 320);
    setPaneWidth("drawer", 560);
    setPaneWidth("matters", 280);
    expect(localStorage.getItem(PANE_SPECS.rail.key)).toBe("320");
    expect(localStorage.getItem(PANE_SPECS.drawer.key)).toBe("560");
    expect(localStorage.getItem(PANE_SPECS.matters.key)).toBe("280");

    // 模拟刷新后从 localStorage 恢复
    resetPaneWidth("matters");
    localStorage.setItem(PANE_SPECS.matters.key, "340");
    syncPanePreferences();
    expect(paneWidth("rail")).toBe(320);
    expect(paneWidth("drawer")).toBe(560);
    expect(paneWidth("matters")).toBe(340);
  });

  test("narrow viewport clamps rendered width without overwriting saved desktop preference", () => {
    setPaneWidth("drawer", 620);
    expect(paneWidth("drawer")).toBe(620);

    // 1100px 视口下扣除 254px 宽轨剩余 846px 舞台：主区至少留 480px，渲染上限 366px
    expect(effectivePaneWidth("drawer", 846, false)).toBe(366);
    // 桌面已保存偏好仍保持 620px，窗口恢复宽屏后自动还原
    expect(paneWidth("drawer")).toBe(620);
    expect(effectivePaneWidth("drawer", 1186, false)).toBe(620);
  });

  test("docked mode enforces mainMin while overlay mode allows up to 85% stage width", () => {
    // 840px 窗口剩余 586px 舞台：停靠模式被 mainMin=480 夹到 min=320；浮层模式可拖到 498px
    expect(paneBounds("drawer", 586, false)).toEqual({ min: 320, max: 320 });
    expect(paneBounds("drawer", 586, true)).toEqual({ min: 320, max: 498 });
    expect(clampPaneWidth("drawer", 460, 586, true)).toBe(460);
  });

  test("shellRailFootprint and fitsRightColumn react to live rail width and manual collapse", () => {
    expect(shellRailFootprint(true, false)).toBe(254);
    expect(shellRailFootprint(false, false)).toBe(62);
    expect(shellRailFootprint(true, true)).toBe(0);

    // 1024px 下 248px 宽栏：舞台 770px，两个右侧面板均降级浮层
    const stage1024Wide = 1024 - shellRailFootprint(true, false);
    expect(fitsRightColumn(stage1024Wide, MATTERS_FIT_W, CHAT_MIN_W)).toBe(false);
    expect(fitsRightColumn(stage1024Wide, DRAWER_FIT_W, CHAT_MIN_W)).toBe(false);

    // 手动折叠左栏为 56px 窄轨：舞台释放到 962px，右侧面板自动升级为停靠列
    toggleRailCollapsed();
    expect(railCollapsed.value).toBe(true);
    expect(shellRailFootprint(true, false)).toBe(62);
    const stage1024Slim = 1024 - shellRailFootprint(true, false);
    expect(fitsRightColumn(stage1024Slim, MATTERS_FIT_W, CHAT_MIN_W)).toBe(true);
    expect(fitsRightColumn(stage1024Slim, DRAWER_FIT_W, CHAT_MIN_W)).toBe(true);

    // 展开并拖宽左栏到 360px：1280px 窗口舞台剩余 914px，仍满足停靠
    setRailCollapsed(false);
    setPaneWidth("rail", 360);
    expect(shellRailFootprint(true, false)).toBe(366);
    expect(fitsRightColumn(1280 - shellRailFootprint(true, false), DRAWER_FIT_W, CHAT_MIN_W)).toBe(true);
  });

  test("资料库开合独立于全局导航和插件目录，恢复时保留各页签的列表宽度", () => {
    expect(libraryNavCollapsed.value).toBe(false);
    setPaneWidth("notes", 260);
    setPaneWidth("shares", 362);
    setPaneWidth("files", 320);
    setLibraryNavCollapsed(true);
    libraryNavCollapsed.value = false;
    syncPanePreferences();
    expect(libraryNavCollapsed.value).toBe(true);
    expect(railCollapsed.value).toBe(false);
    expect(pluginsNavCollapsed.value).toBe(false);
    setLibraryNavCollapsed(false);
    setPluginsNavCollapsed(true);
    syncPanePreferences();
    expect(libraryNavCollapsed.value).toBe(false);
    expect(paneWidth("notes")).toBe(260);
    expect(paneWidth("shares")).toBe(362);
    expect(paneWidth("files")).toBe(320);
  });

  test("plugins nav collapse persists and frees stage space for docked inspector", () => {
    expect(pluginsNavCollapsed.value).toBe(false);
    // 1024px - 62px 窄轨 - 220px 目录 = 742px < 340 + 480
    expect(fitsRightColumn(1024 - 62 - 220, PLUGIN_INSP_FIT_W, CHAT_MIN_W)).toBe(false);
    togglePluginsNavCollapsed();
    expect(pluginsNavCollapsed.value).toBe(true);
    // 收起目录后 1024px - 62px = 962px >= 340 + 480，插件检查器自动停靠
    expect(fitsRightColumn(1024 - 62, PLUGIN_INSP_FIT_W, CHAT_MIN_W)).toBe(true);
    setPluginsNavCollapsed(false);
    expect(pluginsNavCollapsed.value).toBe(false);
  });
});

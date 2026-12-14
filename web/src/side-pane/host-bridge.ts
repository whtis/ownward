// 二期开源扩展点：桌面原生侧边浏览器宿主桥接契约（按需随 SidePane chunk 懒加载，不占首屏）。
// 一期默认无原生宿主（getSideBrowserHost() 返回 null）；任何桌面壳（macOS WKWebView / Electron WebContentsView /
// Tauri WebviewWindow 等）只要遵循 docs/side-browser-protocol.md 实现 window.__ownwardDesktop.capabilities.sideBrowser = true
// 或调用 registerSideBrowserHost() 注入适配器，即可无缝接管外部网页（如 Google / GitHub / 飞书）右侧分栏标签。
import { desktopBridge, hasNativeSideBrowser, setNativeSideBrowserOverride } from "../desktop-bridge.ts";

export const SIDE_BROWSER_PROTOCOL_VERSION = 1;
export const SIDE_BROWSER_STATE_EVENT = "ownward-side-browser-state";

export interface SideBrowserRect {
  x: number;
  y: number;
  width: number;
  height: number;
  dpr: number;
}

export interface SideBrowserTabState {
  tabId: string;
  url?: string;
  title?: string;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  error?: string | null;
}

export interface SideBrowserHostAdapter {
  readonly protocolVersion: number;
  mount(tabId: string, url: string, rect: SideBrowserRect): void;
  navigate(tabId: string, url: string): void;
  resize(tabId: string, rect: SideBrowserRect): void;
  setVisible(tabId: string, visible: boolean): void;
  goBack(tabId: string): void;
  goForward(tabId: string): void;
  reload(tabId: string): void;
  unmount(tabId: string): void;
  openExternal?(url: string): void;
  subscribe(listener: (state: SideBrowserTabState) => void): () => void;
}

let customAdapter: SideBrowserHostAdapter | null = null;

/** 供第三方桌面包装壳或单测显式注册原生侧边浏览器适配器。传 null 注销。 */
export function registerSideBrowserHost(adapter: SideBrowserHostAdapter | null): void {
  customAdapter = adapter;
  setNativeSideBrowserOverride(adapter !== null);
}

function createDesktopBridgeAdapter(): SideBrowserHostAdapter | null {
  const b = desktopBridge();
  if (!b || !hasNativeSideBrowser() || !b.post) return null;
  const post = b.post.bind(b);
  const version = b.capabilities?.sideBrowserProtocolVersion ?? SIDE_BROWSER_PROTOCOL_VERSION;
  return {
    protocolVersion: version,
    mount(tabId, url, rect) { post("sideBrowser.mount", { tabId, url, rect, protocolVersion: version }); },
    navigate(tabId, url) { post("sideBrowser.navigate", { tabId, url }); },
    resize(tabId, rect) { post("sideBrowser.resize", { tabId, rect }); },
    setVisible(tabId, visible) { post("sideBrowser.setVisible", { tabId, visible }); },
    goBack(tabId) { post("sideBrowser.goBack", { tabId }); },
    goForward(tabId) { post("sideBrowser.goForward", { tabId }); },
    reload(tabId) { post("sideBrowser.reload", { tabId }); },
    unmount(tabId) { post("sideBrowser.unmount", { tabId }); },
    openExternal(url) { post("sideBrowser.openExternal", { url }); },
    subscribe(listener) {
      if (typeof window === "undefined") return () => {};
      const onEvent = (ev: Event) => {
        const detail = (ev as CustomEvent<SideBrowserTabState>).detail;
        if (detail && typeof detail.tabId === "string") listener(detail);
      };
      window.addEventListener(SIDE_BROWSER_STATE_EVENT, onEvent);
      return () => window.removeEventListener(SIDE_BROWSER_STATE_EVENT, onEvent);
    },
  };
}

/** 返回当前生效的原生侧边浏览器适配器；纯 Web 或未实现二期原生壳时返回 null。 */
export function getSideBrowserHost(): SideBrowserHostAdapter | null {
  if (customAdapter) return customAdapter;
  return createDesktopBridgeAdapter();
}

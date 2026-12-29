// 桌面壳桥接（window.__ownwardDesktop：macOS / Windows）与本机/远程会话判定。
// 保持极简体积：同时被 main.js 与按需懒加载 chunk 引用。

export type DesktopBridgeAction =
  | "getState"
  | "checkUpdate"
  | "downloadUpdate"
  | "installUpdate"
  | "restartAndInstall"
  | "dismissUpdate"
  | "setPreferences"
  | "openConnectionSettings"
  | "switchToLocal"
  | "switchToProfile"
  | "setLocalNotifications"
  | "authExpired"
  | "sideBrowser.mount"
  | "sideBrowser.navigate"
  | "sideBrowser.resize"
  | "sideBrowser.setVisible"
  | "sideBrowser.goBack"
  | "sideBrowser.goForward"
  | "sideBrowser.reload"
  | "sideBrowser.unmount"
  | "sideBrowser.openExternal";

/** 二期扩展点（开源贡献预留）：桌面端壳可声明支持的可选原生能力，前端按能力协商自动启用，不假设特定宿主。 */
export interface DesktopBridgeCapabilities {
  /** 是否实现了独立沙箱原生侧边浏览器（如 macOS WKWebView / Electron WebContentsView，协议见 docs/side-browser-protocol.md） */
  sideBrowser?: boolean;
  /** 侧边浏览器协议版本（当前约定为 1） */
  sideBrowserProtocolVersion?: number;
}

export interface DesktopServerProfile {
  id: string;
  name?: string;
  displayLabel: string;
  url: string;
  hostDisplay?: string;
  lastConnectedAt?: number;
  hasToken?: boolean;
  active?: boolean;
}

export interface DesktopBridgeGlobal {
  isDesktop?: boolean;
  platform?: "macos" | "windows";
  mode?: "local" | "remote";
  isRemote?: boolean;
  serverOrigin?: string;
  serverLabel?: string;
  activeProfileId?: string;
  canConnectRemote?: boolean;
  profiles?: DesktopServerProfile[];
  clientId?: string;
  localNotificationsEnabled?: boolean;
  version?: string;
  build?: number;
  capabilities?: DesktopBridgeCapabilities;
  post?: (action: DesktopBridgeAction | string, payload?: Record<string, unknown>) => void;
}

export function desktopBridge(): DesktopBridgeGlobal | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __ownwardDesktop?: DesktopBridgeGlobal };
  return w.__ownwardDesktop?.isDesktop ? w.__ownwardDesktop : null;
}

const isLo = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";

/** 当前是否运行在「连接远程 Ownward 主机」的桌面远程客户端中 */
export function isRemoteDesktopClient(): boolean {
  const b = desktopBridge();
  return !!b && (b.isRemote === true || b.mode === "remote");
}

/** 桌面壳和本机浏览器共用侧栏底部。外部浏览器仍单列连接状态。 */
export function usesIntegratedFooter(): boolean {
  return !!desktopBridge() || (typeof location !== "undefined" && isLo(location.hostname));
}

/** 当前客户端键盘修饰键是否使用 Ctrl（Windows / Linux），否则使用 macOS ⌘ */
export function isCtrlClient(): boolean {
  const p = desktopBridge()?.platform;
  if (p) return p === "windows";
  const u = typeof navigator < "u" ? navigator.userAgent : "";
  return /\bWindows\b/i.test(u) || (/\bLinux\b/i.test(u) && !/Android|HappyDOM/i.test(u));
}

export const modKey = (k: string | number, shift?: boolean): string =>
  (isCtrlClient() ? (shift ? "Ctrl+Shift+" : "Ctrl+") : (shift ? "⌘⇧" : "⌘")) + k;

/** 当前是否不在宿主机本机（远程桌面端，或非回环地址的远程浏览器访问），用于隐藏仅在宿主机本地生效的 GUI 动作 */
export function isRemoteSession(): boolean {
  if (isRemoteDesktopClient()) return true;
  const h = typeof location < "u" ? (location.hostname || "").toLowerCase() : "";
  return !!h && !isLo(h);
}

export function isLoopbackUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try { return isLo(new URL(raw, "http://ownward.invalid").hostname.toLowerCase()); } catch { return false; }
}

export function openDesktopConnectionSettings(): void {
  desktopBridge()?.post?.("openConnectionSettings");
}

let nativeSideBrowserOverride = false;

/** 供自定义桌面壳或单测在注册适配器时同步开启原生侧边浏览器能力标记。 */
export function setNativeSideBrowserOverride(enabled: boolean): void {
  nativeSideBrowserOverride = enabled;
}

/** 宿主是否声明了原生侧边浏览器能力（二期开源扩展点；纯 Web 与当前 macOS 壳默认返回 false）。 */
export function hasNativeSideBrowser(): boolean {
  if (nativeSideBrowserOverride) return true;
  const b = desktopBridge();
  return b?.capabilities?.sideBrowser === true && typeof b.post === "function";
}

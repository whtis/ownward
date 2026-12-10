// macOS 桌面壳桥接（window.__ownwardDesktop）与本机/远程会话判定。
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
  | "setLocalNotifications"
  | "authExpired";

export interface DesktopBridgeGlobal {
  isDesktop?: boolean;
  mode?: "local" | "remote";
  isRemote?: boolean;
  serverOrigin?: string;
  serverLabel?: string;
  clientId?: string;
  localNotificationsEnabled?: boolean;
  version?: string;
  build?: number;
  post?: (action: DesktopBridgeAction | string, payload?: Record<string, unknown>) => void;
}

export function desktopBridge(): DesktopBridgeGlobal | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __ownwardDesktop?: DesktopBridgeGlobal };
  return w.__ownwardDesktop?.isDesktop ? w.__ownwardDesktop : null;
}

/** 当前是否运行在「连接远程 Ownward 主机」的 macOS 桌面远程客户端中 */
export function isRemoteDesktopClient(): boolean {
  const b = desktopBridge();
  return !!b && (b.isRemote === true || b.mode === "remote");
}

/** 当前是否不在宿主机本机（远程桌面端，或非回环地址的远程浏览器访问），用于隐藏仅在宿主机本地生效的 GUI 动作 */
export function isRemoteSession(): boolean {
  if (isRemoteDesktopClient()) return true;
  if (typeof location === "undefined") return false;
  const h = (location.hostname || "").toLowerCase();
  if (!h) return false;
  return h !== "127.0.0.1" && h !== "localhost" && h !== "::1" && h !== "[::1]";
}

export function isLoopbackUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const u = new URL(raw, "http://ownward.invalid");
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

export function openDesktopConnectionSettings(): void {
  desktopBridge()?.post?.("openConnectionSettings");
}

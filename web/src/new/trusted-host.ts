// 主机共享只读/对比页来源守卫（独立于 main.js，仅由按需加载的引擎/额度弹层与子页容器引用）。
import { desktopBridge, isLoopbackUrl, isRemoteDesktopClient } from "../desktop-bridge.ts";

export function trustedHostOrigin(): boolean {
  if (typeof location === "undefined") return false;
  if (location.protocol !== "https:" && !(location.protocol === "http:" && isLoopbackUrl(location.href))) return false;
  if (!isRemoteDesktopClient()) return true;
  const remote = desktopBridge()?.serverOrigin;
  try { return !!remote && new URL(remote).origin === location.origin; } catch { return false; }
}

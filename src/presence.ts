// 工作台在不在前台：浏览器/桌面客户端聚焦时每 30s 上报一次（失焦就不报），
// notify 据此判断「人是不是正盯着 feed」——是的话就不用再推横幅和飞书了。
// 进程内存态即可：daemon 重启后第一次上报（≤30s）就恢复，没必要落盘。
import { cfg } from "./util.ts";

let lastActiveAt = 0;
let lastClient = "";
let lastClientId = "";

interface ClientPresenceRecord {
  client: string;
  lastActiveAt: number;
}
interface DesktopNotifierRecord {
  clientId: string;
  isLocal: boolean;
  label: string;
  connectedAt: number;
}
export interface DesktopNotifierInfo {
  clientId?: string;
  isLocal?: boolean;
  label?: string;
}

const clientPresence = new Map<string, ClientPresenceRecord>();
const desktopNotifiers = new Map<symbol, DesktopNotifierRecord>();

/** 多台 Mac 在线且无窗口聚焦时，优先定向投递给最近活跃过的 Mac 的回看窗口。 */
export const DEFAULT_RECENT_CLIENT_WINDOW_MS = 15 * 60_000;

function sanitizeId(raw: unknown, maxLen = 80): string {
  return typeof raw === "string" ? raw.trim().slice(0, maxLen) : "";
}

/** 登记一个在线且已获得系统通知权限的 macOS Ownward.app SSE 客户端；返回取消登记句柄（断连自动清理）。 */
export function registerDesktopNotifier(info: DesktopNotifierInfo = {}): () => void {
  const tok = Symbol("macos-desktop-notifier");
  desktopNotifiers.set(tok, {
    clientId: sanitizeId(info.clientId),
    isLocal: info.isLocal !== false,
    label: sanitizeId(info.label),
    connectedAt: Date.now(),
  });
  return () => { desktopNotifiers.delete(tok); };
}

/** 当前是否有任意在线的 Ownward.app 桌面端承接原生 UNUserNotificationCenter 通知 */
export function hasDesktopNotifier(): boolean {
  return desktopNotifiers.size > 0;
}

/** 当前是否有运行在宿主机本机的 Ownward.app 在线（仅本机桌面端可替代宿主机 osascript 兜底） */
export function hasLocalDesktopNotifier(): boolean {
  for (const n of desktopNotifiers.values()) {
    if (n.isLocal) return true;
  }
  return false;
}

/** 当前是否有远端 Mac 客户端在线 */
export function hasRemoteDesktopNotifier(): boolean {
  for (const n of desktopNotifiers.values()) {
    if (!n.isLocal) return true;
  }
  return false;
}

export interface DesktopNotifyRouting {
  desktopNotify: boolean;
  localFallbackOsascript: boolean;
  /** 省略表示广播给全部在线桌面端；非空数组表示定向投递给指定 clientId */
  targetClientIds?: string[];
}

/**
 * 计算本次 macOS 原生通知的路由：
 * - 无桌面端在线：宿主机走 osascript 兜底。
 * - 有桌面端在线：走 SSE `desktopNotify: true`；宿主机仅在「无本机桌面端在线」时保留 osascript 兜底（远端 Mac 连接绝不压制宿主机兜底）。
 * - 多台具名 Mac 同时在线且非强制自测：若其中某台在最近 recentWindowMs（默认 15min）内有过在场上报，则定向只推最活跃那台；若全部闲置则广播。
 */
export function resolveDesktopNotifyTargets(
  now = Date.now(),
  opts: { force?: boolean; recentWindowMs?: number } = {},
): DesktopNotifyRouting {
  if (desktopNotifiers.size === 0) {
    return { desktopNotify: false, localFallbackOsascript: true };
  }
  const localFallbackOsascript = !hasLocalDesktopNotifier();
  if (opts.force) {
    return { desktopNotify: true, localFallbackOsascript };
  }
  const distinctIds = new Set<string>();
  let hasAnonymous = false;
  for (const n of desktopNotifiers.values()) {
    if (n.clientId) distinctIds.add(n.clientId);
    else hasAnonymous = true;
  }
  // 只有单台桌面端或存在未升级的匿名客户端时直接广播，避免误过滤
  if (hasAnonymous || distinctIds.size <= 1) {
    return { desktopNotify: true, localFallbackOsascript };
  }
  const recentWindowMs = opts.recentWindowMs ?? DEFAULT_RECENT_CLIENT_WINDOW_MS;
  let bestId = "";
  let bestAt = 0;
  for (const id of distinctIds) {
    const rec = clientPresence.get(id);
    if (!rec) continue;
    if (now - rec.lastActiveAt <= recentWindowMs && rec.lastActiveAt > bestAt) {
      bestAt = rec.lastActiveAt;
      bestId = id;
    }
  }
  if (bestId) {
    return { desktopNotify: true, localFallbackOsascript, targetClientIds: [bestId] };
  }
  return { desktopNotify: true, localFallbackOsascript };
}

/** 没有上报的这段时间之后就算「人已离开」。比上报间隔（30s）留足余量，防抖动。 */
export const DEFAULT_ACTIVE_WINDOW_MS = 90_000;

function windowMs(): number {
  const sec = Number(cfg.notify?.activeWindowSec);
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : DEFAULT_ACTIVE_WINDOW_MS;
}

export function markPresence(client = "web", now = Date.now(), clientId?: string): void {
  lastActiveAt = now;
  lastClient = client;
  const cid = sanitizeId(clientId);
  if (cid) {
    lastClientId = cid;
    clientPresence.set(cid, { client, lastActiveAt: now });
    if (clientPresence.size > 200) {
      const cutoff = now - 24 * 60 * 60_000;
      for (const [k, v] of clientPresence) {
        if (v.lastActiveAt < cutoff) clientPresence.delete(k);
      }
      if (clientPresence.size > 200) {
        const oldest = clientPresence.keys().next().value;
        if (oldest !== undefined) clientPresence.delete(oldest);
      }
    }
  }
}

/** 工作台窗口是否处于聚焦状态。suppressWhenActive=false 时恒为 false（等于关掉这条规则）。 */
export function isWorkbenchActive(now = Date.now()): boolean {
  if (cfg.notify?.suppressWhenActive === false) return false;
  return lastActiveAt > 0 && now - lastActiveAt < windowMs();
}

export function presenceState(now = Date.now()) {
  return {
    active: isWorkbenchActive(now),
    client: lastClient,
    lastActiveAt,
    windowMs: windowMs(),
    ...(lastClientId ? { clientId: lastClientId } : {}),
  };
}

/** 仅供测试：清掉进程内的聚焦记录与桌面通知端登记。 */
export function resetPresence(): void {
  lastActiveAt = 0;
  lastClient = "";
  lastClientId = "";
  clientPresence.clear();
  desktopNotifiers.clear();
}

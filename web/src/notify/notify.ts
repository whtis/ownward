// 通知：SSE feed 里 kind=notify 的在页内弹一张卡（站内目标 SPA 直达会话/事卡，外链新开）；
// 普通浏览器在页面不可见或失焦且已授权时发原生 Notification（点击聚焦并直达目标）；macOS 桌面壳由原生 UNUserNotificationCenter 承接，避免双弹。
// 在场上报 /api/presence 每 30s 一次（只在真有人在操作时报，见 model.ts isPresent）。随主包加载——它很小，而且首屏就要在。
import { signal } from "@preact/signals";
import { postJSON } from "../api.ts";
import { desktopBridge } from "../desktop-bridge.ts";
import { navigateToPath } from "../router.ts";
import { onFeedEntry } from "../state.ts";
import { isPresent, titleWith, toastOf, type FeedEntry, type FeedTarget, type NotifyToast } from "./model.ts";

export const notifyToasts = signal<NotifyToast[]>([]);
const SHOW_MS = 8_000, MAX = 3;
let seq = 0, unread = 0, baseTitle = "", started = false, lastInteractionAt = Date.now();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function openFeedTarget(target: FeedTarget | null | undefined): boolean {
  if (!target) return false;
  if (target.kind === "internal") return navigateToPath(target.href);
  if (typeof window !== "undefined") window.open(target.href, "_blank", "noopener");
  return true;
}

export function dismissNotify(key: string) {
  clearTimeout(timers.get(key)); timers.delete(key);
  notifyToasts.value = notifyToasts.value.filter((x) => x.key !== key);
}

function isDesktopShell(): boolean {
  return !!desktopBridge();
}

/** 普通浏览器（非桌面壳）下由用户显式动作触发一次原生通知权限申请 */
export function maybeRequestBrowserNotifyPermission(): void {
  if (isDesktopShell() || typeof Notification === "undefined") return;
  if (Notification.permission === "default" && typeof Notification.requestPermission === "function") {
    try { void Notification.requestPermission(); } catch { /* 浏览器拦截或旧实现 */ }
  }
}

function showBrowserNotification(n: NotifyToast): void {
  if (isDesktopShell() || typeof Notification === "undefined" || Notification.permission !== "granted") return;
  if (typeof document !== "undefined" && !document.hidden && document.hasFocus()) return;
  const lines = n.text.split("\n").map((s) => s.trim()).filter(Boolean);
  const title = lines[0] || "Ownward";
  const body = lines.slice(1).join(" · ") || n.source;
  try {
    const bn = new Notification(title, { body, tag: n.key });
    bn.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      bn.close();
      dismissNotify(n.key);
      openFeedTarget(n.target);
    };
  } catch { /* 环境限制（如部分隐私浏览器） */ }
}

export function pushNotify(e: FeedEntry) {
  const n = toastOf(e, ++seq);
  if (!n) return;
  notifyToasts.value = [n, ...notifyToasts.value.filter((x) => x.key !== n.key)].slice(0, MAX);
  timers.set(n.key, setTimeout(() => dismissNotify(n.key), SHOW_MS));
  if (document.hidden) { unread++; document.title = titleWith(baseTitle, unread); }
  showBrowserNotification(n);
}

function presencePayload(): { client: string; clientId?: string } {
  const b = desktopBridge();
  if (b) {
    const client = (b.isRemote || b.mode === "remote") ? "macos-desktop-remote" : "macos-desktop";
    return b.clientId ? { client, clientId: b.clientId } : { client };
  }
  return { client: "web" };
}

function pingPresence() {
  if (isPresent({ focused: document.hasFocus(), hidden: document.hidden, lastInteractionAt, now: Date.now() })) {
    postJSON("/api/presence", presencePayload()).catch(() => { /* 连不上就算了：到点自然过期，daemon 当人不在 */ });
  }
}

export function startNotify() {
  if (started) return;
  started = true;
  baseTitle = document.title.replace(/^\(\d+\+?\) /, "");
  onFeedEntry(pushNotify);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { unread = 0; document.title = titleWith(baseTitle, 0); } pingPresence(); });
  for (const ev of ["pointerdown", "keydown", "wheel", "pointermove"]) addEventListener(ev, () => { lastInteractionAt = Date.now(); }, { passive: true });
  addEventListener("focus", pingPresence);
  setInterval(pingPresence, 30_000);
  pingPresence();
}

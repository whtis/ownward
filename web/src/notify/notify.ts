// 通知：SSE feed 里 kind=notify 的在页内弹一张卡（点了按 link 跳转），窗口不在前台时 document.title 带未读数、回前台清零；
// 在场上报 /api/presence 每 30s 一次（只在真有人在操作时报，见 model.ts isPresent）。随主包加载——它很小，而且首屏就要在。
import { signal } from "@preact/signals";
import { postJSON } from "../api.ts";
import { onFeedEntry } from "../state.ts";
import { isPresent, titleWith, toastOf, type FeedEntry, type NotifyToast } from "./model.ts";

export const notifyToasts = signal<NotifyToast[]>([]);
const SHOW_MS = 8_000, MAX = 3;
let seq = 0, unread = 0, baseTitle = "", started = false, lastInteractionAt = Date.now();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function dismissNotify(key: string) {
  clearTimeout(timers.get(key)); timers.delete(key);
  notifyToasts.value = notifyToasts.value.filter((x) => x.key !== key);
}

export function pushNotify(e: FeedEntry) {
  const n = toastOf(e, ++seq);
  if (!n) return;
  notifyToasts.value = [n, ...notifyToasts.value.filter((x) => x.key !== n.key)].slice(0, MAX);
  timers.set(n.key, setTimeout(() => dismissNotify(n.key), SHOW_MS));
  if (document.hidden) { unread++; document.title = titleWith(baseTitle, unread); }
}

function pingPresence() {
  if (isPresent({ focused: document.hasFocus(), hidden: document.hidden, lastInteractionAt, now: Date.now() })) {
    postJSON("/api/presence", { client: "web" }).catch(() => { /* 连不上就算了：到点自然过期，daemon 当人不在 */ });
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

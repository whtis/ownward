// 通知与在场的纯逻辑（notify/model.test.ts 直接测）。
import { safeUrl } from "../conversation/md.ts";

/** 人正盯着工作台时，横幅和飞书都是重复打扰：daemon 据此把通知降级成只进 feed（src/presence.ts）。
 *  只看 focus 不够——窗口开着没人管（锁屏、去开会）不算在场，否则「人不在电脑前」的飞书兜底就失效了（同旧 app.js pingPresence）。 */
export const PRESENCE_IDLE_MS = 10 * 60 * 1000;
export function isPresent(p: { focused: boolean; hidden: boolean; lastInteractionAt: number; now: number }): boolean {
  return p.focused && !p.hidden && p.now - p.lastInteractionAt < PRESENCE_IDLE_MS;
}

export type FeedEntry = { id?: string; ts?: string; kind?: string; source?: string; text?: string; detail?: string; link?: string; channels?: string[] };
export type NotifyToast = { key: string; text: string; source: string; url: string; ts: string };

/** SSE feed 帧里只有 kind=notify 的才弹（record 只是记账）；链接只放行 http(s)（safeUrl 同旧 web：javascript:/data: 一点就在本页源里执行） */
export function toastOf(e: FeedEntry, seq: number): NotifyToast | null {
  if (!e || e.kind !== "notify" || !String(e.text || "").trim()) return null;
  return { key: e.id || `${e.ts || ""}#${seq}`, text: String(e.text).slice(0, 240), source: String(e.source || "system"), url: safeUrl(e.link), ts: String(e.ts || "") };
}

/** 窗口不在前台时标题带未读数；回前台清零。base 是不带计数的原标题 */
export function titleWith(base: string, unread: number): string {
  return unread > 0 ? `(${unread > 99 ? "99+" : unread}) ${base}` : base;
}

// 首屏和来源页共用的身份与合并规则，避免首屏引入整份来源页渲染逻辑。
import type { FeedEntry } from "./types.ts";

/** 旧记录和日志没有 id，沿用时间、来源、种类与文本作为身份。 */
export const feedKey = (e: FeedEntry) => e.id || `${e.ts}|${e.source}|${e.kind}|${e.text}`;

/** 新的放最前，按 key 去重，封顶 cap 条。 */
export function mergeFeed(shown: FeedEntry[], fresh: FeedEntry[], cap = 300): FeedEntry[] {
  const seen = new Set<string>(), out: FeedEntry[] = [];
  for (const e of [...fresh, ...shown]) {
    if (out.length >= cap) break;
    const k = feedKey(e);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

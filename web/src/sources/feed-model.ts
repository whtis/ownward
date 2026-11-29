// 通知流的纯逻辑（feed-model.test.ts 测）：来源色 / 名字、筛选、条目身份、新事件缓冲，
// 以及一行怎么读（W8-B1，DESIGN §5 / §10）：文本开头的 emoji 映射成状态字形、剥掉；第一行是一句话，其余行是次级说明；
// [项目] 标签拆出来单独画；连续同一句（同 kind + 来源 + 第一行）折成一条 ×n。
import type { FeedEntry } from "./types.ts";

/** label 是给人看的来源名（筛选芯片、方块的 title）；颜色只做 8px 方块（DESIGN §1.4） */
export const FEED_SOURCES: Record<string, { label: string; color: string }> = {
  lark: { label: "飞书", color: "var(--source-lark)" },
  github: { label: "GitHub", color: "var(--source-github)" },
  gmail: { label: "邮件", color: "var(--source-gmail)" },
  stock: { label: "股票", color: "var(--source-stock)" },
  dispatch: { label: "派发", color: "var(--source-dispatch)" },
  heartbeat: { label: "心跳", color: "var(--source-heartbeat)" },
  system: { label: "系统", color: "var(--source-system)" },
};
export const srcMeta = (s: string) => FEED_SOURCES[s] || FEED_SOURCES.system;
/** 芯片 / 方块上的名字：已知来源用人话名，未知来源原样（不冒充「系统」） */
export const srcLabel = (s: string) => FEED_SOURCES[s]?.label || s || FEED_SOURCES.system.label;

export type FeedKind = "all" | "notify" | "log";
export type FeedFilter = { kind: FeedKind; sources: string[] };

export function feedVisible(e: FeedEntry, f: FeedFilter): boolean {
  if (f.kind !== "all" && e.kind !== f.kind) return false;
  if (f.sources.length && !f.sources.includes(e.source)) return false;
  return true;
}
export const filterFeed = (list: FeedEntry[], f: FeedFilter) => list.filter((e) => feedVisible(e, f));

/** 筛选 chip 上的来源：固定那几家（system 不出 chip，同旧 web）+ 流里真出现过的未知来源 */
export function sourceChips(list: FeedEntry[]): string[] {
  const out = Object.keys(FEED_SOURCES).filter((k) => k !== "system");
  for (const e of list) if (e.source && e.source !== "system" && !out.includes(e.source)) out.push(e.source);
  return out;
}

/** 条目没有 id：ts + 来源 + 文本当身份（同一毫秒同来源同文本的两条，在界面上本来也分不开） */
export const feedKey = (e: FeedEntry) => `${e.ts}|${e.source}|${e.kind}|${e.text}`;

/** 状态字形只取 DESIGN §5 里不带「需要你」含义的两个：成功 ✓（三级灰）、上线 ✓（墨色）、失败 ✕（危险色）。
 *  ◐ / ◆ 在 §5 是「等你批准 / 等你拍板」，暖色、只给此刻在等人的地方——通知流是历史记录，提醒类（🔐 ⏸ ⚠️ …）不借它们，留空位对齐。
 *  tone 仍分四类：折叠签名要靠它把同一句的成功和失败分开 */
export type FeedTone = "ok" | "fail" | "ship" | "remind";
export const FEED_GLYPH: Record<FeedTone, "check" | "cross" | null> = { ok: "check", fail: "cross", ship: "check", remind: null };
const TONE_OF: [RegExp, FeedTone][] = [
  [/^(✅|✔|☑|🎉|🟢)/u, "ok"],
  [/^(❌|✖|🚨|⛔|🔴|💥|🛑)/u, "fail"],
  [/^🚀/u, "ship"],
  [/^(🔐|🔒|⏸|⚠|🔔|⏰|⏳|❓|📣|👀)/u, "remind"],
];
/** 开头一串 emoji（含变体选择符 / ZWJ 连写）连同后面的空白 */
const LEAD_EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Presentation}|[\u{FE0F}\u{200D}\u{20E3}])+\s*/u;

export interface FeedLine {
  tone: FeedTone | null;
  /** 第一行去掉开头 emoji 后拆成段：text 原样，tag = 方括号里的 [项目] / [任务号]（画成次级色芯片） */
  parts: { text: string; tag?: boolean }[];
  /** 第一行（去 emoji）原文：折叠比对与 aria 用 */
  head: string;
  /** 其余行合成一句次级说明（「退出码 1，分支 …」） */
  sub: string;
}
export function feedLine(e: Pick<FeedEntry, "text">): FeedLine {
  const raw = String(e.text || "");
  const tone = TONE_OF.find(([re]) => re.test(raw))?.[1] ?? null;
  const [first = "", ...rest] = raw.replace(LEAD_EMOJI, "").split("\n");
  const head = first.trim();
  const parts: FeedLine["parts"] = [];
  let at = 0;
  for (const m of head.matchAll(/\[([^\[\]\n]{1,60})\]/g)) {
    if (m.index! > at) parts.push({ text: head.slice(at, m.index) });
    parts.push({ text: m[1], tag: true });
    at = m.index! + m[0].length;
  }
  if (at < head.length) parts.push({ text: head.slice(at) });
  return { tone, parts: parts.map((p) => (p.tag ? p : { text: p.text.replace(/\s+/g, " ") })).filter((p) => p.text.trim()), head, sub: rest.map((x) => x.trim()).filter(Boolean).join(" · ") };
}

/** 一组连续同一句的条目（新的在前）：first 是最新那条，×n 展开逐条画（各自的字形、详情、链接） */
export interface FeedGroup { key: string; first: FeedEntry; all: FeedEntry[] }
/** 折叠窗口（DESIGN §10 归并：24 小时内） */
export const FOLD_WINDOW_MS = 24 * 3600_000;
/** 连续同一句折成一条：同 kind + 来源 + 状态（tone）+ 第一行（去 emoji 后），且与组里最早那条相隔 ≤ 24 小时。
 *  只折相邻的，中间隔了别的事就不折——时间线上的先后不能被打乱。tone 参与比对：daemon 的「编码任务结束」成功 / 失败是同一句、
 *  只差 ✅ ❌，多轮接力「先 ❌ 后 ✅」常相邻，折在一起失败就没了（§1.10）。第二行（分支号、退出码）不参与：同一句派发重复结束，每次分支不同 */
export function groupFeed(list: FeedEntry[]): FeedGroup[] {
  const out: FeedGroup[] = [];
  let sig = "";
  for (const e of list) {
    const l = feedLine(e), s = `${e.kind}|${e.source}|${l.tone || ""}|${l.head}`;
    const last = out[out.length - 1];
    const oldest = last ? Date.parse(last.all[last.all.length - 1]!.ts) : NaN, at = Date.parse(e.ts);
    const inWindow = Number.isFinite(oldest) && Number.isFinite(at) && Math.abs(oldest - at) <= FOLD_WINDOW_MS;
    if (last && s === sig && inWindow) last.all.push(e);
    else out.push({ key: feedKey(e), first: e, all: [e] });
    sig = s;
  }
  return out;
}

/** 列表时间（DESIGN §10）：< 1 分钟「刚刚」，< 24 小时相对，否则交给调用方画 MM-DD HH:mm（返回 ""） */
export function feedAge(ts: string, now: number, tr: (k: string, ...a: Array<string | number>) => string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return tr("刚刚");
  if (s < 3600) return tr("{0} 分钟", Math.floor(s / 60));
  if (s < 86400) return tr("{0} 小时", Math.floor(s / 3600));
  return "";
}

/** 「已通知 · 飞书」/「记录」 */
export function feedFlag(e: FeedEntry): { notified: boolean; text: string } {
  if (e.kind === "notify") return { notified: true, text: (e.channels || []).includes("lark") ? "已通知 · 飞书" : "已通知" };
  return { notified: false, text: "记录" };
}

/**
 * 新事件缓冲：shown 是界面正铺着的（新的在前），latest 是全局 feed signal（SSE 帧插在最前）。
 * 返回 latest 里 shown 还没有的那些（保持新在前）。人在列表顶上时直接并入；滚下去看旧的时只计数，点「N 条新事件」才并入，
 * 免得读到一半整列往下跳（同旧 web pushFeed）。
 */
export function newSince(shown: FeedEntry[], latest: FeedEntry[]): FeedEntry[] {
  const have = new Set(shown.map(feedKey));
  return latest.filter((e) => !have.has(feedKey(e)));
}
/** 并入：新的放最前，按 key 去重，封顶 cap 条 */
export function mergeFeed(shown: FeedEntry[], fresh: FeedEntry[], cap = 300): FeedEntry[] {
  const seen = new Set<string>(), out: FeedEntry[] = [];
  for (const e of [...fresh, ...shown]) { const k = feedKey(e); if (seen.has(k)) continue; seen.add(k); out.push(e); }
  return out.slice(0, cap);
}

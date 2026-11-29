// 飞书 tab 的纯逻辑（lark-model.test.ts 测）：时间戳归一、消息增量合并、会话筛选 / 分组、会前提醒、文档链接。
import type { LarkChat, LarkMsg, Meeting } from "./types.ts";

/** 飞书时间两种形态："1784188263201"（ms）/ 10 位秒 / "2026-07-16 18:19:31"（东八区，同 src/lark-state.ts parseLarkTs） */
export function larkTsMs(v: unknown): number {
  const s = String(v ?? "").trim();
  if (/^\d{13}$/.test(s)) return Number(s);
  if (/^\d{10}$/.test(s)) return Number(s) * 1000;
  if (!s) return 0;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(" ", "T")}+08:00` : s;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

export const OPT_PREFIX = "opt-";
/** 乐观气泡：发出去还没被服务端列表认领的那条 */
export function optimisticMsg(text: string, now = Date.now()): LarkMsg {
  return { id: `${OPT_PREFIX}${now}-${Math.random().toString(36).slice(2, 7)}`, sender: "我", ts: String(now), text, mine: true, pending: true };
}

/**
 * 增量合并：服务端每次回整页（最近一页，时间正序），本地已有的更早消息不能因为翻出窗口就消失。
 * - 按 id 去重，服务端那份覆盖本地（发送者名字解析可能晚到）；
 * - 乐观气泡在服务端出现「我发的、同文本、不早于它 60s」的消息时被认领掉；没认领的留着（还在路上 / 发失败另有提示）；
 * - 结果按时间正序，同时间按原顺序；added = 这次新出现的服务端消息条数（不含乐观认领），界面用来决定滚不滚到底。
 */
export function mergeLarkMsgs(cur: LarkMsg[], incoming: LarkMsg[]): { list: LarkMsg[]; added: number } {
  const byId = new Map<string, LarkMsg>();
  const order: string[] = [];
  let added = 0;
  const known = new Set(cur.filter((m) => !m.id.startsWith(OPT_PREFIX)).map((m) => m.id));
  for (const m of cur) if (!m.id.startsWith(OPT_PREFIX)) { byId.set(m.id, m); order.push(m.id); }
  for (const m of incoming) {
    if (!m || !m.id) continue;
    if (!byId.has(m.id)) order.push(m.id);
    if (!known.has(m.id)) { added++; known.add(m.id); }
    byId.set(m.id, m);
  }
  const server = order.map((id) => byId.get(id)!);
  const claimed = new Set<string>();
  const opts = cur.filter((m) => m.id.startsWith(OPT_PREFIX)).filter((o) => {
    const at = larkTsMs(o.ts);
    const hit = server.find((s) => s.mine && !claimed.has(s.id) && s.text.trim() === o.text.trim() && larkTsMs(s.ts) >= at - 60_000);
    if (hit) { claimed.add(hit.id); return false; }
    return true;
  });
  const all = [...server, ...opts].map((m, i) => ({ m, i, t: larkTsMs(m.ts) }));
  all.sort((a, b) => a.t - b.t || a.i - b.i);
  return { list: all.map((x) => x.m), added };
}

export type ChatFilter = "all" | "p2p" | "group";
export function filterChats(chats: LarkChat[], f: ChatFilter, q = ""): LarkChat[] {
  const s = q.trim().toLowerCase();
  return chats.filter((c) => (f === "p2p" ? c.mode === "p2p" : f === "group" ? c.mode !== "p2p" : true))
    .filter((c) => !s || c.name.toLowerCase().includes(s) || (c.last_text || "").toLowerCase().includes(s));
}
/** 待处理（有未读）在上、已处理在下，组内保持服务端顺序（最近在前） */
export function splitChats(chats: LarkChat[]): { pending: LarkChat[]; done: LarkChat[] } {
  return { pending: chats.filter((c) => (c.unread || 0) > 0), done: chats.filter((c) => !(c.unread || 0)) };
}
export const unreadTotal = (chats: LarkChat[]) => chats.reduce((n, c) => n + (c.unread || 0), 0);
export const badgeText = (n: number) => (n > 99 ? "99+" : String(n));

/** 会前提醒：正在开的、和 within 分钟内要开的会（daemon 自己在开会前 10 分钟推横幅，这里只是页内一张卡） */
export function upcomingMeetings(list: Meeting[], now = Date.now(), withinMin = 30): (Meeting & { live: boolean; inMin: number })[] {
  return list.map((m) => {
    const s = Date.parse(m.start), e = Date.parse(m.end);
    return { ...m, live: s <= now && now < (Number.isFinite(e) ? e : s + 3_600_000), inMin: Math.round((s - now) / 60_000), s };
  }).filter((m) => Number.isFinite(m.s) && (m.live || (m.s > now && m.s - now <= withinMin * 60_000)))
    .sort((a, b) => a.s - b.s)
    .map(({ s: _s, ...m }) => m);
}

const DOC_RE = /https?:\/\/[^\s<>"]*(?:feishu\.cn|larksuite\.com)[^\s<>"#]*\/(?:docx|wiki|docs)\/[^\s<>"#)]*/gi;
/** 消息里的飞书文档链接（去重，保持出现顺序） */
export function feishuDocs(text: string): string[] {
  return [...new Set((text || "").match(DOC_RE) || [])];
}

/** 日报勾选：按会话聚合，给会话级的「全选 / 部分 / 没选」 */
export function digestByChat<T extends { chat_id: string; chat_name?: string; selected?: boolean }>(msgs: T[]): { chatId: string; name: string; msgs: T[]; state: "all" | "some" | "none" }[] {
  const groups = new Map<string, T[]>();
  for (const m of msgs) { const k = m.chat_id || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(m); }
  return [...groups.entries()].map(([chatId, list]) => {
    const n = list.filter((m) => m.selected).length;
    return { chatId, name: list[0]?.chat_name || chatId, msgs: list, state: n === 0 ? "none" : n === list.length ? "all" : "some" };
  });
}

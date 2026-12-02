// 「全部」模式的纯逻辑：看板 + 没上看板的会话（W1a mergeAll）之外，补上已归档、旁观的 CC / Codex 会话、随便问、主助手那一行，
// 可以按时间排，也可以按角色收组。有单测（all-model.test.ts）：补漏了一类，那一类就再也找不回来了。
import type { AssistantState, CcSessionMeta, DevRecentItem, WorkItem } from "../types.ts";
import { itemStatus, matchesQuery, mergeAll, recentAsItem, whoName, type ListFilter, type StatusTone } from "../work/list-model.ts";
import { assistantName } from "../state/assistant-name.ts";

export type AllKind = "work" | "archived" | "cc" | "assistant";
export type AllRow = {
  key: string;          // 点开去的地址 item
  kind: AllKind;
  title: string;
  who: string;          // 头像与分组用：角色名 / 项目 / 固定名
  project: string;
  lastAt: number;
  tone: StatusTone | "";
  status: string;
  tag?: string;         // 「已归档」「旁观 · codex」「随便问」
  item?: WorkItem;      // work / archived 行：原卡（头像、默认视图）
  live?: boolean;
  restoreId?: string;   // 已归档：恢复用的会话 id
  cwd?: string;         // 旁观行：置顶时带上的目录快照
};

const norm = (s: unknown) => String(s || "").trim().replace(/\s+/g, " ").slice(0, 60);
/** 去掉「其实就是 Ownward 任务」的外部会话（旧 web externalSessions）：terminal 已认领的 + 首条 user 消息与任务原文同头的 */
export function externalSessions(list: CcSessionMeta[], tasks: { task?: unknown; ccSessionId?: unknown }[]): CcSessionMeta[] {
  const claimed = new Set(tasks.map((x) => String(x.ccSessionId || "")).filter(Boolean));
  const heads = new Set(tasks.map((x) => norm(x.task)).filter(Boolean));
  const seen = new Set<string>();
  return list.filter((s) => {
    const last = s.id.startsWith("agy:") ? s.id.slice(4) : (s.id.split("/").pop() || s.id);
    if (claimed.has(last) || claimed.has(s.id) || (s.firstUser && heads.has(norm(s.firstUser))) || seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
}

const workRow = (it: WorkItem, kind: "work" | "archived" = "work"): AllRow => {
  const st = itemStatus(it);
  return { key: it.id, kind, title: it.title || it.id, who: whoName(it), project: it.who?.project || "", lastAt: it.lastAt || 0,
    tone: kind === "archived" ? "" : st.tone, status: st.text, item: it, live: kind === "work" && it.column === "running",
    ...(kind === "archived" ? { tag: "已归档", restoreId: it.id } : {}) };
};

export function observeRows(list: CcSessionMeta[], tasks: Parameters<typeof externalSessions>[1]): AllRow[] {
  return externalSessions(list, tasks).map((s): AllRow => ({
    key: `cc:${s.id}`, kind: "cc", title: s.title || s.project || s.id, who: s.project || "?", project: s.project, lastAt: s.mtime || 0,
    tone: s.active ? "run" : "", status: s.active ? "正在写入" : "外部会话，只读旁观",
    tag: s.kind === "codex" ? "旁观 · codex" : s.kind === "agy" ? "旁观 · agy" : "旁观 · Claude Code", live: s.active, cwd: s.cwd,
  }));
}

export type AllInput = {
  items: WorkItem[]; recent: DevRecentItem[]; archived: DevRecentItem[]; cc: CcSessionMeta[];
  tasks: { task?: unknown; ccSessionId?: unknown }[]; assistant?: AssistantState | null;
};
export function allRows(x: AllInput): AllRow[] {
  const merged = mergeAll(x.items, x.recent);
  const asks = merged.filter((it) => it.kind === "ask");
  const rows: AllRow[] = merged.filter((it) => it.kind !== "ask").map((it) => workRow(it));
  const known = new Set(rows.map((r) => r.item?.links?.sessionId || r.key));
  for (const a of x.archived) if (!known.has(a.id)) { rows.push(workRow(recentAsItem(a), "archived")); known.add(a.id); }
  rows.push(...observeRows(x.cc, x.tasks));
  rows.sort((a, b) => b.lastAt - a.lastAt);
  const msgs = x.assistant?.messages || [], last = msgs[msgs.length - 1];
  const pendingAsks = msgs.filter((m) => m.ask && !(x.assistant?.resolvedAsks || []).includes(m.id)).length;
  const needs = asks.filter((it) => it.column === "needs-you").length;
  const busy = (x.assistant?.busy || []).length;
  const lastAt = Math.max(Date.parse(last?.ts || "") || 0, ...asks.map((it) => it.lastAt || 0));
  rows.unshift({ key: "assistant", kind: "assistant", title: last ? String(last.text || "").replace(/\s+/g, " ").slice(0, 80) : "说一句要办的事，它派给合适的角色",
    who: assistantName(), project: "", lastAt, tone: pendingAsks || needs ? "wait" : busy ? "run" : "",
    status: pendingAsks ? "等你选角色" : needs ? "等你回答" : busy ? "正在安排" : "主助手", tag: "主助手" });
  return rows;
}

/** 搜索 + 角色筛选（主助手那一行只在没筛角色、且搜索命中时留着） */
export function filterRows(rows: AllRow[], f: Pick<ListFilter, "query" | "role" | "project">): AllRow[] {
  const words = f.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (f.role && r.who !== f.role) return false;
    if (f.project && r.project !== f.project) return false;
    if (r.item && matchesQuery(r.item, f.query)) return true;
    const hay = `${r.title} ${r.who} ${r.project} ${r.tag || ""} ${r.key}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export type RoleBucket = { who: string; rows: AllRow[]; lastAt: number; running: number; waiting: number };
/** 按角色收组：同一个角色（没有角色的按项目）一组，组按最近动静排；主助手一组永远在最前 */
export const groupByRole = (rows: AllRow[]): RoleBucket[] => groupBy(rows, (r) => r.who || "?");
/** 按项目收组（fix2 工作区：项目组能整组隐藏）：没有项目的（随便问）收在「（无项目）」 */
export const NO_PROJECT = "（无项目）";
export const groupByProject = (rows: AllRow[]): RoleBucket[] => groupBy(rows, (r) => r.project || NO_PROJECT);

/** 隐藏的项目（/api/projects/dismissed：项目 → 隐藏时刻 ms）：组内最新动静不比隐藏时刻新就整组不显示，
 *  有新活动自动回来（同旧 web）。没有项目的行（主助手 / 随便问）不受影响。hidden 给「已隐藏 N 个项目 · 恢复」用 */
export function hideDismissed(rows: AllRow[], dismissed: Record<string, number>): { rows: AllRow[]; hidden: string[] } {
  const latest = new Map<string, number>();
  for (const r of rows) if (r.project && r.kind !== "assistant") latest.set(r.project, Math.max(latest.get(r.project) || 0, r.lastAt));
  const hidden = [...latest.keys()].filter((p) => dismissed[p] && (latest.get(p) || 0) <= dismissed[p]);
  if (!hidden.length) return { rows, hidden };
  const hs = new Set(hidden);
  return { rows: rows.filter((r) => r.kind === "assistant" || !hs.has(r.project)), hidden };
}

export const CONV_GROUP = "对话";
const isConv = (r: AllRow) => r.kind === "assistant";
function groupBy(rows: AllRow[], key: (r: AllRow) => string): RoleBucket[] {
  const m = new Map<string, RoleBucket>();
  for (const r of rows) {
    const k = isConv(r) ? CONV_GROUP : key(r);
    let b = m.get(k);
    if (!b) m.set(k, (b = { who: k, rows: [], lastAt: 0, running: 0, waiting: 0 }));
    b.rows.push(r); b.lastAt = Math.max(b.lastAt, r.lastAt);
    if (r.tone === "run") b.running++;
    if (r.tone === "wait") b.waiting++;
  }
  return [...m.values()].sort((a, b) => (a.who === CONV_GROUP ? -1 : b.who === CONV_GROUP ? 1 : b.lastAt - a.lastAt));
}

/* ---- 旁观行折叠（W8-F1）：用户本机常开着几十个 Claude Code 会话，「按时间」前几十行几乎全是旁观，把真正在开发的事挤没了 ---- */
/** 旁观行（kind=cc）最多进列表几条：最新的 OBSERVE_CAP 条；置顶的、正在写入的、选中的一定留下（占名额，最旧的普通行让位；它们自己超过上限也全留） */
export const OBSERVE_CAP = 20;
const isCc = (r: AllRow) => r.kind === "cc";
/** 上限：旁观行只留最新的 cap 条（keep 命中的——置顶 / 选中——与 live 的不算在被丢之列）；dropped = 丢了几条，组头据此写「只显示最近 20 条」 */
export function capObserved(rows: AllRow[], keep: (r: AllRow) => boolean = () => false, cap = OBSERVE_CAP): { rows: AllRow[]; dropped: number } {
  const cc = rows.filter(isCc).sort((a, b) => b.lastAt - a.lastAt);
  const stay = new Set<string>();
  for (const r of cc) if (r.live || keep(r)) stay.add(r.key);   // 先占：保留的算在 20 条里，最旧的普通行让出来
  for (const r of cc) if (stay.size < cap) stay.add(r.key);
  const dropped = cc.length - stay.size;
  return dropped ? { rows: rows.filter((r) => !isCc(r) || stay.has(r.key)), dropped } : { rows, dropped: 0 };
}
/** 折叠：非置顶的旁观行（含正在写入的）收进末尾的「旁观」组，默认不占主列表；Ownward 自己的事（工作项、主助手、随便问）照旧内联。
 *  有搜索词时不折（搜到的旁观行直接摆出来）。顺序不变，只是把被折的那些挪到 folded */
export function foldObserved(rows: AllRow[], o: { query?: string; pinned?: (r: AllRow) => boolean } = {}): { inline: AllRow[]; folded: AllRow[] } {
  if ((o.query || "").trim()) return { inline: rows, folded: [] };
  const inline: AllRow[] = [], folded: AllRow[] = [];
  for (const r of rows) (isCc(r) && !o.pinned?.(r) ? folded : inline).push(r);
  return { inline, folded };
}

export const ALL_ONLY = (item: string | null) => !!item && (item === "assistant" || item.startsWith("cc:"));

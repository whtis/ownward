// ⌘K：本地命令与工作项即时过滤。全文逐消息展示，和按最近活动排列的事项分开。
// 2026-11-09 加「设置项」：单个设置（输「评审」直达「跳过的段」），数据由 settings-index.ts 在面板打开后懒加载，
// 设置项单独限 5 条、排在一件事后面（评审 M1：「派发」「模型」「启用」这类词能命中几十个设置项，曾把一件事全挤出前 20）；
// 输入不到 2 个字不列；terms 是不显示、只参与匹配的字（选项名、分组名、英文译文），路径按 / 开头或带点的键名参与匹配。
import type { SearchHit, VerticalNavItem, WorkItem } from "../types.ts";
import { noteRelPath, noteRoute } from "../notes/path.ts";
import { TODAY_CALENDAR, type Route } from "../route.ts";

export type PalGroup = "page" | "setting" | "action" | "item" | "session" | "note" | "share";
export type PalTarget = { route: Partial<Route> } | { action: string } | { href: string };
export type PalItem = { key: string; group: PalGroup; label: string; hint: string; target: PalTarget; hit?: SearchHit; work?: WorkItem; terms?: string; /** 设置项的 JSON Pointer：只在输入以 / 开头时参与匹配 */ ptr?: string };

export const PAGES: [Route["tab"], string][] = [["work", "会话"], ["today", "今日"], ["roles", "角色"], ["notes", "资料库"], ["plugins", "插件"], ["settings", "设置"]];
export const ACTIONS: [string, string][] = [["new", "指定角色或目录"], ["dispatch", "指定目录派任务"], ["triage", "立即分流"], ["heartbeat", "立即心跳"], ["skin", "更换皮肤"], ["keys", "快捷键表"]];

type Tr = (k: string, ...a: Array<string | number>) => string;
const id: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));

/** 静态项 + 一件事：面板一打开就有，不等网络 */
export function localItems(p: { sections: readonly { id: string; label: string; desc: string }[]; work: readonly WorkItem[]; verticals?: readonly VerticalNavItem[]; settings?: readonly PalItem[] }, t: Tr = id): PalItem[] {
  const out: PalItem[] = [];
  for (const [tab, name] of PAGES) out.push({
    key: `page:${tab}`,
    group: "page",
    label: t("去 · {0}", t(name)),
    hint: t("页面"),
    ...(tab === "notes" ? { terms: `${t("笔记")} ${t("笔记库")} ${t("分享")} library notes shares` } : {}),
    target: { route: { tab, item: null, ...(tab === "today" ? { todayView: null } : {}), ...(tab === "notes" ? { libraryTab: null, shareId: null } : {}) } },
  });
  out.push({ key: "page:shares", group: "page", label: t("去 · {0}", t("分享管理")), hint: t("资料库"), terms: `${t("分享")} ${t("资料库")} shares library`, target: { route: { tab: "notes", libraryTab: "shares", shareId: null, item: null } } });
  out.push({ key: "page:chat", group: "action", label: t("新建会话"), hint: "1", target: { route: { tab: "work", item: "assistant" } } });
  out.push({ key: "page:board", group: "page", label: t("去 · {0}", t("会话看板")), hint: t("今日"), target: { route: { tab: "today", todayView: "board", item: null } } });
  out.push({ key: "page:calendar", group: "page", label: t("去 · {0}", t("日历")), hint: t("今日"), target: { route: { ...TODAY_CALENDAR, item: null } } });
  out.push({ key: "page:portfolio", group: "page", label: t("去 · {0}", t("资产总览")), hint: t("插件"), target: { route: { tab: "plugins", item: "portfolio" } } });
  out.push({ key: "page:insights", group: "page", label: t("去 · {0}", t("运行洞察")), hint: t("插件"), target: { route: { tab: "plugins", item: "insights" } } });
  out.push({ key: "page:sources", group: "page", label: t("去 · {0}", t("消息与外部会话")), hint: t("插件"), target: { route: { tab: "plugins", item: "sources" } } });
  for (const s of p.sections) out.push({ key: `set:${s.id}`, group: "page", label: t("设置 · {0}", t(s.label)), hint: t(s.desc), target: { route: { tab: "settings", item: s.id } } });
  for (const [a, name] of ACTIONS) out.push({ key: `act:${a}`, group: "action", label: t(name), hint: t("动作"), target: { action: a } });
  for (const w of p.work) {
    const isRoom = Boolean(w.room) || w.id.startsWith("room:");
    out.push({
      key: `item:${w.id}`,
      group: "item", work: w,
      label: w.title || w.id,
      hint: [isRoom ? t("协作室") : "", w.who?.roleName || w.who?.project, w.reason].filter(Boolean).join(" · "),
      ...(isRoom ? { terms: `${t("协作室")} room` } : {}),
      target: { route: { tab: "work", item: w.id } },
    });
  }
  out.push(...(p.settings || []));
  return out;
}

/** 设置项最多几条（排在最后，不挤别的组） */
export const MAX_SETTING_HITS = 5;
/** 本地过滤：标签 + 提示 + terms 的子串（不分大小写），最多 20 条；空查询时一件事只露前 8 件。
 *  设置项：不到 2 个字不列，最多 MAX_SETTING_HITS 条、总排在最后，pointer 只在输入以 / 开头时算 */
export function filterLocal(items: readonly PalItem[], q: string): PalItem[] {
  const s = q.trim().toLowerCase();
  if (!s) {
    let n = 0;
    return items.filter((x) => x.group !== "setting" && (x.group !== "item" || n++ < 8)).slice(0, 20);
  }
  const hit = (x: PalItem) => `${x.label} ${x.hint} ${x.terms || ""} ${s.startsWith("/") ? x.ptr || "" : s.includes(".") ? x.ptr?.slice(1).replaceAll("/", ".") || "" : ""}`.toLowerCase().includes(s);
  const sets = s.length >= 2 ? items.filter((x) => x.group === "setting" && hit(x)).slice(0, MAX_SETTING_HITS) : [];
  return [...items.filter((x) => x.group !== "setting" && hit(x)).slice(0, 20 - sets.length), ...sets];
}

export type Category = "all" | "messages" | "items" | "library" | "commands";
export type Source = "all" | "assistant" | "task" | "room";
export function sourceOf(id: string): Source {
  return id.startsWith("as:") ? "assistant" : id.startsWith("room:") ? "room" : "task";
}
export const sourceLabels = { all: "全部来源", assistant: "助手会话", task: "任务会话", room: "协作室" };
export const fieldLabels = { message: "正文", title: "标题", role: "角色", project: "项目", id: "编号", description: "说明" };

export function sessionItems(hits: readonly SearchHit[], t: Tr = id): PalItem[] {
  return hits.map((h) => {
    const body = h.field === "message";
    const hint = [t(sourceLabels[sourceOf(h.taskId)]), h.archived ? t("已归档") : "", h.roleName, h.project, h.title || h.taskId];
    return {
      key: body ? `msg:${h.indexKey || h.taskId}:${h.messageId ?? h.ord}` : `item:${h.taskId}`,
      group: body ? "session" : "item", hit: h,
      label: h.snippet, hint: [...new Set(hint.filter(Boolean))].join(" · "),
      target: { route: { tab: "work", item: h.taskId } },
    };
  });
}

function localMatch(w: WorkItem, q: string): SearchHit | null {
  const fields: [SearchHit["field"], string | undefined][] = [
    ["title", w.headline], ["title", w.title], ["role", w.who?.roleName], ["project", w.who?.project],
    ["id", w.id], ["description", w.reason],
  ];
  for (const [field, text] of fields) {
    if (!text) continue;
    const pos = text.toLowerCase().indexOf(q);
    if (pos < 0) continue;
    return { field, snippet: (pos > 12 ? "…" : "") + text.slice(Math.max(0, pos - 12)), at: w.lastAt, taskId: w.id,
      project: w.who?.project || "", title: w.headline || w.title, roleName: w.who?.roleName || "", archived: false };
  }
  return null;
}

export function noteItems(hits: readonly { path: string; name?: string; dir?: string }[], vaultRoot = ""): PalItem[] {
  return hits.filter((h) => typeof h?.path === "string").slice(0, 20).map((h) => {
    const label = h.name || h.path.split("/").pop() || h.path;
    const file = /\.md$/i.test(label) ? label : `${label}.md`;
    const relFromMeta = h.dir !== undefined ? (h.dir ? `${h.dir}/${file}` : file) : "";
    const rel = noteRelPath(vaultRoot, h.path) || noteRelPath("", relFromMeta);
    return {
      key: `note:${h.path}`, group: "note" as const, label, hint: h.dir || "",
      target: { route: rel ? { tab: "notes" as const, path: rel, item: null } : noteRoute(vaultRoot, h.path) },
    };
  });
}

export function shareItems(
  hits: readonly { token: string; title: string; visibilityLabel?: string; summary?: string; source?: { roleName?: string } | null; expired?: boolean }[],
  t: Tr = id,
): PalItem[] {
  return hits.filter((h) => typeof h?.token === "string" && h.token).slice(0, 15).map((h) => ({
    key: `share:${h.token}`,
    group: "share" as const,
    label: h.title || h.token,
    hint: [h.visibilityLabel ? t(h.visibilityLabel) : "", h.source?.roleName || "", h.expired ? t("已过期") : ""].filter(Boolean).join(" · "),
    terms: h.summary || "",
    target: { route: { tab: "notes" as const, libraryTab: "shares" as const, shareId: h.token, item: null } },
  }));
}

/** 各组独立限额，先筛选再截断。全部视图优先消息，事项页仍能直接搜到同名标题。 */
export function results(local: PalItem[], remote: PalItem[], q: string, category: Category, source: Source, days: number, now: number, t: Tr = id) {
  const needle = q.trim().toLowerCase();
  const all = category === "all", limited = source !== "all" || days > 0;
  if (!needle && all && !limited) return filterLocal(local, "");
  const matches = (h: SearchHit) => (source === "all" || sourceOf(h.taskId) === source)
    && (!days || h.at >= now - days * 86400000);
  const messages: PalItem[] = [], items = new Map<string, PalItem>();
  const library = remote.filter((x) => x.group === "note" || x.group === "share");
  for (const x of remote) {
    if (!x.hit || !matches(x.hit)) continue;
    if (x.group === "session") messages.push(x);
    else items.set(x.key, x);
  }
  const work = local.flatMap((x) => {
    const h = x.work && localMatch(x.work, needle);
    return h && matches(h) ? [h] : [];
  });
  for (const x of sessionItems(work, t)) if (!items.has(x.key)) items.set(x.key, x);
  const commands = filterLocal(local.filter((x) => !x.work), q);
  const sorted = [...items.values()].sort((a, b) => b.hit!.at - a.hit!.at || a.key.localeCompare(b.key));
  if (category === "messages") return messages;
  if (category === "items") return sorted.slice(0, 60);
  if (category === "library") return library;
  if (category === "commands") return commands;
  return [...messages.slice(0, 12), ...sorted.slice(0, 8), ...(limited ? [] : [...commands, ...library.slice(0, 8)])];
}

/** 查询词高亮：切成 [文本, 是否命中] 段，不分大小写，按原文大小写输出。不用 innerHTML，组件逐段画 <mark> */
export function highlight(text: string, q: string): [string, boolean][] {
  const s = q.trim();
  if (!s) return [[text, false]];
  const lower = text.toLowerCase(), needle = s.toLowerCase(), out: [string, boolean][] = [];
  let i = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, i)) {
    if (at > i) out.push([text.slice(i, at), false]);
    out.push([text.slice(at, at + needle.length), true]);
    i = at + needle.length;
  }
  if (i < text.length) out.push([text.slice(i), false]);
  return out.length ? out : [[text, false]];
}

/** ↑↓ 循环不越界：到头停住（同旧 web） */
export function moveSel(sel: number, delta: number, n: number): number {
  return n ? Math.max(0, Math.min(sel + delta, n - 1)) : 0;
}

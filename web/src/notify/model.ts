// 通知与在场的纯逻辑（notify/model.test.ts 直接测）。
import { safeUrl } from "../safe-url.ts";
import { parseRoute, routeToSearch, type Route } from "../route.ts";

/** 人正盯着工作台时，横幅和飞书都是重复打扰：daemon 据此把通知降级成只进 feed（src/presence.ts）。
 *  只看 focus 不够——窗口开着没人管（锁屏、去开会）不算在场，否则「人不在电脑前」的飞书兜底就失效了（同旧 app.js pingPresence）。 */
export const PRESENCE_IDLE_MS = 10 * 60 * 1000;
export function isPresent(p: { focused: boolean; hidden: boolean; lastInteractionAt: number; now: number }): boolean {
  return p.focused && !p.hidden && p.now - p.lastInteractionAt < PRESENCE_IDLE_MS;
}

export type FeedEntry = {
  id?: string;
  ts?: string;
  kind?: string;
  source?: string;
  text?: string;
  detail?: string;
  link?: string;
  route?: string;
  taskId?: string;
  sessionId?: string;
  threadId?: string;
  roomId?: string;
  decisionId?: string;
  desktopNotify?: boolean;
  channels?: string[];
};

export type FeedTarget =
  | { kind: "internal"; route: Route; href: string }
  | { kind: "external"; href: string };

export type NotifyToast = {
  key: string;
  text: string;
  source: string;
  url: string;
  target: FeedTarget | null;
  ts: string;
};

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WB_KEYS = ["tab", "item", "session", "draft", "vet", "path", "field", "todayView", "threadId", "roomId"];
const LEGACY_APPROVAL_RE = /^🔐\s*任务\s*\[([A-Za-z0-9._:#-]{4,80})\]/u;

const WB_PATH_RE = /^\/?(?:index\.html|(?:next\/)?(?:library|notes)|next)?\/?$/;

function internalTarget(raw: string): FeedTarget | null {
  const q = raw.indexOf("?");
  const p = q < 0 ? raw : raw.slice(0, q);
  if (!WB_PATH_RE.test(p)) return null;
  const s = q < 0 ? "" : raw.slice(q);
  if (!s && !/(?:library|notes)\/?$/.test(p)) return null;
  const route = parseRoute(s, p || "/");
  return { kind: "internal", route, href: routeToSearch(route) };
}

function appLinkSearch(raw: string): string {
  if (!/^ownward:\/\//i.test(raw)) return "";
  let u: URL;
  try { u = new URL(raw); } catch { return ""; }
  const host = u.host.toLowerCase();
  const path = u.pathname.replace(/^\/+|\/+$/g, "");
  const dec = (v: string) => { try { return decodeURIComponent(v); } catch { return ""; } };
  if (host === "today") {
    const draft = (u.searchParams.get("draft") || "").trim();
    return draft ? `?tab=today&draft=${encodeURIComponent(draft)}` : "?tab=today";
  }
  if (host === "assistant") {
    const tid = (u.searchParams.get("threadId") || dec(path)).trim();
    return tid ? `?tab=work&item=${encodeURIComponent(`as:${tid}`)}` : "?tab=work&item=assistant";
  }
  if (host === "room") {
    const rid = dec(path).trim();
    return rid ? `?tab=work&item=${encodeURIComponent(`room:${rid}`)}` : "";
  }
  if (host === "item") {
    const id = dec(path).trim();
    if (!id) return "";
    const view = (u.searchParams.get("view") || "").trim();
    return `?tab=work&item=${encodeURIComponent(id)}${view === "process" ? "&drawer=process" : ""}`;
  }
  if (host === "decision") {
    const id = dec(path).trim();
    const colon = id.indexOf(":");
    return colon > 0 ? `?tab=work&item=${encodeURIComponent(id.slice(0, colon))}` : "";
  }
  if (host === "library" || host === "shares") {
    const q = new URLSearchParams(u.searchParams);
    if (host === "shares") q.set("tab", "shares");
    else if (!q.get("tab")) q.set("tab", "notes");
    return `/library?${q.toString()}`;
  }
  if (["work", "roles", "notes", "plugins", "settings"].includes(host)) {
    const q = new URLSearchParams([["tab", host]]);
    for (const [k, v] of u.searchParams) if (k !== "tab") q.append(k, v);
    return `?${q.toString()}`;
  }
  return "";
}

/** 解析一条通知/通知流记录的跳转目标：优先站内结构化路由（避免硬编码 localhost 或新开空页），外部 URL 保留外跳（safeUrl 过滤） */
export function resolveFeedTarget(
  e: Pick<FeedEntry, "route" | "link" | "taskId" | "sessionId" | "threadId" | "roomId" | "text"> | null | undefined,
  currentOrigin?: string,
): FeedTarget | null {
  if (!e) return null;
  const rawRoute = String(e.route || "").trim();
  if (rawRoute && !rawRoute.startsWith("//")) {
    const t = internalTarget(rawRoute);
    if (t) return t;
  }
  const roomId = String(e.roomId || "").trim();
  if (roomId) return internalTarget(`?tab=work&item=${encodeURIComponent(`room:${roomId}`)}`);
  const threadId = String(e.threadId || "").trim();
  if (threadId) return internalTarget(`?tab=work&item=${encodeURIComponent(`as:${threadId}`)}`);
  const taskId = String(e.taskId || "").trim();
  if (taskId) return internalTarget(`?tab=work&item=${encodeURIComponent(taskId)}`);
  const sessionId = String(e.sessionId || "").trim();
  if (sessionId) return internalTarget(`?tab=work&item=${encodeURIComponent(sessionId)}`);

  const rawLink = String(e.link || "").trim();
  if (rawLink) {
    if (!rawLink.startsWith("//")) {
      const t = internalTarget(rawLink);
      if (t) return t;
    }
    if (/^ownward:\/\//i.test(rawLink)) {
      const s = appLinkSearch(rawLink);
      if (s) return internalTarget(s);
    }
    const ext = safeUrl(rawLink);
    if (ext) {
      try {
        const u = new URL(ext);
        const origin = currentOrigin ?? (typeof location !== "undefined" ? location.origin : "");
        const sameOrigin = !!origin && u.origin.toLowerCase() === origin.toLowerCase();
        const isLib = /(?:library|notes)\/?$/.test(u.pathname);
        if (WB_PATH_RE.test(u.pathname) && (isLib || WB_KEYS.some((k) => u.searchParams.has(k))) && (sameOrigin || LOOPBACK.has(u.hostname.toLowerCase()))) {
          const t = internalTarget(u.pathname + u.search);
          if (t) return t;
        }
      } catch { /* fallback external */ }
      return { kind: "external", href: ext };
    }
  }

  // 兼容升级前落盘在 feed.jsonl 里的历史审批通知（文本带「🔐 任务 [<taskId>]」但无 route/link）
  const m = LEGACY_APPROVAL_RE.exec(String(e.text || "").trim());
  if (m?.[1]) return internalTarget(`?tab=work&item=${encodeURIComponent(m[1])}`);
  return null;
}

/** SSE feed 帧里只有 kind=notify 的才弹（record 只是记账）；站内路由解析为 SPA 跳转，外链只放行 http(s)（safeUrl） */
export function toastOf(e: FeedEntry, seq: number, currentOrigin?: string): NotifyToast | null {
  if (!e || e.kind !== "notify" || !String(e.text || "").trim()) return null;
  const target = resolveFeedTarget(e, currentOrigin);
  return {
    key: e.id || `${e.ts || ""}#${seq}`,
    text: String(e.text).slice(0, 240),
    source: String(e.source || "system"),
    url: target?.href || "",
    target,
    ts: String(e.ts || ""),
  };
}

/** 窗口不在前台时标题带未读数；回前台清零。base 是不带计数的原标题 */
export function titleWith(base: string, unread: number): string {
  return unread > 0 ? `(${unread > 99 ? "99+" : unread}) ${base}` : base;
}

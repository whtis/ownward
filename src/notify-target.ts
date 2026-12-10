// 通知目标定位纯逻辑：把各类事件（任务 / 会话 / 主助手事卡 / 协作室 / 审批 / 报告草稿 / 定时排期）
// 归一化为稳定的站内相对路由（route）与结构化目标字段，供 Web 通知卡、通知流、浏览器 Notification、
// macOS 原生通知（UNUserNotificationCenter）及移动端统一跳转，避免硬编码 localhost 或丢目标。
import { workbenchUrl } from "./util.ts";

export interface NotifyTarget {
  /** 站内相对路由（/?tab=...），跨 origin / 远程访问 / 客户端通用 */
  route?: string;
  taskId?: string;
  sessionId?: string;
  /** 主助手事项卡片根 ID（对应 ?tab=work&item=as:<threadId>） */
  threadId?: string;
  /** 协作室 ID（对应 ?tab=work&item=room:<roomId>） */
  roomId?: string;
  /** 待审批 / 拍板 Decision ID */
  decisionId?: string;
}

const cleanId = (v: unknown, max = 160): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
};

/** 校验并规范化站内相对路由：只放行 `/?...` 或 `?tab=...` 形态，拒绝协议相对 `//`、外链与 `..` */
export function normalizeInternalRoute(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let s = raw.trim();
  if (!s) return undefined;
  if (s.startsWith("?")) s = `/${s}`;
  if (!s.startsWith("/?") || s.startsWith("//")) return undefined;
  if (/[\r\n\0]/.test(s)) return undefined;
  let u: URL;
  try { u = new URL(s, "http://ownward.local"); } catch { return undefined; }
  if (u.origin !== "http://ownward.local" || (u.pathname !== "/" && u.pathname !== "/index.html")) return undefined;
  return u.search ? `/${u.search}` : undefined;
}

export function taskRoute(taskId: string): string {
  return `/?tab=work&item=${encodeURIComponent(taskId)}`;
}

export function assistantCardRoute(threadId: string): string {
  return `/?tab=work&item=${encodeURIComponent(`as:${threadId}`)}`;
}

export function roomRoute(roomId: string): string {
  return `/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}`;
}

export function todayDraftRoute(jobId: string, date: string): string {
  return `/?tab=today&draft=${encodeURIComponent(`${jobId}:${date}`)}`;
}

export function shiftCalendarRoute(jobId?: string): string {
  return jobId
    ? `/?tab=today&todayView=calendar&item=${encodeURIComponent(jobId)}`
    : "/?tab=today&todayView=calendar";
}

/** 从 ownward:// 深链推出站内相对路由 */
export function routeFromAppLink(raw: string): string | undefined {
  const s = raw.trim();
  if (!/^ownward:\/\//i.test(s)) return undefined;
  let u: URL;
  try { u = new URL(s); } catch { return undefined; }
  const host = u.host.toLowerCase();
  const rawPath = u.pathname.replace(/^\/+|\/+$/g, "");
  const safeDecode = (v: string): string | null => {
    try { return decodeURIComponent(v); } catch { return null; }
  };
  if (host === "today") {
    const draft = (u.searchParams.get("draft") || "").trim();
    return draft ? `/?tab=today&draft=${encodeURIComponent(draft)}` : "/?tab=today";
  }
  if (host === "assistant") {
    const tid = (u.searchParams.get("threadId") || safeDecode(rawPath) || "").trim();
    return tid ? assistantCardRoute(tid) : "/?tab=work&item=assistant";
  }
  if (host === "room") {
    const rid = safeDecode(rawPath)?.trim();
    return rid ? roomRoute(rid) : undefined;
  }
  if (host === "item") {
    const id = safeDecode(rawPath)?.trim();
    if (!id) return undefined;
    const view = (u.searchParams.get("view") || "").trim();
    const extra = view === "process" ? "&drawer=process" : "";
    return `/?tab=work&item=${encodeURIComponent(id)}${extra}`;
  }
  if (host === "decision") {
    const id = safeDecode(rawPath)?.trim();
    if (!id) return undefined;
    const colon = id.indexOf(":");
    if (colon <= 0) return undefined;
    return taskRoute(id.slice(0, colon));
  }
  if (["work", "roles", "notes", "plugins", "settings"].includes(host)) {
    const q = new URLSearchParams([["tab", host]]);
    for (const [k, v] of u.searchParams) if (k !== "tab") q.append(k, v);
    return `/?${q.toString()}`;
  }
  return undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WORKBENCH_QUERY_KEYS = ["tab", "item", "session", "draft", "vet", "path", "field", "todayView", "threadId", "roomId"] as const;

/** 从工作台 URL（含配置的外网地址、localhost 或相对路由）提取规范站内相对路由；外部链接（GitHub/飞书会议等）返回 undefined */
export function extractWorkbenchRoute(rawUrl: unknown, configuredBase?: string): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const s = rawUrl.trim();
  if (!s) return undefined;
  const rel = normalizeInternalRoute(s);
  if (rel) return rel;
  if (/^ownward:\/\//i.test(s)) return routeFromAppLink(s);
  if (!/^https?:\/\//i.test(s)) return undefined;
  let u: URL;
  try { u = new URL(s); } catch { return undefined; }
  const isRootPath = u.pathname === "/" || u.pathname === "/index.html";
  if (!isRootPath) return undefined;
  const hasWorkbenchParam = WORKBENCH_QUERY_KEYS.some((k) => u.searchParams.has(k));
  if (!hasWorkbenchParam) return undefined;

  let matchesBase = LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  if (!matchesBase && configuredBase) {
    try {
      const b = new URL(configuredBase);
      matchesBase = u.origin.toLowerCase() === b.origin.toLowerCase();
    } catch { /* ignore */ }
  }
  if (!matchesBase) return undefined;

  const q = new URLSearchParams(u.searchParams);
  const sess = (q.get("session") || "").trim();
  if (sess && !q.get("item")) {
    q.delete("session");
    q.set("item", sess);
    if (!q.get("tab") || q.get("tab") === "tasks") q.set("tab", "work");
  }
  const threadId = (q.get("threadId") || "").trim();
  if (threadId && (!q.get("item") || q.get("item") === "assistant")) {
    q.delete("threadId");
    q.set("tab", "work");
    q.set("item", `as:${threadId}`);
  }
  const roomId = (q.get("roomId") || "").trim();
  if (roomId && !q.get("item")) {
    q.delete("roomId");
    q.set("tab", "work");
    q.set("item", `room:${roomId}`);
  }
  if (!q.get("tab") && q.get("item")) q.set("tab", "work");
  return `/?${q.toString()}`;
}

/** 归一化通知目标：补齐结构化 ID、站内 route 与外链/兜底 link（纯逻辑，不写磁盘） */
export function resolveNotifyTarget(input: NotifyTarget & {
  link?: string;
  actions?: readonly { text: string; url: string; primary?: boolean }[];
}, baseUrl?: string): NotifyTarget & { link?: string } {
  const taskId = cleanId(input.taskId);
  const sessionId = cleanId(input.sessionId);
  const threadId = cleanId(input.threadId);
  const roomId = cleanId(input.roomId);
  const decisionId = cleanId(input.decisionId);

  const configuredBase = baseUrl ?? workbenchUrl("/");
  const explicitRoute = normalizeInternalRoute(input.route);
  const derivedFromIds = roomId
    ? roomRoute(roomId)
    : threadId
      ? assistantCardRoute(threadId)
      : taskId
        ? taskRoute(taskId)
        : sessionId
          ? taskRoute(sessionId)
          : undefined;

  const actionUrl = input.actions?.find((a) => a.primary && a.url)?.url || input.actions?.[0]?.url;
  const fromLink = extractWorkbenchRoute(input.link, configuredBase)
    || extractWorkbenchRoute(actionUrl, configuredBase);

  const buildLink = (rel: string): string => {
    if (!baseUrl) return workbenchUrl(rel);
    return `${baseUrl.replace(/\/+$/, "")}${rel.startsWith("/") ? rel : `/${rel}`}`;
  };
  const route = explicitRoute || derivedFromIds || fromLink;
  const link = (typeof input.link === "string" && input.link.trim())
    ? input.link.trim()
    : (typeof actionUrl === "string" && actionUrl.trim())
      ? actionUrl.trim()
      : route
        ? buildLink(route)
        : undefined;

  return {
    ...(route ? { route } : {}),
    ...(link ? { link } : {}),
    ...(taskId ? { taskId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(roomId ? { roomId } : {}),
    ...(decisionId ? { decisionId } : {}),
  };
}

// 与 daemon 通信：JSON 请求 + SSE。错误按来源分类往上抛，不吞——界面要能说清是「连不上」还是「被拒」还是「服务端坏了」。
import { sseRetryDelayMs } from "./backoff.ts";
import { desktopBridge, isRemoteDesktopClient } from "./desktop-bridge.ts";

export type ApiErrorKind =
  | "network"   // fetch 本身失败：daemon 没起、断网
  | "auth"      // 401 / 403：远程模式没带令牌、Host/Origin 校验没过
  | "http"      // 其余非 2xx
  | "parse"     // 2xx 但不是合法 JSON
  | "aborted";  // 调用方主动取消

export class ApiError extends Error {
  constructor(
    readonly kind: ApiErrorKind,
    message: string,
    readonly status = 0,
    readonly path = "",
    readonly body = "",
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, { credentials: "same-origin", ...init });
  } catch (e) {
    if ((e as { name?: string })?.name === "AbortError") throw new ApiError("aborted", "请求已取消", 0, path);
    throw new ApiError("network", `连不上 daemon：${(e as Error)?.message || e}`, 0, path);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    // 服务端的 JSON 错误一般带 msg；纯文本错误（invalid host / csrf blocked）原样带上
    let msg = text.slice(0, 300);
    try { const j = JSON.parse(text) as { msg?: string; error?: string }; msg = j.msg || j.error || msg; } catch { /* 非 JSON */ }
    const kind: ApiErrorKind = res.status === 401 || res.status === 403 ? "auth" : "http";
    if (res.status === 401 && isRemoteDesktopClient()) {
      desktopBridge()?.post?.("authExpired");
    }
    throw new ApiError(kind, `${res.status} ${msg || res.statusText}`.trim(), res.status, path, text);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiError("parse", `响应不是 JSON（${path}）`, res.status, path, text.slice(0, 300));
  }
}

export function getJSON<T>(path: string, init: RequestInit = {}): Promise<T> {
  return request<T>(path, { ...init, method: "GET" });
}

export function postJSON<T>(path: string, body: unknown, init: RequestInit = {}): Promise<T> {
  return request<T>(path, {
    ...init,
    method: init.method || "POST",
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body ?? {}) }),
  });
}

/** POST / PATCH / DELETE 的结果不抛：界面要的是「做成了没有、没做成为什么」，而服务端的拒绝（409 QUEUE_ITEM_GONE、403 输入权不在这）
 *  本来就带 JSON 信封 { ok:false, msg, errorCode }。网络断 / 不是 JSON 也折成同一个形状，msg 说人话（规则 9：不吞成「成功」）。 */
export type PostResult<T> = (T & { ok: true }) | (Partial<T> & { ok: false; msg: string; errorCode?: string; code?: string; status: number });
export async function postResult<T extends object = Record<string, unknown>>(path: string, body: unknown, method: "POST" | "PATCH" | "DELETE" = "POST"): Promise<PostResult<T>> {
  try {
    const r = await (method === "DELETE" ? request<T & { ok?: boolean; msg?: string }>(path, { method }) : postJSON<T & { ok?: boolean; msg?: string }>(path, body, { method }));
    if (r && (r as { ok?: boolean }).ok === false) return { ...(r as Partial<T>), ok: false, msg: String((r as { msg?: string }).msg || "没办成"), status: 200, errorCode: (r as { errorCode?: string }).errorCode, code: (r as { code?: string }).code };
    return { ...(r as T), ok: true } as T & { ok: true };
  } catch (e) {
    const err = e as ApiError;
    let env: Record<string, any> = {};
    try { const j = JSON.parse(err.body || "{}"); if (j && typeof j === "object" && !Array.isArray(j)) env = j; } catch { /* 纯文本错误 */ }
    return { ...(env as Partial<T>), ok: false, msg: String(env.msg || err.message || e), errorCode: env.errorCode, code: env.code, status: err.status || 0 };
  }
}

/** 客户端幂等键：crypto.randomUUID 只在安全上下文里有（远程模式走局域网 http 时没有），退回随机串 */
export function mutationId(): string {
  try { if (typeof crypto?.randomUUID === "function") return crypto.randomUUID(); } catch { /* 非安全上下文 */ }
  return `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

/* ============ SSE ============ */

export const SSE_EVENTS = ["state", "feed", "tasks", "inbox", "work", "decision", "onboarding"] as const;
export type SseEvent = (typeof SSE_EVENTS)[number];

export type LiveStatus = { ok: boolean; retries: number; retryInMs: number; retryAt?: number };

export type EventHandlers = {
  [K in SseEvent]?: (data: unknown) => void;
} & { status?: (s: LiveStatus) => void };

/** 连 /api/events；断线按 3s×n 封顶 30s 重连（同旧 web）。返回关闭函数。 */
export function connectEvents(handlers: EventHandlers, url = "/api/events"): () => void {
  let current: EventSource | null = null;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const open = () => {
    if (closed) return;
    const es = new EventSource(url, { withCredentials: true });
    current = es;
    es.addEventListener("open", () => {
      if (current !== es) return;
      retries = 0;
      handlers.status?.({ ok: true, retries: 0, retryInMs: 0 });
    });
    for (const name of SSE_EVENTS) {
      es.addEventListener(name, (ev) => {
        if (current !== es) return;
        let data: unknown;
        try { data = JSON.parse((ev as MessageEvent<string>).data); }
        catch (e) { console.error(`[ownward-next] SSE ${name} 帧不是 JSON`, e); return; }
        handlers[name]?.(data);
      });
    }
    es.onerror = () => {
      if (current !== es) return;
      es.close();
      current = null;
      if (closed) return;
      retries++;
      const wait = sseRetryDelayMs(retries);
      // 侧栏切换宽窄或重新挂载时仍从同一重试时刻倒计时。
      handlers.status?.({ ok: false, retries, retryInMs: wait, retryAt: Date.now() + wait });
      timer = setTimeout(open, wait);
    };
  };

  open();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    current?.close();
    current = null;
  };
}

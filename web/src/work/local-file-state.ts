// 对话本地文件弹窗状态与 API 快捷动作（预览 / 默认应用打开 / 在访达中显示 / 下载 / 复制路径）。
// 独立于 LocalFileDialog.tsx 保持极简，供 work/bits.tsx 与 LocalFileDialog.tsx 引用。
import { desktopBridge } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
export { closeLocalFile, localFileModal, openLocalFile, parseLocalLineAttr, type LocalFileTarget } from "./local-file-modal.ts";

export function isWinHost(): boolean {
  const p = daemonState.value?.platform;
  return typeof p === "string" && p ? p === "win32" : desktopBridge()?.platform === "windows";
}

export type LocalFileKind = "markdown" | "json" | "text" | "image" | "pdf" | "archive" | "binary" | "directory";

export interface LocalFileInfoDto {
  path: string;
  displayPath: string;
  name: string;
  dir: string;
  ext: string;
  kind: LocalFileKind;
  mime: string;
  bytes: number;
  mtime: number;
  isDirectory: boolean;
  canPreview: boolean;
  canDownload: boolean;
  canReveal: boolean;
  canOpen: boolean;
  openBlockedReason?: string;
  lineStart?: number;
  lineEnd?: number;
}

export type LocalFilePreviewDto =
  | { ok: true; mode: "markdown" | "json" | "text"; info: LocalFileInfoDto; content: string; truncated: boolean; totalBytes: number; shownBytes: number }
  | { ok: true; mode: "image"; info: LocalFileInfoDto; imageUrl: string }
  | { ok: true; mode: "binary" | "directory"; info: LocalFileInfoDto };

export type LocalFileApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code?: string; msg: string };

export function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function shouldRetrySessionRefresh(status: number, body: { code?: string; errorCode?: string; msg?: string }): boolean {
  if (status === 401 && (body.code === "SESSION_EXPIRED" || body.code === "SESSION_REQUIRED")) return true;
  if (status === 403 && body.errorCode === "HUMAN_ONLY" && typeof body.msg === "string"
    && (body.msg.includes("页面会话已失效") || body.msg.includes("ownward_ui_session"))) {
    return true;
  }
  return false;
}

/** 调 /api/local-files/*；若 daemon 重启导致旧页面 ui_session 失效，自动同源刷新一次会话 cookie 后重试一次。 */
export async function fetchLocalFileApi<T>(url: string, init: RequestInit = {}): Promise<LocalFileApiResult<T>> {
  const once = async (): Promise<{ res?: Response; text: string; netErr?: string }> => {
    try {
      const res = await fetch(url, { credentials: "same-origin", ...init });
      const text = await res.text().catch(() => "");
      return { res, text };
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") return { text: "", netErr: "ABORTED" };
      return { text: "", netErr: (e as Error)?.message || String(e) };
    }
  };

  let attempt = await once();
  if (attempt.netErr === "ABORTED") return { ok: false, status: 0, code: "ABORTED", msg: "请求已取消" };
  if (!attempt.res) return { ok: false, status: 0, code: "NETWORK", msg: `连不上 daemon：${attempt.netErr}` };

  const parseBody = (text: string): Record<string, unknown> => {
    try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
  };

  let res = attempt.res;
  let body = parseBody(attempt.text);
  if (!res.ok && shouldRetrySessionRefresh(res.status, body as { code?: string; errorCode?: string; msg?: string })) {
    try {
      await fetch("/", { credentials: "same-origin", cache: "no-store", signal: init.signal });
      attempt = await once();
      if (attempt.netErr === "ABORTED") return { ok: false, status: 0, code: "ABORTED", msg: "请求已取消" };
      if (!attempt.res) return { ok: false, status: 0, code: "NETWORK", msg: `连不上 daemon：${attempt.netErr}` };
      res = attempt.res;
      body = parseBody(attempt.text);
    } catch { /* 刷新失败则保留原错误 */ }
  }

  if (!res.ok || body.ok === false) {
    const msg = typeof body.msg === "string" && body.msg.trim()
      ? body.msg.trim()
      : (attempt.text.trim().slice(0, 200) || res.statusText || "操作失败");
    return {
      ok: false,
      status: res.status,
      code: typeof body.code === "string" ? body.code : typeof body.errorCode === "string" ? body.errorCode : undefined,
      msg,
    };
  }
  return { ok: true, data: body as T };
}

export async function copyLocalFilePath(path: string): Promise<boolean> {
  const clean = String(path || "").trim();
  if (!clean) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      toast(t("已复制路径"));
      return true;
    }
  } catch { /* 非安全上下文或剪贴板被拒时退回 execCommand */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = clean;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand?.("copy") === true;
    ta.remove();
    if (ok) {
      toast(t("已复制路径"));
      return true;
    }
  } catch { /* 兜底失败 */ }
  toast(t("复制路径失败"), "bad");
  return false;
}

export async function downloadLocalFile(path: string, fallbackName?: string): Promise<boolean> {
  const probe = await fetchLocalFileApi<{ ok: true; info: LocalFileInfoDto }>(
    `/api/local-files/info?path=${encodeURIComponent(path)}`,
  );
  if (!probe.ok) {
    toast(t(probe.msg), "bad");
    return false;
  }
  if (!probe.data.info.canDownload) {
    toast(t(isWinHost() ? "不支持直接下载目录，请在资源管理器中查看" : "不支持直接下载目录，请在访达中查看"), "bad");
    return false;
  }
  const a = document.createElement("a");
  a.href = `/api/local-files/download?path=${encodeURIComponent(probe.data.info.path)}`;
  a.download = probe.data.info.name || fallbackName || "download";
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  return true;
}

export async function revealLocalFile(path: string): Promise<boolean> {
  const res = await fetchLocalFileApi<{ ok: true; msg?: string }>("/api/local-files/reveal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    toast(t(res.msg), "bad");
    return false;
  }
  toast(t(res.data.msg || (isWinHost() ? "已在资源管理器中显示" : "已在访达中显示")));
  return true;
}

export async function openLocalFileExternal(path: string): Promise<boolean> {
  const res = await fetchLocalFileApi<{ ok: true; msg?: string }>("/api/local-files/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  if (!res.ok) {
    toast(t(res.msg), "bad");
    return false;
  }
  toast(t(res.data.msg || "已用默认应用打开"));
  return true;
}

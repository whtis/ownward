// 「全部」模式额外要的几份列表：已归档会话、旁观的 CC / Codex 会话、随便问的历史。只在「全部」模式（或打开了其中一项）时拉，
// 5 秒内不重复拉（三条都要读盘：cc/sessions 扫 ~/.claude/projects 全量）。拉不到就留着上一份。
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { refreshRecent } from "../state/work.ts";
import type { CcSessionMeta, DevRecentItem } from "../types.ts";

export const archived = signal<DevRecentItem[]>([]);
export const ccSessions = signal<CcSessionMeta[] | null>(null);
export const ccSessionsError = signal("");
/** 「全部」里按时间排还是按角色收组（跟人走，存 localStorage） */
const VIEW_KEY = "ownward-next-all-view";
export type AllView = "time" | "role" | "project";
const readView = (): AllView => { try { const v = localStorage.getItem(VIEW_KEY); return v === "role" || v === "project" ? v : "time"; } catch { return "time"; } };
export const allView = signal<AllView>(readView());
export function setAllView(v: AllView) { allView.value = v; try { localStorage.setItem(VIEW_KEY, v); } catch { /* 存不住 */ } }

let ccAt = 0, ccRequest: Promise<void> | null = null;
export function refreshCcSessions(force = false): Promise<void> {
  if (ccRequest) return ccRequest;
  if (!force && ccSessions.value !== null && Date.now() - ccAt < 5_000) return Promise.resolve();
  ccRequest = getJSON<CcSessionMeta[]>("/api/cc/sessions").then((v) => {
    if (!Array.isArray(v)) throw new Error(t("会话读取失败"));
    ccSessions.value = v;
    ccSessionsError.value = "";
    ccAt = Date.now();
  }).catch((error) => { ccSessionsError.value = error instanceof Error ? error.message : String(error); })
    .finally(() => { ccRequest = null; });
  return ccRequest;
}

export function useCcSessions(visible = true) {
  useEffect(() => {
    if (!visible) return;
    const refresh = () => { if (!document.hidden) void refreshCcSessions(); };
    refresh();
    const timer = setInterval(refresh, 20_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [visible]);
}

let at = 0, inflight: Promise<void> | null = null;
export function refreshAllExtras(force = false): Promise<void> {
  if (inflight) return inflight;
  if (!force && Date.now() - at < 5_000) return Promise.resolve();
  const keep = <T,>(p: Promise<T>, ok: (v: T) => void) => p.then((v) => { if (Array.isArray(v)) ok(v); }, () => { /* 留着上一份 */ });
  inflight = Promise.all([
    keep(getJSON<DevRecentItem[]>("/api/dev/recent?archived=1"), (v) => { archived.value = v; }),
    refreshCcSessions(force),
  ]).then(() => { at = Date.now(); }).finally(() => { inflight = null; });
  return inflight;
}

/** 归档 / 恢复（旧 web rcArchive）：只改列表可见性，会话一字不动；有新活动会自动回到最近 */
export async function setArchived(id: string, restore: boolean) {
  const r = await postResult<{ msg?: string }>("/api/sessions/archive", { id, restore });
  toast(t(r.msg || (r.ok ? (restore ? "已恢复到会话" : "已归档") : "没办成")), r.ok ? "info" : "bad");
  await Promise.all([refreshAllExtras(true), refreshRecent(true)]);
}

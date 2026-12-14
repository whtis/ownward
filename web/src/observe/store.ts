// 旁观会话按可见性刷新。读失败时保留上一份列表。
import { signal } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { getJSON } from "../api.ts";
import { t } from "../i18n.ts";
import type { CcSessionMeta } from "../types.ts";

export const ccSessions = signal<CcSessionMeta[] | null>(null);
export const ccSessionsError = signal("");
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

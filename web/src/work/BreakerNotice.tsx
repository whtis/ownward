import { useRef, useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { formatTime } from "../time.ts";
import type { BreakerIncident } from "../types.ts";

export function BreakerNotice({ incident, refresh }: { incident: BreakerIncident; refresh: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const posting = useRef(false);
  const paused = incident.status === "paused";
  const retry = !paused && incident.retryAt ? t("预计 {0} 后可重试", formatTime(incident.retryAt)) : "";
  const restore = async () => {
    if (posting.current) return;
    posting.current = true;
    setPending(true);
    try {
      const result = await postResult<{ msg?: string }>("/api/action", { action: "breaker-reset", incidentId: incident.incidentId });
      toast(t(result.msg || (result.ok ? "已恢复后台 AI" : "恢复失败")), result.ok ? "info" : "bad");
      setConfirming(false);
      refresh();
    } finally {
      posting.current = false;
      setPending(false);
    }
  };
  return <div class="nx-composer-notice" data-kind="breaker">
    <span class="nx-composer-notice-text" role="status">
      <b>{t(paused ? "后台 AI 已暂停" : "后台 AI 暂时不可用")}</b>
      <span>{t(incident.reason)}{retry && <> · {retry}</>}</span>
      {paused && <span>{t("先解决上面的原因，再恢复后台 AI。")} {confirming && t("恢复会影响所有后台 AI 会话，排队的消息可能接着发送。")}</span>}
    </span>
    {paused && (confirming ? <span class="nx-composer-notice-actions">
      <button type="button" class="nx-btn sm ghost" disabled={pending} onClick={() => setConfirming(false)}>{t("取消")}</button>
      <button type="button" class="nx-btn sm" disabled={pending} onClick={() => void restore()}>{t("确认恢复")}</button>
    </span> : <button type="button" class="nx-btn sm" onClick={() => setConfirming(true)}>{t("恢复后台 AI")}</button>)}
  </div>;
}

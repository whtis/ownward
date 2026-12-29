import { useEffect, useId, useState } from "preact/hooks";
import type { LiveStatus } from "./api.ts";
import { t } from "./i18n.ts";

type SidebarSettingsProps = {
  slim?: boolean;
  active: boolean;
  shortcut: string;
  onOpen: () => void;
  status: LiveStatus;
  warning: string;
  denied: boolean;
  title: string;
};

// 只更新显示，实际重连仍由 connectEvents 管理。
function RetryDelay({ status }: { status: LiveStatus }) {
  const [, tick] = useState(0);
  const ms = status.retryAt == null ? status.retryInMs : status.retryAt - Date.now();
  const seconds = Math.ceil(ms / 1000);
  useEffect(() => {
    if (!status.retryAt || seconds <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), ms - (seconds - 1) * 1000);
    return () => clearTimeout(timer);
  }, [status.retryAt, seconds]);
  return <>{seconds > 0 ? t("断线 · {0} 秒后重连", seconds) : t("重连中")}</>;
}

export function SidebarSettings({ slim, active, shortcut, onOpen, status, warning, denied, title }: SidebarSettingsProps) {
  const id = useId();
  const retrying = !status.ok && status.retries > 0;
  const tone = denied || retrying ? "bad" : !status.ok ? "connecting" : warning ? "warn" : "ok";
  const description = retrying && !denied ? t("工作台已断开，正在重连") : title;
  const label = t(slim ? "设置" : "系统设置");
  return (
    <div class="nx-sidebar-settings" data-tone={tone}>
      <button type="button" class={slim ? "nx-slim-item" : "nx-nav-item"} data-nav-key="settings"
        data-on={active ? "true" : undefined} aria-current={active ? "page" : undefined}
        title={`${t("系统设置")} (${shortcut})`} aria-keyshortcuts={shortcut} aria-describedby={id} onClick={onOpen}>
        <span class="nx-settings-gear" title={description} aria-hidden="true">
          <svg class="nx-nav-ic" viewBox="0 0 20 20">
            <circle cx="10" cy="10" r="2.7" />
            <path d="M8.4 2h3.2l.6 2.1 1.6.9 2.1-.5 1.6 2.8L16 9v2l1.5 1.7-1.6 2.8-2.1-.5-1.6.9-.6 2.1H8.4l-.6-2.1-1.6-.9-2.1.5-1.6-2.8L4 11V9L2.5 7.3l1.6-2.8 2.1.5 1.6-.9z" />
          </svg>
        </span>
        <span>{label}</span>
      </button>
      {/* 保留读屏状态，避免逐秒播报倒计时。 */}
      <span id={id} class="nx-connection-description" role="status">{description}</span>
      {(denied || retrying || warning) && (
        <span class="nx-connection-detail" title={description} aria-hidden="true">
          {denied ? t("无访问权限") : retrying ? <RetryDelay status={status} /> : warning}
        </span>
      )}
    </div>
  );
}

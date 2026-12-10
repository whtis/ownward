// 通知卡（右上角，最多叠 3 张，8s 自己消失）。站内目标整张可点 SPA 直达具体会话/事卡；外链新窗口打开；无目标的点了收起。
import { t } from "../i18n.ts";
import { formatTime } from "../time.ts";
import { dismissNotify, notifyToasts, openFeedTarget } from "./notify.ts";

export function NotifyHost() {
  const list = notifyToasts.value;
  if (!list.length) return null;
  return (
    <div class="nx-notify" role="region" aria-label={t("通知")} aria-live="polite">
      {list.map((n) => (
        <div class="nx-notify-card" key={n.key}>
          {n.target?.kind === "internal"
            ? (
              <a
                class="nx-notify-body"
                href={n.url}
                onClick={(e) => {
                  dismissNotify(n.key);
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  openFeedTarget(n.target);
                }}
              >
                <NotifyText n={n} />
              </a>
            )
            : n.url
              ? <a class="nx-notify-body" href={n.url} target="_blank" rel="noopener" onClick={() => dismissNotify(n.key)}><NotifyText n={n} /></a>
              : <button type="button" class="nx-notify-body" onClick={() => dismissNotify(n.key)}><NotifyText n={n} /></button>}
          <button type="button" class="nx-notify-x" aria-label={t("关闭")} onClick={() => dismissNotify(n.key)}>×</button>
        </div>
      ))}
    </div>
  );
}

function NotifyText({ n }: { n: { text: string; source: string; ts: string } }) {
  return <>
    <span class="nx-notify-meta">{n.source}{n.ts ? ` · ${formatTime(n.ts, "time")}` : ""}</span>
    <span class="nx-notify-text">{n.text}</span>
  </>;
}

import { t } from "../i18n.ts";
import { ageOf, StatusGlyph } from "../work/ListRows.tsx";
import { headlineOf, rowStatus } from "../work/list-model.ts";
import { sessionPreview } from "./model.ts";
import type { WorkspaceSession } from "./types.ts";

export function SessionRow({ entry, current, selected, onOpen }: {
  entry: WorkspaceSession; current?: boolean; selected?: boolean; onOpen: (id: string) => void;
}) {
  const { item, row } = entry;
  const status = rowStatus(item);
  const exitCode = row?.exitCode;
  const launchFailed = item.unjudged && !row?.uncertain && row?.status === "exited" && exitCode != null && exitCode !== 0;
  const statusLabel = launchFailed ? t("失败：退出码 {0}", exitCode) : t(status.text);
  const preview = sessionPreview(statusLabel, item.reason || item.conclusion);
  const failed = !!(item.failed || launchFailed);
  return (
    <button type="button" class="nx-rw-session nx-row" data-id={item.id} data-status={row?.status || item.column}
      data-on={selected ? "true" : undefined} aria-current={current ? "true" : undefined} onClick={() => onOpen(item.id)}>
      <div class="nx-rw-session-main">
        <div class="nx-rw-session-title">
          <StatusGlyph it={item} />
          <span class="nx-rw-session-name">{headlineOf(item)}</span>
          {row?.archived && <span class="nx-tag nx-rw-session-arch">{t("已归档")}</span>}
          <time class="mono">{ageOf(row?.lastAt ?? item.lastAt)}</time>
        </div>
        {(preview.status || preview.summary) && (
          <div class="nx-rw-session-sub" data-failed={failed ? "true" : undefined}>
            {preview.status && (
              <span class="nx-rw-session-status" data-tone={launchFailed ? "bad" : status.tone}>
                {preview.status}
              </span>
            )}
            {preview.status && preview.summary && <span class="nx-rw-session-sep" aria-hidden="true">·</span>}
            {preview.summary && <span class="nx-rw-session-sum">{preview.summary}</span>}
          </div>
        )}
      </div>
      <svg class="nx-rw-session-chev" viewBox="0 0 20 20" aria-hidden="true"><path d="m7.5 5 5 5-5 5" /></svg>
    </button>
  );
}

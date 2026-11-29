import { t } from "../i18n.ts";
import { ageOf, StatusGlyph } from "../work/ListRows.tsx";
import { headlineOf, rowStatus } from "../work/list-model.ts";
import type { WorkspaceSession } from "./types.ts";

export function SessionRow({ entry, current, selected, onOpen }: {
  entry: WorkspaceSession; current?: boolean; selected?: boolean; onOpen: (id: string) => void;
}) {
  const { item, row } = entry;
  const status = rowStatus(item);
  const exitCode = row?.exitCode;
  const launchFailed = item.unjudged && !row?.uncertain && row?.status === "exited" && exitCode != null && exitCode !== 0;
  const summary = item.reason || item.conclusion;
  return <button type="button" class="nx-rw-session nx-row" data-id={item.id} data-status={row?.status || item.column}
    data-on={selected ? "true" : undefined} aria-current={current ? "true" : undefined} onClick={() => onOpen(item.id)}>
    <div class="nx-rw-session-title"><StatusGlyph it={item} /><span>{headlineOf(item)}</span><time>{ageOf(row?.lastAt ?? item.lastAt)}</time></div>
    <div class="nx-rw-session-sub" data-failed={item.failed || launchFailed ? "true" : undefined}>
      {row?.archived && <span>{t("已归档")} · </span>}
      <span class="nx-rw-session-status" data-tone={launchFailed ? "bad" : status.tone}>
        {launchFailed ? t("失败：退出码 {0}", exitCode) : t(status.text)}
      </span>{summary ? ` · ${summary}` : ""}
    </div>
  </button>;
}

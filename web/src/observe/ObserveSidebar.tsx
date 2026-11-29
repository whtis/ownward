import { t } from "../i18n.ts";
import { tasks } from "../state.ts";
import { observeRows } from "./all-model.ts";
import { ConversationRow } from "./ConversationRow.tsx";
import { ccSessions, ccSessionsError, refreshCcSessions, useCcSessions } from "./store.ts";

export function ObserveSidebar({ selected, onOpen, visible }: { selected: string | null; onOpen: (id: string) => void; visible: boolean }) {
  const sessions = ccSessions.value, error = ccSessionsError.value;
  const rows = observeRows(sessions || [], tasks.value);
  useCcSessions(visible);

  return <>
    {error && <div class="nx-rw-notice" role="status">
      {t(sessions ? "列表可能过期：{0}" : "会话列表没拉到：{0}", error)}{" "}
      <button type="button" class="nx-link" onClick={() => void refreshCcSessions(true)}>{t("重试")}</button>
    </div>}
    {!error && !rows.length && <div class="nx-rw-loading" role="status">{t(sessions ? "没有外部会话" : "正在载入…")}</div>}
    {!!rows.length && <div class="nx-grp-body" role="listbox" aria-label={t("旁观的外部会话")}>
      {rows.map((row) => <ConversationRow key={row.key} r={row} on={selected === row.key} onOpen={() => onOpen(row.key)} />)}
    </div>}
  </>;
}

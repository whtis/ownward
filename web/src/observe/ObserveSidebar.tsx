import { t } from "../i18n.ts";
import { tasks } from "../state.ts";
import { observeRows } from "./all-model.ts";
import { ConversationRow } from "./ConversationRow.tsx";
import { ccSessions, ccSessionsError, refreshCcSessions, useCcSessions } from "./store.ts";

export function ObserveSidebar({ selected, onOpen, visible, roleId }: { selected: string | null; onOpen: (id: string) => void; visible: boolean; roleId?: string }) {
  const sessions = ccSessions.value, error = ccSessionsError.value;
  const rows = observeRows(roleId ? (sessions || []).filter((s) => s.roleId === roleId) : sessions || [], tasks.value);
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

export function RoleObservations({ roleId, onOpen }: { roleId: string; onOpen: (id: string) => void }) {
  const sessions = ccSessions.value;
  const count = observeRows((sessions || []).filter((s) => s.roleId === roleId), tasks.value).length;
  return (
    <section class="nx-rl-block nx-rc-obs" aria-label={t("外部会话")} data-role-observe={roleId}>
      <div class="nx-rl-sec-h">
        <div class="nx-rl-sec-title">
          <span class="nx-rl-sec-bar" aria-hidden="true" />
          <h2>{t("外部会话")}</h2>
          {count > 0 && <span class="nx-rl-sec-cnt mono">{count}</span>}
        </div>
      </div>
      <div class="nx-rl-panel nx-rc-obs-panel">
        <ObserveSidebar roleId={roleId} selected={null} visible onOpen={onOpen} />
      </div>
    </section>
  );
}

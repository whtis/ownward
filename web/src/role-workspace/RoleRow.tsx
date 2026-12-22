import { t } from "../i18n.ts";
import { botForRole } from "../lark/bots-store.ts";
import { ageOf } from "../work/ListRows.tsx";
import { avatarChar } from "../work/list-model.ts";
import { ASSISTANT, UNASSIGNED, attentionFor, cleanPreviewText, roleAvatarColor } from "./model.ts";
import type { WorkspaceRole } from "./types.ts";

export function RoleRow({ role, selected, onClick, onAttention }: { role: WorkspaceRole; selected: boolean; onClick: () => void; onAttention: (id: string) => void }) {
  const summary = role.summary, attention = attentionFor(role);
  const boundBot = role.role?.id ? botForRole(role.role.id) : null;
  const rawSub = role.key === ASSISTANT ? t("交代事情、了解进展") : summary?.last || role.role?.description || (role.key === UNASSIGNED ? t("没有绑定角色的工作") : t("还没有会话"));
  const sub = cleanPreviewText(rawSub) || rawSub;
  return (
    <div class="nx-rw-role-wrap" data-role-key={role.key}>
      <button type="button" class="nx-rw-role" data-nav-row data-on={selected ? "true" : undefined} aria-current={selected ? "true" : undefined} onClick={onClick}>
        <span class={`nx-av ${role.key === ASSISTANT ? "assistant" : "nx-rw-av"}`} style={`--c:${roleAvatarColor(role)}`}>
          {role.key === ASSISTANT ? <img class="nx-av-img" src="/achai.png" alt="" width="32" height="32" /> : avatarChar(role.name)}
          {!attention && (summary?.running || 0) > 0 && <i class="nx-av-dot" />}
        </span>
        <span class="nx-rw-role-content">
          <span class="nx-rw-role-top">
            <strong>{role.name}{boundBot?.enabled && <span class="nx-lb-tag" title={t("已绑定飞书机器人：{0}", boundBot.label || boundBot.profile)}>{t("飞书")}</span>}</strong>
            <time>{summary?.lastAt ? ageOf(summary.lastAt) : ""}</time>
          </span>
          <span class="nx-rw-role-sub">
            {role.role?.status === "archived" || role.historical ? `${t("历史")} · ` : ""}{sub}
          </span>
        </span>
      </button>
      {attention && (
        <button type="button" class="nx-rw-attention" aria-label={t("{0} 有 {1} 件事需要你，打开待处理会话", role.name, attention.count)} title={t("{0} 件事需要你", attention.count)} onClick={() => onAttention(attention.taskId)}>
          <span>{attention.count > 99 ? "99+" : attention.count}</span>
        </button>
      )}
    </div>
  );
}

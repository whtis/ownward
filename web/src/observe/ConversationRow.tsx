import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { ageText } from "../time.ts";
import { Avatar } from "../work/bits.tsx";
import { defaultView, roleColor } from "../work/list-model.ts";
import { RoleAv } from "../roles/bits.tsx";
import { PinMark, pinEntry } from "../work/gaps.tsx";
import { MoreMenu } from "../MoreMenu.tsx";
import { isPinned } from "../work/task-actions.ts";
import { setArchived } from "./store.ts";
import { assistantName, assistantInitial } from "../state/assistant-name.ts";
import type { AllRow } from "./all-model.ts";

/** 「全部」里点的行：来处记成「全部」（手机上 Esc / ‹ 回这一页；桌面列表一直在，不显示） */
function open(r: AllRow) {
  navigate({ tab: "work", item: r.key, view: r.item ? defaultView(r.item) : null, turn: null }, { via: "全部" });
}

/** 能置顶的行：看板 / 归档的会话按 task，旁观的按 cc；主助手、随便问不能置顶 */
function pinRef(r: AllRow): { kind: "task" | "cc"; ref: string; project?: string; title?: string; cwd?: string } | null {
  if (r.kind === "cc") return { kind: "cc", ref: r.key.slice(3), project: r.project, title: r.title, cwd: r.cwd };
  if (r.item) { const ref = r.item.links?.sessionId || (r.item.kind === "task" ? r.item.id : ""); return ref && r.item.kind !== "pr" && r.item.kind !== "ask" ? { kind: "task", ref, project: r.project, title: r.title } : null; }
  return null;
}

export function ConversationRow({ r, on, onOpen = open }: { r: AllRow; on: boolean; onOpen?: (r: AllRow) => void }) {
  const pin = pinRef(r);
  const av = r.item ? <Avatar item={r.item} size={32} live={r.live} />
    : r.kind === "assistant" ? <RoleAv name={assistantInitial()} kind="assistant" size={32} />
    : <RoleAv name={r.who} color={roleColor(undefined, r.project)} size={32} />;
  return (
    <div class="nx-row" role="option" aria-selected={on} aria-current={on ? "true" : undefined} tabIndex={0} data-on={on ? "true" : undefined} data-kind={r.kind} data-observation-id={r.kind === "cc" ? r.key : undefined}
      onClick={() => onOpen(r)} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(r); } }}>
      {av}
      <div class="nx-row-body">
        <div class="nx-row-l1">{pin && isPinned(pin.kind, pin.ref) && <PinMark />}<span class="nx-row-title">{r.kind === "assistant" ? assistantName() : r.title}</span>{r.tag && <span class="nx-tag">{t(r.tag)}</span>}</div>
        <div class="nx-row-l2"><span class="nx-row-who">{r.kind === "assistant" ? r.title : r.who}</span>{r.lastAt ? <span class="mono">{ageText(r.lastAt, Date.now(), t)}</span> : null}</div>
        <div class="nx-row-l3" data-tone={r.tone || undefined}><span class="nx-row-dot" aria-hidden="true" /><span class="nx-row-st">{t(r.status)}</span></div>
      </div>
      {r.restoreId && <button type="button" class="nx-row-seen" title={t("恢复到会话")} onClick={(e) => { e.stopPropagation(); void setArchived(r.restoreId!, true); }}>{t("恢复")}</button>}
      {pin && <MoreMenu entries={[pinEntry(pin)]} />}
    </div>
  );
}

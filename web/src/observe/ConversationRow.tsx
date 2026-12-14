import { t } from "../i18n.ts";
import { ageText } from "../time.ts";
import { roleColor } from "../work/list-model.ts";
import { RoleAv } from "../roles/bits.tsx";
import { PinMark, pinEntry } from "../work/gaps.tsx";
import { MoreMenu } from "../MoreMenu.tsx";
import { isPinned } from "../work/task-actions.ts";
import type { ObserveRow } from "./model.ts";

export function ConversationRow({ r, on, onOpen }: { r: ObserveRow; on: boolean; onOpen: () => void }) {
  const ref = r.key.slice(3);
  const pin = { kind: "cc" as const, ref, project: r.project, title: r.title, cwd: r.cwd };
  return (
    <div class="nx-row" role="option" aria-selected={on} aria-current={on ? "true" : undefined} tabIndex={0} data-on={on ? "true" : undefined} data-kind="cc" data-observation-id={r.key}
      onClick={() => onOpen()} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); onOpen(); } }}>
      <RoleAv name={r.who} color={roleColor(undefined, r.project)} size={32} />
      <div class="nx-row-body">
        <div class="nx-row-l1">{isPinned("cc", ref) && <PinMark />}<span class="nx-row-title">{r.title}</span>{r.tag && <span class="nx-tag">{t(r.tag)}</span>}</div>
        <div class="nx-row-l2"><span class="nx-row-who">{r.who}</span>{r.lastAt ? <span class="mono">{ageText(r.lastAt, Date.now(), t)}</span> : null}</div>
        <div class="nx-row-l3" data-tone={r.tone || undefined}><span class="nx-row-dot" aria-hidden="true" /><span class="nx-row-st">{t(r.status)}</span></div>
      </div>
      <MoreMenu entries={[pinEntry(pin)]} />
    </div>
  );
}

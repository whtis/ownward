// 页内确认：点一下按钮原地变成「一句提示 + 确定 / 取消」，不用 window.confirm（手机上那个框会把整页挡住，也没法写清后果）。
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";

export function ConfirmButton({ label, ask, onConfirm, cls = "nx-btn sm", okLabel, disabled, danger }: {
  label: ComponentChildren; ask: string; onConfirm: () => unknown; cls?: string; okLabel?: string; disabled?: boolean; danger?: boolean;
}) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  if (!open) return <button type="button" class={cls} disabled={disabled} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <span class="nx-confirm" role="group" aria-label={ask}>
      <span class="nx-confirm-q">{ask}</span>
      <button type="button" class={`nx-btn sm ${danger ? "danger" : "primary"}`} disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(); } finally { setBusy(false); setOpen(false); } }}>{okLabel || t("确定")}</button>
      <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => setOpen(false)}>{t("取消")}</button>
    </span>
  );
}

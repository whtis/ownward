// 原生 <dialog> 弹层共用小件：统一打开/关闭焦点处理（焦点落在容器本身，避免 showModal() 自动聚焦关闭键弹出粗蓝框）、
// 点击遮罩关闭（仅当按下与松开都在遮罩上，防止拖选文本误关）以及统一的 15px 纸墨风关闭图标键。
import { useRef } from "preact/hooks";
import { t } from "./i18n.ts";

export function openModalDialog(d: HTMLDialogElement) {
  if (!d.open) {
    try { d.showModal(); } catch { d.setAttribute("open", ""); }
  }
  d.focus({ preventScroll: true });
}

export function closeModalDialog(d: HTMLDialogElement) {
  if (!d.open) return;
  try { d.close(); } catch { d.removeAttribute("open"); }
}

export function useBackdropClose(ref: { current: HTMLDialogElement | null }, onClose: () => void, disabled = false) {
  const down = useRef(false);
  return {
    onMouseDown: (e: MouseEvent) => { down.current = e.target === ref.current; },
    onClick: (e: MouseEvent) => {
      const hit = down.current && e.target === ref.current;
      down.current = false;
      if (hit && !disabled) onClose();
    },
  };
}

export function DialogCloseButton({ disabled, onClick }: { disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" class="nx-dialog-x" disabled={disabled} aria-label={t("关闭")} onClick={onClick}>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
      <span class="nx-sr">{t("关闭")}</span>
    </button>
  );
}

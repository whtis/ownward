// 快捷键表（按 ? 打开；⌘K 面板里「快捷键表」同一个）。表在 shortcuts.ts，这里只画。焦点陷阱 / 回位由 a11y.ts 统一管
import { useEffect, useRef } from "preact/hooks";
import { DialogCloseButton } from "./dialog.tsx";
import { t } from "./i18n.ts";
import { SHORTCUTS, shortcutsOpen } from "./shortcuts.ts";

/** 键名里的限定词（「坞里 Enter」的「坞里」）：不是键帽 */
const isWord = (p: string) => /[\u3400-\u9fff]/.test(p);

export function ShortcutsDialog() {
  const dlg = useRef<HTMLDivElement>(null);
  const open = shortcutsOpen.value;
  useEffect(() => {
    if (!open) return;
    dlg.current?.focus({ preventScroll: true });
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); shortcutsOpen.value = false; } };
    addEventListener("keydown", esc, true);
    return () => removeEventListener("keydown", esc, true);
  }, [open]);
  if (!open) return null;
  return (
    <div class="nx-overlay nx-overlay-center" onClick={(e) => { if (e.target === e.currentTarget) shortcutsOpen.value = false; }}>
      <div ref={dlg} tabIndex={-1} class="nx-picker nx-keys" role="dialog" aria-modal="true" aria-labelledby="nx-keys-title">
        <div class="nx-picker-h"><b id="nx-keys-title">{t("快捷键")}</b><span class="nx-dim">{t("输入框里不触发")}</span><span class="nx-spacer" />
          <DialogCloseButton onClick={() => { shortcutsOpen.value = false; }} /></div>
        <dl class="nx-keys-list">
          {/* 键名里的中文词（「坞里 Enter」的「坞里」）是限定语，不画成键帽 */}
          {SHORTCUTS.map(([k, what]) => <div key={k} class="nx-keys-row"><dt>{k.split(" / ").map((x, i) => <span key={x}>{i ? " / " : ""}{x.split(" ").map((p, j) => isWord(p) ? <span key={j} class="nx-keys-q">{t(p)} </span> : <kbd key={j}>{p}</kbd>)}</span>)}</dt><dd>{t(what)}</dd></div>)}
        </dl>
      </div>
    </div>
  );
}

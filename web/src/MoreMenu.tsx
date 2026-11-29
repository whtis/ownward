// 通用「…」菜单与页内确认（从 work/gaps.tsx 拆出）：手机右上「⋯」（app.tsx）、列表行、头部、随便问都用它。
// 单独一个文件是为了分块：壳只需要这个菜单；gaps.tsx 里任务相关的那些（目录选择器、任务动作）跟着「工作」页的 chunk 走。
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "./i18n.ts";

export type MenuEntry = { key: string; label: string; run: () => Promise<unknown> | void; danger?: boolean; confirm?: string };

/** 一组动作：带 confirm 的先在原地换成确认块（页内确认），确认了才发请求。menu=true 画成菜单项，否则画成一排按钮 */
export function Entries({ entries, menu, onDone }: { entries: MenuEntry[]; menu?: boolean; onDone?: () => void }) {
  const [ask, setAsk] = useState<MenuEntry | null>(null), [busy, setBusy] = useState(false);
  const go = async (e: MenuEntry) => {
    if (e.confirm && ask?.key !== e.key) { setAsk(e); return; }
    setBusy(true);
    try { await e.run(); } finally { setBusy(false); setAsk(null); onDone?.(); }
  };
  if (ask) return (
    <div class="nx-confirm" role="alertdialog" aria-label={t(ask.label)}>
      <div>{t(ask.confirm!)}</div>
      <div class="nx-pane-acts">
        <button type="button" class="nx-btn sm danger" data-act="confirm" disabled={busy} onClick={() => void go(ask)}>{t("确认{0}", t(ask.label))}</button>
        <button type="button" class="nx-btn sm ghost" onClick={() => setAsk(null)}>{t("取消")}</button>
      </div>
    </div>
  );
  return <>{entries.map((e) => (
    <button key={e.key} type="button" role={menu ? "menuitem" : undefined} data-key={e.key} disabled={busy} onClick={() => void go(e)}
      class={menu ? `nx-more-item${e.danger ? " danger" : ""}` : `nx-btn sm ${e.danger ? "danger" : "ghost"}`}>{t(e.label)}</button>
  ))}</>;
}

/** 菜单里 ↑↓ / Home / End 在菜单项之间走（WAI-ARIA menu 模式） */
function menuKeys(e: KeyboardEvent, root: HTMLElement | null) {
  if (!root || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = [...root.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')];
  if (!items.length) return;
  e.preventDefault();
  const i = items.indexOf(document.activeElement as HTMLElement);
  const n = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[n]!.focus();
}

/** 「…」菜单。点在行里时不让点击 / 回车冒到行上（行会跳走） */
export function MoreMenu({ entries, label = "更多操作", down = true }: { entries: MenuEntry[]; label?: string; down?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null), btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    // 打开即把焦点给第一项（键盘用户不用再 Tab 一次）；Esc 关掉、焦点回到「…」按钮
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    const off = (e: Event) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); } };
    document.addEventListener("mousedown", off); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [open]);
  if (!entries.length) return null;
  const stop = (e: Event) => e.stopPropagation();
  return (
    <span class="nx-pop-anchor nx-more" ref={ref} onClick={stop} onKeyDown={(e) => {
      stop(e);
      if (!open) return;
      // 冒泡被 stop 截在这里，document 上的 Esc 收不到：就地关、焦点回「…」
      if (e.key === "Escape") { e.preventDefault(); setOpen(false); btn.current?.focus(); return; }
      menuKeys(e, ref.current);
    }}>
      <button ref={btn} type="button" class="nx-icon-btn nx-more-btn" aria-haspopup="menu" aria-expanded={open} aria-label={t(label)} title={t(label)} onClick={() => setOpen(!open)}>…</button>
      {open && <div class={`nx-more-menu${down ? " down" : ""}`} role="menu"><Entries entries={entries} menu onDone={() => setOpen(false)} /></div>}
    </span>
  );
}

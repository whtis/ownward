// 页内确认（不用 window.confirm：远程 / 手机上会被拦，样式也和页面脱节）。askConfirm 返回 Promise<boolean>，
// 同一时间只有一个确认；新的确认顶掉旧的时，旧的按「取消」结算，不留悬空的 Promise。
import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";

type Ask = { title: string; body?: ComponentChildren; ok: string; danger?: boolean; resolve: (v: boolean) => void };
const cur = signal<Ask | null>(null);

export function askConfirm(o: { title: string; body?: ComponentChildren; ok?: string; danger?: boolean }): Promise<boolean> {
  cur.value?.resolve(false);
  return new Promise((resolve) => { cur.value = { ok: o.ok || t("确定"), ...o, resolve }; });
}
function settle(v: boolean) { const a = cur.value; cur.value = null; a?.resolve(v); }

export function ConfirmHost() {
  const ref = useRef<HTMLDialogElement>(null), a = cur.value;
  useEffect(() => {
    const d = ref.current; if (!d) return;
    if (a && !d.open) { try { d.showModal(); } catch { d.setAttribute("open", ""); } }
    if (!a && d.open) { try { d.close(); } catch { d.removeAttribute("open"); } }
  }, [a]);
  return (
    <dialog ref={ref} class="nx-dialog nx-set-confirm" onClose={() => { if (cur.value) settle(false); }} aria-labelledby="nx-set-confirm-title">
      {a && <>
        <div class="nx-dialog-head"><b id="nx-set-confirm-title">{a.title}</b></div>
        {a.body && <div class="nx-set-confirm-body">{a.body}</div>}
        <div class="nx-set-confirm-acts">
          <button type="button" class="nx-btn sm ghost" onClick={() => settle(false)}>{t("取消")}</button>
          <button type="button" class={`nx-btn sm ${a.danger ? "danger" : "primary"}`} onClick={() => settle(true)}>{a.ok}</button>
        </div>
      </>}
    </dialog>
  );
}

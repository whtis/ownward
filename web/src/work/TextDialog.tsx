// 大段文本的查看弹窗（全量 diff 之类）。用原生 <dialog>：Esc 关、焦点圈在里面、进 top layer，不用自己写遮罩。
import { signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n.ts";

const text = signal<{ title: string; body: string } | null>(null);
export function showText(title: string, body: string) { text.value = { title, body }; }

export function TextDialog() {
  const ref = useRef<HTMLDialogElement>(null), v = text.value;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (v && !d.open) { try { d.showModal(); } catch { d.setAttribute("open", ""); } }
    if (!v && d.open) d.close();
  }, [v]);
  return (
    <dialog ref={ref} class="nx-dialog" onClose={() => { text.value = null; }}>
      {v && <>
        <div class="nx-dialog-head"><b>{v.title}</b><button type="button" class="nx-btn sm ghost" onClick={() => { text.value = null; }}>{t("关闭")}</button></div>
        <pre class="nx-dialog-body">{v.body}</pre>
      </>}
    </dialog>
  );
}

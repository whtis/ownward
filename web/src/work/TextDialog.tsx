// 大段文本的查看弹窗（全量 diff 之类）。用原生 <dialog>：Esc 关、焦点圈在里面、进 top layer，不用自己写遮罩。
import { useEffect, useRef } from "preact/hooks";
import { closeModalDialog, DialogCloseButton, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { lazyPage } from "../lazy.tsx";
import { localFileModal, showText, textDialog } from "./text-state.ts";

export { showText };

const LocalFileDialog = lazyPage(() => import("./LocalFileDialog.tsx").then((m) => m.LocalFileDialog), { quiet: true });

export function TextDialog() {
  const ref = useRef<HTMLDialogElement>(null), v = textDialog.value, lf = localFileModal.value;
  const close = () => { textDialog.value = null; };
  const backdrop = useBackdropClose(ref, close);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (v) openModalDialog(d);
    else closeModalDialog(d);
  }, [v]);
  useEffect(() => { const d = ref.current; return () => { if (d) closeModalDialog(d); }; }, []);
  return (
    <>
      <dialog ref={ref} tabIndex={-1} class="nx-dialog" {...backdrop} onClose={close} aria-labelledby="nx-text-dialog-title">
        {v && <>
          <div class="nx-dialog-head">
            <b id="nx-text-dialog-title">{v.title}</b>
            <DialogCloseButton onClick={close} />
          </div>
          <pre class="nx-dialog-body">{v.body}</pre>
        </>}
      </dialog>
      {lf && <LocalFileDialog />}
    </>
  );
}

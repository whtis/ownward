// 本地文件弹窗回退壳（供原生 <dialog> 内部点击 file:// 时在顶层展示，与右侧多标签分栏共用 LocalFileView）。
import { useEffect, useRef } from "preact/hooks";
import { closeModalDialog, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { closeLocalFile, localFileModal } from "./local-file-state.ts";
import { LocalFileView } from "./LocalFileView.tsx";

export function LocalFileDialog() {
  const ref = useRef<HTMLDialogElement>(null);
  const target = localFileModal.value;
  const backdrop = useBackdropClose(ref, closeLocalFile);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (target) openModalDialog(d);
    else closeModalDialog(d);
  }, [target]);
  useEffect(() => { const d = ref.current; return () => { if (d) closeModalDialog(d); }; }, []);

  if (!target) return null;

  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      class="nx-dialog nx-lf-dialog"
      {...backdrop}
      onClose={closeLocalFile}
      aria-labelledby="nx-lf-dialog-title"
    >
      <LocalFileView
        key={target.path}
        path={target.path}
        output={target.output}
        label={target.label}
        lineStart={target.lineStart}
        lineEnd={target.lineEnd}
        dialogTitleId="nx-lf-dialog-title"
        onDialogClose={closeLocalFile}
      />
    </dialog>
  );
}

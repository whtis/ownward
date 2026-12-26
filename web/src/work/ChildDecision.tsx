import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, getJSON } from "../api.ts";
import { closeModalDialog, DialogCloseButton, openModalDialog, useBackdropClose } from "../dialog.tsx";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { pendingDecisions, refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import type { CollaborationView, DecisionView } from "../types.ts";
import { sameRequest } from "./collaboration-progress.ts";
import { DecisionGuard } from "./DecisionKeys.tsx";
import { Dock } from "./Dock.tsx";

export type ChildSelection = { node: CollaborationView["nodes"][number]; decision: DecisionView };

// 固定点开的那条请求。列表刷新、同一任务换题、另一台设备已答时都不能把旧输入交给下一题。
export function ChildDecision({ picked, live, close }: { picked: ChildSelection; live: boolean; close: () => void }) {
  const { node, decision } = picked;
  const ref = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropClose(ref, close);
  const [expired, setExpired] = useState(false);
  const valid = useRef(live);
  valid.current = live && !expired;
  const stale = t("请求已更新或已处理，请关闭后重新选择。");
  useEffect(() => {
    const modal = ref.current!;
    openModalDialog(modal);
    void refreshPending();
    return () => closeModalDialog(modal);
  }, []);
  useEffect(() => { if (!live) setExpired(true); }, [live]);

  async function verify(id: string) {
    const fresh = await getJSON<DecisionView>(`/api/decisions/${encodeURIComponent(id)}`, { cache: "no-store" }).catch((e) => {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    });
    if (!valid.current || !ref.current?.open || !fresh || !sameRequest(decision, fresh) ||
        !pendingDecisions.peek().some((d) => sameRequest(decision, d))) {
      if (ref.current) setExpired(true);
      throw new Error(stale);
    }
  }

  return (
    <dialog class="nx-dialog nx-child-decision" ref={ref} tabIndex={-1} aria-labelledby="nx-child-title" {...backdrop} onClose={close}
      onKeyDownCapture={(e) => {
        // 弹层内 Esc 仅关闭，不能当成请求坞的「拒绝」。
        if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); close(); }
      }}>
      <div class="nx-dialog-head">
        <b id="nx-child-title">{node.roleName || node.title} · {decision.taskId}</b>
        <DialogCloseButton onClick={close} />
      </div>
      <div class="nx-child-body">
        <button type="button" class="nx-collaboration-link" onClick={() => {
          close();
          navigate({ item: decision.taskId, view: "chat", drawer: null, turn: null });
        }}>{node.title} · {t("跳回原会话")} →</button>
        {!live || expired ? <p role="status">{stale}</p> : (
          <DecisionGuard.Provider value={verify}>
            <Dock decisions={[decision]} onDecided={(phase) => {
              if (phase.k !== "settled") return;
              toast(phase.by === "you" ? t("已提交") : t("已在别处处理（{0}）", phase.via || t("其他")));
              close();
              void refreshWork();
            }} />
          </DecisionGuard.Provider>
        )}
      </div>
    </dialog>
  );
}

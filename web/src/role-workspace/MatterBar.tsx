// 输入框上方的角色上下文条（按需加载的 chunk）：被归档时先说明并可恢复，下面接「当前上下文 + 新建事项」那一行。
// 放进独立 chunk 是因为它只在角色事项里出现，不该占首屏预算；Item 挂载时就预取。
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { refreshWork } from "../state/work.ts";
import type { WorkItem, WorkItemDetail } from "../types.ts";
import { QuickSwitch } from "./QuickSwitch.tsx";
import { archiveMatter, isArchivedNow, reloadRoleViews } from "./store.ts";

export function MatterBar({ item, task }: { item: WorkItem; task: WorkItemDetail | null }) {
  const sid = item.links?.sessionId || item.id;
  const archived = isArchivedNow(sid, item.lastAt);
  const [restoring, setRestoring] = useState(false), [err, setErr] = useState("");
  const restore = async () => {
    if (restoring) return;
    setRestoring(true); setErr("");
    const r = await archiveMatter(sid, true);
    setRestoring(false);
    if (!r.ok) { setErr(r.msg || t("没恢复成")); return; }
    reloadRoleViews(); void refreshWork();
  };
  return (
    <>
      {archived && <div class="nx-rw-archived" role="status">
        <span>{t("这个会话已归档：对话保留，有新活动会自动回到工作中")}{err && <span class="nx-rw-archived-err" role="alert"> {err}</span>}</span>
        <button type="button" class="nx-btn sm" disabled={restoring} onClick={() => void restore()}>{t(restoring ? "正在恢复…" : err ? "重试恢复" : "恢复会话")}</button>
      </div>}
      <QuickSwitch item={item} task={task} />
    </>
  );
}

import { useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { lazyPage } from "../lazy.tsx";
import type { CompareProps, OpenTask } from "./comparison.ts";
import { DispatchQueue } from "./DispatchQueue.tsx";

const CompareRuns = lazyPage<CompareProps>(() => import("./CompareRuns.tsx").then((m) => m.CompareRuns), { inline: true });

export function BoardTools({ openTask }: { openTask: OpenTask }) {
  const [backId] = useState<string | undefined>(() => history.state?.comparison);
  // 首次展开才加载代码和数据；收起时暂停刷新，保留未提交的需求。
  const [open, setOpen] = useState<boolean | undefined>(backId ? true : undefined);
  return <div class="nx-board-tools">
    <DispatchQueue openTask={openTask} />
    <button type="button" class="nx-btn sm ghost" aria-expanded={!!open} onClick={() => setOpen(!open)}>
      {open ? "−" : "＋"} {t("双方案对比")}
    </button>
    {open !== undefined && <div class="nx-compare" hidden={!open}>
      <CompareRuns open={open} backId={backId} openTask={openTask} />
    </div>}
  </div>;
}

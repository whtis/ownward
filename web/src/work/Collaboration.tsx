import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import type { CollaborationView } from "../types.ts";
import { safeUrl } from "../conversation/md.ts";

const labels = { running: "正在处理", waiting: "等待处理", reported: "已有回报", ended: "本轮已结束", failed: "未办成", unknown: "结果待确认", missing: "派工待确认" } as const;
const purposes = { work: "协作", review: "独立评审", research: "核查" } as const;
export function Collaboration({ view, selected }: { view: CollaborationView | null | undefined; selected: string }) {
  if (!view) return null;
  return <details class="nx-collaboration" aria-label={t("协作进展")} open={view.needsAttention > 0}>
    <summary><strong>{t("协作进展")}</strong><span>{t("{0} 项在办", view.running)} · {t("{0} 项需处理", view.needsAttention)}</span><span class="nx-collaboration-expand">{t("查看协作")}</span></summary>
    <div class="nx-collaboration-body">
    <p class="nx-dim">{t("回报与执行结果在这里汇总；本轮结束不代表已验收或上线。")}</p>
    <ol>{view.nodes.map((node) => <li key={node.id} data-state={node.state} data-selected={node.taskId === selected ? "true" : undefined} style={{ "--depth": Math.min(node.depth, 3) }}>
      <div class="nx-collaboration-row"><span class="nx-collaboration-state">{t(labels[node.state])}</span><strong>{node.roleName}</strong><span class="nx-dim">{node.depth ? t(purposes[node.purpose]) : t("主事项")}</span></div>
      {node.taskId && node.taskId !== selected ? <button type="button" class="nx-collaboration-link" onClick={() => navigate({ item: node.taskId, drawer: null, turn: null })}>{node.title}<span aria-hidden="true"> →</span></button> : <div class="nx-collaboration-title">{node.title}</div>}
      {node.summary && <details open={node.state === "failed" || node.state === "unknown" || node.state === "missing"}><summary>{t("查看回报")}</summary><div class="nx-collaboration-report">{node.summary}</div></details>}
      {node.prUrl && /^https:\/\/github\.com\//.test(node.prUrl) && <a href={safeUrl(node.prUrl)} target="_blank" rel="noopener noreferrer">{t("查看 PR")} ↗</a>}
    </li>)}</ol>
    {view.truncated && <p class="nx-alert">{t("协作记录较多，当前展示前 33 项；可打开子事项继续查看。")}</p>}
    </div>
  </details>;
}

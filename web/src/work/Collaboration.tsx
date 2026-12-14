import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import type { AssistantThreadOrigin, AssistantThreadSibling, CollaborationView } from "../types.ts";
import { safeUrl } from "../conversation/md.ts";

const labels = { running: "正在处理", waiting: "等待处理", reported: "已有回报", ended: "本轮已结束", failed: "未办成", unknown: "结果待确认", missing: "派工待确认" } as const;
const purposes = { work: "协作", review: "独立评审", research: "核查" } as const;
const ATTENTION_STATES = new Set(["waiting", "failed", "unknown", "missing"]);

function siblingDotState(sib: AssistantThreadSibling): keyof typeof labels {
  if (sib.column === "running") return "running";
  if (sib.column === "needs-you") return sib.failed ? "failed" : "waiting";
  return sib.failed ? "failed" : "reported";
}

export function AssistantThreadBar({
  origin,
  selected,
  collaboration,
}: {
  origin: AssistantThreadOrigin | null | undefined;
  selected: string;
  collaboration?: CollaborationView | null;
}) {
  if (!origin) return null;
  const collabTaskIds = new Set((collaboration?.nodes || []).map((n) => n.taskId).filter((x): x is string => !!x));
  const siblings = origin.siblings.filter((s) => s.taskId !== selected && !collabTaskIds.has(s.taskId));
  const parentLabel = origin.headline || origin.title || origin.id;
  return (
    <div class="nx-collaboration nx-collaboration-origin" role="region" aria-label={t("所属主对话事卡")}>
      <div class="nx-collaboration-strip">
        <button
          type="button"
          class="nx-collaboration-chip"
          data-act="open-assistant-thread"
          data-root="true"
          title={origin.title || parentLabel}
          onClick={() => navigate({ tab: "work", item: origin.id, drawer: null, turn: null })}
        >
          <span class="nx-collaboration-chip-arrow" aria-hidden="true">←</span>
          <span class="nx-collaboration-chip-role">{t("主对话")}</span>
          <span class="nx-collaboration-chip-title">{parentLabel}</span>
        </button>
        {siblings.map((sib) => {
          const st = siblingDotState(sib);
          const role = sib.roleName || sib.project;
          const label = sib.headline || sib.title || sib.taskId;
          return (
            <button
              key={sib.taskId}
              type="button"
              class="nx-collaboration-chip"
              data-act="open-assistant-sibling"
              data-task-id={sib.taskId}
              data-state={st}
              title={[role, sib.title || label].filter(Boolean).join(" · ")}
              onClick={() => navigate({ tab: "work", item: sib.taskId, drawer: null, turn: null })}
            >
              <i class="nx-collaboration-dot" data-state={st} aria-hidden="true" />
              {role && <span class="nx-collaboration-chip-role">{role}</span>}
              <span class="nx-collaboration-chip-title">{label}</span>
              <span class="nx-collaboration-chip-st">{t(labels[st])}</span>
              <span class="nx-collaboration-chip-arrow" aria-hidden="true">→</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Collaboration({ view, selected }: { view: CollaborationView | null | undefined; selected: string }) {
  const [open, setOpen] = useState(Boolean(view && view.needsAttention > 0));
  const rootId = view?.rootTaskId || "";
  const needsAttention = view?.needsAttention || 0;
  useEffect(() => { setOpen(needsAttention > 0); }, [rootId]);
  useEffect(() => { if (needsAttention > 0) setOpen(true); }, [needsAttention]);

  if (!view) return null;
  const children = view.nodes.filter((n) => n.depth > 0);
  const childAttention = children.filter((n) => ATTENTION_STATES.has(n.state)).length;
  const childRunning = children.filter((n) => n.state === "running").length;
  const childReported = children.filter((n) => n.state === "reported").length;
  const childEnded = children.filter((n) => n.state === "ended").length;
  const summaryParts: string[] = [];
  if (children.length > 0) {
    if (childAttention > 0) summaryParts.push(t("{0} 项需处理", childAttention));
    if (childRunning > 0) summaryParts.push(t("{0} 项在办", childRunning));
    if (childReported > 0) summaryParts.push(t("{0} 项已回报", childReported));
    if (!summaryParts.length && childEnded > 0) summaryParts.push(t("{0} 项已结束", childEnded));
  } else {
    summaryParts.push(t("{0} 项在办", view.running), t("{0} 项需处理", view.needsAttention));
  }
  const quickNodes = view.nodes.filter((n) => n.taskId && n.taskId !== selected);

  return (
    <div class="nx-collaboration" role="region" aria-label={t("协作进展")}>
      <details
        class="nx-collaboration-details"
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>
          <strong>{children.length > 0 ? t("子任务 · {0}", children.length) : t("协作进展")}</strong>
          {summaryParts.length > 0 && (
            <span class="nx-collaboration-summary" data-attention={childAttention > 0 ? "true" : undefined}>
              {summaryParts.join(" · ")}
            </span>
          )}
          <span class="nx-collaboration-expand">{t(open ? "收起详情" : "查看详情")}</span>
        </summary>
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
      </details>
      {!open && quickNodes.length > 0 && (
        <div class="nx-collaboration-strip">
          {quickNodes.map((node) => (
            <button
              key={node.id}
              type="button"
              class="nx-collaboration-chip"
              data-state={node.state}
              data-root={node.depth === 0 ? "true" : undefined}
              title={`${node.roleName} · ${node.title}`}
              onClick={() => navigate({ item: node.taskId, drawer: null, turn: null })}
            >
              {node.depth === 0 ? (
                <>
                  <span class="nx-collaboration-chip-arrow" aria-hidden="true">←</span>
                  <span class="nx-collaboration-chip-role">{t("主事项")}</span>
                  <span class="nx-collaboration-chip-title">{node.title}</span>
                </>
              ) : (
                <>
                  <i class="nx-collaboration-dot" data-state={node.state} aria-hidden="true" />
                  <span class="nx-collaboration-chip-role">{node.roleName}</span>
                  <span class="nx-collaboration-chip-title">{node.title}</span>
                  <span class="nx-collaboration-chip-st">{t(labels[node.state])}</span>
                  <span class="nx-collaboration-chip-arrow" aria-hidden="true">→</span>
                </>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

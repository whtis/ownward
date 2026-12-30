import { useEffect, useState } from "preact/hooks";
import { useNow } from "../calendar/store.ts";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import type { AssistantThreadOrigin, AssistantThreadSibling, CollaborationView } from "../types.ts";
import { assistantName } from "../state/assistant-name.ts";
import { formatTime } from "../time.ts";
import { Sq } from "./bits.tsx";
import { approvalOneAtATime } from "../state.ts";
import { pendingDecisions } from "../state/decisions.ts";
import { workItems } from "../state/work.ts";
import { prFollowup } from "./pr-tracking.ts";
import { prLabel, PrStatus } from "./PrStatus.tsx";
import { ChildDecision, type ChildSelection } from "./ChildDecision.tsx";
import { childRequests, sameRequest } from "./collaboration-progress.ts";

const labels = { running: "正在处理", waiting: "等待处理", reported: "已有回报", ended: "本轮已结束", failed: "未办成", unknown: "结果待确认", missing: "派工待确认" } as const;
const purposes = { work: "协作", review: "独立评审", research: "核查" } as const;
const ERRORS = new Set(["failed", "unknown", "missing"]);

function siblingDotState(sib: AssistantThreadSibling): keyof typeof labels {
  if (sib.column === "running") return "running";
  if (sib.column === "needs-you") return sib.failed ? "failed" : "waiting";
  return sib.failed ? "failed" : "reported";
}

// 发起记录是只读文本，不挂引用、审批、附件或执行消息序号。
export function AssistantHistory({ origin, agent }: { origin?: AssistantThreadOrigin | null; agent: string }) {
  const rows = origin?.history;
  if (!rows?.length) return null;
  return <>
    {rows.map((m, i) => {
      const me = m.role === "user";
      const name = me ? t("我") : assistantName();
      return (
        <div key={i} class="nx-msg" data-role={m.role} data-origin="">
          <Sq name={name} me={me} assistant={!me} />
          <div class={me ? "nx-cv-body nx-cv-mine" : "nx-cv-body"}>
            <div class="nx-cv-who"><b>{name}</b><span class="mono">{formatTime(m.ts, "time")}</span></div>
            <div class="nx-msg-text">{m.text}</div>
          </div>
        </div>
      );
    })}
    <div class="nx-divider"><span>{t("由 {0} 接手", agent)}</span></div>
  </>;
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
    <div class="nx-collaboration nx-collaboration-origin" role="region" aria-label={t("所属会话")}>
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
          <span class="nx-collaboration-chip-role">{origin.siblings.some((s) => s.taskId !== selected) ? t("协调会话") : t("发起记录")}</span>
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
  return view ? <Progress key={JSON.stringify([selected, view.rootTaskId])} view={view} selected={selected} /> : null;
}

function Progress({ view, selected }: { view: CollaborationView; selected: string }) {
  const [picked, setPicked] = useState<ChildSelection | null>(null);
  const requests = childRequests(view, selected, pendingDecisions.value);
  // 主助手与角色树都按原任务 ID 取同一条实时记录。请求可比卡片先到，优先使用请求状态。
  const cards = new Map(workItems.value?.items.map(it => [it.id, it]));
  const now = useNow();
  const nodes = view.nodes.map(node => {
    const state = node.taskId && requests.has(node.taskId) && node.state !== "failed" ? "waiting" as const : node.state;
    const tracking = node.taskId ? cards.get(node.taskId)?.prTracking : undefined;
    const external = state === "reported" || state === "ended" ? prFollowup(tracking, now) : undefined;
    return { ...node, state, tracking, external };
  });
  const children = nodes.filter((n) => n.depth > 0);
  const waiting = children.filter((n) => n.state === "waiting").length;
  const errors = children.filter((n) => ERRORS.has(n.state)).length;
  const running = children.filter((n) => n.state === "running").length;
  const external = children.filter(n => n.external).length;
  const reported = children.filter((n) => n.state === "reported" && !n.external).length;
  const ended = children.filter((n) => n.state === "ended" && !n.external).length;
  const attention = waiting + errors;
  const [open, setOpen] = useState(attention > 0);
  const requestKey = JSON.stringify([...requests.values()].map((ds) => ds[0].id));
  useEffect(() => { if (attention || requests.size) setOpen(true); }, [attention, requestKey]);

  const summaryParts = [
    waiting && t("{0} 项需处理", waiting),
    errors && t("{0} 项异常", errors),
    running && t("{0} 项在办", running),
    external && t("{0} 项跟踪 PR", external),
    reported && t("{0} 项已回报", reported),
    ended && t("{0} 项已结束", ended),
  ].filter(Boolean);
  // 主助手的扁平派发优先露出待答项，角色协作树保留层级与父子顺序。
  if (selected.startsWith("as:")) {
    const rank = (state: string) => state === "waiting" ? 0 : ERRORS.has(state) ? 1 : state === "running" ? 2 : 3;
    nodes.sort((a, b) => rank(a.state) - rank(b.state));
  }
  const quickNodes = nodes.filter((n) => n.taskId && n.taskId !== selected);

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
            <span class="nx-collaboration-summary" aria-live="polite" data-attention={waiting > 0 ? "true" : undefined}>
              {summaryParts.join(" · ")}
            </span>
          )}
          <span class="nx-collaboration-expand">{t(open ? "收起详情" : "查看详情")}</span>
        </summary>
        <div class="nx-collaboration-body">
          <p class="nx-dim">{t("回报与执行结果在这里汇总；本轮结束不代表已验收或上线。")}</p>
          <ol>{nodes.map((node) => {
            const pending = (node.taskId && requests.get(node.taskId)) || [];
            const shown = approvalOneAtATime() ? pending.slice(0, 1) : pending;
            return <li key={node.id} data-state={node.state} data-selected={node.taskId === selected ? "true" : undefined} style={{ "--depth": Math.min(node.depth, 3) }}>
              <div class="nx-collaboration-row"><span class="nx-collaboration-state">{t(labels[node.state])}</span><strong>{node.roleName}</strong><span class="nx-dim">{node.depth ? t(purposes[node.purpose]) : t("主事项")}</span></div>
              {node.taskId && node.taskId !== selected ? <button type="button" class="nx-collaboration-link" onClick={() => navigate({ item: node.taskId, view: "chat", drawer: null, turn: null })}>{node.title}<span aria-hidden="true"> →</span></button> : <div class="nx-collaboration-title">{node.title}</div>}
              {shown.map((d) => <div key={d.id} class="nx-child-request">
                <span>{d.subject.question || d.subject.command || d.subject.brief || d.subject.toolName}</span>
                <button type="button" class="nx-btn sm" data-act="child-request" data-id={d.id} onClick={() => setPicked({ node, decision: d })}>
                  {t(d.kind === "question" ? "回答" : d.kind === "signoff" ? "待拍板" : "审批")}{pending.length > shown.length && ` · ${pending.length}`}
                </button>
              </div>)}
              {node.summary && !pending.length && (node.summary.length > 96
                ? <details open={ERRORS.has(node.state)}><summary>{node.summary.slice(0, 96)}… · {t("查看回报")}</summary><div class="nx-collaboration-report">{node.summary}</div></details>
                : <div class="nx-collaboration-report">{node.summary}</div>)}
              {node.taskId !== selected && <PrStatus rows={node.tracking} prUrl={node.prUrl} busy={node.state === "running" || node.state === "waiting"} />}
            </li>;
          })}</ol>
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
              onClick={() => navigate({ item: node.taskId, view: "chat", drawer: null, turn: null })}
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
                  <span class="nx-collaboration-chip-st">{node.external ? prLabel(node.external, false, now) : t(labels[node.state])}</span>
                  <span class="nx-collaboration-chip-arrow" aria-hidden="true">→</span>
                </>
              )}
            </button>
          ))}
        </div>
      )}
      {picked && <ChildDecision key={picked.decision.id} picked={picked}
        live={!!requests.get(picked.decision.taskId)?.some((d) => sameRequest(picked.decision, d))}
        close={() => setPicked((cur) => cur === picked ? null : cur)} />}
    </div>
  );
}

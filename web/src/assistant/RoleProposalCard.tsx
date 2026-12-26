// 创建确认只走专用接口；名称、职责和归属是人的修改，不作为新消息发给模型。
import { useState } from "preact/hooks";
import { t } from "../i18n.ts";
import type { AssistantRoleProposal } from "../types.ts";
import { pendingRoleProposals, submitRoleProposal, type RoleProposalAction } from "./store.ts";

const STATUS: Record<AssistantRoleProposal["status"], string> = {
  pending: "等你确认角色", preparing: "正在准备角色", retry: "事项未派出，可以重试",
  unknown: "派发结果未知，请先查看事项", created: "角色已创建", dispatched: "已交办", dismissed: "已忽略",
};
const scopeLabel = (scope: string) => t(scope === "work" ? "工作" : scope === "private" ? "私人" : "未分流");
// 空字符串是合法的「未分流」，不能兼作没有选择。
const UNSELECTED = "__choose__";
const initialScope = (p: AssistantRoleProposal) => p.scope ?? (p.scopes.length === 1 ? p.scopes[0] : UNSELECTED);

export function RoleProposalCard({ proposal, go, onDispatch }: { proposal: AssistantRoleProposal; go: (itemId: string) => void; onDispatch?: (id: string) => void }) {
  // 即使完整话题的 GET 没有刷新成功，也立即采用操作回包中的提案，避免再次创建。
  const [updated, setUpdated] = useState<{ before: AssistantRoleProposal; after: AssistantRoleProposal } | null>(null);
  const p = updated?.before === proposal ? updated.after : proposal;
  const [name, setName] = useState(p.name);
  const [description, setDescription] = useState(p.description);
  const [scope, setScope] = useState<string>(() => initialScope(p));
  const [error, setError] = useState("");
  const pending = pendingRoleProposals.value.has(p.id);
  const editable = p.status === "pending";
  const validScope = p.scopes.includes(scope as AssistantRoleProposal["scopes"][number]);
  const canCreate = validScope && !!name.trim() && !!description.trim();
  const failed = p.status === "retry" || p.status === "unknown";
  const dismissible = editable || p.status === "retry";
  const act = async (action: RoleProposalAction) => {
    if (pendingRoleProposals.value.has(p.id)) return;
    if ((action === "create" || action === "create-and-dispatch") && (!editable || !canCreate)) return;
    if (action === "once" && (!editable || !p.dispatch || !validScope)) return;
    if (action === "retry" && p.status !== "retry") return;
    if (action === "dismiss" && !dismissible) return;
    setError("");
    if (p.dispatch && (action === "once" || action === "create-and-dispatch" || action === "retry")) onDispatch?.(p.id);
    const result = await submitRoleProposal({ id: p.id, action,
      ...(editable && action !== "dismiss" ? { scope: scope as AssistantRoleProposal["scopes"][number] } : {}),
      ...(action === "create" || action === "create-and-dispatch" ? { name: name.trim(), description: description.trim() } : {}),
    });
    if (result.proposal?.id === p.id) setUpdated({ before: proposal, after: result.proposal });
    if (!result.ok) setError(result.msg);
  };
  const link = (item: string, label: string) => <a class="nx-link" href={`?tab=work&item=${encodeURIComponent(item)}`}
    onClick={(e) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); go(item); }}>{t(label)}</a>;
  return (
    <section class="nx-as-proposal" data-status={p.status} aria-label={t("角色提案")} aria-busy={pending || p.status === "preparing"}>
      <div class="nx-as-proposal-head">
        <b>{t(p.kind === "owner" ? "项目 Owner" : "领域角色")}</b>
        <span class="nx-as-proposal-status" role="status">{t(p.status === "retry" && !p.dispatch ? "角色未创建，可以重试" : STATUS[p.status])}</span>
      </div>
      {editable ? <div class="nx-as-proposal-fields">
        <label><span>{t("名称")}</span><input name="name" value={name} disabled={pending} required onInput={(e) => setName(e.currentTarget.value)} /></label>
        <label><span>{t("职责")}</span><textarea name="description" value={description} disabled={pending} required rows={3} onInput={(e) => setDescription(e.currentTarget.value)} /></label>
        <label><span>{t("归属")}</span><select name="scope" value={scope} disabled={pending} required onChange={(e) => setScope(e.currentTarget.value)}>
          <option value={UNSELECTED} disabled>{t("请选择归属")}</option>
          {p.scopes.map((s) => <option key={s} value={s}>{scopeLabel(s)}</option>)}
        </select></label>
      </div> : <div class="nx-as-proposal-result"><b>{p.name}</b><p>{p.description}</p>{p.scope !== undefined && <span class="nx-dim">{scopeLabel(p.scope)}</span>}</div>}
      {p.project && <div class="nx-dim">{t("项目")} · {p.project}</div>}
      {p.directory && <div class="nx-dim">{t("工作目录")} · <span class="mono">{p.directory}</span></div>}
      {p.msg && <div class={failed || error === p.msg ? "nx-alert" : "nx-dim"} data-kind={failed || error === p.msg ? "error" : undefined} role={failed || error === p.msg ? "alert" : undefined}>{t(p.msg)}</div>}
      {error && error !== p.msg && <div class="nx-alert" data-kind="error" role="alert">{t(error)}</div>}
      {editable && !validScope && <div class="nx-dim">{t("请先选择归属，不会自动选择工作或私人")}</div>}
      <div class="nx-as-proposal-actions">
        {editable && <>
          <button type="button" class="nx-btn primary" data-act={p.dispatch ? "create-and-dispatch" : "create"} disabled={pending || !canCreate}
            onClick={() => void act(p.dispatch ? "create-and-dispatch" : "create")}>{t(p.dispatch ? "创建并交办" : "创建角色")}</button>
          {p.dispatch && <>
            <button type="button" class="nx-btn" data-act="create" disabled={pending || !canCreate} onClick={() => void act("create")}>{t("只创建角色")}</button>
            <button type="button" class="nx-btn" data-act="once" disabled={pending || !validScope} onClick={() => void act("once")}>{t("只做这次")}</button>
          </>}
        </>}
        {p.status === "retry" && <button type="button" class="nx-btn" data-act="retry" disabled={pending} onClick={() => void act("retry")}>{t(p.dispatch ? "重试交办" : "重试创建")}</button>}
        {dismissible && <button type="button" class="nx-btn ghost" data-act="dismiss" disabled={pending} onClick={() => void act("dismiss")}>{t("忽略")}</button>}
        {p.roleId && link(`role:${p.roleId}`, "查看角色")}
        {p.taskId && link(p.taskId, "查看事项")}
        {pending && <span class="nx-dim" role="status">{t("正在提交…")}</span>}
      </div>
    </section>
  );
}

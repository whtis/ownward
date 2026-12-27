import { t } from "../i18n.ts";
import { ConfirmButton } from "../today/ConfirmButton.tsx";
import { modelKey, type ReadPlan, type modelOptions } from "./workflow-model.ts";

export const emptyNode = () => ({ name: "", instruction: "", model: { provider: "codex" as const, model: "", effort: "" } });

export function PlanEditor({ plan, set, save, remove, options, saving, stale }: {
  plan: ReadPlan; set: (next: ReadPlan | null) => void; save: () => Promise<void>; remove: () => Promise<void>;
  options: ReturnType<typeof modelOptions>; saving: boolean; stale: boolean;
}) {
  const { nodes } = plan;
  const valid = plan.name.trim() && nodes.length && nodes.every((n) =>
    n.name.trim() && n.instruction.trim() && options.some((o) => o.key === modelKey(n.model)));
  const change = (i: number, patch: Partial<ReadPlan["nodes"][number]>) => {
    set({ ...plan, nodes: nodes.map((n, j) => i === j ? { ...n, ...patch } : n) });
  };
  const move = (i: number, offset: number) => {
    const next = nodes.slice();
    next.splice(i + offset, 0, ...next.splice(i, 1));
    set({ ...plan, nodes: next });
  };
  return <>
    <span class="nx-dim">{t("节点按顺序读取同一版本和上游结果。遇到阻塞会暂停，不写代码或发布。")}</span>
    <label class="nx-rm-field">{t("模板名称")}
      <input class="nx-rm-input" maxLength={50} value={plan.name} disabled={saving} data-act="wf-plan-name"
        onInput={(e) => set({ ...plan, name: e.currentTarget.value })} />
    </label>
    {nodes.map((node, i) => <div class="nx-rm-field" key={i} data-node={i}>
      <div class="nx-rm-row">
        <b>{t("节点 {0}", i + 1)}</b><span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" disabled={saving || !i} onClick={() => move(i, -1)}>{t("上移")}</button>
        <button type="button" class="nx-btn sm ghost" disabled={saving || i === nodes.length - 1} onClick={() => move(i, 1)}>{t("下移")}</button>
        <button type="button" class="nx-btn sm ghost" disabled={saving || nodes.length === 1}
          onClick={() => set({ ...plan, nodes: nodes.filter((_, j) => j !== i) })}>{t("移除节点")}</button>
      </div>
      <input class="nx-rm-input" maxLength={50} aria-label={t("节点名称")} placeholder={t("节点名称")} value={node.name} disabled={saving}
        onInput={(e) => change(i, { name: e.currentTarget.value })} />
      <textarea class="nx-rm-input" rows={2} maxLength={2000} aria-label={t("任务说明和交接要求")} placeholder={t("任务说明和交接要求")}
        value={node.instruction} disabled={saving} onInput={(e) => change(i, { instruction: e.currentTarget.value })} />
      <select class="nx-rm-select" aria-label={t("选择模型")} value={node.model.model ? modelKey(node.model) : ""} disabled={saving}
        onChange={(e) => {
          const opt = options.find((o) => o.key === e.currentTarget.value);
          if (opt) change(i, { model: opt.value });
        }}>
        <option value="" disabled>{t("选择模型")}</option>
        {node.model.model && !options.some((o) => o.key === modelKey(node.model)) &&
          <option value={modelKey(node.model)} disabled>{t("{0}（不可用）", modelKey(node.model))}</option>}
        {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
    </div>)}
    {stale && <div class="nx-rm-banner" data-tone="attention">{t("模板已在别处更改，请重新选择。")}</div>}
    <div class="nx-rm-row">
      <button type="button" class="nx-btn sm" data-act="wf-add-node" disabled={saving || nodes.length >= 12}
        onClick={() => set({ ...plan, nodes: [...nodes, emptyNode()] })}>{t("添加节点")}</button>
      {!!plan.revision && <ConfirmButton cls="nx-btn sm ghost" danger label={t("删除模板")} disabled={saving || stale}
        ask={t("确定删除模板？已提交的流程不受影响。")} onConfirm={remove} />}
      <span class="nx-spacer" />
      <button type="button" class="nx-btn sm ghost" disabled={saving} onClick={() => set(null)}>{t("放弃更改")}</button>
      <button type="button" class="nx-btn sm" data-act="wf-save-plan" disabled={saving || !valid || stale} onClick={save}>{t("保存模板")}</button>
    </div>
  </>;
}

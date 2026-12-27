import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, mutationId, postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { caps, refreshCatalog } from "../new/catalog.ts";
import { navigate } from "../router.ts";
import { safeUrl } from "../safe-url.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { formatTime } from "../time.ts";
import { ConfirmButton } from "../today/ConfirmButton.tsx";
import { BackButton } from "../work/BackButton.tsx";
import { emptyNode, PlanEditor } from "./WorkflowPlan.tsx";
import {
  ATTEMPT, CHECK, OPERATION, STATUS, STEPS, steps, modelKey, modelOptions,
  type Action, type Detected, type Models, type Project, type ReadPlan, type Snapshot, type WorkflowItem,
} from "./workflow-model.ts";

const endpoint = "/api/workflows";
// 从协作室返回时保留对应项目，不在浏览器持久化需求正文。
let lastRole = "";

export function InboxButton({ full = false, roleId }: { full?: boolean; roleId?: string }) {
  return <button type="button" class="nx-btn sm" data-act="open-workflow" onClick={() => {
    if (roleId) lastRole = roleId;
    navigate({ item: "new:workflow", turn: null });
  }}>
    {full ? t("研发工作流 · 需求箱") : t("需求箱")}
  </button>;
}

// 提交期间作废在途的读请求。重试、草稿保存等操作都只使用用户看到的版本。
function useMutations(onChange: (s: Snapshot) => void | Promise<void>) {
  const busy = useRef(false);
  const version = useRef(0);
  const [saving, setSaving] = useState(false);
  const mutate = async (action: Action) => {
    if (busy.current) return false;
    busy.current = true;
    version.current++;
    setSaving(true);
    try {
      const r = await postResult<Snapshot>(endpoint, action);
      if (!r.ok) { toast(r.msg, "bad"); return false; }
      await onChange(r);
      if (action.action !== "configure" && action.action !== "draft") void refreshWork();
      return true;
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  return { saving, mutate, busy, version };
}
type Mutation = Pick<ReturnType<typeof useMutations>, "saving" | "mutate">;

function ItemState({ item }: { item: WorkflowItem }) {
  return <>
    <div class="nx-rm-row">
      <span class="nx-chip" data-wf-state={item.status}>{t(item.plan && item.status === "done" ? "已完成" : STATUS[item.status])}</span>
      {item.source === "lark" && <span class="nx-dim">{t("来自飞书")}</span>}
      {item.plan ? <b>{item.plan.name} · {item.plan.nodes[item.cursor ?? 0]?.name}</b> : item.step && <b>{t(STEPS[item.step])}</b>}
      <span class="nx-dim">{item.project}</span>
      <span class="nx-spacer" />
      <time class="nx-dim" dateTime={item.updatedAt}>{formatTime(item.updatedAt, "short")}</time>
    </div>
    {item.reason && <div class="nx-rm-banner" data-tone={["done", "cancelled"].includes(item.status) ? undefined : "attention"}>{item.reason}</div>}
    {item.status === "unknown" && <div class="nx-rm-banner" data-tone="danger">{t("执行结果不明，请先核对任务和实际版本，避免重复执行。")}</div>}
  </>;
}

function ItemActions({ item, mutation, blocked }: { item: WorkflowItem; mutation: Mutation; blocked?: string }) {
  const [note, setNote] = useState("");
  const { id, revision, canRetry, status } = item;
  const { saving, mutate } = mutation;
  const cancel = status === "draft" || status === "blocked" || status === "unknown";
  if (!cancel && !canRetry) return null;
  return <div class="nx-rm-row">
    {canRetry && <>
      <textarea class="nx-rm-input" aria-label={t("补充说明")} maxLength={2000} rows={2} disabled={saving}
        placeholder={t("重试时补充说明（可选）")} value={note} onInput={(e) => setNote(e.currentTarget.value)} />
      <button type="button" class="nx-btn sm" data-act="wf-retry" disabled={saving || !!blocked} title={blocked}
        onClick={async () => {
          if (await mutate({ action: "retry", id, revision, note: note.trim() })) setNote("");
        }}>{t("重试")}</button>
    </>}
    {cancel && <ConfirmButton cls="nx-btn sm ghost" disabled={saving} danger label={status === "draft" ? t("丢弃草稿") : t("取消流程")}
      ask={status === "draft" ? t("确定丢弃这份草稿？") : t("确定终止后续流程？已有改动不会撤销。")}
      onConfirm={() => mutate({ action: "cancel", id, revision })} />}
  </div>;
}

function RoomLink({ item }: { item: WorkflowItem }) {
  if (!item.roomId) return null;
  return <button type="button" class="nx-btn sm" data-act="wf-room" onClick={() => navigate({ item: "room:" + item.roomId, turn: null })}>
    {item.status === "approval" ? t("去协作室审核") : t("打开协作室")}
  </button>;
}

export function WorkflowProgress({ item, onChange }: { item: WorkflowItem; onChange: () => Promise<void> }) {
  const mutation = useMutations(onChange);
  const preview = item.candidate?.url;
  return <section class="nx-rm-form nx-wf" aria-label={t("研发工作流")}>
    <ItemState item={item} />
    {item.candidate && <div class="nx-rm-row">
      <span>{t("候选版本")}</span><code>{item.candidate.sha}</code>
      {safeUrl(preview) && <a href={safeUrl(preview)} class="nx-link" target="_blank" rel="noopener noreferrer">{t("打开预发布")}</a>}
    </div>}
    {item.status === "approval" && <div class="nx-rm-banner" data-tone="attention">
      {t("预发布与生产分开。请核对候选版本，在下方请求中决定是否上线。")}
    </div>}
    <ol class="nx-wf-steps">
      {(item.plan?.nodes.map(() => "spec" as const) ?? steps).map((step, index) => {
        const node = item.plan?.nodes[index];
        const attempts = item.attempts.filter((a) => node ? a.nodeIndex === index : a.step === step);
        const last = attempts.at(-1);
        const model = node?.model ?? item.models?.[step];
        const current = (node ? item.cursor === index : item.step === step) && !["done", "cancelled"].includes(item.status);
        // 打回后保留旧版本的验证记录，不能把旧通过状态沿用到新一轮。
        const stale = !node && item.step && steps.indexOf(step) > steps.indexOf(item.step) && !!last && item.status !== "done";
        const state = current ? item.status : stale ? "stale" : last?.status;
        const label = current ? STATUS[item.status] : stale ? "上轮记录" : last ? ATTEMPT[last.status] : "未开始";
        return <li key={index} data-step={node ? index : step} aria-current={current ? "step" : undefined}>
          <div class="nx-rm-row">
            <b>{node?.name ?? t(STEPS[step])}</b>
            <span data-wf-state={state}>{t(label)}</span>
            {model && <span class="nx-dim">{model.provider} · {model.model}</span>}
          </div>
          {node && <div class="nx-dim nx-wf-text">{node.instruction}</div>}
          {attempts.map((a, i) => <details key={i}>
            <summary>{t(OPERATION[a.op || step])} · {t(ATTEMPT[a.status])}{a.sha && <code> · {a.sha.slice(0, 10)}</code>}</summary>
            <div class="nx-rm-row nx-dim">
              <span>{[a.provider, a.model].filter(Boolean).join(" · ")}</span>
              {a.sha && <code>{a.sha}</code>}
              {a.taskId && <button type="button" class="nx-link" onClick={() => navigate({ item: a.taskId!, turn: null })}>{t("查看任务")}</button>}
            </div>
            <div class="nx-wf-text">{a.summary}</div>
            {a.checks?.map((check) => <div key={check.id} class="nx-wf-check">
              <b>{check.id} · {t(CHECK[check.status])} · {check.title}</b>
              <div class="nx-wf-text">{check.evidence}</div>
            </div>)}
          </details>)}
        </li>;
      })}
    </ol>
    <ItemActions item={item} mutation={mutation} />
  </section>;
}

type Template = { revision: number; models: Partial<Models> };
type Draft = { id: string; revision: number; text: string };

function ProjectInbox({ project, items, blocked, mutation, onLock, detected }: {
  project: Project; items: WorkflowItem[]; blocked: string; mutation: Mutation; onLock: (value: boolean) => void;
  detected: Detected;
}) {
  const [editing, setEditing] = useState<Template | null>(null);
  const [planId, selectPlan] = useState("");
  const [planEdit, editPlan] = useState<ReadPlan | null>(null);
  const plan = project.plans?.find(p => p.id === planId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [expanded, setExpanded] = useState(!project.models);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const { saving, mutate } = mutation;
  const { roleId, revision } = project;
  const options = modelOptions(caps.value, detected);
  const models = editing?.models || project.models || {};
  const available = (key: string) => options.find((o) => o.key === key);
  const valid = steps.every((s) => available(modelKey(models[s])));
  const ready = !planEdit && !editing && (planId ? !!plan && plan.nodes.every(n => available(modelKey(n.model))) : valid && !!project.models);
  const baseRevision = editing?.revision ?? revision;
  const changed = !!editing && revision !== baseRevision;
  const staleDraft = !!draft?.revision && !items.some((item) => item.id === draft.id && item.revision === draft.revision && item.status === "draft");
  useEffect(() => onLock(!!editing || !!draft || !!planEdit), [!!editing, !!draft, !!planEdit]);

  const saveModels = async () => {
    if (!valid || changed) return;
    if (await mutate({ action: "configure", roleId, models: models as Models, revision: baseRevision })) {
      setEditing(null);
      setExpanded(false);
      toast(t("已保存项目模型"));
    }
  };
  const saveDraft = async () => {
    if (!draft?.text.trim()) return;
    if (await mutate({ action: "draft", ...draft, roleId, text: draft.text.trim() })) {
      setDraft(null);
      toast(t("草稿已保存，提交后才开始执行。"));
    }
  };

  return <>
    <section class="nx-rm-field">
      <label for="wf-text">{draft?.revision ? t("编辑草稿") : t("新需求")}</label>
      <textarea id="wf-text" ref={textRef} class="nx-rm-input" maxLength={10000} rows={4} disabled={saving}
        placeholder={t("描述需求和验收标准，存为草稿不会启动工作流。")} value={draft?.text || ""}
        onInput={(e) => setDraft({ ...(draft || { id: mutationId(), revision: 0 }), text: e.currentTarget.value })} />
      {staleDraft && <div class="nx-rm-banner" data-tone="attention">{t("草稿已在别处更改，请复制需要保留的文字后放弃本地更改。")}</div>}
      <div class="nx-rm-row">
        <span class="nx-spacer" />
        {draft && <button type="button" class="nx-btn sm ghost" disabled={saving} onClick={() => setDraft(null)}>{t("放弃更改")}</button>}
        <button type="button" class="nx-btn sm primary" data-act="wf-save" disabled={saving || !draft?.text.trim() || staleDraft} onClick={saveDraft}>{t("保存草稿")}</button>
      </div>
    </section>
    <section class="nx-rm-form">
      <div class="nx-rm-row">
        <label for="wf-template">{t("流程模板")}</label>
        <select id="wf-template" class="nx-rm-select" value={planId} disabled={saving || !!editing || !!planEdit}
          onChange={(e) => selectPlan(e.currentTarget.value)}>
          <option value="">{t("研发工作流")}</option>
          {planId && !plan && <option value={planId} disabled>{t("模板已在别处更改，请重新选择。")}</option>}
          {project.plans?.map(p => <option key={p.id} value={p.id}>{p.name} · v{p.revision}</option>)}
        </select>
        {!planEdit && <button type="button" class="nx-btn sm" data-act="wf-create-plan" disabled={saving || !!editing}
          onClick={() => editPlan({ id: mutationId(), name: "", revision: 0, nodes: [emptyNode()] })}>{t("新建只读模板")}</button>}
      </div>
      {planEdit ? <PlanEditor plan={planEdit} set={editPlan} options={options} saving={saving}
        stale={!!planEdit.revision && planEdit.revision !== plan?.revision}
        save={async () => {
          if (await mutate({ action: "savePlan", roleId, ...planEdit })) {
            selectPlan(planEdit.id);
            editPlan(null);
          }
        }}
        remove={async () => {
          if (await mutate({ action: "deletePlan", roleId, id: planEdit.id, revision: planEdit.revision })) {
            selectPlan("");
            editPlan(null);
          }
        }} /> : planId ? plan && <>
          <span class="nx-dim">{t("节点按顺序读取同一版本和上游结果。遇到阻塞会暂停，不写代码或发布。")}</span>
          <ol class="nx-wf-steps">{plan.nodes.map((n, i) => <li key={i}>
            <b>{n.name}</b> · {n.model.provider} · {n.model.model}
            {!available(modelKey(n.model)) && <span>{t("{0}（不可用）", n.model.model)}</span>}
            <div class="nx-dim nx-wf-text">{n.instruction}</div>
          </li>)}</ol>
          <button type="button" class="nx-btn sm" disabled={saving} onClick={() => editPlan(plan)}>{t("编辑模板")}</button>
        </> : <>
      <div class="nx-rm-row">
        <b>{t("节点模型")}</b>
        <span class="nx-dim">{ready ? t("已配置 7 个节点") : t("保存后可提交需求")}</span>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t("收起") : t("配置模型")}
        </button>
      </div>
      {expanded && <>
        <span class="nx-dim">{t("按项目保存，只影响之后提交的需求。上线节点的模型负责准备发布说明，生产上线需你放行。")}</span>
        {!options.length && <span role="status">{t("没有可用型号，请检查引擎配置后刷新。")}</span>}
        {steps.map((step, i) => {
          const key = modelKey(models[step]);
          return <label class="nx-wf-model" key={step}>
            <span>{i + 1} · {t(STEPS[step])}</span>
            <select class="nx-rm-select" data-step={step} value={key} disabled={saving}
              onChange={(e) => {
                const next = available(e.currentTarget.value);
                if (next) setEditing({ revision: baseRevision, models: { ...models, [step]: next.value } });
              }}>
              <option value="" disabled>{t("选择模型")}</option>
              {key && !available(key) && <option disabled value={key}>{t("{0}（不可用）", key)}</option>}
              {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
          </label>;
        })}
        {changed && <div class="nx-rm-banner" data-tone="attention">{t("模型配置已在别处更新，请放弃更改后重新选择。")}</div>}
        <div class="nx-rm-row">
          <button type="button" class="nx-btn sm" data-act="wf-copy" disabled={saving || !available(modelKey(models.intake))}
            onClick={() => setEditing({ revision: baseRevision, models: Object.fromEntries(steps.map((s) => [s, models.intake])) })}>
            {t("全部沿用首个模型")}
          </button>
          <span class="nx-spacer" />
          {editing && <button type="button" class="nx-btn sm ghost" disabled={saving} onClick={() => setEditing(null)}>{t("放弃更改")}</button>}
          <button type="button" class="nx-btn sm" data-act="wf-configure" disabled={saving || !editing || !valid || changed} onClick={saveModels}>{t("保存模型")}</button>
        </div>
      </>}
      </>}
    </section>
    {!items.length && <span class="nx-dim">{t("这个项目还没有需求。")}</span>}
    {items.map((item) => <article key={item.id} class="nx-rm-form" data-workflow-id={item.id}>
      <ItemState item={item} />
      <div class="nx-wf-text">{item.text}</div>
      {item.status === "draft" && <div class="nx-rm-banner" data-tone="attention" id={"wf-risk-" + item.id}>
        {planId ? plan ? t("使用只读模板「{0}」运行，不会写入或上线。", plan.name) : t("模板已在别处更改，请重新选择。")
          : t("仅提交可信需求。自测和预发布会以本机用户权限运行生成的代码与测试，生产上线另需确认。")}
      </div>}
      <div class="nx-rm-row">
        {item.status === "draft" && <>
          <button type="button" class="nx-btn sm" data-act="wf-edit" disabled={saving || !!draft}
            onClick={() => { setDraft({ id: item.id, revision: item.revision, text: item.text }); textRef.current?.focus(); }}>{t("编辑草稿")}</button>
          <button type="button" class="nx-btn sm" data-act="wf-submit" aria-describedby={"wf-risk-" + item.id}
            title={blocked || (!ready ? t("请先保存节点模型") : "")}
            disabled={saving || !ready || !!blocked || !!draft}
            onClick={() => mutate({ action: "submit", id: item.id, revision: item.revision, projectRevision: plan?.revision ?? revision,
              ...(planId ? { planId } : {}) })}>
            {t("提交并启动")}
          </button>
        </>}
        <RoomLink item={item} />
        {item.id !== draft?.id && <ItemActions item={item} mutation={mutation} blocked={blocked} />}
      </div>
    </article>)}
  </>;
}

export function WorkflowInbox() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const [role, setRole] = useState(lastRole);
  const [detected, setDetected] = useState<Detected>({});
  const [locked, setLocked] = useState(false);
  const mutation = useMutations((next) => { setData(next); setError(""); });
  const { version, busy, saving } = mutation;
  const loading = useRef(false);
  const load = async () => {
    if (busy.current || loading.current) return;
    loading.current = true;
    const token = ++version.current;
    try {
      const result = await getJSON<Snapshot>(endpoint);
      if (version.current !== token) return;
      setData(result);
      setError("");
    } catch (e) {
      if (version.current === token) setError(e instanceof Error ? e.message : String(e));
    } finally {
      loading.current = false;
    }
  };
  const refresh = () => {
    void load();
    void refreshCatalog();
    void getJSON<{ detectedClis?: Detected }>("/api/engine/active").then((r) => setDetected(r.detectedClis || {}), () => {});
  };
  useEffect(refresh, []);
  const active = data?.items.some((item) => ["running", "queued", "approval"].includes(item.status));
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 7000);
    return () => clearInterval(timer);
  }, [active]);

  const project = data?.projects.find((p) => p.roleId === role) || data?.projects[0];
  useEffect(() => {
    if (project) setRole(project.roleId);
  }, [project?.roleId]);
  const items = data?.items.filter((item) => item.roleId === project?.roleId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) || [];
  const detached = data?.items.filter((item) => !data.projects.some((p) => p.roleId === item.roleId)) || [];
  return <section class="nx-rm-wrap">
    <header class="nx-rm-head">
      <BackButton />
      <span class="nx-rm-title">{t("研发工作流 · 需求箱")}</span>
      <span class="nx-spacer" />
      <button type="button" class="nx-btn sm ghost" disabled={saving} onClick={refresh}>{t("刷新")}</button>
    </header>
    <div class="nx-rm-scroll">
      <div class="nx-rm-new nx-wf">
        {error && <div class="nx-rm-banner" data-tone="danger" role="alert">{error}</div>}
        {!data && !error && <span class="nx-dim">{t("正在载入…")}</span>}
        {data?.blocked && <div class="nx-rm-banner" data-tone="attention" role="status">{data.blocked}</div>}
        {data && !project && <div class="nx-rm-banner">{t("暂无支持研发工作流的项目，请检查项目角色和预发布能力。")}</div>}
        {project && <>
          <div class="nx-rm-field">
            <label for="wf-project">{t("目标项目与研发 Owner")}</label>
            <select class="nx-rm-select" id="wf-project" value={project.roleId} disabled={saving || locked} onChange={(e) => {
              lastRole = e.currentTarget.value;
              setRole(lastRole);
            }}>
              {data!.projects.map((p) => <option key={p.roleId} value={p.roleId}>{p.project} · {p.roleName} · {p.scope}</option>)}
            </select>
            <span class="nx-dim">{project.dir}</span>
          </div>
          <ProjectInbox key={project.roleId} project={project} items={items} blocked={data!.blocked} mutation={mutation} onLock={setLocked} detected={detected} />
        </>}
        {!!detached.length && <b>{t("项目不可用的历史需求")}</b>}
        {detached.map((item) => <article key={item.id} class="nx-rm-form">
          <ItemState item={item} />
          <div class="nx-wf-text">{item.text}</div>
          <div class="nx-rm-row">
            <RoomLink item={item} />
            <ItemActions item={item} mutation={mutation} blocked={t("项目不可用")} />
          </div>
        </article>)}
      </div>
    </div>
  </section>;
}

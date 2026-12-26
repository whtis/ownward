import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, mutationId, postResult, type ApiError } from "../api.ts";
import { t } from "../i18n.ts";
import { DirPicker } from "../new/DirPicker.tsx";
import { loadRoles, roles, rolesError } from "../roles/store.ts";
import { daemonState } from "../state.ts";
import { ConfirmButton } from "./ConfirmButton.tsx";

const endpoint = "/api/today/dispatch-queue";
const labels = { queued: "待派发", starting: "派发中", running: "进行中", failed: "失败", unknown: "待核对" };
type Row = {
  id: string; state: keyof typeof labels; prompt: string; dir: string; roleName?: string;
  taskId?: string; waiting?: boolean; error?: string;
};
type Snapshot = { revision: number; paused: boolean; limit: number; blocked: string; items: Row[] };

export function DispatchQueue({ openTask }: { openTask: (button: HTMLButtonElement, id: string) => void }) {
  const [open, setOpen] = useState(false), [queue, setQueue] = useState<Snapshot>();
  const [busy, setBusy] = useState(false), [fetchError, setFetchError] = useState(""), [error, setError] = useState("");
  const [roleId, setRole] = useState(""), [browse, setBrowse] = useState(false);
  const [dir, setDir] = useState(() => String((daemonState.peek()?.dispatchDefaults as { dir?: string } | undefined)?.dir || ""));
  const [draft, setDraft] = useState(""), [separate, setSeparate] = useState(true);
  const generation = useRef(0), submitting = useRef(false);
  const retry = useRef<{ input: string; key: string } | undefined>(undefined);
  const refresh = async () => {
    const n = ++generation.current;
    try {
      const data = await getJSON<Snapshot>(endpoint);
      if (generation.current !== n) return;
      if (!Array.isArray(data?.items)) throw new Error(t("服务未返回派发队列"));
      setQueue(data);
      setFetchError("");
    } catch (e) {
      if (generation.current === n) setFetchError((e as ApiError).message);
    }
  };
  useEffect(() => {
    void refresh();
    if (open) void loadRoles();
    const check = () => { if (!document.hidden && !submitting.current) void refresh(); };
    const timer = setInterval(check, open ? 4000 : 20000);
    document.addEventListener("visibilitychange", check);
    return () => { generation.current++; clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, [open]);

  const submit = async (action: string, args: object = {}) => {
    if (!queue || submitting.current) return false;
    submitting.current = true;
    generation.current++;
    setBusy(true);
    setError("");
    const r = await postResult<Snapshot>(endpoint, { action, revision: queue.revision, ...args });
    submitting.current = false;
    setBusy(false);
    if (!r.ok || !Array.isArray(r.items)) {
      setError(r.ok ? t("服务未返回派发队列") : t(r.msg));
      void refresh();
      return false;
    }
    generation.current++;
    setQueue(r);
    setFetchError("");
    return true;
  };
  const prompts = (separate ? draft.split(/\r?\n/) : [draft]).map((v) => v.trim()).filter(Boolean);
  const add = async () => {
    const data = { prompts, dir: dir.trim(), roleId };
    const input = JSON.stringify(data);
    if (input !== retry.current?.input) retry.current = { input, key: mutationId() };
    if (await submit("add", { ...data, clientMutationId: retry.current.key })) {
      setDraft("");
      retry.current = undefined;
    }
  };
  const items = queue?.items || [];
  const queued = items.filter((r) => r.state === "queued").length;
  const failed = items.filter((r) => r.state === "failed" || r.state === "unknown").length;
  const active = items.filter((r) => r.state === "running" || r.state === "starting" || r.state === "unknown").length;
  const choices = (roles.value || []).filter((r) => !r.conflict && r.status === "active" && r.dirs?.length);
  const role = choices.find((r) => r.id === roleId);
  return <div class="nx-dq">
    <div class="nx-dq-bar">
      <button class="nx-btn sm ghost" type="button" aria-expanded={open} disabled={busy}
        onClick={() => setOpen(!open)}>{open ? "−" : "＋"} {t("派发队列")}</button>
      {queue && <span>{queue.paused ? t("已暂停") : t("自动派发")} · {t("{0} 件待派发", queued)} · {t("占用 {0}/{1}", active, queue.limit)}</span>}
      {failed > 0 && <span class="nx-dq-error">{t("{0} 件需核对", failed)}</span>}
      {fetchError && <button type="button" class="nx-btn sm" onClick={() => void refresh()}>{t("重试")}</button>}
      {queue && open && <div class="nx-dq-controls">
        <label>{t("并发上限")} <select disabled={busy} value={queue.limit} onChange={(e) => void submit("limit", { limit: Number(e.currentTarget.value) })}>
          {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
        </select></label>
        <button class="nx-btn sm" type="button" disabled={busy || (queue.paused && (!queued || !!queue.blocked))}
          onClick={() => void submit(queue.paused ? "resume" : "pause")}>{queue.paused ? t("开始派发") : t("暂停派发")}</button>
      </div>}
    </div>
    {(error || fetchError) && <div class="nx-dq-error" role="alert">{error || fetchError}</div>}
    {queue?.blocked && (open || !!queued) && <div role="status">{t(queue.blocked)}</div>}
    {open && queue && <>
      <p>{t("按加入顺序启动独立会话，等待答复或审批时仍占名额。暂停或调低上限不会停止已派发的任务。")}</p>
      <div class="nx-dq-rows">{items.map((r) => <div class="nx-dq-row" key={r.id} data-state={r.state}>
        <span class={r.error ? "nx-dq-error" : r.waiting ? "nx-dq-wait" : ""}>{t(r.waiting ? "需要你" : labels[r.state])}</span>
        <div class="nx-dq-content">
          <details><summary>{r.prompt}</summary><div>{r.prompt}</div></details>
          <small>{[r.roleName, r.dir].filter(Boolean).join(" · ")}</small>
          {r.error && <div class="nx-dq-error">{t(r.error)}</div>}
        </div>
        <div class="nx-dq-actions">
          {r.taskId && <button type="button" class="nx-btn sm ghost" onClick={(e) => openTask(e.currentTarget, r.taskId!)}>{t("打开会话")}</button>}
          {r.state === "queued" && <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void submit("cancel", { id: r.id })}>{t("撤回")}</button>}
          {r.state === "failed" && <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void submit("dismiss", { id: r.id })}>{t("移除")}</button>}
          {r.state === "unknown" && <ConfirmButton label={t("释放名额")} ask={t("已核对原任务？释放后可能启动下一件。")} disabled={busy}
            onConfirm={() => submit("dismiss", { id: r.id })} />}
        </div>
      </div>)}</div>
      <div class="nx-dq-form">
        <div class="nx-dq-target">
          <select value={roleId} disabled={busy} aria-label={t("指派角色")} onChange={(e) => {
            const id = e.currentTarget.value;
            setRole(id);
            if (id) setDir(choices.find((x) => x.id === id)?.dirs?.[0] || "");
          }}>
            <option value="">{t("指定目录，不带角色")}</option>
            {choices.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          {roleId ? <select value={dir} disabled={busy} aria-label={t("工作目录")} onChange={(e) => setDir(e.currentTarget.value)}>
            {role?.dirs?.map((d) => <option key={d} value={d}>{d}</option>)}
          </select> : <>
            <input aria-label={t("工作目录")} placeholder={t("工作目录")} value={dir} disabled={busy} onInput={(e) => setDir(e.currentTarget.value)} />
            <button type="button" class="nx-btn sm" disabled={busy} onClick={() => setBrowse(true)}>{t("浏览")}</button>
          </>}
        </div>
        {rolesError.value && <div role="alert" class="nx-dq-error">{rolesError.value}</div>}
        <textarea rows={3} disabled={busy} aria-label={t("待派发任务")} value={draft} onInput={(e) => setDraft(e.currentTarget.value)}
          placeholder={separate ? t("每行一件独立任务，最多 20 件") : t("输入一件任务的完整要求")} />
        <div class="nx-dq-bar">
          <label><input type="checkbox" checked={separate} disabled={busy} onChange={() => setSeparate(!separate)} /> {t("按行拆分")}</label>
          <span>{t("沿用引擎设置，使用工作区权限")}</span>
          <button type="button" class="nx-btn sm primary" onClick={() => void add()}
            disabled={busy || !dir.trim() || (!!roleId && !role?.dirs?.includes(dir)) || !prompts.length || prompts.length > 20}>
            {t(queue.paused ? "加入队列（{0}）" : "加入并自动派发（{0}）", prompts.length)}
          </button>
        </div>
        {prompts.length > 20 && <span role="alert" class="nx-dq-error">{t("每批最多 20 件任务")}</span>}
      </div>
      {browse && <DirPicker start={dir || null} onPick={(v) => { setDir(v); setBrowse(false); }} onClose={() => setBrowse(false)} />}
    </>}
  </div>;
}

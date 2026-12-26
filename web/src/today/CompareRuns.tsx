import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, mutationId, postResult } from "../api.ts";
import { locale, t } from "../i18n.ts";
import { BUILTIN } from "../new/catalog.ts";
import { DirPicker } from "../new/DirPicker.tsx";
import { daemonState } from "../state.ts";
import { ageText, formatTime } from "../time.ts";
import { canChoose, type CompareProps, type Comparison, type Comparisons, type OpenTask, type Side } from "./comparison.ts";

const endpoint = "/api/today/comparisons";
const states = { starting: "启动中", running: "进行中", waiting: "需要你", failed: "失败", unknown: "待核对", done: "已完成" };
const checks = { pending: "等待检查", passed: "检查通过", failed: "检查失败", unknown: "未确认检查结果" };
const name = (provider: string) => BUILTIN.caps[provider]?.label || provider;
const when = (at: number) => Date.now() - at < 86_400_000 ? ageText(at, Date.now(), t) : formatTime(at, "short");

function Results({ item, disabled, choose, openTask }: {
  item: Comparison; disabled: boolean; choose: (side: Side) => void; openTask: OpenTask;
}) {
  const [confirm, setConfirm] = useState<Side>();
  const picked = item.sides.findIndex((s) => s.taskId && s.taskId === item.pickedTaskId);
  const visit = (button: HTMLButtonElement, taskId: string, drawer?: "changes") => {
    history.replaceState({ ...history.state, comparison: item.id }, "");
    openTask(button, taskId, drawer);
  };
  return <>
    <div class="nx-cmp-line">
      <code>{item.dir}</code><code title={item.base}>{item.base.slice(0, 10)}</code><code>{item.check}</code>
    </div>
    <details><summary>{t("共同需求")}</summary><div class="nx-cmp-prompt">{item.prompt}</div></details>
    <span>{t("仅统计首轮。选中后在原任务评审，未选分支无法从工作台交付。")}</span>
    {picked >= 0 && <strong role="status">{t(picked === 0 ? "保留初选 A" : "改选 B")} · {name(item.sides[picked].provider)}
      {item.pickedAt && " · " + formatTime(item.pickedAt)} · {t("打开改动继续人工评审")}</strong>}
    <div class="nx-cmp-pair">{item.sides.map((side, i) => {
      const letter = i === 0 ? "A" : "B";
      const asking = confirm && confirm.taskId === side.taskId && confirm.revision === side.revision && confirm.checkStatus === side.checkStatus;
      const failed = side.state === "failed" || side.state === "unknown";
      return <section key={letter} class="nx-cmp-side" data-side={letter}>
        <div class="nx-cmp-line">
          <strong>{letter} · {name(side.provider)}</strong>
          <span class={failed ? "nx-cmp-error" : side.state === "waiting" ? "nx-cmp-wait" : ""}>{t(states[side.state])}</span>
          {side.elapsedMs != null && <span>{t("{0} 秒", (side.elapsedMs / 1000).toFixed(1))}</span>}
        </div>
        {side.branch && <code>{side.branch}</code>}
        {side.error && <div class="nx-cmp-error">{t(side.error)}</div>}
        <div class="nx-cmp-line">
          <span data-check={side.checkStatus}>{t(checks[side.checkStatus])}</span>
          {side.checkDetail && <span class="nx-cmp-detail">{side.checkDetail.split(" · ").map((part) => t(part)).join(" · ")}</span>}
        </div>
        <div class="nx-cmp-line">
          <span>{t(i === 0 ? "初选用量" : "额外用量")}</span>
          <span>{side.tokens != null ? side.tokens.toLocaleString(locale) + " tokens" : t("用量未上报")}</span>
          <span>{side.costUsd != null ? "USD " + side.costUsd.toLocaleString(locale, { maximumFractionDigits: 6 }) : t("费用未上报")}</span>
        </div>
        <div>
          {side.added != null && side.removed != null && <span class="nx-cmp-stat">+{side.added} −{side.removed}</span>}
          {side.files?.length ? <details><summary>{t("{0} 个文件", side.fileCount ?? side.files.length)}</summary>
            {!!side.fileCount && side.fileCount > side.files.length && <span>{t("仅列前 {0} 个文件", side.files.length)}</span>}
            {side.files.map((file) => <div key={file}><code>{file}</code></div>)}
          </details> : side.files && !side.error && <span>{t("没有改动")}</span>}
        </div>
        <div class="nx-cmp-line nx-cmp-actions">
          {side.taskId && <>
            <button type="button" class="nx-btn sm ghost" onClick={(e) => visit(e.currentTarget, side.taskId!)}>{t("打开会话")}</button>
            <button type="button" class="nx-btn sm" onClick={(e) => visit(e.currentTarget, side.taskId!, "changes")}>{t("看改动")}</button>
          </>}
          {canChoose(item, side) && (asking ? <>
            <span>{t(side.checkStatus === "passed" ? "仅记录选择，仍需人工评审。" : "检查尚未通过，仍选它进入人工评审？")}</span>
            <button type="button" class="nx-btn sm primary" disabled={disabled} onClick={() => {
              setConfirm(undefined);
              choose(side);
            }}>{t("确认选择 {0}", letter)}</button>
            <button type="button" class="nx-btn sm ghost" onClick={() => setConfirm(undefined)}>{t("取消")}</button>
          </> : <button type="button" class="nx-btn sm" disabled={disabled} onClick={() => setConfirm(side)}>{t("选 {0} 评审", letter)}</button>)}
        </div>
      </section>;
    })}</div>
  </>;
}

export function CompareRuns({ open, backId, openTask }: CompareProps) {
  const [data, setData] = useState<Comparisons>();
  const [selected, setSelected] = useState(backId), [limit, setLimit] = useState(backId ? 100 : 20);
  const [busy, setBusy] = useState(false), [fetchError, setFetchError] = useState(""), [error, setError] = useState("");
  const [dir, setDir] = useState(() => String((daemonState.peek()?.dispatchDefaults as { dir?: string })?.dir || ""));
  const [browse, setBrowse] = useState(false), [prompt, setPrompt] = useState("");
  const [first, setFirst] = useState(""), [second, setSecond] = useState(""), [check, setCheck] = useState("");
  const retry = useRef<{ input: string; key: string } | undefined>(undefined);
  const pending = useRef<AbortController | undefined>(undefined), writing = useRef(false), active = useRef(false);

  const refresh = async () => {
    if (!active.current || pending.current || writing.current) return;
    const request = pending.current = new AbortController();
    try {
      const result = await getJSON<Comparisons>(endpoint + "?limit=" + limit, { signal: request.signal });
      if (request.signal.aborted) return;
      if (!result?.ok || !Array.isArray(result.providers) || !Array.isArray(result.checks) || !Array.isArray(result.items))
        throw new Error(t("服务未返回对比记录"));
      setData(result);
      setSelected((id) => id ?? result.items[0]?.id ?? "");
      setCheck((v) => v || (result.checks.includes("./verify.sh") ? "./verify.sh" : result.checks[0] || ""));
      setFetchError("");
    } catch (e) {
      if (!request.signal.aborted) setFetchError((e as Error).message);
    } finally {
      if (pending.current === request) pending.current = undefined;
    }
  };
  const stopRead = () => { pending.current?.abort(); pending.current = undefined; };
  useEffect(() => {
    if (backId) history.replaceState({ ...history.state, comparison: undefined }, "");
  }, []);
  useEffect(() => {
    if (!open) return;
    active.current = true;
    void refresh();
    const poll = () => { if (!document.hidden) void refresh(); };
    const timer = setInterval(poll, 10000);
    document.addEventListener("visibilitychange", poll);
    return () => { active.current = false; stopRead(); clearInterval(timer); document.removeEventListener("visibilitychange", poll); };
  }, [open, limit]);

  const item = data?.items.find((row) => row.id === selected);
  const duplicate = !!first && first === second;
  const disabled = busy || !!fetchError;
  const canStart = !!data && !data.blocked && !disabled && !duplicate && data.providers.includes(first) && data.providers.includes(second)
    && data.checks.includes(check) && !!dir.trim() && !!prompt.trim() && prompt.length <= 12000;
  const submit = async (side?: Side) => {
    if (writing.current || (side ? disabled || !item || !canChoose(item, side) : !canStart)) return;
    writing.current = true;
    stopRead();
    setBusy(true);
    setError("");
    const params = { dir: dir.trim(), prompt: prompt.trim(), check, providers: [first, second] };
    const input = JSON.stringify(params);
    if (!side && retry.current?.input !== input) retry.current = { input, key: mutationId() };
    const result = await postResult<{ id: string }>(endpoint, side
      ? { action: "choose", id: item!.id, taskId: side.taskId, revision: side.revision }
      : { action: "create", ...params, clientMutationId: retry.current!.key });
    writing.current = false;
    if (!result.ok || !result.id) {
      setError(result.ok ? t("服务未返回对比记录") : t(result.msg));
    } else {
      setSelected(result.id);
      if (!side) { retry.current = undefined; setPrompt(""); }
    }
    await refresh();
    setBusy(false);
  };
  const engine = (title: string, value: string, set: (id: string) => void) =>
    <label>{title}<select disabled={busy} value={value} onChange={(e) => set(e.currentTarget.value)}>
      <option value="">{t("选择引擎")}</option>
      {data?.providers.map((p) => <option key={p} value={p}>{name(p)}</option>)}
    </select></label>;

  return <>
    <div class="nx-cmp-line">
      <select class="nx-cmp-history" aria-label={t("对比记录")} value={selected || ""} disabled={busy}
        onChange={(e) => { setSelected(e.currentTarget.value); setError(""); }}>
        <option value="">{t("新建对比")}</option>
        {selected && !item && <option value={selected}>{t("所选对比")}</option>}
        {data?.items.map((row) => <option key={row.id} value={row.id}>
          {when(row.createdAt)} · {row.pickedTaskId ? t("已选择") + " · " : ""}{row.prompt.slice(0, 60)}
        </option>)}
      </select>
      {limit === 20 && data && data.items.length >= 20 && <button type="button" class="nx-btn sm ghost" disabled={busy}
        onClick={() => setLimit(100)}>{t("更多记录")}</button>}
      <button type="button" class="nx-btn sm" disabled={busy} onClick={() => void refresh()}>{t(fetchError ? "重试" : "刷新")}</button>
      {selected && data && <button type="button" class="nx-btn sm" disabled={busy} onClick={() => { setSelected(""); setError(""); }}>{t("新建对比")}</button>}
    </div>
    {fetchError && <div class="nx-cmp-error" role="alert">{fetchError}</div>}
    {error && <div class="nx-cmp-error" role="alert">{error}</div>}
    {!data && !fetchError && <span role="status">{t("正在载入…")}</span>}
    {data && selected && !item && !busy && <span role="status">{t("当前列表找不到这条对比，请刷新或查看更多记录。")}</span>}
    {item && <Results key={item.id} item={item} disabled={disabled} choose={(s) => void submit(s)} openTask={openTask} />}
    {data && !selected && <>
      <div class="nx-cmp-line">
        <input class="nx-cmp-dir" aria-label={t("Git 仓库根目录")} placeholder={t("Git 仓库根目录的绝对路径")} value={dir}
          disabled={busy} onInput={(e) => setDir(e.currentTarget.value)} />
        <button type="button" class="nx-btn sm" disabled={busy} onClick={() => setBrowse(true)}>{t("浏览")}</button>
      </div>
      <div class="nx-cmp-fields">
        {engine(t("初选 A"), first, setFirst)}{engine(t("对照 B"), second, setSecond)}
        <label>{t("共同检查")}<select disabled={busy} value={check} onChange={(e) => setCheck(e.currentTarget.value)}>
          {data.checks.map((c) => <option key={c} value={c}>{c}</option>)}
        </select></label>
      </div>
      <textarea rows={3} aria-label={t("共同需求")} maxLength={12000} value={prompt} placeholder={t("输入同一份需求和验收条件")}
        disabled={busy} onInput={(e) => setPrompt(e.currentTarget.value)} />
      {data.blocked ? <span role="status">{t(data.blocked)}</span> : data.providers.length < 2
        ? <span role="status">{t("需要两个已配置且支持工作区权限的引擎。")}</span>
        : !data.checks.length ? <span role="status">{t("未配置共同检查。")}</span>
        : duplicate && <span class="nx-cmp-error" role="alert">{t("请选择两个不同的引擎。")}</span>}
      <div class="nx-cmp-line">
        <span>{t("从当前提交分别建工作树，以工作区权限运行。两个引擎各消耗一份额度，选择后仍需人工评审和发布。")}</span>
        <button type="button" class="nx-btn sm primary" disabled={!canStart} onClick={() => void submit()}>{t("开始对比")}</button>
      </div>
    </>}
    {open && browse && <DirPicker start={dir || null} onPick={(v) => { setDir(v); setBrowse(false); }} onClose={() => setBrowse(false)} />}
  </>;
}

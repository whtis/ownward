import { useEffect, useRef, useState } from "preact/hooks";
import type { Dashboard, Entry, Job, Settings } from "../src/types.ts";
import { locale, t } from "../../../web/src/i18n.ts";
import { safeUrl } from "../../../web/src/safe-url.ts";
import { configureTime, formatTime } from "../../../web/src/time.ts";
import { askConfirm } from "../../../web/src/settings/Confirm.tsx";
import { Failed, Loading } from "../../../web/src/settings/bits.tsx";
import {
  blankRule, contactStatus, draftOf, filterEntries, jobLink, resumeStatus, settingsOf, shanghaiDay,
  type Draft, type RuleDraft,
} from "./boss-model.ts";
import { rawPost } from "../../../web/src/settings/net.ts";

type Action = "state" | "login" | "pause" | "refresh" | "preview" | "enable" | "skip" | "retry" | "history" | "import";
type Request = (action: Action, data?: object) => Promise<void>;
type Controls = { run: Request; busy: boolean };
const joined = (ss: string[]) => ss.filter(Boolean).join(" · ");

function JobTitle({ job }: { job: Job }) {
  const url = jobLink(job);
  return <div class="nx-boss-title">
    <b>{job.title}</b>
    <span class="nx-dim">{joined([job.company, job.city, job.salary])}</span>
    {url && <a href={safeUrl(url)} target="_blank" rel="noopener noreferrer">{t("原岗位")} ↗</a>}
  </div>;
}

function RuleFields({ rule, change }: { rule: RuleDraft; change: (patch: Partial<RuleDraft>) => void }) {
  return <>
    <label>{t("职位搜索结果链接")}
      <input required type="url" value={rule.url} placeholder="https://www.zhipin.com/web/geek/jobs?city=…&query=…"
        onInput={e => change({ url: e.currentTarget.value })} />
    </label>
    <div class="nx-boss-grid">
      <label>{t("城市（精确匹配）")}<input required maxLength={32} value={rule.city} onInput={e => change({ city: e.currentTarget.value })} /></label>
      <label>{t("月薪下限高于多少 K（0 不限）")}
        <input required type="number" min="0" max="999" step="any" value={rule.aboveK} onInput={e => change({ aboveK: e.currentTarget.value })} /></label>
      <label>{t("岗位名包含任一词")}<input required value={rule.include} onInput={e => change({ include: e.currentTarget.value })} /></label>
      <label>{t("排除岗位或公司（选填）")}<input value={rule.exclude} onInput={e => change({ exclude: e.currentTarget.value })} /></label>
    </div>
  </>;
}

function Terms({ settings: s }: { settings: Settings }) {
  return <div class="nx-set-rows">
    {s.rules.map((r, i) => <div key={i}><p>{joined([
      r.city, r.include.join(" / "), r.aboveK ? t("月薪下限高于 {0}K", r.aboveK) : t("薪资不限"),
      r.exclude.length ? t("排除 {0}", r.exclude.join(" / ")) : "",
    ])}</p><span class="nx-dim">{r.url}</span></div>)}
    <p>{t("每天 {0} 投递，{1} 独立跟踪进展（上海时间）。招呼和附件合计每天最多涉及 {2} 个岗位。", s.applyAt, s.trackAt, s.limit)}</p>
    <p>{s.greeting ? t("只允许这条招呼语，发前无法核对时暂停。") : t("采用 BOSS 当时的招呼语。请在 BOSS「消息通知 → 设置招呼语」里核对或修改。")}</p>
    {s.greeting && <blockquote>{s.greeting}</blockquote>}
    {s.resume && <p>{t("仅校验完整文件名。更换附件请使用新的唯一文件名。")}</p>}
    <p>{s.resume ? t("仅在双方可发简历后，向自动联系的岗位发送附件「{0}」。", s.resume) : t("不发送附件简历。")}</p>
    <p>{t("不会代你回复其他消息，也不会向导入的历史岗位补发。")}</p>
    <p>{t("跟踪会打开已沟通的聊天，对方可能看到消息已读。")}</p>
  </div>;
}

function RuleEditor({ dashboard, busy, run, clear }: Controls & { dashboard: Dashboard; clear: () => void }) {
  const [draft, setDraft] = useState(() => draftOf(dashboard.settings));
  const settings = settingsOf(draft), preview = dashboard.preview;
  const change = (patch: Partial<Draft>) => { clear(); setDraft({ ...draft, ...patch }); };
  const authorize = async () => {
    if (!settings || !preview) return;
    if (await askConfirm({
      title: t("已确认专窗账号和以下自动投递规则？"),
      body: <div class="nx-boss">
        <Terms settings={settings} />
        <p>{t("启用后，符合条件的新增岗位将自动投递，无需逐条确认。")}</p>
      </div>,
      ok: t("确认并启用"),
    })) await run("enable", { token: preview.token, settings, confirmed: true });
  };
  return <form autocomplete="off" onSubmit={e => {
    e.preventDefault();
    if (settings && !busy) void run("preview", { settings });
  }}>
    <fieldset disabled={busy}>
      <legend>{t("筛选条件")}</legend>
      <p class="nx-dim">{t("从 BOSS 网页复制职位搜索结果链接。每条规则独立匹配，关键词用逗号分隔，每栏最多 20 个。")}</p>
      {draft.rules.map((rule, i) => <div class="nx-boss-rule" key={i}>
        {draft.rules.length > 1 && <div class="nx-set-acts">
          <b>{t("规则 {0}", i + 1)}</b>
          <button class="nx-btn sm ghost" type="button" onClick={() => change({ rules: draft.rules.filter((_, j) => i !== j) })}>{t("移除")}</button>
        </div>}
        <RuleFields rule={rule} change={patch => change({ rules: draft.rules.map((r, j) => i === j ? { ...r, ...patch } : r) })} />
      </div>)}
      {draft.rules.length < 5 && <div><button class="nx-btn sm" type="button" onClick={() => change({ rules: [...draft.rules, blankRule()] })}>{t("添加规则")}</button></div>}
      <div class="nx-boss-grid">
        <label>{t("每日上限（1–30）")}
          <input required type="number" min="1" max="30" value={draft.limit} onInput={e => change({ limit: e.currentTarget.value })} /></label>
        <label>{t("投递时间（上海）")}<input required type="time" value={draft.applyAt} onInput={e => change({ applyAt: e.currentTarget.value })} /></label>
        <label>{t("跟踪时间（上海）")}<input required type="time" value={draft.trackAt} onInput={e => change({ trackAt: e.currentTarget.value })} /></label>
      </div>
      {draft.applyAt === draft.trackAt && <p role="alert">{t("投递与跟踪请选择不同时间。")}</p>}
      <label>{t("打招呼方式")}
        <select value={draft.exact ? "exact" : "platform"} onChange={e => change({ exact: e.currentTarget.value === "exact" })}>
          <option value="platform">{t("使用 BOSS 当前招呼语")}</option>
          <option value="exact">{t("仅当招呼语与指定文字一致时投递")}</option>
        </select>
      </label>
      {draft.exact && <label>{t("BOSS 中已设置的完整招呼语（无法核实时暂停）")}
        <input required maxLength={300} value={draft.greeting} onInput={e => change({ greeting: e.currentTarget.value })} /></label>}
      <label class="nx-boss-check">
        <input type="checkbox" checked={draft.attach} onChange={e => change({ attach: e.currentTarget.checked })} />
        {t("平台允许后自动发送指定版本的附件简历")}
      </label>
      {draft.attach && <label>{t("BOSS 已上传的完整简历文件名，含扩展名")}
        <input required maxLength={160} value={draft.resume} onInput={e => change({ resume: e.currentTarget.value })} /></label>}
      <div class="nx-set-acts">
        <button type="submit" data-act="preview" class={preview ? "nx-btn" : "nx-btn primary"} disabled={!settings}>{t("只读预览")}</button>
        <span class="nx-dim">{t("预览不发消息。首次启用或更改筛选时，先记录现有岗位。")}</span>
      </div>
      {preview && settings && <div class="nx-boss-review">
        <b>{t("当前共 {0} 个岗位，匹配 {1} 个", preview.total, preview.jobs.length)}</b>
        <p>{t("新增以搜索结果中首次出现为准。排名变化可能带来旧岗位，无法保证是新发布。")}</p>
        {dashboard.entries.some(e => e.status === "pending") &&
          <p>{t("筛选条件不变时，恢复后继续处理待投递岗位。修改筛选会跳过原有候选。")}</p>}
        <div class="nx-boss-scroll">{preview.jobs.map(job => <JobTitle key={job.id} job={job} />)}</div>
        {preview.sample && <p class="nx-dim">
          {t("首个匹配岗位的详情检查")} · {preview.sample.contact === "new" ? t("可发起沟通") :
            preview.sample.contact === "contacted" ? t("已沟通") : t("待核实")}
          {preview.sample.reason && <span role="alert"> · {preview.sample.reason}</span>}
        </p>}
        <Terms settings={settings} />
        <div><button type="button" class="nx-btn primary" data-act="enable" onClick={authorize}>{t("核对并启用")}</button></div>
      </div>}
    </fieldset>
  </form>;
}

function ImportHistory({ history, busy, run, clear }: Controls & { history?: Dashboard["history"]; clear: () => void }) {
  const today = shanghaiDay(Date.now());
  const [day, setDay] = useState(today);
  function choose(value: string) { clear(); setDay(value); }
  return <details class="nx-boss-import">
    <summary>{t("从本机旁观导入历史")}</summary>
    <div class="nx-set-rows">
      <p class="nx-dim">{t("仅预览所选上海日期的 BOSS 投递记录。确认后按岗位去重，只跟踪，不补发。")}</p>
      <div class="nx-set-acts">
        <input aria-label={t("记录日期")} type="date" value={day} max={today} disabled={busy} onInput={e => choose(e.currentTarget.value)} />
        <button class="nx-btn ghost" type="button" disabled={busy} onClick={() => choose(shanghaiDay(Date.now() - 86400000))}>{t("昨天")}</button>
        <button class="nx-btn" type="button" disabled={busy || !day || day > today} data-act="history" onClick={() => run("history", { day })}>{t("预览历史")}</button>
      </div>
      {history && (history.rows.length ? <>
        <div class="nx-boss-scroll">
          {history.rows.map(row => <div key={row.id} class="nx-boss-past">
            <JobTitle job={row} />
            <p>{formatTime(row.at)} · {t(contactStatus[row.status])}</p>
            {row.reason && <p role="alert">{row.reason}</p>}
            {row.status === "greeted" && !row.texts.length && <p class="nx-dim">{t("已发文字未知")}</p>}
            {row.texts.map((text, i) => <blockquote key={i}>{text}</blockquote>)}
          </div>)}
        </div>
        <div><button class="nx-btn" type="button" disabled={busy} data-act="import" onClick={() => run("import", { token: history.token })}>
          {t("确认导入 {0} 条", history.rows.length)}
        </button></div>
      </> : <p class="nx-dim">{t("没有找到可核实的记录。跨天会话可再查前一天。")}</p>)}
    </div>
  </details>;
}

function Record({ entry: e, busy, run, enabled }: Controls & { entry: Entry; enabled: boolean }) {
  const change = async (action: "skip" | "retry") => {
    const retry = action === "retry";
    if (await askConfirm({
      title: retry ? t("核实后重新排队？") : t("跳过这个岗位？"),
      body: <div class="nx-set-rows">
        <JobTitle job={e} />
        <p>{retry ? t("先核实平台状态，通过后排到下一次自动投递。") : t("停止向这个岗位自动发送消息和附件。已投进展仍会跟踪。")}</p>
      </div>,
      ok: retry ? t("核实后重试") : t("跳过"),
    })) await run(action, { id: e.id });
  };
  return <div class="nx-boss-record">
    <JobTitle job={e} />
    <div class="nx-set-acts">
      <span data-status={e.status}>{t(contactStatus[e.status])}</span>
      {e.stopped && e.status !== "skipped" && <span>{t("已停止外发")}</span>}
      <span>{t(resumeStatus[e.resume])}</span>{e.version && <span>{e.version}</span>}
      {!e.version && ["sent", "requested"].includes(e.resume) && <span class="nx-dim">{t("简历版本未知")}</span>}
      <span class="nx-dim">{formatTime(e.at, "short")}</span>
    </div>
    {e.reason && <p class={e.status === "failed" ? "nx-boss-error" : "nx-dim"}>{e.reason}</p>}
    <details>
      <summary>{t("动作与状态历史（{0}）", e.events.length)}</summary>
      {["greeted", "contacted", "read", "replied", "unknown"].includes(e.status) && !e.events.some(ev => ev.text)
        && <p class="nx-dim">{t("已发文字未知")}</p>}
      <ol>{e.events.map((ev, i) => <li key={i}>
        <time class="nx-dim">{formatTime(ev.at)}</time> {ev.label}
        {ev.version && <div>{ev.version}</div>}
        {ev.text && <blockquote>{ev.text}</blockquote>}
      </li>)}</ol>
      <div class="nx-set-acts">
        {e.checkedAt && <span class="nx-dim">{t("上次核实 {0}", formatTime(e.checkedAt))}</span>}
        {e.retryable && !enabled && <span class="nx-dim">{t("启用后可核实重试")}</span>}
        <span class="nx-set-flex" />
        {!e.stopped && e.status !== "baseline" && e.status !== "skipped" &&
          <button type="button" data-act="skip" class="nx-btn" onClick={() => change("skip")}>{t("跳过")}</button>}
        {e.retryable && <button type="button" data-act="retry" class="nx-btn" disabled={busy || !enabled} onClick={() => change("retry")}>{t("核实后重试")}</button>}
      </div>
    </details>
  </div>;
}

function Records({ dashboard, ...controls }: Controls & { dashboard: Dashboard }) {
  const [search, setSearch] = useState(""), [contact, setContact] = useState("tracked"), [resume, setResume] = useState("");
  const rows = filterEntries(dashboard.entries, search, contact, resume);
  const baseline = dashboard.entries.filter(e => e.status === "baseline").length;
  return <div class="nx-set-rows">
    <div class="nx-set-acts">
      <b>{t("投递记录（{0}）", rows.length)}</b>
      {!!baseline && <button type="button" class="nx-btn sm ghost" onClick={() => { setContact("baseline"); setSearch(""); setResume(""); }}>
        {t("仅作去重（{0}）", baseline)}
      </button>}
    </div>
    {dashboard.entries.length ? <>
      <div class="nx-boss-grid">
        <input type="search" autocomplete="off" placeholder={t("公司、岗位或城市")} aria-label={t("公司、岗位或城市")}
          value={search} onInput={e => setSearch(e.currentTarget.value)} />
        <select value={contact} aria-label={t("沟通状态")} onChange={e => setContact(e.currentTarget.value)}>
          <option value="tracked">{t("隐藏仅作去重的岗位")}</option>
          <option value="">{t("全部沟通状态")}</option>
          {Object.entries(contactStatus).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
        <select value={resume} aria-label={t("简历状态")} onChange={e => setResume(e.currentTarget.value)}>
          <option value="">{t("全部简历状态")}</option>
          {Object.entries(resumeStatus).map(([value, label]) => <option key={value} value={value}>{t(label)}</option>)}
        </select>
      </div>
      {rows.length ? rows.map(entry => <Record key={entry.id} entry={entry} enabled={dashboard.enabled} {...controls} />)
        : <p class="nx-dim">{t("没有符合条件的记录")}</p>}
    </> : <p class="nx-dim">{t("还没有记录。可从旁观导入已联系的岗位。")}</p>}
  </div>;
}

export function BossPanel() {
  const [data, setData] = useState<Dashboard>();
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [pending, setPending] = useState<Action>();
  const request = useRef(0);
  const clear = () => setData(d => d && { ...d, preview: undefined, history: undefined });
  const run: Request = async (action, payload = {}) => {
    const id = ++request.current;
    setPending(action);
    setError(""); setNotice(""); clear();
    const response = await rawPost<Dashboard & { error?: string }>("/api/plugins/boss-applications/local-panel/action", { action, ...payload });
    // 暂停可抢在刷新请求之前发出。晚到的旧响应不能恢复界面上的启用状态。
    if (id !== request.current) return;
    if (!response.ok || !Array.isArray(response.body?.entries)) {
      // 预览、刷新等失败时，账号验证可能已经触发暂停。只重读本机台账，不重放原请求。
      if (action !== "state") {
        const state = await rawPost<Dashboard>("/api/plugins/boss-applications/local-panel/action", { action: "state" });
        if (id !== request.current) return;
        if (state.ok && Array.isArray(state.body?.entries)) setData(state.body);
      }
      setPending(undefined);
      setError(typeof response.body?.error === "string" ? response.body.error : response.message || t("未能读取投递状态，请重新载入。"));
      return;
    }
    setPending(undefined);
    configureTime({ timeZone: response.body.timezone, locale });
    setData(response.body);
    if (action === "login") setNotice(t("请在 Chrome 专窗登录并确认账号，然后回到这里预览。"));
    if (action === "import") setNotice(t("已合并历史，请在投递记录中查看。"));
  };
  useEffect(() => { void run("state"); }, []);
  useEffect(() => {
    if (!data || (!data.busy && !data.enabled) || data.history || pending || error) return;
    const timer = setTimeout(() => void run("state"), data.busy ? 3000 : 60000);
    return () => clearTimeout(timer);
  }, [data, pending, error]);
  if (!data) return error ? <Failed text={error} retry={() => run("state")} /> : <Loading />;
  const controls = { busy: !!pending || !!data.busy, run };
  return <div class="nx-boss">
    <div class="nx-set-acts">
      <b>{data.enabled ? t("自动投递已启用") : data.settings ? t("已暂停") : t("未启用")}</b>
      <span class="nx-set-flex" />
      <button type="button" data-act="login" class="nx-btn" disabled={controls.busy} onClick={() => run("login")}>{t("打开 Chrome 专窗")}</button>
      <button type="button" data-act="refresh" class="nx-btn" disabled={controls.busy || !data.entries.length} onClick={() => run("refresh")}>{t("只读刷新进展")}</button>
      {data.enabled && <button type="button" data-act="pause" class="nx-btn" disabled={pending === "pause"} onClick={() => run("pause")}>{t("暂停")}</button>}
    </div>
    <p class="nx-dim">{data.entries.length ? t("跟踪会打开已沟通的聊天，对方可能看到消息已读。") : t("先在 Chrome 专窗登录 BOSS，再填写筛选条件并预览。")}</p>
    {(data.nextApply || data.nextTrack) && <p>{joined([
      data.nextApply ? t("下次投递 {0}", formatTime(data.nextApply)) : "",
      data.nextTrack ? t("下次跟踪 {0}", formatTime(data.nextTrack)) : "",
    ])}</p>}
    {(data.lastApply || data.lastTrack) && <p class="nx-dim">{joined([
      data.lastApply ? t("上次投递检查 {0}", formatTime(data.lastApply)) : "",
      data.lastTrack ? t("上次跟踪 {0}", formatTime(data.lastTrack)) : "",
    ])}</p>}
    {data.problem && data.problem !== error && <p role="alert">{data.problem}</p>}
    {error && <div role="alert">{error} <button class="nx-btn" type="button" onClick={() => run("state")}>{t("重新读取状态")}</button></div>}
    {(notice || controls.busy) && <p role="status">{controls.busy ? t("正在处理…") : notice}</p>}
    {data.enabled && data.settings && <details>
      <summary>{t("已授权的投递规则（暂停后可修改）")}</summary>
      <Terms settings={data.settings} />
    </details>}
    <ImportHistory {...controls} clear={clear} history={data.history} />
    {!data.enabled && <RuleEditor key="rules" {...controls} dashboard={data} clear={clear} />}
    <Records {...controls} dashboard={data} />
  </div>;
}

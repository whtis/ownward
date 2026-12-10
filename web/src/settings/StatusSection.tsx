// 运行状态（只看不改）：事件源、节奏、订阅额度、快捷动作、运行状态、派发演进任务、日志（旧 web/system.js 的系统页 + 设置页「系统与运行」合到一处）。
// 2026-11-09 重排：原「运行」节里的设置项（节奏与通知、基础、Dashboard / 策略）搬去通用 / 通知 / 自动化 / 投资 / 引擎与安全，这一节只剩状态面板。
// 重启 daemon 两段式：第一段只拿要中断的任务清单，页内确认后才真重启；轮询 /api/state 的 pid 变了才算成功（不看请求发没发出去）。
// 派发演进任务（POST /api/evolve，同 旧 web/system.js）：只是派发——agent 在隔离 worktree 里改、过 verify 后停在上线审批门等人（规则 2），这里不碰那道门。
// 改调度（POST /api/schedules/update）：只对 editable 的 LaunchAgent（间隔 / 每天 / 每周三种，不是 cron；crontab 条目服务端不让改）。
import { useEffect, useRef, useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { isRemoteSession } from "../desktop-bridge.ts";
import { t } from "../i18n.ts";
import { maybeRequestBrowserNotifyPermission } from "../notify/notify.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import { navigate } from "../router.ts";
import { refreshWork } from "../state/work.ts";
import { showText } from "../work/TextDialog.tsx";
import type { UsageResponse } from "../types.ts";
import { askConfirm } from "./Confirm.tsx";
import { Dot, Failed, KV, Loading, Panel } from "./bits.tsx";
import { rawGet, rawPost } from "./net.ts";
import { SCHED_DOT, scheduleSummary, sourceHealth, SOURCE_NAMES, specFromForm, specText, usageTone, WEEKDAYS, type SpecForm } from "./run-model.ts";
import { statusSubTab } from "./status-tab.ts";
import type { EvolveReply, RestartReply, ScheduleSpecView, ScheduleView } from "./types.ts";
import { UsageSection } from "./UsageSection.tsx";

const tr = (k: string, ...a: (string | number)[]) => t(k, ...a);

function Sources() {
  const st = daemonState.value as any;
  if (!st) return <Loading text="正在等待 daemon 状态…" />;
  return (
    <div class="nx-set-rows">
      {SOURCE_NAMES.map(([k, name]) => {
        const h = sourceHealth(k, st);
        return <div class="nx-set-row" key={k}><Dot tone={h.tone} /><b>{t(name)}</b><span class="nx-dim">{t(h.text)}{h.at ? ` · ${ageText(h.at, Date.now(), tr)}` : ""}</span></div>;
      })}
    </div>
  );
}

function Rhythm() {
  const st = daemonState.value as any;
  if (!st) return null;
  const at = (v?: string | null) => (v ? formatTime(v, "time") : "–");
  return <>
    <KV k="分流间隔">{t("{0}m（上次 {1}）", st.triageIntervalMin ?? "?", at(st.lastTriageAt))}</KV>
    <KV k="心跳间隔">{t("{0}m（上次 {1}）", st.heartbeatIntervalMin ?? "?", at(st.lastHeartbeatAt))}</KV>
    <KV k="静默时段">{st.quietHours ? `${st.quietHours.start}–${st.quietHours.end}` : "–"}</KV>
    <KV k="daemon pid"><span class="mono">{st.pid}</span></KV>
    <KV k="vault"><span class="mono nx-set-ellipsis" title={st.vaultRoot}>{st.vaultRoot || "–"}</span></KV>
  </>;
}

function Usage() {
  const [u, setU] = useState<UsageResponse | null | undefined>(undefined);
  useEffect(() => { getJSON<UsageResponse>("/api/usage").then(setU, () => setU(null)); }, []);
  if (u === undefined) return <Loading />;
  const line = (name: string, x: UsageResponse["claude"]) => (
    <KV k={name}>{x?.windows?.length ? x.windows.map((w, i) => <span key={i} class="nx-set-usage">{w.label} <b data-tone={usageTone(w.percent)}>{Number.isFinite(Number(w.percent)) ? w.percent : "?"}%</b></span>) : <span class="nx-dim">{t("拿不到额度数据")}</span>}</KV>
  );
  return <>{line("Claude", u?.claude)}{line("Codex", u?.codex)}</>;
}

function QuickActions() {
  const [busy, setBusy] = useState("");
  const remote = isRemoteSession();
  const act = async (key: string, run: () => Promise<{ ok: boolean; msg?: string }>) => {
    setBusy(key);
    try { const r = await run(); toast(r.msg || (r.ok ? t("已触发") : t("没办成")), r.ok ? "info" : "bad"); } finally { setBusy(""); }
  };
  const action = (a: string) => () => postResult<{ msg?: string }>("/api/action", { action: a });
  const B = ({ k, label, run, danger }: { k: string; label: string; run: () => Promise<{ ok: boolean; msg?: string }>; danger?: boolean }) =>
    <button type="button" class={`nx-btn sm ${danger ? "danger" : ""}`} disabled={!!busy} onClick={() => void act(k, run)}>{busy === k ? t("进行中…") : t(label)}</button>;
  return (
    <div class="nx-set-acts">
      <B k="heartbeat" label="立即心跳" run={action("heartbeat")} />
      <B k="triage" label="立即分流" run={action("triage")} />
      <B k="test-notify" label="发测试通知" run={() => { maybeRequestBrowserNotifyPermission(); return action("test-notify")(); }} />
      {!remote && <B k="open-vault" label="在 Obsidian 打开今日" run={action("open-vault")} />}
      <B k="breaker-reset" label="恢复后台 AI" run={action("breaker-reset")} />
      {!remote && <button type="button" class="nx-btn sm danger" disabled={!!busy} onClick={() => void restart(setBusy)}>{busy === "restart" ? t("重启中…") : t("重启 daemon")}</button>}
    </div>
  );
}

async function restart(setBusy: (s: string) => void) {
  const pre = await rawPost<RestartReply>("/api/system/restart", {});
  if (!pre.body?.needConfirm) { toast(pre.body?.msg || pre.message || t("重启请求被拒绝"), "bad"); return; }
  const running = pre.body.running || [];
  const ok = await askConfirm({
    title: t("重启 daemon？"), ok: t("重启"), danger: true,
    body: <>
      {running.length > 0 && <><p>{t("正在跑的 {0} 个任务会被中断（会话可在工作页恢复）：", running.length)}</p><ul>{running.map((x) => <li key={x.id}>{x.title}</li>)}</ul></>}
      <p>{t("前端改动刷新就生效，只有后端（src/）改动需要重启。重启约 2–5 秒，期间页面连不上。")}</p>
    </>,
  });
  if (!ok) return;
  setBusy("restart");
  const r = await rawPost<RestartReply>("/api/system/restart", { confirm: true });
  if (!r.ok || !r.body?.ok) { setBusy(""); toast(r.body?.msg || r.message || t("重启请求被拒绝"), "bad"); return; }
  toast(t("重启中…"));
  // 老进程退出到 launchd 拉起之间连不上是预期内的，接着等；pid 变了才算重启成功
  for (let i = 0; i < 40; i++) {
    await new Promise((res) => setTimeout(res, 800));
    const st = await rawGet<{ pid: number }>("/api/state");
    if (st.ok && st.body?.pid && st.body.pid !== pre.body.pid) { toast(t("已重启（pid {0}）", st.body.pid)); setTimeout(() => location.reload(), 700); return; }
  }
  setBusy("");
  toast(t("等了 30 秒没等到新 daemon，去看 daemon 日志"), "bad");
}

/** 改一个 LaunchAgent 的调度：表单就地展开；保存前页内确认（会 bootout + bootstrap 重载这个任务） */
function SpecEditor({ s, onDone }: { s: ScheduleView; onDone: (changed: boolean) => void }) {
  const [f, setF] = useState<SpecForm>({ mode: "interval", minutes: "", time: "09:00", weekday: "1" });
  const [err, setErr] = useState(""), [busy, setBusy] = useState(false);
  const set = (patch: Partial<SpecForm>) => { setF({ ...f, ...patch }); setErr(""); };
  const save = async () => {
    const r = specFromForm(f);
    if ("error" in r) { setErr(t(r.error)); return; }
    const [k, ...a] = specText(r.spec);
    if (!await askConfirm({ title: t("改 {0} 的调度？", s.role || s.label), body: <p>{t("改成：{0}。会重写 plist 并重载这个任务（bootout → bootstrap）。", t(k, ...a.map((x) => typeof x === "string" ? t(x) : x)))}</p>, ok: t("保存并重载") })) return;
    setBusy(true);
    const res = await rawPost<{ ok?: boolean; msg?: string }>("/api/schedules/update", { label: s.label, path: s.path, spec: r.spec satisfies ScheduleSpecView });
    setBusy(false);
    // 服务端失败是 500 + { ok:false, msg }：原话摆出来，不当成功（规则 9）
    if (!res.ok || res.body?.ok === false) { setErr(res.body?.msg || res.message || t("没改成")); return; }
    toast(res.body?.msg || t("调度已更新并重载"));
    onDone(true);
  };
  return (
    <div class="nx-set-inline" data-spec-editor={s.label}>
      <span class="nx-dim">{t("现在：{0}", s.schedule)}</span>
      <select class="nx-select" aria-label={t("调度方式")} value={f.mode} onChange={(e) => set({ mode: (e.currentTarget as HTMLSelectElement).value as SpecForm["mode"] })}>
        <option value="interval">{t("每隔 N 分钟")}</option><option value="daily">{t("每天")}</option><option value="weekly">{t("每周")}</option>
      </select>
      {f.mode === "interval" && <input class="nx-set-input" inputMode="numeric" aria-label={t("间隔分钟")} placeholder={t("分钟，如 30")} value={f.minutes} onInput={(e) => set({ minutes: (e.currentTarget as HTMLInputElement).value })} />}
      {f.mode === "weekly" && <select class="nx-select" aria-label={t("星期")} value={f.weekday} onChange={(e) => set({ weekday: (e.currentTarget as HTMLSelectElement).value })}>{WEEKDAYS.map((w, i) => <option key={i} value={String(i)}>{t(w)}</option>)}</select>}
      {f.mode !== "interval" && <input class="nx-set-input" aria-label={t("时间")} placeholder="HH:MM" value={f.time} onInput={(e) => set({ time: (e.currentTarget as HTMLInputElement).value })} />}
      <button type="button" class="nx-btn sm primary" data-act="save-spec" disabled={busy} onClick={() => void save()}>{busy ? t("保存中…") : t("保存")}</button>
      <button type="button" class="nx-btn sm ghost" disabled={busy} onClick={() => onDone(false)}>{t("取消")}</button>
      {err && <div class="nx-set-issue" role="alert">{err}</div>}
    </div>
  );
}

function Schedules() {
  const [list, setList] = useState<ScheduleView[] | null | undefined>(undefined);
  const [editing, setEditing] = useState("");
  const load = () => rawGet<ScheduleView[]>("/api/schedules").then((r) => setList(r.ok && Array.isArray(r.body) ? r.body : null));
  useEffect(() => { void load(); }, []);
  if (list === undefined) return <Loading />;
  if (list === null) return <Failed text={t("运行状态暂时无法载入")} retry={() => void load()} />;
  const sum = scheduleSummary(list);
  const run = async (s: ScheduleView) => { const r = await postResult("/api/schedules/run", { label: s.label }); toast(r.ok ? t("已触发运行") : r.msg, r.ok ? "info" : "bad"); };
  const toggle = async (s: ScheduleView) => {
    const enable = !!s.disabled;
    if (!enable && !await askConfirm({ title: t("停用 {0}？", s.role || s.label), body: t("停用后 daemon 重启也不会拉起它"), ok: t("停用"), danger: true })) return;
    if (enable && !await askConfirm({ title: t("启用 {0}？", s.role || s.label), ok: t("启用") })) return;
    const r = await postResult("/api/schedules/toggle", { label: s.label, path: s.path, enable });
    toast(r.ok ? (enable ? t("已启用") : t("已停用")) : r.msg, r.ok ? "info" : "bad"); void load();
  };
  const detail = (s: ScheduleView) => showText(t("{0} · 详情", s.role || s.label), [
    `${t("状态")}：${s.health?.label || s.state}${s.health?.reason ? `（${s.health.reason}）` : ""}`, s.health?.hint ? `${t("建议")}：${s.health.hint}` : "",
    `${t("调度")}：${s.schedule}`, `${t("任务标识")}：${s.label}`, `${t("程序")}：${s.program}`,
    s.lastExit !== undefined ? `${t("上次退出码")}：${s.lastExit}` : "", s.path && s.path !== "crontab" ? `${t("配置文件")}：${s.path}` : "",
  ].filter(Boolean).join("\n"));
  const group = (title: string, items: ScheduleView[]) => items.length ? (
    <div class="nx-set-sched-group"><div class="nx-set-sub">{t(title)}</div>{items.map((s) => (
      <div class="nx-set-card" key={s.label} data-level={s.health?.level}>
        <Dot tone={SCHED_DOT[s.health?.level || "unknown"] || "hollow"} />
        <div class="nx-set-card-main">
          <div><b>{s.role || s.label}</b> <span class="nx-tag">{s.health?.label || t("未知")}</span></div>
          <div class="nx-dim">{s.purpose}{s.health?.reason ? ` · ${s.health.reason}` : ""}</div>
          {s.health?.hint && <div class="nx-dim">{t("建议")}：{s.health.hint}</div>}
        </div>
        <div class="nx-set-card-acts">
          <button type="button" class="nx-btn sm ghost" onClick={() => detail(s)}>{t("详情")}</button>
          {s.editable && s.health?.level === "ok" && <button type="button" class="nx-btn sm ghost" onClick={() => void run(s)}>{t("立即运行")}</button>}
          {s.editable && <button type="button" class="nx-btn sm ghost" onClick={() => void toggle(s)}>{s.disabled ? t("启用") : t("暂停")}</button>}
          {s.editable && s.path && s.path !== "crontab" && <button type="button" class="nx-btn sm ghost" data-act="edit-spec" onClick={() => setEditing(editing === s.label ? "" : s.label)}>{t("改调度")}</button>}
        </div>
        {editing === s.label && <SpecEditor s={s} onDone={(changed) => { setEditing(""); if (changed) void load(); }} />}
      </div>
    ))}</div>
  ) : null;
  return <>
    <div class="nx-set-summary" data-tone={sum.tone}><Dot tone={sum.tone === "warn" ? "warn" : sum.tone} /><span>{t(sum.text, sum.n)}</span></div>
    {group("核心组件", list.filter((s) => s.group === "core"))}
    {group("连接与维护", list.filter((s) => s.group === "connection"))}
    {!list.length && <div class="nx-dim">{t("没有找到 ownward 管理的任务")}</div>}
  </>;
}

function AllSchedules() {
  const [all, setAll] = useState<ScheduleView[] | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open && all === undefined) void rawGet<ScheduleView[]>("/api/schedules?all=1").then((r) => setAll(r.ok && Array.isArray(r.body) ? r.body : null)); }, [open]);
  return (
    <details class="nx-set-details" onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>{t("高级诊断 · 全部后台任务（含系统 / 第三方，只读）")}</summary>
      {!open ? null : all === undefined ? <Loading /> : all === null ? <Failed text={t("无法载入")} /> : (
        <div class="nx-set-table-wrap"><table class="nx-set-table">
          <thead><tr><th>{t("任务")}</th><th>{t("调度")}</th><th>{t("状态")}</th></tr></thead>
          <tbody>{all.map((s) => <tr key={s.label}><td class="mono" title={s.label}>{s.label.split(".").slice(-1)[0] || s.label}{s.owner === "ownward" ? " ·ownward" : ""}</td><td class="mono">{s.schedule}</td><td>{s.state}{s.disabled ? ` · ${t("停用")}` : ""}</td></tr>)}</tbody>
        </table></div>
      )}
    </details>
  );
}

function Logs() {
  const [lines, setLines] = useState<string[] | null>(null);
  const [auto, setAuto] = useState(false);
  const ref = useRef<HTMLPreElement>(null);
  const load = async () => {
    const r = await rawGet<{ lines: string[] }>("/api/logs?lines=200");
    const pre = ref.current, near = !pre || pre.scrollHeight - pre.scrollTop - pre.clientHeight < 60;
    setLines(r.ok ? r.body?.lines || [] : null);
    if (near) requestAnimationFrame(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; });
  };
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (!auto) return; const id = setInterval(() => void load(), 5_000); return () => clearInterval(id); }, [auto]);
  return (
    <Panel title="daemon 日志" desc="最近 200 行" actions={<>
      <label class="nx-field-inline"><input type="checkbox" checked={auto} onChange={(e) => setAuto((e.currentTarget as HTMLInputElement).checked)} /> {t("自动刷新")}</label>
      <button type="button" class="nx-btn sm ghost" onClick={() => void load()}>{t("刷新")}</button>
    </>}>
      <pre ref={ref} class="nx-set-log mono" data-state={lines === null ? "error" : undefined}>{lines === null ? t("日志暂时无法载入") : lines.join("\n") || t("（空）")}</pre>
    </Panel>
  );
}

function Evolve() {
  const [req, setReq] = useState(""), [busy, setBusy] = useState(false);
  const [res, setRes] = useState<{ ok: boolean; msg: string; id?: string } | null>(null);
  const go = async () => {
    const requirement = req.trim();
    if (!requirement) { setRes({ ok: false, msg: t("先写需求") }); return; }
    if (!await askConfirm({ title: t("派发演进任务？"), body: <p>{t("agent 会在隔离 worktree 里改 Ownward 代码，过 verify 后停下等你审批上线——这里只派发，不会自动上线。")}</p>, ok: t("派发") })) return;
    setBusy(true);
    const r = await rawPost<EvolveReply>("/api/evolve", { requirement });
    setBusy(false);
    // 400 需求为空 / 500 派发失败（测试模式没有 Runner 也在这）：摆服务端 msg，不假成功
    if (!r.ok || !r.body?.ok) { setRes({ ok: false, msg: r.body?.msg || r.message || t("派发失败") }); return; }
    setReq(""); setRes({ ok: true, msg: r.body.msg || t("已派发"), id: r.body.task?.id });
    void refreshWork();
  };
  return <>
    <textarea class="nx-set-input nx-set-evolve" rows={3} aria-label={t("演进需求")} placeholder={t("一句话说要 Ownward 改什么，如：设置页加一个导出配置的按钮")} value={req} disabled={busy} onInput={(e) => setReq((e.currentTarget as HTMLTextAreaElement).value)} />
    <div class="nx-set-acts">
      <button type="button" class="nx-btn sm primary" data-act="evolve" disabled={busy} onClick={() => void go()}>{busy ? t("派发中…") : t("派发演进任务")}</button>
      {res?.ok && res.id && <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "work", item: res.id! })}>{t("去看这件事 ›")}</button>}
    </div>
    {res && <div class={res.ok ? "nx-dim" : "nx-set-issue"} role={res.ok ? "status" : "alert"} data-evolve-result={res.ok ? "ok" : "error"}>{res.msg}</div>}
  </>;
}

export function StatusSection() {
  const tab = statusSubTab.value;
  return <>
    <div class="nx-set-subbar">
      <div class="nx-segctl" role="tablist" aria-label={t("系统状态视图")}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "runtime"}
          data-on={tab === "runtime" ? "true" : undefined}
          data-status-tab="runtime"
          onClick={() => { statusSubTab.value = "runtime"; }}
        >
          {t("运行状态")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "usage"}
          data-on={tab === "usage" ? "true" : undefined}
          data-status-tab="usage"
          onClick={() => { statusSubTab.value = "usage"; }}
        >
          {t("用量统计")}
        </button>
      </div>
      <span class="nx-set-flex" />
      <button
        type="button"
        class="nx-btn sm ghost"
        data-act="open-insights"
        onClick={() => navigate({ tab: "plugins", item: "insights" })}
      >
        {t("运行洞察")} ›
      </button>
    </div>
    {tab === "usage" ? (
      <UsageSection />
    ) : (
      <>
        <div class="nx-set-cols">
          <Panel title="事件源" desc="最近一次心跳；启停在「连接器」"><Sources /></Panel>
          <Panel title="节奏"><Rhythm /></Panel>
        </div>
        <div class="nx-set-cols">
          <Panel title="订阅额度"><Usage /></Panel>
          <Panel title="快捷动作"><QuickActions /></Panel>
        </div>
        <Panel title="运行状态" desc="ownward 自己管理的后台组件"><Schedules /><AllSchedules /></Panel>
        <Panel title="派发演进任务" desc="让 agent 改 Ownward 自己；上线仍要你审批"><Evolve /></Panel>
        <Logs />
      </>
    )}
  </>;
}

// 自动化与 Shift 定时任务面板（V4 统一定时调度中心）：
// 支持持久化 Shift 的完整 CRUD（cron+tz / every / at / dates）、绑定角色与目录、会话形态与投递档位、
// 可选引擎/模型覆盖、最近 30 条运行历史抽屉、立即运行/启停/删除；下方保留心跳/日报/分流配置块。
import { useEffect, useState } from "preact/hooks";
import { getJSON, postJSON } from "../api.ts";
import { t } from "../i18n.ts";
import { caps, capOf, providerEfforts, providerEnabled, PROVIDERS, refreshCatalog } from "../new/catalog.ts";
import { navigate, route } from "../router.ts";
import { toast } from "../state/toast.ts";
import { currentTimeZone, formatTime } from "../time.ts";
import { Blocks } from "./ControlFields.tsx";

export type ShiftScheduleView =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | { kind: "cron"; expr: string; tz?: string }
  | { kind: "dates"; dates: string[]; tz?: string };

export interface ShiftRunLogView {
  runAt: string;
  scheduledFor: string;
  endedAt?: string;
  manual?: boolean;
  taskId?: string;
  status: "running" | "ok" | "error" | "skipped";
  summary?: string;
  error?: string;
}

export interface ShiftView {
  id: string;
  name: string;
  enabled: boolean;
  deleteAfterRun?: boolean;
  schedule: ShiftScheduleView;
  prompt: string;
  roleId?: string;
  dir?: string;
  engine?: "agy" | "claude" | "codex";
  model?: string;
  effort?: string;
  sessionTarget: "isolated" | "persistent";
  delivery: "silent" | "announce" | "main";
  state: {
    nextRunAtMs: number | null;
    runningAtMs?: number | null;
    runningTaskId?: string | null;
    lastRunAtMs?: number | null;
    lastStatus?: "ok" | "error" | "skipped";
    lastError?: string;
    consecutiveErrors: number;
  };
  recentRuns?: ShiftRunLogView[];
}

interface RoleOpt {
  id: string;
  name: string;
  scope?: string;
  status?: string;
  dirs?: string[];
}

interface FormState {
  name: string;
  roleId: string;
  dir: string;
  kind: "cron" | "every" | "at" | "dates";
  expr: string;
  tz: string;
  everyMin: string;
  atIso: string;
  datesText: string;
  sessionTarget: "isolated" | "persistent";
  delivery: "announce" | "main" | "silent";
  engine: "" | "agy" | "claude" | "codex";
  model: string;
  effort: string;
  prompt: string;
}

const CRON_PRESETS: readonly { label: string; expr: string }[] = [
  { label: "工作日 09:00", expr: "0 9 * * 1-5" },
  { label: "工作日 18:30", expr: "30 18 * * 1-5" },
  { label: "每天 23:00", expr: "0 23 * * *" },
  { label: "每周一 09:00", expr: "0 9 * * 1" },
  { label: "每周五 14:00", expr: "0 14 * * 5" },
];

const DELIVERY_LABEL: Record<ShiftView["delivery"], string> = {
  announce: "异常/产出通知",
  main: "每次汇报主对话",
  silent: "静默执行",
};

const SESSION_LABEL: Record<ShiftView["sessionTarget"], string> = {
  isolated: "独立新会话",
  persistent: "持久化复用",
};

function defaultTz(): string {
  return currentTimeZone() || Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
}

function emptyForm(): FormState {
  return {
    name: "",
    roleId: "",
    dir: "",
    kind: "cron",
    expr: "0 9 * * 1-5",
    tz: defaultTz(),
    everyMin: "30",
    atIso: "",
    datesText: "",
    sessionTarget: "isolated",
    delivery: "announce",
    engine: "",
    model: "",
    effort: "",
    prompt: "",
  };
}

function formFromShift(s: ShiftView): FormState {
  const f = emptyForm();
  f.name = s.name;
  f.roleId = s.roleId && s.roleId !== "none" ? s.roleId : "";
  f.dir = s.dir || "";
  f.sessionTarget = s.sessionTarget || "isolated";
  f.delivery = s.delivery || "announce";
  f.engine = s.engine || "";
  f.model = s.model || "";
  f.effort = s.effort || "";
  f.prompt = s.prompt || "";
  if (s.schedule.kind === "cron") {
    f.kind = "cron";
    f.expr = s.schedule.expr;
    f.tz = s.schedule.tz || defaultTz();
  } else if (s.schedule.kind === "every") {
    f.kind = "every";
    f.everyMin = String(Math.max(1, Math.round(s.schedule.everyMs / 60_000)));
  } else if (s.schedule.kind === "at") {
    f.kind = "at";
    f.atIso = s.schedule.at;
  } else {
    f.kind = "dates";
    f.datesText = s.schedule.dates.join("\n");
    f.tz = s.schedule.tz || defaultTz();
  }
  return f;
}

export function formatShiftSchedule(s: ShiftScheduleView): string {
  if (s.kind === "cron") return `Cron ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
  if (s.kind === "every") return `每 ${Math.max(1, Math.round(s.everyMs / 60_000))} 分钟`;
  if (s.kind === "dates") return `精确时间表 · ${s.dates.length} 个时间`;
  return `单次 ${formatTime(s.at)}`;
}

function runStatusLabel(st: ShiftRunLogView["status"]): string {
  if (st === "ok") return "成功";
  if (st === "error") return "失败";
  if (st === "running") return "运行中";
  return "跳过";
}

export function ShiftsSection() {
  const [shifts, setShifts] = useState<ShiftView[]>([]);
  const [roles, setRoles] = useState<RoleOpt[]>([]);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(() => emptyForm());
  const [saving, setSaving] = useState(false);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const patchForm = (p: Partial<FormState>) => setForm((cur) => ({ ...cur, ...p }));

  async function reload() {
    setLoading(true);
    try {
      const res = await getJSON<{ ok?: boolean; shifts?: ShiftView[] }>("/api/shifts");
      setShifts(Array.isArray(res?.shifts) ? res.shifts : []);
    } catch {
      setShifts([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload();
    void refreshCatalog();
    getJSON<{ roles?: RoleOpt[] } | RoleOpt[]>("/api/roles")
      .then((res) => {
        const list = Array.isArray(res) ? res : Array.isArray(res?.roles) ? res.roles : [];
        setRoles(list.filter((r) => r.status !== "archived"));
      })
      .catch(() => setRoles([]));
  }, []);

  // 支持从日历/角色页通过 ?tab=settings&item=automation&field=/shifts/<id> 或 /shifts/new 直达编辑或新建
  const field = route.value.field;
  useEffect(() => {
    if (!field) return;
    if (field === "/shifts/new") {
      setEditingId(null);
      setForm(emptyForm());
      setFormOpen(true);
      navigate({ field: null }, { replace: true });
      return;
    }
    const m = /^\/(?:shifts|roleAutomations)\/([A-Za-z0-9_-]+)$/.exec(field);
    if (m && shifts.length > 0) {
      const target = shifts.find((s) => s.id === m[1]);
      if (target) {
        setEditingId(target.id);
        setForm(formFromShift(target));
        setFormOpen(true);
      }
    }
  }, [field, shifts]);

  const roleMap = new Map(roles.map((r) => [r.id, r]));
  const selectedRole = form.roleId ? roleMap.get(form.roleId) : undefined;
  const engineOptions = PROVIDERS.filter((id): id is "agy" | "claude" | "codex" =>
    (id === "agy" || id === "claude" || id === "codex") && (providerEnabled(caps.value, id) || form.engine === id)
  );
  const modelsFor = form.engine ? capOf(caps.value, form.engine).models : [];
  const effortsFor = form.engine ? providerEfforts(caps.value, form.engine, form.model) : [];

  function openCreate() {
    setEditingId(null);
    setForm(emptyForm());
    setFormOpen(true);
  }

  function openEdit(s: ShiftView) {
    setEditingId(s.id);
    setForm(formFromShift(s));
    setFormOpen(true);
  }

  function closeForm() {
    setFormOpen(false);
    setEditingId(null);
    setForm(emptyForm());
  }

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (!form.name.trim() || !form.prompt.trim()) return;
    let schedule: ShiftScheduleView;
    if (form.kind === "cron") {
      schedule = { kind: "cron", expr: form.expr.trim(), ...(form.tz.trim() ? { tz: form.tz.trim() } : {}) };
    } else if (form.kind === "every") {
      schedule = { kind: "every", everyMs: Math.max(1, Number(form.everyMin) || 30) * 60_000 };
    } else if (form.kind === "at") {
      schedule = { kind: "at", at: form.atIso.trim() };
    } else {
      const dates = form.datesText.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
      if (!dates.length) {
        toast(t("请至少填写一个 ISO 时间"), "bad");
        return;
      }
      schedule = { kind: "dates", dates, ...(form.tz.trim() ? { tz: form.tz.trim() } : {}) };
    }

    const payload = {
      name: form.name.trim(),
      schedule,
      prompt: form.prompt.trim(),
      roleId: form.roleId.trim(),
      dir: form.dir.trim(),
      sessionTarget: form.sessionTarget,
      delivery: form.delivery,
      engine: form.engine,
      model: form.engine ? form.model.trim() : "",
      effort: form.engine ? form.effort.trim() : "",
    };

    setSaving(true);
    try {
      const url = editingId ? `/api/shifts/${encodeURIComponent(editingId)}` : "/api/shifts";
      const res = await postJSON<{ ok?: boolean; msg?: string }>(url, payload);
      if (res?.ok === false) {
        toast(res.msg || t(editingId ? "保存定时任务失败" : "创建定时任务失败"), "bad");
        return;
      }
      toast(t(editingId ? "已保存 Shift 定时任务" : "已创建 Shift 定时任务"));
      closeForm();
      await reload();
    } catch (err) {
      toast(String((err as Error)?.message || t("保存定时任务失败")), "bad");
    } finally {
      setSaving(false);
    }
  }

  async function onToggle(s: ShiftView) {
    try {
      const res = await postJSON<{ ok?: boolean; msg?: string }>(`/api/shifts/${encodeURIComponent(s.id)}`, { enabled: !s.enabled });
      if (res?.ok === false) { toast(res.msg || t("操作失败"), "bad"); return; }
      toast(t(s.enabled ? "已暂停：{0}" : "已启用：{0}", s.name));
      await reload();
    } catch (err) {
      toast(String((err as Error)?.message || t("操作失败")), "bad");
    }
  }

  async function onRunNow(s: ShiftView) {
    try {
      const res = await postJSON<{ ok?: boolean; msg?: string }>(`/api/shifts/${encodeURIComponent(s.id)}/run`, {});
      if (res?.ok === false) { toast(res.msg || t("触发失败"), "bad"); return; }
      toast(t("已立即触发：{0}", s.name));
      await reload();
    } catch (err) {
      toast(String((err as Error)?.message || t("触发失败")), "bad");
    }
  }

  async function onDelete(s: ShiftView) {
    try {
      const res = await fetch(`/api/shifts/${encodeURIComponent(s.id)}`, { method: "DELETE", credentials: "same-origin" });
      if (!res.ok) { toast(t("删除失败"), "bad"); return; }
      if (editingId === s.id) closeForm();
      if (historyId === s.id) setHistoryId(null);
      setConfirmDeleteId(null);
      toast(t("已删除定时任务"));
      await reload();
    } catch {
      toast(t("删除失败"), "bad");
    }
  }

  return (
    <>
      <section class="nx-set-panel">
        <header class="nx-set-panel-head">
          <div>
            <h3>{t("Shift 定时调度")}</h3>
            <p class="nx-dim">{t("统一持久化定时任务（支持 Cron、固定间隔、单次时间与精确日期表；休眠唤醒自动单次补跑，连续失败 5 次自动暂停）")}</p>
          </div>
          <div class="nx-shift-head-acts">
            <button type="button" class="nx-btn sm ghost" onClick={() => navigate({ tab: "today", todayView: "calendar" })}>
              {t("查看日历")}
            </button>
            <button type="button" class="nx-btn sm primary" onClick={() => (formOpen && !editingId ? closeForm() : openCreate())}>
              {formOpen && !editingId ? t("收起表单") : t("新建 Shift")}
            </button>
          </div>
        </header>
        <div class="nx-set-panel-body">
          {formOpen && (
            <form class="nx-shift-form" onSubmit={(e) => void onSubmit(e)}>
              <div class="nx-shift-form-hd">
                <strong>{editingId ? t("编辑 Shift · {0}", editingId) : t("新建 Shift 定时任务")}</strong>
                <button type="button" class="nx-btn sm ghost" onClick={closeForm}>{t("取消")}</button>
              </div>
              <div class="nx-shift-row">
                <label class="nx-shift-field">
                  <span>{t("任务名称")}</span>
                  <input
                    type="text"
                    class="nx-input"
                    placeholder={t("如：工作晨报巡检")}
                    value={form.name}
                    onInput={(e) => patchForm({ name: (e.target as HTMLInputElement).value })}
                    required
                  />
                </label>
                <label class="nx-shift-field">
                  <span>{t("负责角色")}</span>
                  <select class="nx-input" value={form.roleId} onChange={(e) => patchForm({ roleId: (e.target as HTMLSelectElement).value })}>
                    <option value="">{t("不绑角色（通用 Worker）")}</option>
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name || r.id}{r.scope ? ` · ${t(r.scope === "work" ? "工作" : r.scope === "private" ? "私人" : r.scope)}` : ""}
                      </option>
                    ))}
                    {form.roleId && !roleMap.has(form.roleId) && (
                      <option value={form.roleId}>{form.roleId} ({t("当前配置")})</option>
                    )}
                  </select>
                </label>
                <label class="nx-shift-field">
                  <span>{t("工作目录（可选）")}</span>
                  <input
                    type="text"
                    class="nx-input mono"
                    placeholder={selectedRole?.dirs?.[0] || t("留空默认继承角色主目录或全局目录")}
                    value={form.dir}
                    onInput={(e) => patchForm({ dir: (e.target as HTMLInputElement).value })}
                  />
                </label>
              </div>

              <div class="nx-shift-row">
                <label class="nx-shift-field">
                  <span>{t("调度类型")}</span>
                  <select class="nx-input" value={form.kind} onChange={(e) => patchForm({ kind: (e.target as HTMLSelectElement).value as FormState["kind"] })}>
                    <option value="cron">{t("Cron 表达式")}</option>
                    <option value="every">{t("固定间隔（分钟）")}</option>
                    <option value="at">{t("单次指定时间")}</option>
                    <option value="dates">{t("精确日期时间表")}</option>
                  </select>
                </label>
                {form.kind === "cron" && (
                  <>
                    <label class="nx-shift-field">
                      <span>{t("Cron 表达式（5 段）")}</span>
                      <input type="text" class="nx-input mono" value={form.expr} onInput={(e) => patchForm({ expr: (e.target as HTMLInputElement).value })} placeholder="0 9 * * 1-5" required />
                    </label>
                    <label class="nx-shift-field">
                      <span>{t("时区")}</span>
                      <input type="text" class="nx-input mono" value={form.tz} onInput={(e) => patchForm({ tz: (e.target as HTMLInputElement).value })} placeholder="Asia/Shanghai" />
                    </label>
                  </>
                )}
                {form.kind === "every" && (
                  <label class="nx-shift-field">
                    <span>{t("间隔（分钟）")}</span>
                    <input type="number" min="1" class="nx-input mono" value={form.everyMin} onInput={(e) => patchForm({ everyMin: (e.target as HTMLInputElement).value })} required />
                  </label>
                )}
                {form.kind === "at" && (
                  <label class="nx-shift-field">
                    <span>{t("触发时间（ISO 含时区）")}</span>
                    <input type="text" class="nx-input mono" value={form.atIso} onInput={(e) => patchForm({ atIso: (e.target as HTMLInputElement).value })} placeholder="2026-12-06T16:00:00+08:00" required />
                  </label>
                )}
                {form.kind === "dates" && (
                  <label class="nx-shift-field">
                    <span>{t("显示时区")}</span>
                    <input type="text" class="nx-input mono" value={form.tz} onInput={(e) => patchForm({ tz: (e.target as HTMLInputElement).value })} placeholder="Asia/Shanghai" />
                  </label>
                )}
              </div>

              {form.kind === "cron" && (
                <div class="nx-shift-presets">
                  <span class="nx-dim">{t("常用预设")}：</span>
                  {CRON_PRESETS.map((p) => (
                    <button key={p.expr} type="button" class="nx-chip" onClick={() => patchForm({ expr: p.expr })}>{t(p.label)}</button>
                  ))}
                </div>
              )}

              {form.kind === "dates" && (
                <label class="nx-shift-field">
                  <span>{t("精确时间列表（每行一个 ISO 时间，自动去重排序）")}</span>
                  <textarea
                    class="nx-input nx-shift-ta mono"
                    rows={4}
                    placeholder={"2026-12-06T08:00:00.000Z\n2027-01-03T08:00:00.000Z"}
                    value={form.datesText}
                    onInput={(e) => patchForm({ datesText: (e.target as HTMLTextAreaElement).value })}
                    required
                  />
                </label>
              )}

              <div class="nx-shift-row">
                <label class="nx-shift-field">
                  <span>{t("会话形态")}</span>
                  <select class="nx-input" value={form.sessionTarget} onChange={(e) => patchForm({ sessionTarget: (e.target as HTMLSelectElement).value as FormState["sessionTarget"] })}>
                    <option value="isolated">{t("每次独立新会话（推荐）")}</option>
                    <option value="persistent">{t("持久化复用（超 150k 自动轮转）")}</option>
                  </select>
                </label>
                <label class="nx-shift-field">
                  <span>{t("结果投递")}</span>
                  <select class="nx-input" value={form.delivery} onChange={(e) => patchForm({ delivery: (e.target as HTMLSelectElement).value as FormState["delivery"] })}>
                    <option value="announce">{t("有异常/产出才通知（SHIFT_OK 静默）")}</option>
                    <option value="main">{t("每次汇报到主对话")}</option>
                    <option value="silent">{t("静默执行（仅连续失败告警）")}</option>
                  </select>
                </label>
              </div>

              <details class="nx-shift-adv" open={!!form.engine}>
                <summary>{t("高级：引擎与模型覆盖（默认留空，跟随当前活跃引擎）")}</summary>
                <div class="nx-shift-row">
                  <label class="nx-shift-field">
                    <span>{t("引擎")}</span>
                    <select class="nx-input" value={form.engine} onChange={(e) => patchForm({ engine: (e.target as HTMLSelectElement).value as FormState["engine"], model: "", effort: "" })}>
                      <option value="">{t("跟随活跃引擎 / 角色")}</option>
                      {engineOptions.map((id) => <option key={id} value={id}>{id}</option>)}
                    </select>
                  </label>
                  {form.engine && (
                    <>
                      <label class="nx-shift-field">
                        <span>{t("模型（可选）")}</span>
                        <select class="nx-input" value={form.model} onChange={(e) => patchForm({ model: (e.target as HTMLSelectElement).value, effort: "" })}>
                          <option value="">{t("引擎默认")}</option>
                          {modelsFor.map((m) => <option key={m} value={m}>{m}</option>)}
                          {form.model && !modelsFor.includes(form.model) && <option value={form.model}>{form.model}</option>}
                        </select>
                      </label>
                      {effortsFor.length > 0 && (
                        <label class="nx-shift-field">
                          <span>{t("思考深度（可选）")}</span>
                          <select class="nx-input" value={form.effort} onChange={(e) => patchForm({ effort: (e.target as HTMLSelectElement).value })}>
                            <option value="">{t("模型默认")}</option>
                            {effortsFor.map((ef) => <option key={ef} value={ef}>{ef}</option>)}
                          </select>
                        </label>
                      )}
                    </>
                  )}
                </div>
              </details>

              <label class="nx-shift-field">
                <span>{t("执行指令")}</span>
                <textarea
                  class="nx-input nx-shift-ta"
                  rows={4}
                  placeholder={t("到点执行的完整指令…")}
                  value={form.prompt}
                  onInput={(e) => patchForm({ prompt: (e.target as HTMLTextAreaElement).value })}
                  required
                />
              </label>
              <div class="nx-shift-acts">
                <button type="button" class="nx-btn sm ghost" onClick={closeForm}>{t("取消")}</button>
                <button type="submit" class="nx-btn sm primary" disabled={saving}>
                  {saving ? t("正在保存…") : editingId ? t("保存修改") : t("保存 Shift")}
                </button>
              </div>
            </form>
          )}

          {loading ? (
            <div class="nx-dim">{t("正在读取定时任务…")}</div>
          ) : shifts.length === 0 ? (
            <div class="nx-dim">{t("尚无 Shift 定时任务；也可以直接在主对话里对助手说「每天早上 9 点帮我…」创建。")}</div>
          ) : (
            <div class="nx-shift-list">
              {shifts.map((s) => {
                const boundRole = s.roleId && s.roleId !== "none" ? roleMap.get(s.roleId) : undefined;
                const runs = [...(s.recentRuns || [])].reverse();
                const histOpen = historyId === s.id;
                const deleting = confirmDeleteId === s.id;
                return (
                  <div
                    key={s.id}
                    class="nx-shift-item"
                    data-off={!s.enabled ? "true" : undefined}
                    data-field={`/shifts/${s.id} /roleAutomations/${s.id}`}
                  >
                    <div class="nx-shift-item-top">
                      <div class="nx-shift-main">
                        <div class="nx-shift-title">
                          <b>{s.name}</b>
                          <span class="nx-shift-chip" data-tone={s.state.runningTaskId ? "running" : s.enabled ? "ok" : undefined}>
                            {t(s.state.runningTaskId ? "运行中" : s.enabled ? "启用中" : "已停用")}
                          </span>
                          {s.state.consecutiveErrors > 0 && (
                            <span class="nx-shift-chip" data-tone="bad">{t("连续失败 {0} 次", s.state.consecutiveErrors)}</span>
                          )}
                          <span class="nx-shift-sched mono">{formatShiftSchedule(s.schedule)}</span>
                          <span class="nx-shift-chip">{t(DELIVERY_LABEL[s.delivery] || s.delivery)}</span>
                          <span class="nx-shift-chip">{t(SESSION_LABEL[s.sessionTarget] || s.sessionTarget)}</span>
                        </div>
                        <div class="nx-shift-meta nx-dim">
                          {s.roleId && s.roleId !== "none" ? (
                            <button type="button" class="nx-link" onClick={() => navigate({ tab: "work", item: `role:${s.roleId}` })}>
                              {boundRole?.name || s.roleId}
                            </button>
                          ) : (
                            <span>{t("通用 Worker")}</span>
                          )}
                          {boundRole?.scope && <span> · {t(boundRole.scope === "work" ? "工作" : boundRole.scope === "private" ? "私人" : boundRole.scope)}</span>}
                          {s.engine && <span class="mono"> · {[s.engine, s.model, s.effort].filter(Boolean).join("/")}</span>}
                          {s.state.nextRunAtMs ? (
                            <span> · {t("下次 {0}", formatTime(s.state.nextRunAtMs))}</span>
                          ) : s.enabled ? (
                            <span> · {t("后续尚未排定")}</span>
                          ) : null}
                          {s.state.lastRunAtMs && (
                            <span> · {t("上次 {0}", formatTime(s.state.lastRunAtMs))}{s.state.lastStatus ? ` (${t(runStatusLabel(s.state.lastStatus))})` : ""}</span>
                          )}
                        </div>
                        <div class="nx-dim nx-shift-prompt">{s.prompt}</div>
                        {s.state.lastError && <div class="nx-shift-err">{s.state.lastError}</div>}
                      </div>
                      <div class="nx-shift-btns">
                        <button type="button" class="nx-btn sm ghost" onClick={() => void onRunNow(s)}>{t("立即运行")}</button>
                        <button type="button" class="nx-btn sm ghost" onClick={() => openEdit(s)}>{t("编辑")}</button>
                        <button type="button" class="nx-btn sm ghost" aria-expanded={histOpen} onClick={() => setHistoryId(histOpen ? null : s.id)}>
                          {t("记录")}{runs.length > 0 ? ` (${runs.length})` : ""}
                        </button>
                        <button type="button" class="nx-btn sm ghost" onClick={() => void onToggle(s)}>{s.enabled ? t("暂停") : t("启用")}</button>
                        {deleting ? (
                          <>
                            <button type="button" class="nx-btn sm danger" onClick={() => void onDelete(s)}>{t("确认删除")}</button>
                            <button type="button" class="nx-btn sm ghost" onClick={() => setConfirmDeleteId(null)}>{t("取消")}</button>
                          </>
                        ) : (
                          <button type="button" class="nx-btn sm ghost" onClick={() => setConfirmDeleteId(s.id)}>{t("删除")}</button>
                        )}
                      </div>
                    </div>

                    {histOpen && (
                      <div class="nx-shift-history">
                        {runs.length === 0 ? (
                          <div class="nx-dim">{t("尚无运行记录。点「立即运行」可手动试跑一次。")}</div>
                        ) : (
                          <ul class="nx-shift-runs">
                            {runs.map((r, idx) => (
                              <li key={`${r.runAt}-${idx}`} class="nx-shift-run">
                                <span class="nx-shift-chip" data-tone={r.status === "error" ? "bad" : r.status === "ok" ? "ok" : r.status === "running" ? "running" : undefined}>
                                  {t(runStatusLabel(r.status))}
                                </span>
                                <span class="nx-shift-run-kind">{t(r.manual ? "手动" : "定时")}</span>
                                <time class="mono">{formatTime(r.scheduledFor || r.runAt)}</time>
                                <span class="nx-shift-run-msg">{r.error || r.summary || t("（无摘要）")}</span>
                                {r.taskId && (
                                  <button type="button" class="nx-link" onClick={() => navigate({ tab: "work", item: r.taskId! })}>
                                    {t("打开任务")}
                                  </button>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
      <Blocks sec="automation" />
    </>
  );
}

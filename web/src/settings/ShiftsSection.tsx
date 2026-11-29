// 自动化与 Shift 定时任务面板（V4 Phase 5）：
// 顶部提供持久化 Shift 调度器 CRUD（cron / every / at + 立即运行 / 启停 / 删除），下方保留心跳/日报/分流配置块。
import { useEffect, useState } from "preact/hooks";
import { getJSON, postJSON } from "../api.ts";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { Blocks } from "./ControlFields.tsx";

interface ShiftView {
  id: string;
  name: string;
  enabled: boolean;
  schedule: { kind: "at"; at: string } | { kind: "every"; everyMs: number } | { kind: "cron"; expr: string; tz?: string };
  prompt: string;
  sessionTarget: "isolated" | "persistent";
  delivery: "silent" | "announce" | "main";
  state: {
    nextRunAtMs: number | null;
    lastStatus?: "ok" | "error" | "skipped";
    lastError?: string;
    consecutiveErrors: number;
  };
}

function formatSched(s: ShiftView["schedule"]): string {
  if (s.kind === "cron") return `Cron: ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
  if (s.kind === "every") return `${Math.round(s.everyMs / 60_000) || 1} min`;
  return s.at;
}

export function ShiftsSection() {
  const [shifts, setShifts] = useState<ShiftView[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"cron" | "every" | "at">("cron");
  const [expr, setExpr] = useState("0 9 * * 1-5");
  const [everyMin, setEveryMin] = useState("30");
  const [atIso, setAtIso] = useState("");
  const [delivery, setDelivery] = useState<"announce" | "main" | "silent">("announce");
  const [prompt, setPrompt] = useState("");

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

  useEffect(() => { void reload(); }, []);

  async function onCreate(e: Event) {
    e.preventDefault();
    if (!name.trim() || !prompt.trim()) return;
    const schedule = kind === "cron"
      ? { kind: "cron", expr: expr.trim() }
      : kind === "every"
      ? { kind: "every", everyMs: Math.max(1, Number(everyMin) || 30) * 60_000 }
      : { kind: "at", at: atIso.trim() };
    try {
      const res = await postJSON<{ ok?: boolean; msg?: string }>("/api/shifts", {
        name: name.trim(),
        schedule,
        prompt: prompt.trim(),
        delivery,
        sessionTarget: "isolated",
      });
      if (res?.ok === false) { toast(res.msg || t("创建定时任务失败"), "bad"); return; }
      toast(t("已创建 Shift 定时任务"));
      setName("");
      setPrompt("");
      setCreating(false);
      await reload();
    } catch (err) {
      toast(String((err as Error)?.message || t("创建定时任务失败")), "bad");
    }
  }

  async function onToggle(s: ShiftView) {
    try {
      await postJSON(`/api/shifts/${encodeURIComponent(s.id)}`, { enabled: !s.enabled });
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
      await fetch(`/api/shifts/${encodeURIComponent(s.id)}`, { method: "DELETE" });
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
            <p class="nx-dim">{t("持久化定时任务（支持 Cron、固定间隔与单次时间，合盖休眠唤醒自动单次补跑）")}</p>
          </div>
          <button type="button" class="nx-btn sm primary" onClick={() => setCreating((v) => !v)}>
            {creating ? t("收起表单") : t("新建 Shift")}
          </button>
        </header>
        <div class="nx-set-panel-body">
          {creating && (
            <form class="nx-shift-form" onSubmit={(e) => void onCreate(e)}>
              <div class="nx-shift-row">
                <input
                  type="text"
                  class="nx-input"
                  placeholder={t("任务名称（如：工作晨报巡检）")}
                  value={name}
                  onInput={(e) => setName((e.target as HTMLInputElement).value)}
                  required
                />
                <select class="nx-input" value={kind} onChange={(e) => setKind((e.target as HTMLSelectElement).value as any)}>
                  <option value="cron">{t("Cron 表达式")}</option>
                  <option value="every">{t("固定间隔（分钟）")}</option>
                  <option value="at">{t("单次指定时间")}</option>
                </select>
                {kind === "cron" && (
                  <input type="text" class="nx-input mono" value={expr} onInput={(e) => setExpr((e.target as HTMLInputElement).value)} placeholder="0 9 * * 1-5" />
                )}
                {kind === "every" && (
                  <input type="number" min="1" class="nx-input mono" value={everyMin} onInput={(e) => setEveryMin((e.target as HTMLInputElement).value)} />
                )}
                {kind === "at" && (
                  <input type="text" class="nx-input mono" value={atIso} onInput={(e) => setAtIso((e.target as HTMLInputElement).value)} placeholder="2026-11-28T20:00:00+08:00" />
                )}
                <select class="nx-input" value={delivery} onChange={(e) => setDelivery((e.target as HTMLSelectElement).value as any)}>
                  <option value="announce">{t("有异常/产出才通知")}</option>
                  <option value="main">{t("每次汇报到主对话")}</option>
                  <option value="silent">{t("静默执行")}</option>
                </select>
              </div>
              <textarea
                class="nx-input nx-shift-ta"
                rows={3}
                placeholder={t("到点执行的完整指令…")}
                value={prompt}
                onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
                required
              />
              <div class="nx-shift-acts">
                <button type="submit" class="nx-btn sm primary">{t("保存 Shift")}</button>
              </div>
            </form>
          )}
          {loading ? (
            <div class="nx-dim">{t("正在读取定时任务…")}</div>
          ) : shifts.length === 0 ? (
            <div class="nx-dim">{t("尚无 Shift 定时任务；也可以直接在主对话里对助手说「每天早上 9 点帮我…」创建。")}</div>
          ) : (
            <div class="nx-shift-list">
              {shifts.map((s) => (
                <div key={s.id} class="nx-shift-item" data-off={!s.enabled ? "true" : undefined}>
                  <div class="nx-shift-main">
                    <div class="nx-shift-title">
                      <b>{s.name}</b>
                      <span class="nx-shift-sched mono">{formatSched(s.schedule)}</span>
                      <span class="nx-shift-chip">{s.delivery}</span>
                    </div>
                    <div class="nx-dim nx-shift-prompt">{s.prompt}</div>
                    {s.state.lastError && <div class="nx-shift-err">{s.state.lastError}</div>}
                  </div>
                  <div class="nx-shift-btns">
                    <button type="button" class="nx-btn sm ghost" onClick={() => void onRunNow(s)}>{t("立即运行")}</button>
                    <button type="button" class="nx-btn sm ghost" onClick={() => void onToggle(s)}>{s.enabled ? t("暂停") : t("启用")}</button>
                    <button type="button" class="nx-btn sm ghost" onClick={() => void onDelete(s)}>{t("删除")}</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
      <Blocks sec="automation" />
    </>
  );
}

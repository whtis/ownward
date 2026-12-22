// 一条行动项（需要你 · 行动项那一类）：字形 + 一句标题 + 一句理由（必须显示——误判会摧毁信任）· 来源 · 多久前；按钮按 ref 能做什么给。
import { useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { noteRoute } from "../notes/path.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { ActionView } from "../types.ts";
import { Card, type GlyphTone } from "./bits.tsx";
import { FollowUp } from "./FollowUp.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { investigable, snoozeUntilTomorrowMin, type Glyph } from "./model.ts";
import { loadToday, setActionState } from "./store.ts";

export function ActionCard({ a, glyph, tone, multi, picked, onPick }: { a: ActionView; glyph: Glyph; tone?: GlyphTone; multi: boolean; picked: boolean; onPick: (on: boolean) => void }) {
  const [busy, setBusy] = useState("");
  const url = safeUrl(a.ref?.url);
  const [check, setCheck] = useState("");
  const uncertain = a.id.startsWith("runner-uncertain:");
  const command = uncertain && a.ref?.note?.startsWith("command:") ? a.ref.note.slice(8) : "";
  const runner = a.id === "system:runner-unavailable";

  const run = async (key: string, fn: () => Promise<unknown>) => { if (busy) return; setBusy(key); try { await fn(); } finally { setBusy(""); } };

  const recheck = () => run("check", async () => {
    if (runner) {
      const r = await postResult<{ msg: string; resolved: boolean }>("/api/today/runner-recheck", {});
      setCheck(r.msg);
      if (r.ok && r.resolved) { toast(r.msg); await loadToday({ quiet: true }); }
      return;
    }
    const unknown = t("无法确认本轮结果，请先查看任务并核对产出，避免重复执行");
    try {
      const r = await getJSON<{ ok: boolean; commandId: string; outcome: string; terminal: boolean; stale: boolean; errorCode?: string }>("/api/system/session-command?id=" + encodeURIComponent(command));
      if (!r?.ok || r.commandId !== command) { setCheck(unknown); return; }
      const state = r.outcome === "unknown-outcome" ? unknown : !r.terminal ? t("尚无本轮结束记录") :
        r.outcome === "completed" ? t("本轮执行已结束，请核对产出") :
        r.outcome === "failed" ? t("本轮执行失败") : r.outcome === "interrupted" ? t("本轮已中断") : unknown;
      setCheck([r.stale && t("Runner 离线，显示本地记录"), state, r.errorCode].filter(Boolean).join(" · "));
    } catch { setCheck(unknown); }
  });
  const investigate = () => run("inv", async () => {
    const r = await postResult("/api/actions/investigate", { id: a.id });
    toast(r.ok ? t("已派排查任务") : r.msg || t("派发失败"), r.ok ? "info" : "bad");
    if (r.ok) await loadToday({ quiet: true });
  });
  const choose = (option: string) => run(`opt:${option}`, async () => {
    const r = await postResult("/api/actions/choose", { id: a.id, option });
    toast(r.ok ? (r as { msg?: string }).msg || t("已选择") : r.msg, r.ok ? "info" : "bad");
    await loadToday({ quiet: true });
  });
  const tomorrow = () => setActionState(a.id, "snoozed", snoozeUntilTomorrowMin(formatTime(Date.now(), "time")));

  const why = [command ? t("这轮执行缺少结束记录，请先核对产出。核查不会重跑任务。") : a.reason, a.source, t("{0}提出", ageText(a.createdAt, Date.now(), t))].filter(Boolean).join(" · ");
  return (
    <Card glyph={glyph} tone={tone} dataKind="action" title={a.title} why={why} picked={picked} onPick={multi ? onPick : undefined} pickLabel={t("选择这件行动项")}
      acts={<>
        {(runner || command) && <button type="button" class="nx-btn sm" disabled={!!busy} onClick={recheck}>{t(runner ? "重新检测" : "核查本轮")}</button>}
        {(a.options || []).map((o, i) => <button type="button" key={o} class={`nx-btn sm${i ? "" : " primary"}`} disabled={!!busy} onClick={() => choose(o)}>{o}</button>)}
        {url && <a class="nx-btn sm" href={url} target="_blank" rel="noopener">{t("打开链接")}</a>}
        {a.ref?.task_id
          ? <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "work", item: a.ref.task_id! })}>{t(a.ref.investigated_at ? "查看排查任务" : "查看任务")}</button>
          : !runner && !uncertain && investigable(a) && <button type="button" class="nx-btn sm" disabled={busy === "inv"} title={t("派一个后台任务查根因并给修复建议")} onClick={investigate}>{t("一键排查")}</button>}
        {a.ref?.role_id && <button type="button" class="nx-btn sm primary" onClick={() => navigate({ tab: "work", item: `role:${a.ref.role_id}` })}>{t("去审候选")}</button>}
        {a.id.startsWith("task-fail:") && a.ref.task_id && <FollowUp label={t("派任务跟进")} prompt={t("请排查任务 {0} 失败的原因，核对产出后给出处理建议，不要直接重跑。", a.ref.task_id)} />}
        {a.ref?.note && !uncertain && <button type="button" class="nx-btn sm" onClick={() => navigate(noteRoute(String(daemonState.value?.vaultRoot || ""), a.ref.note!))}>{t("打开笔记")}</button>}
        <span class="nx-spacer" />
        {uncertain ? <ConfirmButton label={t("已核对，关闭提醒")} ask={t("仅关闭提醒，不重跑任务，也不把结果标成成功。继续？")} onConfirm={() => setActionState(a.id, "resolved")} />
          : !a.options?.length && a.kind !== "approve" && <button type="button" class="nx-btn sm" onClick={() => setActionState(a.id, "resolved")}>{t("关闭提醒")}</button>}
        <button type="button" class="nx-btn sm ghost" onClick={tomorrow}>{t("推迟到明天")}</button>
      </>}>
      {command && <details class="nx-td-detail"><summary>{t("本轮命令编号")}</summary><code>{command}</code></details>}
      {check && <div class="nx-td-detail" role="status">{check}</div>}
    </Card>
  );
}

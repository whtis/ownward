// 一条行动项（需要你 · 行动项那一类）：字形 + 一句标题 + 一句理由（必须显示——误判会摧毁信任）· 来源 · 多久前；按钮按 ref 能做什么给。
import { useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { noteRoute } from "../notes/path.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { ActionView } from "../types.ts";
import { Card, type GlyphTone } from "./bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { investigable, snoozeUntilTomorrowMin, type Glyph } from "./model.ts";
import { loadToday, setActionState } from "./store.ts";

export function ActionCard({ a, glyph, tone, multi, picked, onPick }: { a: ActionView; glyph: Glyph; tone?: GlyphTone; multi: boolean; picked: boolean; onPick: (on: boolean) => void }) {
  const [busy, setBusy] = useState("");
  const url = safeUrl(a.ref?.url);

  const run = async (key: string, fn: () => Promise<unknown>) => { if (busy) return; setBusy(key); try { await fn(); } finally { setBusy(""); } };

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

  const why = [a.reason, a.source, t("{0}提出", ageText(a.createdAt, Date.now(), t)), a.state === "snoozed" ? t("已推迟过") : ""].filter(Boolean).join(" · ");
  return (
    <Card glyph={glyph} tone={tone} dataKind="action" title={a.title} why={why} picked={picked} onPick={multi ? onPick : undefined} pickLabel={t("选择这件行动项")}
      acts={<>
        {(a.options || []).map((o, i) => <button type="button" key={o} class={`nx-btn sm${i ? "" : " primary"}`} disabled={!!busy} onClick={() => choose(o)}>{o}</button>)}
        {url && <a class="nx-btn sm" href={url} target="_blank" rel="noopener">{t("打开链接")}</a>}
        {a.ref?.task_id
          ? <button type="button" class="nx-btn sm" onClick={() => navigate({ tab: "work", item: a.ref.task_id! })}>{t(a.ref.investigated_at ? "查看排查任务" : "查看任务")}</button>
          : investigable(a) && <button type="button" class="nx-btn sm" disabled={busy === "inv"} title={t("派一个后台任务查根因并给修复建议")} onClick={investigate}>{t("一键排查")}</button>}
        {a.ref?.role_id && <button type="button" class="nx-btn sm primary" onClick={() => navigate({ tab: "work", item: `role:${a.ref.role_id}` })}>{t("去审候选")}</button>}
        {a.ref?.note && <button type="button" class="nx-btn sm" onClick={() => navigate(noteRoute(String(daemonState.value?.vaultRoot || ""), a.ref.note!))}>{t("打开笔记")}</button>}
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm" onClick={() => setActionState(a.id, "resolved")}>{t("完成")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={tomorrow}>{t("推迟到明天")}</button>
        <ConfirmButton cls="nx-btn sm ghost" label={t("忽略")} ask={t("忽略后它不再出现在今天")} onConfirm={() => setActionState(a.id, "dismissed")} />
      </>} />
  );
}

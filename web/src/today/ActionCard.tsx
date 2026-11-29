// 一条行动项（需要你 · 行动项那一类）：字形 + 一句标题 + 一句理由（必须显示——误判会摧毁信任）· 来源 · 多久前；按钮按 ref 能做什么给。
// 方案论证（vet:）= 拍板卡：「看推演并拍板」+「推迟到明天」。
// 预制草稿（Staged Actions）在卡上展开：预览、编辑、「发送」永远要人点（红线 4：不替人对外说话），过期 / 失败如实标出。
import { useState } from "preact/hooks";
import { getJSON, postResult } from "../api.ts";
import { safeUrl } from "../conversation/md.ts";
import { t } from "../i18n.ts";
import { noteRoute } from "../notes/path.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { toast } from "../state/toast.ts";
import { ageText, formatTime } from "../time.ts";
import type { ActionView, StageArtifactView } from "../types.ts";
import { Card, type GlyphTone } from "./bits.tsx";
import { ConfirmButton } from "./ConfirmButton.tsx";
import { investigable, snoozeUntilTomorrowMin, stageBadge, stageErr, stageOutcome, stagePreview, stageSendPlan, vetRef, type Glyph } from "./model.ts";
import { loadToday, setActionState } from "./store.ts";

type StageView = { loading: true } | { error: string } | { art: StageArtifactView; text: string; busy?: boolean };

export function ActionCard({ a, glyph, tone, multi, picked, onPick }: { a: ActionView; glyph: Glyph; tone?: GlyphTone; multi: boolean; picked: boolean; onPick: (on: boolean) => void }) {
  const [stage, setStage] = useState<StageView | null>(null);
  const [busy, setBusy] = useState("");
  const badge = stageBadge(a);
  const vet = vetRef(a), url = safeUrl(a.ref?.url);

  const loadStage = async () => {
    setStage({ loading: true });
    try { const art = await getJSON<StageArtifactView>(`/api/actions/stage?id=${encodeURIComponent(a.id)}`); setStage({ art, text: art.body ?? "" }); }
    catch { setStage({ error: t("草稿读取失败，可以重新生成") }); }
  };
  const toggleStage = () => { if (stage) setStage(null); else void loadStage(); };
  const regen = async () => {
    setStage({ loading: true });
    const r = await postResult("/api/actions/stage/run", { id: a.id });
    toast(r.ok ? t("草稿已重新生成") : r.msg || t("重新生成失败"), r.ok ? "info" : "bad");
    if (r.ok) await loadStage(); else setStage({ error: r.msg || t("重新生成失败") });
    void loadToday({ quiet: true });
  };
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
  const applyEvolve = async () => {
    const r = await postResult("/api/evolve/apply", { id: a.ref?.task_id || "" });
    toast(r.ok ? (r as { msg?: string }).msg || t("已上线") : r.msg, r.ok ? "info" : "bad");
    if (r.ok) await setActionState(a.id, "resolved");
  };
  const tomorrow = () => setActionState(a.id, "snoozed", snoozeUntilTomorrowMin(formatTime(Date.now(), "time")));

  const why = [a.reason, a.source, t("{0}提出", ageText(a.createdAt, Date.now(), t)), a.state === "snoozed" ? t("已推迟过") : "", badge && !badge.toggle ? t(badge.text) : ""].filter(Boolean).join(" · ");
  return (
    <Card glyph={glyph} tone={tone} dataKind={vet ? "vet" : "action"} title={a.title} why={why} picked={picked} onPick={multi ? onPick : undefined} pickLabel={t("选择这件行动项")}
      acts={vet ? <>
        <button type="button" class="nx-btn sm primary" onClick={() => navigate({ tab: "work", vet })}>{t("看推演并拍板")}</button>
        <button type="button" class="nx-btn sm ghost" onClick={tomorrow}>{t("推迟到明天")}</button>
      </> : <>
        {a.id.startsWith("evolve:") && a.kind === "approve"
          ? <ConfirmButton cls="nx-btn sm primary" label={t("批准上线")} ask={t("将合并代码并重启 daemon，确定？")} onConfirm={applyEvolve} />
          : (a.options || []).map((o, i) => <button type="button" key={o} class={`nx-btn sm${i ? "" : " primary"}`} disabled={!!busy} onClick={() => choose(o)}>{o}</button>)}
        {badge?.toggle && <button type="button" class="nx-btn sm" aria-expanded={!!stage} title={t(badge.title)} onClick={toggleStage}>{t(stage ? "收起草稿" : badge.text)}</button>}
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
      </>}>
      {stage ? <StagePanel a={a} view={stage} setView={setStage} onRegen={regen} /> : stagePreview(a) ? <div class="nx-td-stage-preview">{stagePreview(a)}</div> : null}
    </Card>
  );
}

/** 展开后的草稿面板：编辑框 + 发送 / 复制 / 重新生成 / 放弃。同一张卡上的发送、复制、放弃互斥，防双击重复发 */
function StagePanel({ a, view, setView, onRegen }: { a: ActionView; view: StageView; setView: (v: StageView | null) => void; onRegen: () => void }) {
  if ("loading" in view) return <div class="nx-td-stage"><span class="nx-dim">{t("正在读取草稿…")}</span></div>;
  if ("error" in view) return <div class="nx-td-stage"><div class="nx-dim">{view.error}</div><div class="nx-td-acts"><button type="button" class="nx-btn sm" onClick={onRegen}>{t("重新生成")}</button></div></div>;
  const { art } = view, plan = stageSendPlan(a, art.kind), review = plan.kind === "copy";
  // fn 返回 true = 面板已收起（发完 / 放弃），不再把 busy 拨回去，免得收起的面板又弹出来
  const busyRun = async (fn: () => Promise<boolean | void>) => {
    if (view.busy) return;
    setView({ ...view, busy: true });
    let closed = false;
    try { closed = (await fn()) === true; } finally { if (!closed) setView({ ...view, busy: false }); }
  };
  const feedback = (outcome: string) => postResult("/api/actions/stage/feedback", { id: a.id, outcome });
  const send = () => busyRun(async () => {
    const text = view.text.trim();
    if (plan.kind !== "mail" && plan.kind !== "lark") { toast(plan.kind === "none" ? t(plan.why) : "", "bad"); return; }
    if (!text) { toast(t("回复内容为空"), "bad"); return; }
    const r = plan.kind === "mail"
      ? await postResult("/api/gmail/reply", { id: plan.id, text, ...(plan.account ? { account: plan.account } : {}) })
      : await postResult("/api/lark/send", { chat_id: plan.chatId, text });
    if (!r.ok) { toast(r.msg || t("发送失败"), "bad"); return; }
    await feedback(stageOutcome(view.text, art.body));
    if (plan.resolveAfter) await postResult("/api/actions/state", { id: a.id, state: "resolved" });
    toast((r as { msg?: string }).msg || t("已发送"));
    setView(null);
    await loadToday({ quiet: true });
    return true;
  });
  const copy = () => busyRun(async () => {
    const text = view.text.trim();
    if (!text) { toast(t("意见内容为空"), "bad"); return; }
    try { await navigator.clipboard.writeText(text); } catch { toast(t("复制失败：浏览器拒绝访问剪贴板"), "bad"); return; }
    await feedback(stageOutcome(view.text, art.body));
    toast(t("已复制 Review 意见"));
  });
  const discard = () => busyRun(async () => {
    await feedback("discarded");
    toast(t("已放弃草稿"));
    setView(null);
    return true;
  });
  const prUrl = safeUrl(a.ref?.url);
  return (
    <div class="nx-td-stage">
      {a.stage?.status === "stale" && <div class="nx-td-caveat">{t("草稿生成后又有新动态，建议重新生成或核对后再用")}</div>}
      {art.basis?.length > 0 && <div class="nx-dim">{t("基于：")}{art.basis.map((b) => b.label + (b.at ? ` (${b.at})` : "")).join("；")}</div>}
      {art.caveats?.length > 0 && <ul class="nx-td-caveat">{art.caveats.map((c) => <li key={c}>{c}</li>)}</ul>}
      {a.stage?.status === "failed" && <div class="nx-td-caveat">{t("预制失败：{0}", t(stageErr(a.stage.error)))}</div>}
      <textarea class="nx-td-stage-text" rows={5} aria-label={t(review ? "Review 意见草稿" : "回复草稿")} value={view.text} readOnly={view.busy} onInput={(e) => setView({ ...view, text: (e.currentTarget as HTMLTextAreaElement).value })} />
      <div class="nx-td-acts">
        {review
          ? <><button type="button" class="nx-btn sm primary" disabled={view.busy} onClick={copy}>{t("复制意见")}</button>{prUrl && <a class="nx-btn sm" href={prUrl} target="_blank" rel="noopener">{t("打开 PR")}</a>}</>
          : <button type="button" class="nx-btn sm primary" disabled={view.busy || plan.kind === "none"} title={plan.kind === "none" ? t(plan.why) : undefined} onClick={send}>{t(a.source === "gmail" ? "发送邮件回复" : "发送回复")}</button>}
        <button type="button" class="nx-btn sm" disabled={view.busy} onClick={onRegen}>{t("重新生成")}</button>
        <span class="nx-spacer" />
        <button type="button" class="nx-btn sm ghost" disabled={view.busy} onClick={discard}>{t("放弃草稿")}</button>
      </div>
    </div>
  );
}

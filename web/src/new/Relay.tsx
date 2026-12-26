// 接力到另一引擎（抽屉「任务」页，按需加载的 chunk；分叉在 relay-entry.tsx）（POST /api/dev/handoff {id, providerId, model?, effort?}：原会话保留，新引擎只带有界的近期历史）。
// 能不能接力与能不能改模型同一道门（Composer configBlocked：在跑 / 有待处理 / 有排队 / 输入权不在这都先别动）。
import { useEffect, useState } from "preact/hooks";
import { postResult } from "../api.ts";
import { t } from "../i18n.ts";
import { refreshSession } from "../state/session.ts";
import { toast } from "../state/toast.ts";
import type { DevMessages } from "../types.ts";
import { configBlocked } from "../work/Composer.tsx";
import { capOf, caps, dialogChoice, modelDisplayName, providerEfforts, PROVIDERS, providerEnabled, refreshCatalog } from "./catalog.ts";

export function HandoffPop({ sessionId, dev, onClose }: { sessionId: string; dev: DevMessages; onClose: () => void }) {
  const c = caps.value, cur = dev.backend || dev.providerId || "claude";
  const [provider, setProvider] = useState(() => PROVIDERS.find((p) => p !== cur && providerEnabled(c, p)) || cur);
  const [sel, setSel] = useState<{ model?: string; effort?: string }>({});
  const [busy, setBusy] = useState(false), [err, setErr] = useState("");
  useEffect(() => { void refreshCatalog(); }, []);
  const ch = dialogChoice(c, provider, sel, provider === cur ? { model: dev.model, effort: dev.effort } : {});
  const blocked = configBlocked(dev);
  const go = async () => {
    setBusy(true); setErr("");
    const r = await postResult<{ msg?: string }>("/api/dev/handoff", { id: sessionId, providerId: provider, ...(ch.model ? { model: ch.model } : {}), ...(ch.effort ? { effort: ch.effort } : {}) });
    setBusy(false);
    toast(t(r.msg || (r.ok ? "已接力" : "接力失败")), r.ok ? "info" : "bad");
    refreshSession();
    if (r.ok) onClose(); else setErr(r.msg || t("接力失败"));
  };
  return (
    <div class="nx-pop nx-pop-down" role="dialog" aria-label={t("接力到另一引擎")}>
      <div class="nx-pop-h"><b>{t("接力到另一引擎")}</b><span class="nx-dim mono">{cur} →</span></div>
      <label class="nx-field">{t("引擎")}<select class="nx-select" value={provider} onChange={(e) => { setProvider((e.target as HTMLSelectElement).value); setSel({}); }}>
        {PROVIDERS.filter((p) => providerEnabled(c, p)).map((p) => <option key={p} value={p}>{capOf(c, p).label}{p === cur ? t("（当前）") : ""}</option>)}</select></label>
      <label class="nx-field">{t("模型")}<select class="nx-select" disabled={!ch.model && !capOf(c, provider).models.length} value={ch.model} onChange={(e) => {
        const nextModel = (e.target as HTMLSelectElement).value;
        const nextEffs = providerEfforts(c, provider, nextModel);
        setSel({ model: nextModel, ...(ch.effort && nextEffs.includes(ch.effort) ? { effort: ch.effort } : {}) });
      }}>
        {!ch.model && !capOf(c, provider).models.length ? <option value="">{t("未检测到可用模型")}</option>
          : !ch.model ? <option value="" disabled>{t("未指定")}</option> : null}
        {[...ch.customModel, ...capOf(c, provider).models].map((m) => <option key={m} value={m}>{modelDisplayName(c, provider, m)}</option>)}</select></label>
      <label class="nx-field">{t("思考深度")}<select class="nx-select" disabled={!ch.efforts.length} value={ch.effort} onChange={(e) => setSel({ ...sel, effort: (e.target as HTMLSelectElement).value })}>
        {!ch.efforts.length ? <option value="">{t("无档位")}</option>
          : !ch.effort ? <option value="" disabled>{t("未指定")}</option> : null}
        {ch.efforts.map((m) => <option key={m} value={m}>{m}</option>)}</select></label>
      <div class="nx-dim">{t(provider === cur ? "同一家引擎：就地切换模型 / 深度，不丢上下文，下一轮生效" : "原会话保留，新引擎只带有界的近期历史（不是完整上下文）")}</div>
      {(blocked || err) && <div class="nx-alert" data-kind={err ? "error" : "warning"}>{t(err || blocked)}</div>}
      <div class="nx-pop-acts">
        <button type="button" class="nx-btn sm ghost" onClick={onClose}>{t("取消")}</button>
        <button type="button" class="nx-btn sm primary" disabled={busy || !!blocked} onClick={() => void go()}>{t(busy ? "接力中…" : provider === cur ? "就地切换" : "接力")}</button>
      </div>
    </div>
  );
}

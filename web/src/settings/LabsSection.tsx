// 设置 → 实验室（Labs）：按注册表集中展示所有实验性功能开关，默认关闭；切换后立即通过 /api/config 持久保存并热生效。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import { LAB_EXPERIMENTS, type LabExperimentDef } from "../state/labs.ts";
import { refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { Failed, Loading, Panel } from "./bits.tsx";
import { valueAt } from "./control-model.ts";
import { applyControlSnapshot, draft, frozen, loadControl, loadErr, schema, snap } from "./control-store.ts";
import { rawPost } from "./net.ts";
import type { SettingsSnapshot } from "./types.ts";

export function LabsSection() {
  const [savingId, setSavingId] = useState<string | null>(null);
  useEffect(() => { void loadControl(); }, []);

  const currentVal = (exp: LabExperimentDef): boolean => {
    const liveLabs = daemonState.value?.labs;
    if (liveLabs && Object.prototype.hasOwnProperty.call(liveLabs, exp.id)) {
      return liveLabs[exp.id] === true;
    }
    if (snap.value?.effective) return valueAt(snap.value.effective, exp.pointer) === true;
    return false;
  };

  const toggleExperiment = async (exp: LabExperimentDef, next: boolean) => {
    if (savingId || frozen.value) return;
    setSavingId(exp.id);
    try {
      if (!snap.value) await loadControl(true);
      const original = valueAt(snap.value?.effective, exp.pointer);
      if (!snap.value?.sourceDigest) { toast(t("生效配置读不到"), "bad"); return; }
      const submit = (digest: string) =>
        rawPost<{ ok?: boolean; snapshot?: SettingsSnapshot }>("/api/config", {
          sourceDigest: digest,
          patches: [{ op: "set", path: exp.pointer, value: next }],
        });
      let res = await submit(snap.value?.sourceDigest);
      if (!res.ok && res.status === 409) {
        await loadControl(true);
        if (!draft.value.size && snap.value?.sourceDigest && valueAt(snap.value.effective, exp.pointer) === original)
          res = await submit(snap.value.sourceDigest);
      }
      if (!res.ok) {
        toast(t("保存实验开关失败：{0}", res.message), "bad");
        return;
      }
      if (res.body?.snapshot) applyControlSnapshot(res.body.snapshot);
      else await loadControl(true);
      if (daemonState.value) {
        daemonState.value = {
          ...daemonState.value,
          labs: { ...(daemonState.value.labs || {}), [exp.id]: next },
        };
      }
      void refreshWork();
      void refreshPending();
      toast(
        next
          ? t("已开启「{0}」，相关入口与流程已生效", t(exp.title))
          : t("已关闭「{0}」，已有记录已保留", t(exp.title)),
        "info",
      );
    } finally {
      setSavingId(null);
    }
  };

  const body = (() => {
    if (loadErr.value) return <Failed text={t(loadErr.value)} retry={() => void loadControl(true)} />;
    if (!schema.value || !snap.value) return <Loading text="正在读取设置…" />;
    return (
      <div class="nx-set-policy">
        {LAB_EXPERIMENTS.map((exp) => {
          const on = currentVal(exp);
          const busy = savingId === exp.id;
          return (
            <div
              key={exp.id}
              class="nx-set-policy-row"
              data-field={exp.pointer}
              data-lab={exp.id}
              data-enabled={on ? "true" : "false"}
            >
              <div>
                <b>{t(exp.title)}</b>
                <span>{t(exp.desc)} {t(exp.closedHint)}</span>
              </div>
              <div class="nx-set-policy-ctl">
                <label class="nx-set-switch">
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={frozen.value || savingId !== null}
                    aria-label={t(exp.title)}
                    data-ptr={exp.pointer}
                    onChange={(e) => void toggleExperiment(exp, (e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>{busy ? t("正在保存…") : on ? t("已开启") : t("已关闭")}</span>
                </label>
                {on && exp.openItem && (
                  <button
                    type="button"
                    class="nx-btn sm ghost"
                    data-act={`open-lab-${exp.id}`}
                    onClick={() => navigate({ tab: "work", item: exp.openItem!, turn: null })}
                  >
                    {t(exp.openLabel || "打开")} ›
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  })();

  return (
    <Panel
      title="实验功能"
      desc="实验性功能默认关闭，切换后立即保存并实时生效；后续新实验也会统一收纳在此"
    >
      {body}
    </Panel>
  );
}

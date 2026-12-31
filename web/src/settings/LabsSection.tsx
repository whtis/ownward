// 设置 → 实验室（Labs）：按注册表集中展示所有实验性功能开关，默认关闭；切换后立即通过 /api/config 持久保存并热生效。
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n.ts";
import { navigate } from "../router.ts";
import { daemonState } from "../state.ts";
import type { LabId } from "../state/labs.ts";
import { refreshPending } from "../state/decisions.ts";
import { toast } from "../state/toast.ts";
import { refreshWork } from "../state/work.ts";
import { Failed, Loading, Panel } from "./bits.tsx";
import { valueAt } from "./control-model.ts";
import { applyControlSnapshot, draft, frozen, loadControl, loadErr, schema, snap } from "./control-store.ts";
import { rawPost } from "./net.ts";
import type { SettingsSnapshot } from "./types.ts";

interface LabExperimentDef {
  id: LabId;
  pointer: `/labs/${LabId}`;
  title: string;
  desc: string;
  closedHint: string;
  openItem?: string;
  openLabel?: string;
}

const LAB_EXPERIMENTS: readonly LabExperimentDef[] = [
  {
    id: "rooms",
    pointer: "/labs/rooms",
    title: "协作室",
    desc: "多角色协作室（需求 → 研发 → 独立 QA 验收 → 一键交付），在同一视图里完成跨角色接力与交付。",
    closedHint: "关闭后常规界面不展示协作室入口，主助手也不会自动新建或升级协作室；已有协作室记录会保留，重新开启后可继续。",
    openItem: "new:room",
    openLabel: "打开协作室",
  },
  {
    id: "draftModelPage",
    pointer: "/labs/draftModelPage",
    title: "草稿模型对比",
    desc: "在新会话的 Codex 模型列表里试用主机提供的对比页，查看 Fast 支持和思考深度。",
    closedHint: "关闭后仍可用原列表选择模型，不影响草稿或默认设置。",
  },
  {
    id: "sharedInfoPages",
    pointer: "/labs/sharedInfoPages",
    title: "共享只读详情页",
    desc: "在额度与模型选择器里试用主机提供的只读「额度说明」与「模型能力详情」页。",
    closedHint: "关闭后不展示入口并立即撤回接口，原有额度读数与模型列表不受影响。",
  },
] as const;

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
        <div class="nx-set-policy-row" data-lab="nextWorkbench" data-enabled="true">
          <div>
            <b>{t("新一代五端统一工作台（/next · React）")}</b>
            <span>{t("独立路径 /next 上的标准 React 跨端统一界面，与当前旧版并存验证；手机 App 也支持一键切入对比，随时可切回旧版。")}</span>
          </div>
          <div class="nx-set-policy-ctl">
            <a class="nx-btn sm primary" href="/next" data-act="open-next-workbench">
              {t("打开 /next 新版")} ›
            </a>
          </div>
        </div>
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

// 低调「当前活跃引擎」入口：
// 这里只设置全局活跃引擎，当前会话额度留在输入框。
// 点击统一按需加载轻量无按钮菜单（挂到 document.body 防裁切）。
import type { FunctionComponent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { postJSON } from "./api.ts";
import { usesIntegratedFooter } from "./desktop-bridge.ts";
import type { EngineTuple, EngineTuplePickerProps } from "./EngineTuplePicker.tsx";
import { t } from "./i18n.ts";
import { toastImportError } from "./lazy.tsx";
import { caps, knownDefaultEffort, preferredDefaultModel } from "./new/catalog.ts";
import { daemonState } from "./state.ts";
import { toast } from "./state/toast.ts";

export const ENGINE_SHORT: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "AGY",
  codebuddy: "Buddy",
  pi: "pi",
};

export function ActiveEnginePill({ slim = false }: { slim?: boolean }) {
  const raw = (daemonState.value?.activeEngine || {}) as { provider?: string; model?: string; effort?: string };
  const activeProvider = raw.provider || "";
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [Picker, setPicker] = useState<FunctionComponent<EngineTuplePickerProps> | null>(null);
  // 以整行定位菜单，避免宽栏左侧的短按钮被当成窄轨。
  const rowRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || Picker) return;
    let alive = true;
    void import("./EngineTuplePicker.tsx").then((m) => {
      if (alive) setPicker(() => m.EngineTuplePicker);
    }, (e) => {
      if (alive) { setOpen(false); toastImportError("没载进来：{0}", e); }
    });
    return () => { alive = false; };
  }, [open, Picker]);

  async function applyQuick(next: EngineTuple, opts?: { keepOpen?: boolean }) {
    setSaving(true);
    try {
      const res = await postJSON<{ ok?: boolean; activeEngine?: { provider: string; model: string; effort?: string }; msg?: string }>(
        "/api/engine/active",
        { provider: next.provider, model: next.provider ? next.model : "", effort: next.provider ? next.effort : "" },
      );
      if (res?.ok === false) {
        toast(res.msg || t("切换活跃引擎失败"), "bad");
        return;
      }
      if (daemonState.value && res?.activeEngine) {
        daemonState.value = { ...daemonState.value, activeEngine: { provider: res.activeEngine.provider, model: res.activeEngine.model, effort: res.activeEngine.effort || "" } };
      }
      if (!opts?.keepOpen) {
        toast(next.provider ? t("已切换活跃引擎：{0}", [next.provider, next.model, next.effort].filter(Boolean).join(" / ")) : t("已恢复跟随角色默认引擎"));
        setOpen(false);
      }
    } catch (e) {
      toast(String((e as Error)?.message || t("切换活跃引擎失败")), "bad");
    } finally {
      setSaving(false);
    }
  }

  const shortLabel = activeProvider ? (ENGINE_SHORT[activeProvider] || activeProvider.slice(0, 6)) : t("自动");
  const c = caps.value;
  const fallbackEff = activeProvider && !raw.effort
    ? knownDefaultEffort(c, activeProvider, raw.model || preferredDefaultModel(c, activeProvider))
    : "";
  const effortText = raw.effort || (fallbackEff ? t("{0}（默认）", fallbackEff) : "");
  const tupleText = activeProvider
    ? [ENGINE_SHORT[activeProvider] || activeProvider, raw.model, effortText].filter(Boolean).join(" · ")
    : t("跟随角色");
  const title = activeProvider
    ? t("当前活跃引擎：{0}（点击切换）", tupleText)
    : t("当前活跃引擎：跟随角色（点击切换）");
  const integrated = !slim && usesIntegratedFooter();

  return (
    <div class="nx-default-engine" ref={rowRef}>
      {!slim && !integrated && <span>{t("当前活跃引擎")}</span>}
      <button
        type="button"
        class={slim ? "nx-rail-engine" : "nx-sb-engine"}
        data-active={activeProvider ? "true" : undefined}
        data-open={open ? "true" : undefined}
        title={title}
        aria-label={title}
        aria-expanded={open ? "true" : "false"}
        onClick={() => setOpen((v) => !v)}
      >
        {integrated && <>
          <svg class="nx-nav-ic" viewBox="0 0 20 20" aria-hidden="true">
            <rect x="4" y="4" width="12" height="12" rx="2.2" />
            <path d="M7 2v2m6-2v2m5 3h-2m2 6h-2m-3 5v-2m-6 2v-2m-5-3h2M2 7h2M8 8h4v4H8z" />
          </svg>
          <span class="nx-nav-label">{t("当前活跃引擎")}</span>
        </>}
        <span class={slim ? "nx-rail-engine-val" : "nx-sb-engine-v"}>{shortLabel}</span>
        <span class="nx-sb-engine-chev" aria-hidden="true">▾</span>
      </button>
      {open && Picker && (
        <Picker
          mode="global"
          portal
          anchor={rowRef.current}
          ariaLabel={t("当前活跃引擎")}
          value={{ provider: activeProvider, model: raw.model || "", effort: raw.effort || "" }}
          saving={saving}
          onApply={applyQuick}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

// 自适应「派发默认引擎」入口：
// - 宽栏模式（248px 会话侧栏）：整行显示「● 派发默认 · codex / ... ▾」
// - 窄轨模式（56px 目录页侧轨）：紧凑显示「引擎 / Codex（或默认）」
// 点击统一按需加载三元组浮层（挂到 document.body 防裁切）。
import type { FunctionComponent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { postJSON } from "./api.ts";
import type { EngineTuple, EngineTuplePickerProps } from "./EngineTuplePicker.tsx";
import { t } from "./i18n.ts";
import { toastImportError } from "./lazy.tsx";
import { daemonState } from "./state.ts";
import { toast } from "./state/toast.ts";

const SHORT_NAME: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "AGY",
  codebuddy: "Buddy",
};

export function ActiveEnginePill({ slim = false }: { slim?: boolean }) {
  const raw = (daemonState.value?.activeEngine || {}) as { provider?: string; model?: string; effort?: string };
  const activeProvider = raw.provider || "";
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [Picker, setPicker] = useState<FunctionComponent<EngineTuplePickerProps> | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);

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

  async function applyQuick(next: EngineTuple) {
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
      toast(next.provider ? t("已切换活跃引擎：{0}", [next.provider, next.model, next.effort].filter(Boolean).join(" / ")) : t("已恢复跟随角色默认引擎"));
      setOpen(false);
    } catch (e) {
      toast(String((e as Error)?.message || t("切换活跃引擎失败")), "bad");
    } finally {
      setSaving(false);
    }
  }

  const shortLabel = activeProvider ? (SHORT_NAME[activeProvider] || activeProvider.slice(0, 6)) : t("默认");
  const tupleText = activeProvider
    ? [activeProvider, raw.model, raw.effort].filter(Boolean).join(" / ")
    : t("跟随角色");
  const title = activeProvider
    ? t("派发默认引擎：{0}（点击切换）", tupleText)
    : t("派发默认引擎：跟随角色（点击切换）");

  return (
    <div class="nx-eng-wrap">
      {slim ? (
        <button
          ref={btnRef}
          type="button"
          class="nx-rail-engine"
          data-active={activeProvider ? "true" : undefined}
          data-open={open ? "true" : undefined}
          title={title}
          aria-label={title}
          aria-expanded={open ? "true" : "false"}
          onClick={() => setOpen((v) => !v)}
        >
          <span class="nx-rail-engine-top">
            <span class="nx-rail-engine-dot" data-active={activeProvider ? "true" : undefined} aria-hidden="true" />
            <span>{t("引擎")}</span>
          </span>
          <strong class="nx-rail-engine-val">{shortLabel}</strong>
        </button>
      ) : (
        <button
          ref={btnRef}
          type="button"
          class="nx-sb-engine"
          data-active={activeProvider ? "true" : undefined}
          data-open={open ? "true" : undefined}
          title={title}
          aria-expanded={open ? "true" : "false"}
          onClick={() => setOpen((v) => !v)}
        >
          <span class="nx-sb-engine-l">
            <span class="nx-sb-engine-dot" data-active={activeProvider ? "true" : undefined} aria-hidden="true" />
            <span class="nx-sb-engine-k">{t("派发默认")}</span>
            <span class="nx-sb-engine-v mono">{tupleText}</span>
          </span>
          <span class="nx-sb-engine-chev" aria-hidden="true">▾</span>
        </button>
      )}
      {open && Picker && (
        <Picker
          mode="global"
          portal
          anchor={btnRef.current}
          ariaLabel={t("派发默认引擎")}
          scopeLabel={t("新派发默认")}
          value={{ provider: activeProvider, model: raw.model || "", effort: raw.effort || "" }}
          saving={saving}
          onApply={applyQuick}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}

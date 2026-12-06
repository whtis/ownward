// 轻量无按钮引擎菜单（引擎 / 模型 / 思考深度）：
// 共用于左侧栏底部低调短标与输入框底栏芯片，点选即时生效，无「取消/应用」表单负担。
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { getJSON } from "./api.ts";
import { t } from "./i18n.ts";
import { caps, capOf, modelDisplayName, providerEfforts, providerEnabled, refreshCatalog } from "./new/catalog.ts";

export interface EngineTuple {
  provider: string;
  model: string;
  effort: string;
}

export interface EngineTuplePickerProps {
  mode: "global" | "draft" | "session";
  anchor: HTMLElement | null;
  portal?: boolean;
  ariaLabel: string;
  scopeLabel?: string;
  value: EngineTuple;
  saving?: boolean;
  onApply: (next: EngineTuple, opts?: { keepOpen?: boolean }) => void | Promise<void>;
  onClose: () => void;
  onRelay?: () => void;
}

const GLOBAL_PROVIDERS = [
  { id: "agy", short: "AGY" },
  { id: "claude", short: "Claude" },
  { id: "codex", short: "Codex" },
  { id: "codebuddy", short: "Buddy" },
  { id: "pi", short: "pi" },
] as const;

const EFFORT_SHORT: Record<string, string> = {
  off: "off",
  minimal: "min",
  low: "low",
  medium: "med",
  high: "high",
  xhigh: "xh",
  max: "max",
  ultra: "ult",
};

type PopPos = { left: number; top?: number; bottom?: number };

function clampPopoverPos(anchor: HTMLElement | null, popW: number): PopPos {
  if (typeof window === "undefined" || !anchor) return { bottom: 52, left: 12 };
  const rect = anchor.getBoundingClientRect();
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const pad = 10;
  const isNarrowRail = rect.left < 72 && rect.width < 64;
  let left = isNarrowRail ? rect.right + 8 : rect.left;
  if (left + popW > vw - pad) left = Math.max(pad, vw - popW - pad);
  if (left < pad) left = pad;
  if (isNarrowRail) {
    const bottom = Math.min(Math.max(pad, vh - rect.bottom), Math.max(pad, vh - 120));
    return { left: Math.round(left), bottom: Math.round(bottom) };
  }
  if (rect.top > vh * 0.42) {
    const bottom = Math.min(Math.max(pad, vh - rect.top + 6), Math.max(pad, vh - 120));
    return { left: Math.round(left), bottom: Math.round(bottom) };
  }
  const top = Math.min(Math.max(pad, rect.bottom + 6), Math.max(pad, vh - 120));
  return { left: Math.round(left), top: Math.round(top) };
}

export function EngineTuplePicker({
  mode, anchor, portal = false, ariaLabel, value, saving = false, onApply, onClose, onRelay,
}: EngineTuplePickerProps) {
  const c = caps.value;
  const [provider, setProvider] = useState(value.provider || "");
  const [model, setModel] = useState(value.model || "");
  const [effort, setEffort] = useState(value.effort || "");
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [pos, setPos] = useState<PopPos>(() => clampPopoverPos(anchor, 284));
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setProvider(value.provider || "");
    setModel(value.model || "");
    setEffort(value.effort || "");
  }, [value.provider, value.model, value.effort]);

  useEffect(() => {
    void refreshCatalog();
    if (mode !== "session") {
      void getJSON<{ detectedClis?: Record<string, { installed?: boolean }> }>("/api/engine/active")
        .then((res) => {
          const d = res?.detectedClis || {};
          setInstalled({
            agy: d.agy?.installed !== false,
            claude: d.claude?.installed !== false,
            codex: d.codex?.installed !== false,
            codebuddy: d.codebuddy?.installed !== false,
            pi: d.pi?.installed !== false,
          });
        })
        .catch(() => {});
    }
  }, [mode]);

  useLayoutEffect(() => {
    const sync = () => {
      const w = popRef.current?.offsetWidth || 284;
      setPos(clampPopoverPos(anchor, w));
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [anchor, provider, model, c.source]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (popRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  const activeProvider = mode === "session" ? (value.provider || "claude") : provider;
  const hasProbe = Object.keys(installed).length > 0;
  const visibleProviders = GLOBAL_PROVIDERS.filter(
    (p) => (providerEnabled(c, p.id) && (!hasProbe || installed[p.id] !== false)) || p.id === activeProvider,
  );
  const cap = activeProvider ? capOf(c, activeProvider) : null;
  const rawModels = cap?.models || [];
  const models = model && !rawModels.includes(model) ? [model, ...rawModels] : rawModels;
  const rawEfforts = activeProvider ? providerEfforts(c, activeProvider, model) : [];
  const efforts = effort && !rawEfforts.includes(effort) ? [effort, ...rawEfforts] : rawEfforts;

  const modelLabelOf = (m: string) => modelDisplayName(c, activeProvider, m);

  const panel = (
    <div
      ref={popRef}
      class="nx-etp-pop"
      role="dialog"
      aria-label={ariaLabel}
      style={{
        left: `${pos.left}px`,
        ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : { top: `${pos.top ?? 64}px` }),
      }}
    >
      {mode !== "session" && (
        <div class="nx-etp-seg" role="tablist" aria-label={t("引擎")}>
          <button
            type="button"
            role="tab"
            aria-selected={provider === ""}
            class="nx-etp-seg-btn"
            data-on={provider === "" ? "true" : undefined}
            disabled={saving}
            title={t(mode === "draft" ? "跟随侧栏活跃引擎" : "跟随各角色配置的默认引擎")}
            onClick={() => {
              setProvider(""); setModel(""); setEffort("");
              void onApply({ provider: "", model: "", effort: "" }, { keepOpen: false });
            }}
          >
            {t("自动")}
          </button>
          {visibleProviders.map((opt) => {
            const ready = installed[opt.id] !== false;
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={provider === opt.id}
                class="nx-etp-seg-btn"
                data-on={provider === opt.id ? "true" : undefined}
                data-unready={ready ? undefined : "true"}
                disabled={saving}
                title={ready ? opt.short : `${opt.short} · ${t("未检出")}`}
                onClick={() => {
                  const nextCap = capOf(c, opt.id);
                  const nextModel = opt.id === value.provider ? (value.model || "") : (nextCap.cliDefault?.model || nextCap.defaultModel || "");
                  const nextEffs = providerEfforts(c, opt.id, nextModel);
                  const nextEff = opt.id === value.provider && nextEffs.includes(value.effort || "") ? (value.effort || "") : "";
                  setProvider(opt.id); setModel(nextModel); setEffort(nextEff);
                  void onApply({ provider: opt.id, model: nextModel, effort: nextEff }, { keepOpen: true });
                }}
              >
                {opt.short}
              </button>
            );
          })}
        </div>
      )}

      {activeProvider && (
        <div class="nx-etp-models" role="listbox" aria-label={t("模型")}>
          {mode !== "session" && (
            <button
              type="button"
              role="option"
              aria-selected={model === ""}
              class="nx-etp-model"
              data-on={model === "" ? "true" : undefined}
              disabled={saving}
              onClick={() => {
                setModel("");
                void onApply({ provider: activeProvider, model: "", effort }, { keepOpen: false });
              }}
            >
              <span class="nx-etp-model-t">{t("默认模型")}</span>
              {model === "" && <span class="nx-etp-check" aria-hidden="true">✓</span>}
            </button>
          )}
          {models.length === 0 && (
            <div class="nx-dim" style={{ padding: "6px 10px", fontSize: "12px" }}>{t("未从 CLI 检测到可用模型")}</div>
          )}
          {models.map((m) => {
            const selected = model === m;
            return (
              <button
                key={m}
                type="button"
                role="option"
                aria-selected={selected}
                class="nx-etp-model"
                data-on={selected ? "true" : undefined}
                disabled={saving}
                onClick={() => {
                  const allowed = providerEfforts(c, activeProvider, m);
                  const nextEff = effort && allowed.length && !allowed.includes(effort)
                    ? (mode === "session" ? (allowed[0] || "") : "")
                    : effort;
                  setModel(m);
                  setEffort(nextEff);
                  void onApply({ provider: activeProvider, model: m, effort: nextEff }, { keepOpen: false });
                }}
              >
                <span class="nx-etp-model-t">{modelLabelOf(m)}</span>
                {selected && <span class="nx-etp-check" aria-hidden="true">✓</span>}
              </button>
            );
          })}
        </div>
      )}

      {activeProvider && efforts.length > 0 && (
        <div class="nx-etp-eff-bar">
          <span class="nx-etp-eff-lbl">{t("深度")}</span>
          <div class="nx-etp-effs" role="group" aria-label={t("思考深度")}>
            {mode !== "session" && (
              <button
                type="button"
                class="nx-etp-eff"
                data-on={effort === "" ? "true" : undefined}
                disabled={saving}
                onClick={() => {
                  setEffort("");
                  void onApply({ provider: activeProvider, model, effort: "" }, { keepOpen: true });
                }}
              >
                {t("默认")}
              </button>
            )}
            {efforts.map((ef) => (
              <button
                key={ef}
                type="button"
                class="nx-etp-eff mono"
                data-on={effort === ef ? "true" : undefined}
                disabled={saving}
                title={ef}
                onClick={() => {
                  setEffort(ef);
                  void onApply({ provider: activeProvider, model, effort: ef }, { keepOpen: true });
                }}
              >
                {EFFORT_SHORT[ef] || ef}
              </button>
            ))}
          </div>
        </div>
      )}

      {mode === "session" && onRelay && (
        <div class="nx-etp-relay">
          <button
            type="button"
            class="nx-etp-relay-btn"
            data-act="relay"
            title={t("换一家引擎接着做：原会话保留")}
            onClick={onRelay}
          >
            <span>{t("接力到另一引擎…")}</span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      )}
    </div>
  );

  if (portal && typeof document !== "undefined" && document.body) {
    return createPortal(panel, document.body);
  }
  return panel;
}

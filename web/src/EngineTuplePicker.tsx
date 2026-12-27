// 轻量无按钮引擎菜单（引擎 / 模型 / 思考深度）：
// 共用于左侧栏底部低调短标与输入框底栏芯片，点选即时生效，无「取消/应用」表单负担。
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { getJSON } from "./api.ts";
import { t } from "./i18n.ts";
import { navigate } from "./router.ts";
import { threadTierLabel, tierLabel, TIER_FIELD } from "./new/codex-tier.ts";
import { caps, capOf, knownDefaultEffort, modelDisplayName, preferredDefaultModel, providerEfforts, providerEnabled, refreshCatalog } from "./new/catalog.ts";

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
  codexServiceTier?: "priority" | "default";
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
  mode, anchor, portal = false, ariaLabel, codexServiceTier, value, saving = false, onApply, onClose, onRelay,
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
    // 侧栏展开或收起时，菜单跟随整行锚点。
    const observer = mode === "global" && typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (anchor) observer?.observe(anchor);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [anchor, provider, model, c.source, mode]);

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
        "--nx-etp-offset": `${pos.bottom ?? pos.top ?? 64}px`,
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
            title={t(mode === "draft" ? "使用当前会话默认引擎" : "跟随各角色配置的默认引擎")}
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
                  const nextModel = (opt.id === value.provider && value.model)
                    ? value.model
                    : preferredDefaultModel(c, opt.id);
                  const nextEffs = providerEfforts(c, opt.id, nextModel);
                  const nextEff = opt.id === value.provider && value.effort && nextEffs.includes(value.effort)
                    ? value.effort
                    : knownDefaultEffort(c, opt.id, nextModel);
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
                  const nextEff = effort && allowed.includes(effort)
                    ? effort
                    : knownDefaultEffort(c, activeProvider, m);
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
            {efforts.map((ef) => (
              <button
                key={ef}
                type="button"
                class="nx-etp-eff mono"
                data-on={effort === ef ? "true" : undefined}
                disabled={saving}
                title={ef}
                onClick={() => {
                  const nextModel = mode === "session" ? model : (model || preferredDefaultModel(c, activeProvider));
                  setModel(nextModel);
                  setEffort(ef);
                  void onApply({ provider: activeProvider, model: nextModel, effort: ef }, { keepOpen: true });
                }}
              >
                {ef}
              </button>
            ))}
          </div>
        </div>
      )}

      {activeProvider === "codex" && (
        <div class="nx-etp-tier">
          {mode === "session" && <span>{t("本会话档位 · {0}", threadTierLabel(c, model, codexServiceTier))}</span>}
          <button type="button" class="nx-etp-relay-btn" data-act="open-codex-tier"
            title={t("调整新会话与分叉的默认档位")}
            onClick={() => { onClose(); navigate({ tab: "settings", item: "models", field: TIER_FIELD }); }}>
            <span>{t("默认加速 · {0}", tierLabel(c.codexTier?.effective))}</span><span>{t("设置")} ›</span>
          </button>
          {mode !== "session" && c.codexFast?.[model || cap?.defaultModel || ""] === false && <span>{t("所选模型不支持 Fast")}</span>}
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

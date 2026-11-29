// 浮层三元组选择器（引擎 / 模型 / 思考深度）：
// 统一用于左轨「全局主力引擎」与输入框底栏「模型与思考深度」，按 anchor 视口坐标定位防裁切；
// 支持最近组合一键切、草稿安全（切换引擎/模型不立即发请求，点思考深度或「应用」才提交）、Esc 无副作用取消。
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { getJSON } from "./api.ts";
import { t } from "./i18n.ts";
import { caps, capOf, providerEfforts, providerEnabled, refreshCatalog } from "./new/catalog.ts";

export interface EngineTuple {
  provider: string;
  model: string;
  effort: string;
}

export interface EngineTuplePickerProps {
  mode: "global" | "session";
  anchor: HTMLElement | null;
  portal?: boolean;
  ariaLabel: string;
  scopeLabel: string;
  value: EngineTuple;
  saving?: boolean;
  onApply: (next: EngineTuple) => void | Promise<void>;
  onClose: () => void;
  onRelay?: () => void;
}

const RECENT_KEY = "ownward-v4-recent-engines";
const GLOBAL_PROVIDERS = [
  { id: "agy", short: "AGY", label: "Antigravity" },
  { id: "claude", short: "CC", label: "Claude Code" },
  { id: "codex", short: "CX", label: "Codex" },
  { id: "codebuddy", short: "CB", label: "CodeBuddy" },
] as const;

export function readRecentTuples(): EngineTuple[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is EngineTuple => !!x && typeof x.provider === "string" && x.provider.length > 0).slice(0, 4);
  } catch {
    return [];
  }
}

export function rememberTuple(tuple: EngineTuple): void {
  if (!tuple.provider) return;
  try {
    const prev = readRecentTuples().filter(
      (x) => !(x.provider === tuple.provider && (x.model || "") === (tuple.model || "") && (x.effort || "") === (tuple.effort || "")),
    );
    localStorage.setItem(RECENT_KEY, JSON.stringify([tuple, ...prev].slice(0, 4)));
  } catch { /* ignore storage errors */ }
}

export function formatTupleShort(tuple: EngineTuple, fallback: string): string {
  if (!tuple.provider) return fallback;
  const parts = [tuple.provider];
  if (tuple.model) parts.push(tuple.model);
  if (tuple.effort) parts.push(tuple.effort);
  return parts.join(" / ");
}

type PopPos = { left: number; top?: number; bottom?: number };

function clampPopoverPos(anchor: HTMLElement | null, popW: number): PopPos {
  if (typeof window === "undefined" || !anchor) return { bottom: 64, left: 12 };
  const rect = anchor.getBoundingClientRect();
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const pad = 12;
  // 宽侧栏底部整行按钮 / 输入框底部胶囊 → 锚定 bottom 在触发器上方 8px，高度异步变化也绝不漂移脱节
  const isNarrowRail = rect.left < 80 && rect.width < 80;
  let left = isNarrowRail ? rect.right + 10 : rect.left;
  if (left + popW > vw - pad) left = Math.max(pad, vw - popW - pad);
  if (left < pad) left = pad;
  if (isNarrowRail) {
    const bottom = Math.min(Math.max(pad, vh - rect.bottom), Math.max(pad, vh - 120));
    return { left: Math.round(left), bottom: Math.round(bottom) };
  }
  if (rect.top > vh * 0.45) {
    const bottom = Math.min(Math.max(pad, vh - rect.top + 8), Math.max(pad, vh - 120));
    return { left: Math.round(left), bottom: Math.round(bottom) };
  }
  const top = Math.min(Math.max(pad, rect.bottom + 8), Math.max(pad, vh - 120));
  return { left: Math.round(left), top: Math.round(top) };
}

export function EngineTuplePicker({
  mode, anchor, portal = false, ariaLabel, scopeLabel, value, saving = false, onApply, onClose, onRelay,
}: EngineTuplePickerProps) {
  const c = caps.value;
  const [provider, setProvider] = useState(value.provider || "");
  const [model, setModel] = useState(value.model || "");
  const [effort, setEffort] = useState(value.effort || "");
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  const [recents, setRecents] = useState<EngineTuple[]>(() => readRecentTuples());
  const [pos, setPos] = useState<PopPos>(() => clampPopoverPos(anchor, 364));
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void refreshCatalog();
    if (mode === "global") {
      void getJSON<{ detectedClis?: Record<string, { installed?: boolean }> }>("/api/engine/active")
        .then((res) => {
          const d = res?.detectedClis || {};
          setInstalled({
            agy: !!d.agy?.installed,
            claude: !!d.claude?.installed,
            codex: !!d.codex?.installed,
            codebuddy: !!d.codebuddy?.installed,
          });
        })
        .catch(() => {});
    }
  }, [mode]);

  useLayoutEffect(() => {
    const sync = () => {
      const w = popRef.current?.offsetWidth || 364;
      setPos(clampPopoverPos(anchor, w));
    };
    sync();
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", sync, true);
    return () => {
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", sync, true);
    };
  }, [anchor, provider, model, recents.length, c.source]);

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
  const visibleProviders = GLOBAL_PROVIDERS.filter((p) => providerEnabled(c, p.id) || p.id === activeProvider);
  const cap = activeProvider ? capOf(c, activeProvider) : null;
  const rawModels = cap?.models || [];
  const models = model && !rawModels.includes(model) ? [model, ...rawModels] : rawModels;
  const rawEfforts = activeProvider ? providerEfforts(c, activeProvider, model) : [];
  const efforts = effort && !rawEfforts.includes(effort) ? [effort, ...rawEfforts] : rawEfforts;
  const dirty = provider !== (value.provider || "") || model !== (value.model || "") || effort !== (value.effort || "");

  const commit = (next: EngineTuple) => {
    if (next.provider) {
      rememberTuple(next);
      setRecents(readRecentTuples());
    }
    void onApply(next);
  };

  const sessionRecents = mode === "session"
    ? recents.filter((r) => r.provider === activeProvider)
    : recents;

  const panel = (
    <div
      ref={popRef}
      class="nx-etp-pop"
      role="dialog"
      aria-label={ariaLabel}
      style={{
        left: `${pos.left}px`,
        ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : { top: `${pos.top ?? 72}px` }),
      }}
    >
      <div class="nx-etp-head">
        <div class="nx-etp-title">
          <strong>{ariaLabel}</strong>
          <span class="nx-etp-scope">{scopeLabel}</span>
        </div>
        <button type="button" class="nx-icon-btn nx-etp-close" aria-label={t("取消")} onClick={onClose}>×</button>
      </div>

      {sessionRecents.length > 0 && (
        <div class="nx-etp-sec">
          <div class="nx-etp-lbl">{t("最近使用")}</div>
          <div class="nx-etp-recents">
            {sessionRecents.map((r) => {
              const label = formatTupleShort(r, t("默认"));
              const isCur = r.provider === (value.provider || "") && (r.model || "") === (value.model || "") && (r.effort || "") === (value.effort || "");
              return (
                <button
                  key={`${r.provider}|${r.model}|${r.effort}`}
                  type="button"
                  class="nx-etp-chip mono"
                  data-on={isCur ? "true" : undefined}
                  disabled={saving}
                  onClick={() => commit(r)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {mode === "global" ? (
        <div class="nx-etp-sec">
          <div class="nx-etp-lbl">{t("引擎")}</div>
          <div class="nx-etp-grid">
            <button
              type="button"
              class="nx-etp-prov"
              data-on={provider === "" ? "true" : undefined}
              disabled={saving}
              onClick={() => commit({ provider: "", model: "", effort: "" })}
            >
              <span>AUTO</span>
              <small>{t("跟随角色")}</small>
            </button>
            {visibleProviders.map((opt) => {
              const ready = installed[opt.id] !== false;
              return (
                <button
                  key={opt.id}
                  type="button"
                  class="nx-etp-prov"
                  data-on={provider === opt.id ? "true" : undefined}
                  onClick={() => {
                    setProvider(opt.id);
                    const nextCap = capOf(c, opt.id);
                    const nextModel = opt.id === value.provider ? (value.model || "") : (nextCap.cliDefault?.model || nextCap.defaultModel || "");
                    setModel(nextModel);
                    const nextEffs = providerEfforts(c, opt.id, nextModel);
                    const nextEff = opt.id === value.provider && nextEffs.includes(value.effort || "") ? (value.effort || "") : "";
                    setEffort(nextEff);
                  }}
                >
                  <span>{opt.short}</span>
                  <small data-ok={ready ? "true" : undefined}>{ready ? t("已就绪") : t("未检出")}</small>
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div class="nx-etp-sec nx-etp-session-prov">
          <span class="nx-etp-lbl">{t("当前引擎")}</span>
          <span class="nx-etp-prov-tag mono">{activeProvider}</span>
          {onRelay && (
            <button type="button" class="nx-btn sm ghost nx-relay-entry" data-act="relay" title={t("换一家引擎接着做：原会话保留")} onClick={onRelay}>
              {t("接力到另一引擎…")}
            </button>
          )}
        </div>
      )}

      {activeProvider && (
        <>
          <div class="nx-etp-sec">
            <div class="nx-etp-lbl">{t("模型")}</div>
            <div class="nx-etp-models">
              <button
                type="button"
                class="nx-etp-model"
                data-on={model === "" ? "true" : undefined}
                onClick={() => setModel("")}
              >
                <span class="mono">{t("默认模型")}</span>
                {cap?.cliDefault?.model && <small class="nx-dim mono">{cap.cliDefault.model}</small>}
              </button>
              {models.map((m) => {
                const info = activeProvider === "codex" ? c.codexInfo[m] : activeProvider === "agy" ? c.agyInfo[m] : undefined;
                return (
                  <button
                    key={m}
                    type="button"
                    class="nx-etp-model"
                    data-on={model === m ? "true" : undefined}
                    onClick={() => {
                      setModel(m);
                      const allowed = providerEfforts(c, activeProvider, m);
                      if (effort && allowed.length && !allowed.includes(effort)) setEffort("");
                    }}
                  >
                    <span class="mono">{m}</span>
                    {info?.displayName && info.displayName !== m && <small class="nx-dim">{info.displayName}</small>}
                  </button>
                );
              })}
            </div>
          </div>

          <div class="nx-etp-sec">
            <div class="nx-etp-lbl">{t("思考深度")}</div>
            <div class="nx-etp-efforts">
              <button
                type="button"
                class="nx-etp-eff"
                data-on={effort === "" ? "true" : undefined}
                disabled={saving}
                onClick={() => {
                  setEffort("");
                  commit({ provider: activeProvider, model, effort: "" });
                }}
              >
                {t("默认")}
              </button>
              {efforts.map((ef) => (
                <button
                  key={ef}
                  type="button"
                  class="nx-etp-eff mono"
                  data-on={effort === ef ? "true" : undefined}
                  disabled={saving}
                  onClick={() => {
                    setEffort(ef);
                    commit({ provider: activeProvider, model, effort: ef });
                  }}
                >
                  {ef}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      <div class="nx-etp-foot">
        <span class="nx-dim">{mode === "session" ? t("同一家引擎就地切换，不丢上下文") : t("点选深度立即生效，Esc 取消")}</span>
        <div class="nx-etp-acts">
          <button type="button" class="nx-btn sm ghost" onClick={onClose}>{t("取消")}</button>
          <button
            type="button"
            class="nx-btn sm primary"
            disabled={saving || (mode === "session" && !dirty)}
            onClick={() => commit({ provider: activeProvider, model, effort })}
          >
            {saving ? t("应用中…") : t("应用")}
          </button>
        </div>
      </div>
    </div>
  );

  if (portal && typeof document !== "undefined" && document.body) {
    return createPortal(panel, document.body);
  }
  return panel;
}

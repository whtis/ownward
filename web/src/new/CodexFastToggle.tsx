import { useEffect } from "preact/hooks";
import { t } from "../i18n.ts";
import { refreshCatalog } from "./catalog.ts";
import { codexFastSaving, codexFastState, toggleCodexFast } from "./codex-fast.ts";

export function CodexFastToggle({ model, disabled = false }: { model?: string; disabled?: boolean }) {
  const state = codexFastState(model), saving = codexFastSaving.value;
  useEffect(() => {
    const refresh = () => { void refreshCatalog(); };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const status = saving ? t("正在保存…") : !state.known ? t("状态未知") : t(state.on ? "已开启" : "已关闭");
  const hint = !state.loaded ? t("正在读取 Fast 默认档位")
    : !state.on && state.supports !== true ? t(state.supports === false ? "所选模型不支持 Fast" : "模型的 Fast 支持情况未知，请刷新目录。")
    : !state.known ? t("当前默认档位未知，点击开启新会话默认 Fast")
    : t("用于新会话和分叉，已有会话保留原档位。Fast 可能增加用量。");
  return <button type="button" class="nx-chip nx-fast-toggle" role="switch"
    aria-label={t("新会话默认 Fast")} aria-checked={state.on} aria-busy={saving || undefined}
    aria-description={`${status} · ${hint}`} title={`${status} · ${hint}`}
    disabled={disabled || saving || !state.canToggle} onClick={() => void toggleCodexFast(model)}>
    <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m11.5 2-8 9h6l-1 7 8-10h-6z" /></svg>
    <span>{t("默认 Fast")}</span><span class="nx-fast-state" aria-hidden="true">{saving ? "…" : !state.known ? "?" : state.on ? "✓" : "−"}</span>
  </button>;
}

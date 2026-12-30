import { signal } from "@preact/signals";
import { t } from "../i18n.ts";
import { toast } from "../state/toast.ts";
import { rawGet, rawPost } from "../settings/net.ts";
import type { SettingsSnapshot } from "../settings/types.ts";
import { caps, preferredDefaultModel, refreshCatalog, updateCodexTier } from "./catalog.ts";
import { TIER_FIELD } from "./codex-tier.ts";

// 同一个全局默认值的所有入口共用写锁；不改已有线程的档位。
export const codexFastSaving = signal(false);
export function codexFastState(model?: string) {
  const c = caps.value, tier = c.codexTier;
  const supports = c.codexFast?.[model || preferredDefaultModel(c, "codex")];
  const on = tier?.effective === "priority";
  return { on, loaded: !!tier, known: !!tier?.effective, supports, canToggle: !!tier && (on || supports === true) };
}

function preferenceOf(snapshot?: SettingsSnapshot) {
  const v = (snapshot?.effective as { providers?: { codex?: { serviceTier?: unknown } } } | undefined)?.providers?.codex?.serviceTier;
  return v === "priority" || v === "default" ? v : "auto";
}

export async function toggleCodexFast(model?: string): Promise<void> {
  const state = codexFastState(model);
  if (codexFastSaving.value || !state.canToggle) return;
  const previous = caps.value.codexTier?.preference;
  const next = state.on ? "default" : "priority";
  codexFastSaving.value = true;
  try {
    const current = await rawGet<SettingsSnapshot>("/api/settings/effective");
    if (!current.ok || !current.body?.sourceDigest) throw new Error(current.message || t("生效配置读不到"));
    if (preferenceOf(current.body) !== previous) {
      await refreshCatalog();
      throw new Error(t("Fast 设置已在别处更新，请重试"));
    }
    const saved = await rawPost<{ ok?: boolean; snapshot?: SettingsSnapshot }>("/api/config", {
      sourceDigest: current.body.sourceDigest,
      patches: [{ op: "set", path: TIER_FIELD, value: next }],
    });
    if (!saved.ok || saved.body?.ok === false) {
      if (saved.status === 409) await refreshCatalog();
      throw new Error(saved.message || t("保存失败"));
    }
    const snapshot = saved.body?.snapshot ?? (await rawGet<SettingsSnapshot>("/api/settings/effective")).body;
    if (!snapshot?.sourceDigest || preferenceOf(snapshot) !== next) {
      await refreshCatalog();
      throw new Error(t("无法确认 Fast 设置，请重试"));
    }
    // 只消费服务端确认的值，并废弃保存前发起的目录读取，防止旧回包把按钮变回去。
    updateCodexTier(next);
    toast(t(next === "priority" ? "默认 Fast 已开启 · 用于新会话和分叉" : "默认 Fast 已关闭 · 新会话和分叉使用标准档位"));
    // 设置草稿跨页面保留：沿用 digest 冲突保护，不把旧草稿移植到新快照。
    await Promise.all([
      refreshCatalog(),
      import("../settings/control-store.ts").then(({ loadControl }) => loadControl(true)),
    ]).catch(() => toast(t("Fast 已保存，但设置状态刷新失败，请刷新页面"), "bad"));
  } catch (e) {
    toast(t("保存 Fast 设置失败：{0}", String((e as Error)?.message || e)), "bad");
  } finally {
    codexFastSaving.value = false;
  }
}

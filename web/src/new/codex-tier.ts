import { t } from "../i18n.ts";
import type { Caps, CodexTier } from "./catalog.ts";

export const TIER_FIELD = "/providers/codex/serviceTier";
export const FORK_FIELD = "/providers/codex/fork";

export function tierLabel(tier?: CodexTier | null) {
  return tier === "priority" ? "Fast" : tier === "default" ? t("标准") : t("未知");
}

// 线程设置、模型能力、服务端实际调度是不同信息，旧线程不能用当前默认档补齐。
export function threadTierLabel(c: Caps, model?: string, tier?: CodexTier) {
  if (tier !== "priority") return tierLabel(tier);
  const supports = c.codexFast?.[model || ""];
  return supports === true ? "Fast" : supports === false ? t("已选 Fast，当前模型不支持") : t("已选 Fast，模型能力未知");
}

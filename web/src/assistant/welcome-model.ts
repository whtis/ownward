// 主助手开箱引导卡纯状态投影：
// - 根据服务端注册/启用配置与本机 CLI 探测结果动态生成引擎状态胶囊（不写死旧三引擎）；
// - 与后台 AI 熔断状态（paused / unavailable）及无可用引擎状态对齐，绝不在暂停或无可用引擎时误显「已就绪」。
import type { Caps } from "../new/catalog.ts";
import type { OnboardingCli, OnboardingPayload } from "../onboarding/OnboardingCard.tsx";
import type { BreakerIncident } from "../types.ts";

export type WelcomeReadiness = "loading" | "ready" | "paused" | "unavailable" | "no-engine";

export interface WelcomeEnginePill {
  id: string;
  label: string;
  installed: boolean;
  tone: "ok" | "paused" | "missing";
}

export interface WelcomeViewState {
  readiness: WelcomeReadiness;
  titleKey: string;
  descKey: string;
  pills: WelcomeEnginePill[];
  /** 已注册引擎全部处于关闭状态（而非仅 CLI 未安装） */
  allDisabled: boolean;
}

function isCliEnabled(cli: OnboardingCli, catalog: Caps): boolean {
  if (typeof cli.enabled === "boolean") return cli.enabled;
  if (catalog.source !== "builtin" && typeof catalog.enabled[cli.id] === "boolean") {
    return catalog.enabled[cli.id]!;
  }
  return true;
}

export function resolveWelcomeState(input: {
  payload: OnboardingPayload | null;
  catalog: Caps;
  breaker?: BreakerIncident | null;
}): WelcomeViewState {
  const { payload, catalog, breaker } = input;
  const clis = payload?.clis ?? [];
  const enabledClis = clis.filter((c) => isCliEnabled(c, catalog));
  const pausedOrDown = !!breaker;

  const pills: WelcomeEnginePill[] = enabledClis.map((c) => ({
    id: c.id,
    label: c.label || c.id,
    installed: !!c.installed,
    tone: c.installed ? (pausedOrDown ? "paused" : "ok") : "missing",
  }));

  const readyCount = pills.filter((p) => p.installed).length;
  const allDisabled = !!payload && clis.length > 0 && enabledClis.length === 0;

  if (breaker?.status === "paused") {
    return {
      readiness: "paused",
      titleKey: "主助手 · 后台 AI 已暂停",
      descKey: "后台 AI 恢复前暂无法派发新任务；可先在上方处理暂停原因，也可以先导入本机历史项目或管理定时任务。",
      pills,
      allDisabled,
    };
  }
  if (breaker) {
    return {
      readiness: "unavailable",
      titleKey: "主助手 · 后台 AI 暂时不可用",
      descKey: "后台 AI 暂时不可用，恢复后即可继续派发任务；现在仍可导入本机历史项目或管理定时任务。",
      pills,
      allDisabled,
    };
  }
  if (!payload) {
    return {
      readiness: "loading",
      titleKey: "主助手 · 快速开始",
      descKey: "无需预先配置复杂角色：直接告诉主助手你要做什么，或从本机历史对话一键导入常驻项目。",
      pills: [],
      allDisabled: false,
    };
  }
  if (readyCount === 0) {
    return {
      readiness: "no-engine",
      titleKey: "主助手 · 暂无可用引擎",
      descKey: allDisabled
        ? "当前尚未启用任何引擎：请先在设置中启用至少一个引擎，再直接告诉主助手要做什么，或先导入本机历史项目。"
        : "尚未检出已启用的可用引擎 CLI：先安装或启用至少一个引擎，再直接告诉主助手要做什么，或导入本机历史项目。",
      pills,
      allDisabled,
    };
  }
  return {
    readiness: "ready",
    titleKey: "主助手已就绪",
    descKey: "无需预先配置复杂角色：直接告诉主助手你要做什么，或从本机历史对话一键导入常驻项目。",
    pills,
    allDisabled: false,
  };
}

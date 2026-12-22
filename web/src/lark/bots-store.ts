// 飞书机器人绑定状态缓存（角色工作区 / 角色资料 / 主助手 / 设置页共用同一份真相）。
import { signal } from "@preact/signals";
import { getJSON } from "../api.ts";

export type LarkBotTarget = { kind: "assistant" } | { kind: "role"; roleId: string };

export interface LarkBotBinding {
  id: string;
  profile: string;
  appId?: string;
  label?: string;
  target: LarkBotTarget;
  ownerOpenId: string;
  enabled: boolean;
}

export interface LarkCliProfileInfo {
  name: string;
  appId: string;
  brand: "feishu" | "lark";
  active: boolean;
  user?: string;
  tokenStatus?: string;
  ownerOpenId?: string;
}

export interface LarkBotsSnapshot {
  ok: boolean;
  enabled: boolean;
  inboxSync: boolean;
  notifyLark: boolean;
  assistantLarkEnabled: boolean;
  staging: boolean;
  cliInstalled: boolean;
  cliError?: string;
  profiles: LarkCliProfileInfo[];
  bots: LarkBotBinding[];
  connector?: { state?: string; errorMessage?: string; health?: { ok?: boolean; active?: string[]; lastValidLineAt?: string } } | null;
}

export const larkBots = signal<LarkBotsSnapshot | null>(null);
export const larkBotsLoading = signal(false);

let inflight: Promise<LarkBotsSnapshot | null> | null = null;
let loadedOnce = false;

export async function refreshLarkBots(force = false): Promise<LarkBotsSnapshot | null> {
  if (!force && loadedOnce && larkBots.value) return larkBots.value;
  if (inflight) return inflight;
  larkBotsLoading.value = true;
  inflight = getJSON<LarkBotsSnapshot>("/api/lark/bots")
    .then((data) => {
      if (data && typeof data === "object" && Array.isArray(data.bots)) {
        larkBots.value = data;
        loadedOnce = true;
      }
      return data ?? null;
    })
    .catch(() => larkBots.value)
    .finally(() => {
      larkBotsLoading.value = false;
      inflight = null;
    });
  return inflight;
}

export function ensureLarkBotsLoaded(): void {
  if (!loadedOnce && !inflight) void refreshLarkBots(false);
}

export function botForAssistant(): LarkBotBinding | null {
  const list = larkBots.value?.bots;
  return Array.isArray(list) ? (list.find((b) => b.target?.kind === "assistant") ?? null) : null;
}

export function botForRole(roleId: string): LarkBotBinding | null {
  const list = larkBots.value?.bots;
  return Array.isArray(list) ? (list.find((b) => b.target?.kind === "role" && b.target.roleId === roleId) ?? null) : null;
}

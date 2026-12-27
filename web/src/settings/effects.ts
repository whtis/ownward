import { signal } from "@preact/signals";
import { t } from "../i18n.ts";
import { rawGet } from "./net.ts";
import type { SettingEffect } from "./types.ts";

export function effectLabel(effect?: SettingEffect) {
  switch (effect) {
    case "restart": return t("服务重载后生效");
    case "reconnect": return t("连接器重连后生效");
    case "next-session": return t("用于新会话");
    case "next-fork": return t("下次分叉生效");
    default: return t("实时生效");
  }
}

type LoadedSettings = {
  pendingSettings?: string[];
  runner: { ok: boolean; pendingSettings?: string[]; providers: { id: string; state: string; version: string }[] };
};
export const loadedSettings = signal<LoadedSettings | null>(null);
let seq = 0;
export async function refreshLoadedSettings() {
  const current = ++seq;
  const reply = await rawGet<LoadedSettings>("/api/system/session-runner-status");
  if (current === seq) loadedSettings.value = reply.ok && reply.body?.runner ? reply.body : null;
}
export function reloadStatus(pointer: string) {
  const live = loadedSettings.value;
  const paths = pointer.startsWith("/providers/") ? live?.runner.pendingSettings : live?.pendingSettings;
  return paths?.includes(pointer) ? t("已保存，待服务重载") : effectLabel("restart");
}

// 主助手的显示名：/api/state.assistantName（config assistant.name，缺省 Ownward）。
// 单独一个只有 signal 的小模块：list-model / all-model 这类纯函数文件也要读它，不能把 state.ts 的副作用带进去。
// 2026-11-05 用户点名：主助手叫 Ownward，和「ownward Owner」角色撞脸，改成可配的名字。
import { signal } from "@preact/signals";

export const DEFAULT_ASSISTANT_NAME = "Ownward";
export const assistantNameSig = signal(DEFAULT_ASSISTANT_NAME);
/** 现在的名字（读 signal：在组件里调用会跟着 /api/state 更新重画） */
export const assistantName = (): string => assistantNameSig.value;
/** 头像上的字：名字第一个字符（英文取大写） */
export const assistantInitial = (): string => (Array.from(assistantNameSig.value.trim())[0] || "O").toUpperCase();
export function setAssistantName(raw: unknown) {
  const n = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 40) : "";
  assistantNameSig.value = n || DEFAULT_ASSISTANT_NAME;
}

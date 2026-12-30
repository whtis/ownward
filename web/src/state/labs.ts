// 实验室开关供入口判断使用。展示文案随设置页按需加载，见 settings/LabsSection.tsx。
import { daemonState } from "../state.ts";

export type LabId = "rooms" | "draftModelPage" | "sharedInfoPages";

export function labsReady(): boolean {
  return daemonState.value !== null;
}

export function isLabEnabled(id: LabId): boolean {
  return daemonState.value?.labs?.[id] === true;
}

export function roomsLabEnabled(): boolean {
  return isLabEnabled("rooms");
}

export function visibleWorkItems<T extends { id?: string; room?: unknown }>(items: readonly T[] | null | undefined): T[] {
  const list = items ? [...items] : [];
  return roomsLabEnabled() ? list : list.filter((it) => !it.room && !it.id?.startsWith("room:"));
}

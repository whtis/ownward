// 前端实验室（Labs）统一注册表与读取助手。
// 新增实验性功能时，与后端 src/labs.ts 及 config.default.json 保持同 id，即可自动出现在「设置 → 实验室」并共用保存与实时同步机制。
import { daemonState } from "../state.ts";

export type LabId = "rooms";

export interface LabExperimentDef {
  id: LabId;
  pointer: `/labs/${LabId}`;
  title: string;
  desc: string;
  closedHint: string;
  openItem?: string;
  openLabel?: string;
}

export const LAB_EXPERIMENTS: readonly LabExperimentDef[] = [
  {
    id: "rooms",
    pointer: "/labs/rooms",
    title: "协作室",
    desc: "多角色协作室（需求 → 研发 → 独立 QA 验收 → 一键交付），在同一视图里完成跨角色接力与交付。",
    closedHint: "关闭后常规界面不展示协作室入口，主助手也不会自动新建或升级协作室；已有协作室记录会保留，重新开启后可继续。",
    openItem: "new:room",
    openLabel: "打开协作室",
  },
] as const;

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

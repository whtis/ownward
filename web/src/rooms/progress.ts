// 协作室（Room）阶段、状态与自动接力进度的纯展示格式化逻辑（供 RoomPane、AssistantView、SidebarMatters 共用，便于单测）。
import type { RoomStage, RoomStatus } from "./api.ts";

export type RoomTranslator = (key: string, ...args: Array<string | number>) => string;
const identityTr: RoomTranslator = (key, ...args) =>
  key.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));

export function roomStageLabel(stage: RoomStage | string | undefined, t: RoomTranslator = identityTr): string {
  if (stage === "spec") return t("需求");
  if (stage === "dev") return t("研发");
  if (stage === "verify") return t("验收");
  if (stage === "deliver") return t("交付");
  if (stage === "done") return t("已完成");
  return stage ? String(stage) : "";
}

export function roomRunningLabel(stage: RoomStage | string | undefined, t: RoomTranslator = identityTr): string {
  if (stage === "spec") return t("需求中");
  if (stage === "dev") return t("研发中");
  if (stage === "verify") return t("验收中");
  if (stage === "deliver") return t("交付中");
  return t("进行中");
}

export function roomStatusLabel(status: RoomStatus | string | undefined, t: RoomTranslator = identityTr): string {
  if (status === "running") return t("进行中");
  if (status === "ready_to_deliver") return t("待交付放行");
  if (status === "waiting_human") return t("等你指示");
  if (status === "halted") return t("已熔断");
  if (status === "done") return t("已完成");
  if (status === "paused") return t("已暂停");
  return t("就绪");
}

export interface RoomProgressMeta {
  /** 席位数量文本（如「1 席位」/「2 席位」） */
  seatsText: string;
  /** 主进度文本（如「已完成 · 1 席位」或「待交付放行 · 2 席位」） */
  summaryText: string;
  /** 仅当实际触发过 Agent 自动接力或发生熔断时展示，避免单席位/人工驱动始终裸露「0/6」 */
  autoHopBadge: { text: string; title: string; warn: boolean } | null;
}

export function formatRoomProgress(
  input: {
    status: RoomStatus | string | undefined;
    participantCount: number;
    autoHops: number;
    maxAutoHops: number;
  },
  t: RoomTranslator = identityTr,
): RoomProgressMeta {
  const seats = Math.max(1, Number.isFinite(input.participantCount) ? Math.floor(input.participantCount) : 1);
  const autoHops = Math.max(0, Number.isFinite(input.autoHops) ? Math.floor(input.autoHops) : 0);
  const maxAutoHops = Math.max(1, Number.isFinite(input.maxAutoHops) ? Math.floor(input.maxAutoHops) : 6);
  const statusText = roomStatusLabel(input.status, t);
  const seatsText = seats === 1 ? t("1 席位") : t("{0} 席位", seats);
  const summaryText = `${statusText} · ${seatsText}`;
  const showAutoHops = autoHops > 0 || input.status === "halted";
  return {
    seatsText,
    summaryText,
    autoHopBadge: showAutoHops
      ? {
          text: t("自动接力 {0}/{1}", autoHops, maxAutoHops),
          title: t("Agent 自动跨席位交棒次数（上限 {0} 次防死循环，人工驱动不计入）", maxAutoHops),
          warn: input.status === "halted" || (input.status !== "done" && autoHops >= maxAutoHops),
        }
      : null,
  };
}

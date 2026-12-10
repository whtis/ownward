import { describe, expect, test } from "bun:test";
import { formatRoomProgress, roomRunningLabel, roomStageLabel, roomStatusLabel } from "./progress.ts";

describe("协作室进度与自动接力展示格式化", () => {
  test("单席位或人工驱动（autoHops = 0 且未熔断）不显示令人误解的 0/6", () => {
    const doneSingle = formatRoomProgress({
      status: "done",
      participantCount: 1,
      autoHops: 0,
      maxAutoHops: 6,
    });
    expect(doneSingle.summaryText).toBe("已完成 · 1 席位");
    expect(doneSingle.autoHopBadge).toBeNull();

    const waitTwo = formatRoomProgress({
      status: "waiting_human",
      participantCount: 2,
      autoHops: 0,
      maxAutoHops: 6,
    });
    expect(waitTwo.summaryText).toBe("等你指示 · 2 席位");
    expect(waitTwo.autoHopBadge).toBeNull();
  });

  test("发生 Agent 自动接力（autoHops > 0）或熔断时带明确语义与说明展示配额", () => {
    const handed = formatRoomProgress({
      status: "ready_to_deliver",
      participantCount: 2,
      autoHops: 2,
      maxAutoHops: 6,
    });
    expect(handed.summaryText).toBe("待交付放行 · 2 席位");
    expect(handed.autoHopBadge).toEqual({
      text: "自动接力 2/6",
      title: "Agent 自动跨席位交棒次数（上限 6 次防死循环，人工驱动不计入）",
      warn: false,
    });

    const halted = formatRoomProgress({
      status: "halted",
      participantCount: 2,
      autoHops: 6,
      maxAutoHops: 6,
    });
    expect(halted.summaryText).toBe("已熔断 · 2 席位");
    expect(halted.autoHopBadge?.text).toBe("自动接力 6/6");
    expect(halted.autoHopBadge?.warn).toBe(true);

    // 已完成状态即使曾用满 6 次自动接力，也不应再亮暖色 warn
    const doneMaxHops = formatRoomProgress({
      status: "done",
      participantCount: 2,
      autoHops: 6,
      maxAutoHops: 6,
    });
    expect(doneMaxHops.autoHopBadge?.text).toBe("自动接力 6/6");
    expect(doneMaxHops.autoHopBadge?.warn).toBe(false);
  });

  test("阶段与状态中文标签覆盖完整枚举", () => {
    expect(roomStageLabel("spec")).toBe("需求");
    expect(roomStageLabel("dev")).toBe("研发");
    expect(roomStageLabel("verify")).toBe("验收");
    expect(roomStageLabel("deliver")).toBe("交付");
    expect(roomStageLabel("done")).toBe("已完成");
    expect(roomRunningLabel("dev")).toBe("研发中");
    expect(roomRunningLabel("verify")).toBe("验收中");
    expect(roomRunningLabel(undefined)).toBe("进行中");
    expect(roomStatusLabel("ready_to_deliver")).toBe("待交付放行");
  });
});

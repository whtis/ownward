import { expect, test } from "bun:test";
import { pickTab, visibleTabs } from "./tabs-model.ts";

test("来源页包含飞书、外部会话与通知流；上次看的不在了就回默认项", () => {
  expect(visibleTabs({ lark: false })).toEqual(["lark", "observe", "feed"]);
  expect(visibleTabs({ lark: true })).toEqual(["lark", "observe", "feed"]);
  expect(visibleTabs(null)).toEqual(["lark", "observe", "feed"]);
  expect(pickTab("mail", { lark: true })).toBe("lark");
  expect(pickTab(null, { lark: false })).toBe("observe");
  expect(pickTab("observe", {})).toBe("observe");
  expect(pickTab("feed", {})).toBe("feed");
  expect(pickTab("nope", null)).toBe("lark");
});

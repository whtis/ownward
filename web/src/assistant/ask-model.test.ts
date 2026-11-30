// ask_user 卡的纯逻辑（AskUserCard.tsx 用）：推荐项预选、单选换 / 多选开关、能不能提交、发给主助手的「问题 → 选择」
import { expect, test } from "bun:test";
import type { AssistantAskUser } from "../types.ts";
import { askAnswerText, askComplete, askInitialPicks, askPickList, askToggle, parseAskPicksFromText, resolveSessionAskAnswer } from "./ask-model.ts";

const o = (label: string, recommended = false) => ({ label, description: `${label} 的说明`, ...(recommended ? { recommended: true as const } : {}) });
const CARD: AssistantAskUser = { id: "ask-1", modelInput: true, questions: [
  { id: "q1", question: "改动范围多大？", options: [o("只改网页", true), o("三端一起")] },
  { id: "q2", question: "怎么上线？", multiSelect: true, options: [o("预发布", true), o("直接上生产"), o("先不上", true)] },
  { id: "q3", question: "要不要补测试？", options: [o("要"), o("不要")] },
] };

test("一开始选上推荐项；没推荐的题空着", () => {
  expect(askInitialPicks(CARD)).toEqual({ q1: ["只改网页"], q2: ["预发布", "先不上"], q3: [] });
});
test("单选点谁换成谁；多选开关、按卡上的顺序排", () => {
  const [q1, q2] = CARD.questions;
  expect(askToggle(q1, ["只改网页"], "三端一起")).toEqual(["三端一起"]);
  expect(askToggle(q2, ["先不上"], "预发布")).toEqual(["预发布", "先不上"]);
  expect(askToggle(q2, ["预发布", "先不上"], "预发布")).toEqual(["先不上"]);
});
test("每题都选了才能提交；提交只带选了的题", () => {
  const picks = askInitialPicks(CARD);
  expect(askComplete(CARD, picks)).toBe(false);
  expect(askComplete(CARD, { ...picks, q3: ["要"] })).toBe(true);
  expect(askPickList(CARD, picks)).toEqual([{ id: "q1", labels: ["只改网页"] }, { id: "q2", labels: ["预发布", "先不上"] }]);
});
test("发给主助手的那句：编号「问题 → 选择」，没选的写按默认", () => {
  expect(askAnswerText(CARD, [{ id: "q1", labels: ["三端一起"] }, { id: "q2", labels: ["预发布", "先不上"] }])).toBe(
    "我的选择：\n1. 改动范围多大？ → 三端一起\n2. 怎么上线？ → 预发布、先不上\n3. 要不要补测试？ → 没选，按默认");
  expect(askAnswerText(CARD, [{ id: "q2", labels: ["预发布", "先不上"] }], (k) => k, ", ")).toContain("预发布, 先不上");
});

test("会话问题卡作答还原：精确解析点选（含带顿号的选项文案），自由打字回复标记 freeform 只读", () => {
  const tricky: AssistantAskUser = {
    id: "ask-tricky",
    questions: [
      { id: "q1", question: "沉淀深度怎么定？", multiSelect: true, options: [
        { label: "自动发现项目、秒建角色", description: "", recommended: true },
        { label: "后台提炼画像", description: "" },
      ] },
      { id: "q2", question: "形态？", options: [{ label: "内嵌卡", description: "", recommended: true }, { label: "弹窗", description: "" }] },
    ],
  };
  const formatted = askAnswerText(tricky, [{ id: "q1", labels: ["自动发现项目、秒建角色", "后台提炼画像"] }]);
  expect(parseAskPicksFromText(tricky, formatted)).toEqual([{ id: "q1", labels: ["自动发现项目、秒建角色", "后台提炼画像"] }]);
  expect(parseAskPicksFromText(tricky, "cli 1\n形态 2")).toBeNull();

  const baseMsgs = [
    { role: "user", text: "给个方案", ts: "2026-11-30T02:00:00Z" },
    { role: "assistant", text: "方案正文", ts: "2026-11-30T02:01:00Z" },
    { role: "tool", name: "AskUserQuestion", text: "1. 沉淀深度怎么定？", ts: "2026-11-30T02:01:00Z" },
  ];
  expect(resolveSessionAskAnswer(tricky, baseMsgs, 2)).toBeUndefined();
  expect(resolveSessionAskAnswer(tricky, [...baseMsgs, { role: "user", text: formatted, ts: "2026-11-30T02:02:00Z" }], 2)).toEqual({
    ts: "2026-11-30T02:02:00Z",
    picks: [{ id: "q1", labels: ["自动发现项目、秒建角色", "后台提炼画像"] }],
  });
  expect(resolveSessionAskAnswer(tricky, [...baseMsgs, { role: "user", text: "选第一个就行", ts: "2026-11-30T02:03:00Z" }], 2)).toEqual({
    ts: "2026-11-30T02:03:00Z",
    picks: [],
    freeform: true,
  });
});

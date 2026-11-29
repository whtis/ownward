// ask_user 卡的纯逻辑（AskUserCard.tsx 用）：推荐项预选、单选换 / 多选开关、能不能提交、发给主助手的「问题 → 选择」
import { expect, test } from "bun:test";
import type { AssistantAskUser } from "../types.ts";
import { askAnswerText, askComplete, askInitialPicks, askPickList, askToggle } from "./ask-model.ts";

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

// 输入框的纯逻辑：图片收不收、斜杠补全、草稿只清发送时那一份。
import { expect, test } from "bun:test";
import { imageFits, IMG_MAX, IMG_SOURCE_BYTES, precheckImage } from "./images.ts";
import { clearDraft, getDraft, historyList, historyPush, setDraft, slashMatches } from "./drafts.ts";

test("图片：类型白名单（HEIC 按扩展名也认）、原图上限、张数与合计上限——不收的给出原因，不静默丢", () => {
  expect(precheckImage({ type: "image/png", size: 10 })).toEqual([]);
  expect(precheckImage({ type: "", name: "a.HEIC", size: 10 })).toEqual([]);
  expect(precheckImage({ type: "image/bmp", size: 10 })[0]).toBe("只支持 PNG / JPEG / WebP / GIF / HEIC");
  expect(precheckImage({ type: "image/png", size: IMG_SOURCE_BYTES + 1 })[0]).toBe("图片太大（{0}），先压缩一下");
  const six = Array.from({ length: IMG_MAX }, () => ({ media_type: "image/png", data: "", size: 1 }));
  expect(imageFits(six, 1)).toEqual(["一条消息最多 {0} 张图", IMG_MAX]);
  expect(imageFits([{ media_type: "image/png", data: "", size: 11 * 1048576 }], 2 * 1048576)[0]).toBe("图片合计不能超过 {0}，少发几张");
  expect(imageFits([], 1)).toEqual([]);
});

test("斜杠补全：只在整条输入是一个 / 词时出；前缀命中排前；没有命令表（codex / 主助手）不开", () => {
  expect(slashMatches("/co", ["compact", "cost", "context", "review"]).map((c) => c.name)).toEqual(["compact", "context", "cost"]);
  expect(slashMatches("/new x", ["compact"])).toEqual([]);
  expect(slashMatches("hi", ["compact"])).toEqual([]);
  expect(slashMatches("/", null)).toEqual([]);
  expect(slashMatches("/mo", []).map((c) => c.name)).toEqual(["model"]);
});

test("草稿按一件事存；发送途中又写了新字，清的时候不能把新字清掉；历史去重、新的在前", () => {
  setDraft("t1", "第一句");
  clearDraft("t1", "别的");
  expect(getDraft("t1")).toBe("第一句");
  clearDraft("t1", "第一句");
  expect(getDraft("t1")).toBe("");
  historyPush("task:x", "a"); historyPush("task:x", "b"); historyPush("task:x", "a");
  expect(historyList("task:x")).toEqual(["a", "b"]);
});

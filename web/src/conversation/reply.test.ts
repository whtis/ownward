import { expect, test } from "bun:test";
import { replyDraft } from "./reply.ts";

test("引用原文不解释旧命令，截断时不拆开 UTF-16 代理对", () => {
  const source = { messageId: "old", role: "user" as const, text: "/new" };
  expect(replyDraft(source)).toEqual({ quote: source, clipped: false });
  const prefix = "x".repeat(3999);
  expect(replyDraft({ ...source, text: prefix + "😀后文" })).toEqual({ quote: { ...source, text: prefix }, clipped: true });
  expect(replyDraft({ ...source, text: prefix + "尾" }).clipped).toBe(false);
});

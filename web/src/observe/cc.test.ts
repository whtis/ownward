import { expect, test } from "bun:test";
import { CC_EMPTY, mergeCc } from "./cc.ts";

const m = (text: string) => ({ role: "assistant", text });
test("旁观增量：首帧铺满、之后追加、文件变小（截断重建）清空重来、空帧不算长", () => {
  let r = mergeCc(CC_EMPTY, 0, { messages: [m("a"), m("b")], offset: 100, truncated: true });
  expect(r).toEqual({ acc: { msgs: [m("a"), m("b")], offset: 100, truncated: true }, grew: true });
  r = mergeCc(r.acc, 100, { messages: [m("c")], offset: 140, truncated: false });
  expect(r.acc.msgs.map((x) => x.text)).toEqual(["a", "b", "c"]);
  expect(r.acc.truncated).toBe(true);
  const idle = mergeCc(r.acc, 140, { messages: [], offset: 140, truncated: false });
  expect(idle.grew).toBe(false);
  expect(idle.acc.msgs).toHaveLength(3);
  const rebuilt = mergeCc(r.acc, 140, { messages: [m("z")], offset: 20, truncated: false });
  expect(rebuilt.acc).toEqual({ msgs: [m("z")], offset: 20, truncated: false });
});

test("switching to a larger transcript file replaces the accumulated messages", () => {
  const old = mergeCc(CC_EMPTY, 0, { messages: [m("old")], offset: 100, truncated: true, revision: "old-file" }).acc;
  const next = mergeCc(old, 100, { messages: [m("new first"), m("new second")], offset: 200, truncated: false, revision: "new-file" });
  expect(next.acc).toEqual({ msgs: [m("new first"), m("new second")], offset: 200, truncated: false, revision: "new-file" });
  expect(next.grew).toBe(true);
});

// 一件事的对话切片：线程只看自己那一问；更早的线程不跟会话此刻的状态走；过程选哪一轮。
import { describe, expect, test } from "bun:test";
import { conversationModel, latestErrors, pickSegment } from "./view-model.ts";
import { segmentSummary } from "./split.ts";

const u = (text: string, ts = "") => ({ role: "user", text, ts });
const a = (text: string, ts = "") => ({ role: "assistant", text, ts });
const tool = (name: string, text = "") => ({ role: "tool", name, text });
const msgs = [u("第一问"), tool("Read"), a("第一答"), u("第二问"), tool("⚠️ 出错", "boom"), a("第二答")];

describe("conversationModel", () => {
  test("没有线程：整个会话，段的绝对下标 = omitted + start", () => {
    const m = conversationModel({ messages: msgs.slice(3), omitted: 3, turn: "idle" });
    expect(m.base).toBe(3);
    expect(m.segs.map((s) => s.start + m.base)).toEqual([3]);
    const all = conversationModel({ messages: msgs, turn: "idle" });
    expect(all.segs.map((s) => s.start + all.base)).toEqual([0, 3]);
  });
  test("线程只切 [fromOrd, toOrd)：第一问的卡看不到第二问", () => {
    const m = conversationModel({ messages: msgs, turn: "running", pendingCount: 1, thread: { fromOrd: 0, toOrd: 3 } });
    expect(m.msgs.map((x) => x.text)).toEqual(["第一问", "", "第一答"]);
    expect(m.live).toBe(false);
    expect(m.running).toBe(false);   // 会话此刻在跑，但这一问早就有结论了
    expect(m.paused).toBe(false);
  });
  test("最后一条线程（没有 toOrd）跟着会话状态走", () => {
    const m = conversationModel({ messages: msgs, turn: "running", thread: { fromOrd: 3 } });
    expect(m.base).toBe(3);
    expect(m.msgs[0].text).toBe("第二问");
    expect(m.live && m.running).toBe(true);
  });
  test("线程开头被 tail 切掉：标 truncated，从窗口起点开始", () => {
    const m = conversationModel({ messages: msgs.slice(4), omitted: 4, turn: "idle", thread: { fromOrd: 3 } });
    expect(m.truncated).toBe(true);
    expect(m.base).toBe(4);
  });
  test("等人 / 等后台汇报 = paused：agent 刚说的那句留在主对话", () => {
    const m = conversationModel({ messages: [u("跑"), tool("Bash"), a("先确认一下")], turn: "running", pendingCount: 1 });
    expect(m.paused).toBe(true);
    expect(m.segs[0].main).toEqual([0, 2]);
    const bg = conversationModel({ messages: [u("跑"), tool("Bash"), a("后台跑着"), { role: "system", text: "⏳ 还有 1 个后台任务在跑" }], turn: "running" });
    expect(bg.bgWaiting).toBe(true);
  });
});

test("pickSegment：地址里的轮次对得上就用，对不上 / 没给就看最新一轮", () => {
  const m = conversationModel({ messages: msgs, turn: "idle" });
  expect(pickSegment(m, 0)).toBe(0);
  expect(pickSegment(m, 3)).toBe(1);
  expect(pickSegment(m, 99)).toBe(1);
  expect(pickSegment(m, null)).toBe(1);
  expect(latestErrors(m)).toBe(1);
});

test("过程入口的计数：思考 / 步数 / 改文件 / 用时 / 出错", () => {
  const list = [u("改", "2026-11-04T10:00:00Z"), { role: "thinking", text: "想" }, tool("Edit", "a.ts"), tool("Edit", "a.ts"), tool("⚠️ 出错", "x"), a("好了", "2026-11-04T10:02:05Z")];
  const m = conversationModel({ messages: list, turn: "idle" });
  expect(segmentSummary(m.segs[0], m.msgs)).toEqual({
    thinking: 1, tools: 3, toolCalls: 3, hasCallIds: false, edits: 1, editsProven: false,
    durationMs: 125_000, errors: 1, systemErrors: 0, toolErrors: 1, processCount: 4, verifications: [],
  });
});

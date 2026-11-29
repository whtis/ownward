// 飞书 tab 纯逻辑：时间戳归一、消息增量合并（去重 / 时间序 / 乐观气泡认领 / 新增计数）、会话筛选分组、会前提醒、文档链接、日报按会话聚合。
import { describe, expect, test } from "bun:test";
import { digestByChat, feishuDocs, filterChats, larkTsMs, mergeLarkMsgs, optimisticMsg, splitChats, unreadTotal, upcomingMeetings } from "./lark-model.ts";
import type { LarkChat, LarkMsg } from "./types.ts";

const m = (id: string, ts: number, text = id, mine = false): LarkMsg => ({ id, sender: mine ? "我" : "张三", ts: String(ts), text, mine });

describe("larkTsMs", () => {
  test("13 位 ms / 10 位秒 / 东八区文本 / 空", () => {
    expect(larkTsMs("1784188263201")).toBe(1784188263201);
    expect(larkTsMs("1784188263")).toBe(1784188263000);
    expect(larkTsMs("2026-07-16 18:19:31")).toBe(Date.parse("2026-07-16T18:19:31+08:00"));
    expect(larkTsMs("")).toBe(0);
    expect(larkTsMs("garbage")).toBe(0);
  });
});

describe("mergeLarkMsgs", () => {
  test("首屏：全是新的，按时间正序", () => {
    const r = mergeLarkMsgs([], [m("b", 2000), m("a", 1000)]);
    expect(r.list.map((x) => x.id)).toEqual(["a", "b"]);
    expect(r.added).toBe(2);
  });
  test("轮询：同 id 去重、服务端那份覆盖本地，只数新来的", () => {
    const cur = [m("a", 1000), { ...m("b", 2000), sender: "ou_x" }];
    const r = mergeLarkMsgs(cur, [m("b", 2000), m("c", 3000)]);
    expect(r.list.map((x) => x.id)).toEqual(["a", "b", "c"]);
    expect(r.list[1].sender).toBe("张三");
    expect(r.added).toBe(1);
  });
  test("翻出服务端窗口的旧消息留着，不消失", () => {
    const r = mergeLarkMsgs([m("a", 1000), m("b", 2000)], [m("b", 2000), m("c", 3000)]);
    expect(r.list.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });
  test("乐观气泡：服务端出现「我发的同文本」就被认领；没出现前留在末尾", () => {
    const opt = optimisticMsg("好的", 5000);
    const r1 = mergeLarkMsgs([m("a", 1000), opt], [m("a", 1000)]);
    expect(r1.list.map((x) => x.id)).toEqual(["a", opt.id]);
    const r2 = mergeLarkMsgs(r1.list, [m("a", 1000), m("s1", 5200, "好的", true)]);
    expect(r2.list.map((x) => x.id)).toEqual(["a", "s1"]);
    expect(r2.added).toBe(1);
  });
  test("乐观气泡不认领别人发的、也不认领早于它 60s 以上的同文本", () => {
    const opt = optimisticMsg("收到", 100_000);
    const r = mergeLarkMsgs([opt], [m("x", 100_500, "收到", false), m("y", 10_000, "收到", true)]);
    expect(r.list.some((x) => x.id === opt.id)).toBe(true);
  });
  test("同一条服务端消息只认领一个乐观气泡", () => {
    const o1 = optimisticMsg("嗯", 1000), o2 = optimisticMsg("嗯", 1001);
    const r = mergeLarkMsgs([o1, o2], [m("s", 1100, "嗯", true)]);
    expect(r.list.filter((x) => x.id.startsWith("opt-")).length).toBe(1);
  });
  test("坏条目（没 id）丢掉；同时间按到达顺序", () => {
    const r = mergeLarkMsgs([], [m("p", 1000), { ...m("", 1000) }, m("q", 1000)]);
    expect(r.list.map((x) => x.id)).toEqual(["p", "q"]);
  });
});

describe("会话列表", () => {
  const chats: LarkChat[] = [
    { chat_id: "1", name: "张三", mode: "p2p", last_text: "周报呢", last_ts: 3, last_sender: "张三", unread: 2 },
    { chat_id: "2", name: "产品群", mode: "group", last_text: "上线了", last_ts: 2, last_sender: "李四", unread: 0 },
    { chat_id: "3", name: "李四", mode: "p2p", last_text: "", last_ts: 1, last_sender: "", unread: 120 },
  ];
  test("筛选 + 搜索（名字或最近一句）", () => {
    expect(filterChats(chats, "p2p").map((c) => c.chat_id)).toEqual(["1", "3"]);
    expect(filterChats(chats, "group").map((c) => c.chat_id)).toEqual(["2"]);
    expect(filterChats(chats, "all", "上线").map((c) => c.chat_id)).toEqual(["2"]);
  });
  test("有未读的在待处理，组内保持服务端顺序；未读合计", () => {
    const s = splitChats(chats);
    expect(s.pending.map((c) => c.chat_id)).toEqual(["1", "3"]);
    expect(s.done.map((c) => c.chat_id)).toEqual(["2"]);
    expect(unreadTotal(chats)).toBe(122);
  });
});

test("会前提醒：进行中 + 30 分钟内要开的，按开始时间排", () => {
  const now = Date.parse("2026-11-04T10:00:00+08:00"), at = (h: string) => `2026-11-04T${h}:00+08:00`;
  const list = [
    { id: "far", title: "下午会", start: at("15:00"), end: at("16:00"), organizer: "", meetingUrl: "", appLink: "" },
    { id: "soon", title: "站会", start: at("10:20"), end: at("10:40"), organizer: "", meetingUrl: "", appLink: "" },
    { id: "live", title: "评审", start: at("09:30"), end: at("10:30"), organizer: "", meetingUrl: "", appLink: "" },
    { id: "over", title: "早会", start: at("09:00"), end: at("09:30"), organizer: "", meetingUrl: "", appLink: "" },
    { id: "bad", title: "坏", start: "", end: "", organizer: "", meetingUrl: "", appLink: "" },
  ];
  const r = upcomingMeetings(list, now);
  expect(r.map((x) => x.id)).toEqual(["live", "soon"]);
  expect(r[0].live).toBe(true);
  expect(r[1].inMin).toBe(20);
});

test("飞书文档链接：docx / wiki / docs，去重；别的链接不算", () => {
  const txt = "看下 https://x.feishu.cn/docx/AbC123 还有 https://x.feishu.cn/wiki/W9) 和 https://x.feishu.cn/docx/AbC123 以及 https://example.com/docx/1";
  expect(feishuDocs(txt)).toEqual(["https://x.feishu.cn/docx/AbC123", "https://x.feishu.cn/wiki/W9"]);
});

test("日报勾选按会话聚合：全选 / 部分 / 没选", () => {
  const g = digestByChat([
    { id: "1", chat_id: "a", chat_name: "张三", selected: true }, { id: "2", chat_id: "a", selected: false },
    { id: "3", chat_id: "b", chat_name: "李四", selected: true }, { id: "4", chat_id: "c", selected: false },
  ]);
  expect(g.map((x) => [x.chatId, x.name, x.state])).toEqual([["a", "张三", "some"], ["b", "李四", "all"], ["c", "c", "none"]]);
});

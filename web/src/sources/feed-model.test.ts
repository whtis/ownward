// 通知流纯逻辑：筛选（种类 × 来源）、来源 chip、已通知文案、新事件缓冲与并入。
import { describe, expect, test } from "bun:test";
import { FEED_GLYPH, feedAge, feedFlag, feedLine, filterFeed, groupFeed, mergeFeed, newSince, sourceChips, srcLabel, srcMeta } from "./feed-model.ts";
import type { FeedEntry } from "./types.ts";

const e = (ts: string, source: string, kind: "notify" | "log", text = `${source}-${ts}`, channels?: string[]): FeedEntry => ({ ts, source, kind, text, channels });
const list = [e("3", "lark", "notify"), e("2", "github", "log"), e("1", "gmail", "notify"), e("0", "system", "log")];

describe("filterFeed", () => {
  test("全部 / 已通知 / 仅记录", () => {
    expect(filterFeed(list, { kind: "all", sources: [] }).length).toBe(4);
    expect(filterFeed(list, { kind: "notify", sources: [] }).map((x) => x.source)).toEqual(["lark", "gmail"]);
    expect(filterFeed(list, { kind: "log", sources: [] }).map((x) => x.source)).toEqual(["github", "system"]);
  });
  test("来源多选是并集，和种类取交集", () => {
    expect(filterFeed(list, { kind: "all", sources: ["lark", "github"] }).map((x) => x.source)).toEqual(["lark", "github"]);
    expect(filterFeed(list, { kind: "log", sources: ["lark", "github"] }).map((x) => x.source)).toEqual(["github"]);
    expect(filterFeed(list, { kind: "notify", sources: ["github"] })).toEqual([]);
  });
});

test("来源 chip：固定几家（不含 system）+ 流里出现过的新来源；未知来源按 system 着色", () => {
  expect(sourceChips([...list, e("9", "desk", "log")])).toEqual(["lark", "github", "gmail", "stock", "dispatch", "heartbeat", "desk"]);
  expect(srcMeta("desk")).toEqual(srcMeta("system"));
});

test("已通知 · 飞书 / 已通知 / 记录", () => {
  expect(feedFlag(e("1", "lark", "notify", "x", ["macos", "lark"])).text).toBe("已通知 · 飞书");
  expect(feedFlag(e("1", "lark", "notify", "x", ["macos"]))).toEqual({ notified: true, text: "已通知" });
  expect(feedFlag(e("1", "lark", "log"))).toEqual({ notified: false, text: "记录" });
});

describe("新事件缓冲", () => {
  test("newSince：只要界面上还没有的，保持新在前", () => {
    const shown = list.slice(1);
    expect(newSince(shown, [e("4", "stock", "log"), ...list])).toEqual([e("4", "stock", "log"), list[0]]);
    expect(newSince(list, list)).toEqual([]);
  });
  test("mergeFeed：新的放最前、去重、封顶", () => {
    const merged = mergeFeed(list, [e("5", "lark", "log"), list[0]], 3);
    expect(merged.map((x) => x.ts)).toEqual(["5", "3", "2"]);
  });
  test("同毫秒同文案的不同通知以 id 区分；补拉重复推送不重复展示", () => {
    const a = { ...list[0]!, id: "a" }, b = { ...a, id: "b" };
    expect(mergeFeed([a], [b, a]).map((x) => x.id)).toEqual(["b", "a"]);
    expect(mergeFeed([a], [b], 0)).toEqual([]);
  });
});

describe("一行怎么读（W8-B1）", () => {
  test("开头 emoji → 字形，剥掉；[项目] 拆成标签段；其余行是次级说明", () => {
    const l = feedLine({ text: "✅ 编码任务结束 [voice-bot] 改巡检口径\n退出码 0，分支 ownward/x" });
    expect(l.tone).toBe("ok");
    expect(l.head).toBe("编码任务结束 [voice-bot] 改巡检口径");
    expect(l.parts).toEqual([{ text: "编码任务结束 " }, { text: "voice-bot", tag: true }, { text: " 改巡检口径" }]);
    expect(l.sub).toBe("退出码 0，分支 ownward/x");
  });
  test("成功 / 失败 / 上线 / 提醒 四类；变体选择符（⚠️）一并剥掉；没有 emoji 不画字形", () => {
    expect(feedLine({ text: "❌ 失败了" }).tone).toBe("fail");
    expect(feedLine({ text: "🚨 后台 AI 摘要不可用" }).tone).toBe("fail");
    expect(feedLine({ text: "🚀 已上线：X" }).tone).toBe("ship");
    expect(feedLine({ text: "🔐 任务 [20261017-m3dy] 等待审批" }).tone).toBe("remind");
    const w = feedLine({ text: "⚠️ 任务 [p] 的代码可能不是最新" });
    expect(w.tone).toBe("remind");
    expect(w.head).toBe("任务 [p] 的代码可能不是最新");
    expect(feedLine({ text: "张三：周报呢" })).toEqual({ tone: null, parts: [{ text: "张三：周报呢" }], head: "张三：周报呢", sub: "" });
  });
  test("连续同一句（kind + 来源 + 状态 + 第一行）折成一组，第二行不同也折；隔了别的事不折", () => {
    const ts = (m: number) => new Date(Date.UTC(2026, 10, 4, 10, m)).toISOString();
    const a = (m: number, sub: string) => e(ts(m), "dispatch", "notify", `✅ 编码任务结束 [p] 同一句\n分支 ${sub}`);
    const groups = groupFeed([a(5, "x"), a(4, "y"), e(ts(3), "lark", "notify", "插一条"), a(2, "z"), e(ts(1), "dispatch", "log", "✅ 编码任务结束 [p] 同一句")]);
    expect(groups.map((g) => g.all.length)).toEqual([2, 1, 1, 1]);
    expect(groups[0].first.ts).toBe(ts(5));
  });
  test("同一句的成功和失败不折在一起（多轮接力「先 ❌ 后 ✅」相邻，失败不许折没 §1.10）", () => {
    const ts = (m: number) => new Date(Date.UTC(2026, 10, 4, 10, m)).toISOString();
    const groups = groupFeed([
      e(ts(3), "dispatch", "notify", "✅ 编码任务结束 [p] 同一句\n退出码 0"),
      e(ts(2), "dispatch", "notify", "❌ 编码任务结束 [p] 同一句\n退出码 1"),
      e(ts(1), "dispatch", "notify", "❌ 编码任务结束 [p] 同一句\n退出码 1"),
    ]);
    expect(groups.map((g) => [feedLine(g.first).tone, g.all.length])).toEqual([["ok", 1], ["fail", 2]]);
  });
  test("相邻但相隔超过 24 小时不折（§10 归并窗口）", () => {
    const groups = groupFeed([e("2026-11-04T10:00:00Z", "dispatch", "notify", "✅ 同一句"), e("2026-11-03T09:00:00Z", "dispatch", "notify", "✅ 同一句")]);
    expect(groups.map((g) => g.all.length)).toEqual([1, 1]);
  });
  test("字形不借 §5 的 ◐ / ◆（那两个是「等你」）：上线 ✓、提醒不画", () => {
    expect(FEED_GLYPH).toEqual({ ok: "check", fail: "cross", ship: "check", remind: null });
  });
  test("列表时间：< 1 分钟「刚刚」、< 24 小时相对，再往后交给 MM-DD HH:mm", () => {
    const now = Date.parse("2026-11-04T10:00:00Z"), tr = (k: string, ...a: Array<string | number>) => k.replace("{0}", String(a[0]));
    expect(feedAge("2026-11-04T09:59:30Z", now, tr)).toBe("刚刚");
    expect(feedAge("2026-11-04T09:34:00Z", now, tr)).toBe("26 分钟");
    expect(feedAge("2026-11-04T07:00:00Z", now, tr)).toBe("3 小时");
    expect(feedAge("2026-11-02T07:00:00Z", now, tr)).toBe("");
  });
  test("来源名：已知的给人话名，未知的原样", () => {
    expect(srcLabel("dispatch")).toBe("派发");
    expect(srcLabel("desk")).toBe("desk");
  });
});

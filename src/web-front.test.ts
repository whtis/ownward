// 前端（web/）的纯逻辑单测。DOM 行为由 verify.sh 第 6 步探活和 stage-smoke 的无头 Chrome 兜。
import { describe, expect, test } from "bun:test";
import { parseRoute, routeToSearch } from "../web/src/route.ts";
import { configureTime, formatTime } from "../web/src/time.ts";
import { sseRetryDelayMs } from "../web/src/backoff.ts";

describe("前端路由形状", () => {
  test("只认 tab/item/drawer，非法值回落默认；旧 view=chat|conclusion 忽略（W6：主区永远是卡 + 对话）", () => {
    expect(parseRoute("")).toEqual({ tab: "work", item: null, view: null, drawer: null, turn: null, path: null, vet: null, field: null });
    expect(parseRoute("?tab=today")).toEqual({ tab: "today", item: null, view: null, drawer: null, turn: null, path: null, vet: null, field: null });
    expect(parseRoute("?tab=nope&foo=1")).toEqual({ tab: "work", item: null, view: null, drawer: null, turn: null, path: null, vet: null, field: null });
    expect(parseRoute("?tab=work&item=t-1&view=chat")).toEqual({ tab: "work", item: "t-1", view: null, drawer: null, turn: null, path: null, vet: null, field: null });
    expect(parseRoute("?tab=work&item=t-1&view=weird")).toEqual({ tab: "work", item: "t-1", view: null, drawer: null, turn: null, path: null, vet: null, field: null });
  });
  test("没有 item 的 view 被丢掉；旧 view=process 映射成面板过程页 drawer=process；序列化往返稳定", () => {
    expect(parseRoute("?tab=work&view=process")).toMatchObject({ view: null, drawer: null });
    const r = parseRoute("?view=process&item=a%20b&tab=work");
    expect(routeToSearch(r)).toBe("?tab=work&item=a+b&drawer=process");
    expect(parseRoute(routeToSearch(r))).toEqual(r);
    expect(routeToSearch(parseRoute("?view=process&item=a%20b&tab=notes"))).toBe("?tab=notes&item=a+b");
  });
});

describe("前端时间格式化", () => {
  test("按 daemon 下发的时区，而不是运行环境的时区", () => {
    configureTime({ timeZone: "Asia/Shanghai", locale: "zh-CN" });
    expect(formatTime("2026-11-03T16:30:00Z", "time")).toBe("00:30");
    configureTime({ timeZone: "America/New_York" });
    expect(formatTime("2026-11-03T16:30:00Z", "time")).toBe("11:30");
  });
  test("非法时区名被忽略、坏输入给空串", () => {
    configureTime({ timeZone: "Asia/Shanghai" });
    configureTime({ timeZone: "Not/AZone" });
    expect(formatTime("2026-11-03T16:30:00Z", "time")).toBe("00:30");
    expect(formatTime("garbage")).toBe("");
    expect(formatTime(null)).toBe("");
  });
  test("short = MM-DD HH:mm（DESIGN §10），与 locale 无关、跟 daemon 时区走，零点不写成 24", () => {
    configureTime({ timeZone: "Asia/Shanghai", locale: "zh-CN" });
    expect(formatTime("2026-11-03T10:00:00Z", "short")).toBe("11-03 18:00");
    expect(formatTime("2026-11-03T16:05:00Z", "short")).toBe("11-04 00:05");
    configureTime({ locale: "en-US" });
    expect(formatTime("2026-11-03T10:00:00Z", "short")).toBe("11-03 18:00");
    configureTime({ timeZone: "America/New_York" });
    expect(formatTime("2026-01-05T03:07:00Z", "short")).toBe("01-04 22:07");
    expect(formatTime("garbage", "short")).toBe("");
    configureTime({ timeZone: "Asia/Shanghai", locale: "zh-CN" });
  });
});

test("SSE 重连退避：3s×n，封顶 30s", () => {
  expect([1, 2, 3, 10, 11, 50].map(sseRetryDelayMs)).toEqual([3000, 6000, 9000, 30000, 30000, 30000]);
});

import { describe, expect, test } from "bun:test";
import { appLink, appLinkForWorkbenchUrl, reportDraftAppLink } from "./app-links.ts";

describe("appLink：移动端 ownward:// 深链格式（iOS / Android 按这个注册，改了旧卡片全失效）", () => {
  test("三种 kind + 报告草稿深链", () => {
    expect(appLink("item", "t-123")).toBe("ownward://item/t-123?view=chat");
    expect(appLink("decision", "t-123:req-9")).toBe("ownward://decision/t-123%3Areq-9");
    expect(appLink("today")).toBe("ownward://today");
    expect(reportDraftAppLink("work-daily-curator", "2026-12-03"))
      .toBe("ownward://today?draft=work-daily-curator%3A2026-12-03");
  });

  test("含冒号 / 中文 / 斜杠的 id 编码后能原样解回", () => {
    const id = "修复登录:req/1 ?#";
    const link = appLink("decision", id);
    expect(link).toBe(`ownward://decision/${encodeURIComponent(id)}`);
    expect(link).not.toContain(":req");
    expect(decodeURIComponent(link.slice("ownward://decision/".length))).toBe(id);
    const item = appLink("item", "任务-甲");
    expect(item).toBe("ownward://item/%E4%BB%BB%E5%8A%A1-%E7%94%B2?view=chat");
    expect(new URL(item).searchParams.get("view")).toBe("chat");
  });

  test("空 id 当场报错，不拼一个打不开的链接", () => {
    expect(() => appLink("item", "")).toThrow();
    expect(() => appLink("decision", "")).toThrow();
  });
});

describe("appLinkForWorkbenchUrl：从工作台链接推深链", () => {
  const base = "https://wb.example.com/";
  test("session= / item= → item，tab=today → today", () => {
    expect(appLinkForWorkbenchUrl(`${base}?tab=tasks&session=${encodeURIComponent("任务:1")}`, base))
      .toBe(`ownward://item/${encodeURIComponent("任务:1")}?view=chat`);
    expect(appLinkForWorkbenchUrl(`${base}?item=t-7`, base)).toBe("ownward://item/t-7?view=chat");
    expect(appLinkForWorkbenchUrl(`${base}?tab=today`, base)).toBe("ownward://today");
    expect(appLinkForWorkbenchUrl(`${base}?tab=today&draft=${encodeURIComponent("work-daily-curator:2026-12-03")}`, base))
      .toBe("ownward://today?draft=work-daily-curator%3A2026-12-03");
    expect(appLinkForWorkbenchUrl(`${base}?tab=work&item=${encodeURIComponent("as:u-1")}`, base))
      .toBe("ownward://item/as%3Au-1?view=chat");
    expect(appLinkForWorkbenchUrl(`${base}?tab=work&item=${encodeURIComponent("room:rm-1")}`, base))
      .toBe("ownward://item/room%3Arm-1?view=chat");
    expect(appLinkForWorkbenchUrl(`${base}?threadId=u-9`, base))
      .toBe("ownward://item/as%3Au-9?view=chat");
    expect(appLinkForWorkbenchUrl(`${base}?roomId=rm-9`, base))
      .toBe("ownward://item/room%3Arm-9?view=chat");
  });
  test("工作台其它页 / 非工作台链接 → null", () => {
    expect(appLinkForWorkbenchUrl(`${base}strategy.html`, base)).toBeNull();
    expect(appLinkForWorkbenchUrl("https://meet.example.com/j?session=abc", base)).toBeNull();
    expect(appLinkForWorkbenchUrl("https://wb.example.com.evil/?session=abc", base)).toBeNull();
  });
});

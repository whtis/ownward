import { expect, test } from "bun:test";
import type { Entry, Settings } from "../../../src/boss/types.ts";
import { draftOf, filterEntries, jobLink, settingsOf, shanghaiDay } from "./boss-model.ts";

const settings: Settings = {
  rules: [{ url: "https://www.zhipin.com/web/geek/jobs?query=支持&city=101010100", city: "北京", aboveK: 0, include: ["技术支持", "AI 支持"], exclude: ["销售"] }],
  greeting: "您好，想了解这个岗位。", resume: "示例.pdf", limit: 3, applyAt: "09:00", trackAt: "18:00",
};

test("修改规则后保留短语及简历，指定文字模式留空不会放宽为任意平台招呼语", () => {
  const d = draftOf(settings);
  expect(settingsOf(d)).toEqual(settings);
  d.rules[0]!.include = "  技术支持,AI 支持、技术支持";
  expect(settingsOf(d)).toEqual(settings);
  expect(settingsOf({ ...d, greeting: "   " })).toBeUndefined();
  expect(settingsOf({ ...d, resume: "" })).toBeUndefined();
  expect(settingsOf({ ...d, exact: false, attach: false })).toMatchObject({ greeting: "", resume: "" });
  expect(settingsOf({ ...d, trackAt: settings.applyAt })).toBeUndefined();
  expect(settingsOf(draftOf())).toBeUndefined();
});

test("按公司、岗位、城市、沟通与附件分开筛选，只保留匹配该岗位的 BOSS 原链接", () => {
  const row: Entry = {
    id: "ABC-01", title: "AI 支持", company: "示例公司", city: "上海", salary: "",
    url: "https://www.zhipin.com/job_detail/ABC-01.html", at: 0, events: [], status: "read", resume: "requested",
  };
  expect(filterEntries([row], "示例 ai 上海", "read", "requested")).toEqual([row]);
  expect(filterEntries([row], "", "replied", "")).toEqual([]);
  expect(filterEntries([row], "", "read", "sent")).toEqual([]);
  expect(jobLink(row)).toBe(row.url);
  expect(jobLink({ ...row, id: "other" })).toBeUndefined();
  expect(jobLink({ ...row, url: row.url + "?secret=untrusted" })).toBeUndefined();
  expect(jobLink({ ...row, url: "javascript:alert(1)" })).toBeUndefined();
});

test("旁观导入按上海日期过零点", () => {
  expect(shanghaiDay(Date.parse("2026-12-26T15:59:59Z"))).toBe("2026-12-26");
  expect(shanghaiDay(Date.parse("2026-12-26T16:00:00Z"))).toBe("2026-12-27");
});

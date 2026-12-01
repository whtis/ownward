import { expect, test } from "bun:test";
import { addDays, dayKey, describeSchedule, entryLabel, moveDate, occurrenceLabel, rangeFor, scheduleText } from "./model.ts";
import type { AutomationOccurrence } from "./types.ts";
test("civil dates and month navigation stay correct across year and DST boundaries", () => {
  expect(dayKey("2026-11-18T16:30:00Z", "Asia/Shanghai")).toBe("2026-11-19");
  expect(dayKey("2026-11-18T16:30:00Z", "America/Los_Angeles")).toBe("2026-11-18");
  expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  expect(rangeFor("2026-11-18", "week")).toEqual({ from: "2026-11-16", days: 7 });
  expect(rangeFor("2026-11-18", "month")).toEqual({ from: "2026-10-26", days: 42 });
  expect(moveDate("2026-01-31", "month", 1)).toBe("2026-02-01");
  expect(moveDate("2026-03-08", "week", 1)).toBe("2026-03-15");
});
test("runtime completion never claims verified business delivery", () => {
  const o = { state: "ended", runtime: "done" } as AutomationOccurrence;
  expect(occurrenceLabel(o)).toBe("执行已结束，缺少业务结果");
  expect(occurrenceLabel({ ...o, result: { status: "achieved", summary: "ok", evidence: [] } })).toBe("自报完成，待核查");
  expect(occurrenceLabel({ ...o, runtime: "failed" })).toBe("执行失败");
  expect(occurrenceLabel({ ...o, state: "skipped", runtime: "unknown" })).toBe("已跳过");
  expect(occurrenceLabel(undefined)).toBe("尚未正式运行");
  expect(entryLabel({ status: "missed" } as any)).toBe("到点未启动");
});

test("describeSchedule formats human-readable labels and raw cron/tz metadata", () => {
  const tr = (s: string, ...args: any[]) => s.replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] !== undefined ? String(args[Number(i)]) : m));
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "45 14 * * 1-5", tz: "Asia/Shanghai" }, tr)).toEqual({
    primary: "工作日 14:45",
    secondary: "45 14 * * 1-5 · Asia/Shanghai",
    tooltip: "Cron · 45 14 * * 1-5 (Asia/Shanghai)",
  });
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 20 * * *", tz: "Asia/Shanghai" }, tr)).toEqual({
    primary: "每天 20:00",
    secondary: "0 20 * * * · Asia/Shanghai",
    tooltip: "Cron · 0 20 * * * (Asia/Shanghai)",
  });
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 9 * * 1", tz: "Asia/Shanghai" }, tr).primary).toBe("每周一 09:00");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 9 * * 7", tz: "Asia/Shanghai" }, tr).primary).toBe("每周日 09:00");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 10 * * 0,6", tz: "Asia/Shanghai" }, tr).primary).toBe("周末 10:00");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "30 9 * * 1,3,5", tz: "Asia/Shanghai" }, tr).primary).toBe("周一 / 周三 / 周五 09:30");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 9 1,15 * *", tz: "Asia/Shanghai" }, tr).primary).toBe("每月 1, 15 日 09:00");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "*/15 * * * *", tz: "Asia/Shanghai" }, tr).primary).toBe("每 15 分钟");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 */2 * * *", tz: "Asia/Shanghai" }, tr).primary).toBe("每 2 小时");
  expect(describeSchedule({ kind: "calendar", instants: [], expr: "0 0 1 1 *", tz: "Asia/Shanghai" }, tr)).toEqual({
    primary: "自定义排期",
    secondary: "0 0 1 1 * · Asia/Shanghai",
    tooltip: "Cron · 0 0 1 1 * (Asia/Shanghai)",
  });
  expect(describeSchedule({ kind: "calendar", instants: Array.from({ length: 24 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}T01:00:00Z`), tz: "Asia/Shanghai" }, tr)).toEqual({
    primary: "精确时间表 · 24 个时间",
    secondary: "Asia/Shanghai",
    tooltip: "精确时间表 · 24 个时间 (Asia/Shanghai)",
  });
  expect(describeSchedule({ kind: "once", at: "2026-12-05T03:00:00.000Z" }, tr, "Asia/Shanghai")).toEqual({
    primary: "单次",
    secondary: "2026-12-05 11:00",
    tooltip: "2026-12-05T03:00:00.000Z",
  });
  expect(describeSchedule({ kind: "interval", minutes: 30 }, tr)).toEqual({ primary: "每 30 分钟" });
  expect(describeSchedule({ kind: "interval", minutes: 120 }, tr)).toEqual({ primary: "每 2 小时" });
  expect(scheduleText({ kind: "weekly", days: [5], time: "14:00", timezone: "Asia/Shanghai" }, tr)).toBe("每周五 14:00 · Asia/Shanghai");
});

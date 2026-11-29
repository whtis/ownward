import { expect, test } from "bun:test";
import { addDays, dayKey, entryLabel, moveDate, occurrenceLabel, rangeFor } from "./model.ts";
import type { AutomationOccurrence } from "../../../src/contract/role-automations.ts";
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

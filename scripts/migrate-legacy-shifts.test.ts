import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadShifts } from "../src/shift/store.ts";
import {
  applyLegacyShiftMigration,
  legacyScheduleToShift,
  planLegacyShiftMigration,
} from "./migrate-legacy-shifts.ts";

const roots: string[] = [];
const makeTmp = () => {
  const r = mkdtempSync(join(tmpdir(), "ownward-migrate-shifts-"));
  roots.push(r);
  return r;
};

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("V3 role-automations -> V4 Shift 统一迁移", () => {
  test("weekly / calendar / interval / once 精确映射为 Shift 原语", () => {
    expect(legacyScheduleToShift({ kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00", timezone: "Asia/Shanghai" }))
      .toEqual({ kind: "cron", expr: "0 9 * * 1-5", tz: "Asia/Shanghai" });
    expect(legacyScheduleToShift({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "23:10", timezone: "Asia/Shanghai" }))
      .toEqual({ kind: "cron", expr: "10 23 * * *", tz: "Asia/Shanghai" });
    expect(legacyScheduleToShift({ kind: "weekly", days: [5], time: "14:00", timezone: "Asia/Shanghai" }))
      .toEqual({ kind: "cron", expr: "0 14 * * 5", tz: "Asia/Shanghai" });
    expect(legacyScheduleToShift({ kind: "calendar", instants: ["2027-01-03T08:00:00.000Z", "2026-12-06T08:00:00.000Z"] }))
      .toEqual({ kind: "dates", dates: ["2026-12-06T08:00:00.000Z", "2027-01-03T08:00:00.000Z"], tz: "Asia/Shanghai" });
    expect(legacyScheduleToShift({ kind: "interval", minutes: 30 }))
      .toEqual({ kind: "every", everyMs: 30 * 60_000 });
  });

  test("迁移幂等、保留已有 V4 Shift、默认 enabled=false 且清理旧模型与旧工具依赖", () => {
    const root = makeTmp();
    const fakeHome = join(root, "home");
    writeFileSync(join(root, "shifts.json"), JSON.stringify({
      version: 1,
      jobs: [{
        id: "shf-existing",
        name: "已有 V4 Shift",
        enabled: false,
        schedule: { kind: "cron", expr: "45 14 * * 1-5", tz: "Asia/Shanghai" },
        prompt: "keep me",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: null, consecutiveErrors: 0 },
        recentRuns: [],
        createdAt: "2026-11-29T00:00:00.000Z",
        updatedAt: "2026-11-29T00:00:00.000Z",
      }],
    }));
    writeFileSync(join(root, "role-automations.json"), JSON.stringify([
      {
        id: "monthly-report-draft",
        name: "业务运营｜月报本地待审稿",
        roleId: "domain-ops",
        scope: "work",
        instruction: "按/tmp/demo-reports/protocols/monthly.md执行。每轮先取得原生read_automation_context，再按真实scheduledFor及protocol运行report_state.py context。",
        model: "codex/gpt-6.1-sol",
        schedule: { kind: "calendar", instants: ["2026-12-06T08:00:00.000Z", "2027-01-03T08:00:00.000Z"] },
        enabled: true,
      },
      {
        id: "memory-curator-work-daily",
        name: "记忆整理员（工作）｜每日增量整理",
        roleId: "memory-curator-work",
        scope: "work",
        instruction: "先调用 read_automation_context，按实际返回核对 ruleId=memory-curator-work-daily",
        model: "codex/gpt-6.1-sol",
        schedule: { kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "23:10", timezone: "Asia/Shanghai" },
        enabled: true,
      },
    ]));

    const dry = planLegacyShiftMigration({ dataRoot: root, home: fakeHome });
    expect(dry.existingCount).toBe(1);
    expect(dry.toAdd).toHaveLength(2);
    expect(loadShifts(root)).toHaveLength(1); // dry-run 不落盘

    const applied = applyLegacyShiftMigration({ dataRoot: root, home: fakeHome });
    expect(applied.toAdd).toHaveLength(2);
    const all = loadShifts(root);
    expect(all).toHaveLength(3);

    const monthly = all.find((j) => j.id === "monthly-report-draft")!;
    expect(monthly.enabled).toBe(false);
    expect(monthly.schedule.kind).toBe("dates");
    expect(monthly.dir).toBe("/tmp/demo-reports");
    expect(monthly.engine).toBeUndefined();
    expect(monthly.model).toBeUndefined();
    expect(monthly.prompt).toContain("<ownward-shift-fire>");

    const curator = all.find((j) => j.id === "memory-curator-work-daily")!;
    expect(curator.schedule).toEqual({ kind: "cron", expr: "10 23 * * *", tz: "Asia/Shanghai" });
    expect(curator.dir).toContain("memory-curator-work");

    // 第二次执行完全幂等，不重复追加
    const again = applyLegacyShiftMigration({ dataRoot: root, home: fakeHome });
    expect(again.toAdd).toHaveLength(0);
    expect(again.skippedIds).toEqual(["monthly-report-draft", "memory-curator-work-daily"]);
    expect(loadShifts(root)).toHaveLength(3);
  });
});

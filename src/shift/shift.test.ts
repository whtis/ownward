import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import { buildShiftCalendarOverview } from "./calendar.ts";
import { registerShiftTools } from "./mcp-tools.ts";
import { routeShifts } from "./routes.ts";
import { computeNextRunAtMs, ERROR_BACKOFF_MS, listOccurrencesInRange, MAX_CONSECUTIVE_ERRORS, validateSchedule } from "./schedule.ts";
import { parseShiftAlert, PERSISTENT_ROTATE_TOKENS, ShiftService, useShiftServiceForTest, type ShiftMainNoticeMeta } from "./service.ts";
import { loadShifts, MAX_RECENT_RUNS, saveShifts } from "./store.ts";
import { findAgentTool } from "../agent-tool-registry.ts";

const roots: string[] = [];
const makeTmp = () => {
  const r = mkdtempSync(join(tmpdir(), "ownward-shift-"));
  roots.push(r);
  return r;
};

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("V4 统一 Shift 定时调度引擎（Phase 4）", () => {
  test("三种时间原语（at / every / cron+tz）计算精准", () => {
    const base = Date.parse("2026-11-28T00:00:00.000Z"); // 北京时间 08:00
    expect(computeNextRunAtMs({ kind: "at", at: "2026-11-28T01:00:00.000Z" }, base))
      .toBe(Date.parse("2026-11-28T01:00:00.000Z"));
    expect(computeNextRunAtMs({ kind: "at", at: "2026-11-27T23:59:59.000Z" }, base)).toBeNull();

    expect(computeNextRunAtMs({ kind: "every", everyMs: 60_000, anchorMs: base }, base))
      .toBe(base + 60_000);

    // 北京时间每天 09:30 -> 2026-11-28T01:30:00.000Z
    const nextCron = computeNextRunAtMs({ kind: "cron", expr: "30 9 * * *", tz: "Asia/Shanghai" }, base);
    expect(nextCron).toBe(Date.parse("2026-11-28T01:30:00.000Z"));
  });

  test("合盖休眠唤醒只补跑 1 次（防风暴）、一次性 at 自动销毁、announce 静默过滤 SHIFT_OK、失败指数退避", async () => {
    const root = makeTmp();
    let clock = Date.parse("2026-11-28T08:00:00.000Z");
    const tasks: WorkTask[] = [];
    const tokens = new Map<string, number>();
    const mainPosts: string[] = [];
    const announcements: { title: string; body: string; isError: boolean }[] = [];
    let launched = 0;
    let reused = 0;
    let nextImmediate: { ok: boolean; summary?: string; error?: string } = { ok: true, summary: "SHIFT_OK" };

    const svc = new ShiftService({
      root,
      now: () => clock,
      tasks: () => tasks,
      contextTokensOf: (tid) => tokens.get(tid) ?? 0,
      launchIsolated: async (job, prompt) => {
        expect(prompt).toContain("<ownward-shift-fire");
        const id = `task-${++launched}`;
        tasks.push({
          id, project: "p", projectDir: root, cwd: root, task: prompt,
          mode: "agy-bg", engine: true, startedAt: new Date(clock).toISOString(), status: "exited", exitCode: 0,
        });
        return { taskId: id, mutationId: `m-${id}`, immediateResult: nextImmediate };
      },
      sendPersistent: async (taskId, _job, _prompt) => {
        reused++;
        return { taskId, mutationId: `m-reuse-${reused}`, immediateResult: nextImmediate };
      },
      postMain: async (text) => { mainPosts.push(text); },
      announce: async (title, body, isError) => { announcements.push({ title, body, isError }); },
    });

    // 1. 预置一条错过了 5 个周期（落后 2.5 小时）的 every 30m 任务：start() 恢复后只补跑 1 次，且下一次推向未来！
    const missedJob = svc.create({
      name: "巡检队列积压",
      prompt: "检查积压状态",
      schedule: { kind: "every", everyMs: 30 * 60_000, anchorMs: clock },
      delivery: "announce",
    });
    const saved = svc.list();
    saved[0]!.state.nextRunAtMs = clock - 150 * 60_000; // 模拟休眠错过了 5 次
    saveShifts(saved, root);

    svc.start();
    await svc.tick();
    expect(launched).toBe(1); // 绝不连发 5 次！
    expect(announcements).toHaveLength(0); // SHIFT_OK 被静默抑制，零噪音！
    expect(svc.get(missedJob.id)!.state.nextRunAtMs!).toBeGreaterThan(clock);

    // 2. 一次性 at 任务执行成功后自动清理（deleteAfterRun 默认 true）
    const oneShot = svc.create({
      name: "20分钟后复查发布",
      prompt: "检查线上健康探针",
      schedule: { kind: "at", at: new Date(clock + 20 * 60_000).toISOString() },
      delivery: "main",
    });
    clock += 21 * 60_000;
    nextImmediate = { ok: true, summary: "线上健康度 100%，无报错。" };
    await svc.tick();
    expect(svc.get(oneShot.id)).toBeUndefined(); // 自动清理！
    expect(mainPosts.at(-1)).toContain("线上健康度 100%");

    // 3. persistent 会话复用与 >150k token 自动轮转新会话
    const persistent = svc.create({
      name: "长线状态跟踪",
      prompt: "刷新缓存摘要",
      schedule: { kind: "every", everyMs: 60_000, anchorMs: clock },
      sessionTarget: "persistent",
      delivery: "silent",
    });
    clock += 61_000;
    await svc.tick();
    const firstPid = svc.get(persistent.id)!.state.persistentTaskId!;
    expect(firstPid).toBeTruthy();

    clock += 61_000;
    await svc.tick();
    expect(reused).toBe(1); // 第二轮成功复用原会话！

    tokens.set(firstPid, PERSISTENT_ROTATE_TOKENS + 10_000); // 超过 150k token 阈值
    clock += 61_000;
    await svc.tick();
    const rotatedPid = svc.get(persistent.id)!.state.persistentTaskId!;
    expect(rotatedPid).not.toBe(firstPid); // 自动轮转干净新会话！

    // 4. 失败指数退避 + 日历投影异常可见
    nextImmediate = { ok: false, error: "CLI 连接超时" };
    clock += 61_000;
    await svc.tick();
    const afterFail = svc.get(persistent.id)!;
    expect(afterFail.state.consecutiveErrors).toBe(1);
    expect(afterFail.state.nextRunAtMs!).toBeGreaterThanOrEqual(clock + ERROR_BACKOFF_MS[0]);

    const cal = buildShiftCalendarOverview({ root, nowMs: clock, days: 1 });
    expect(cal.rules.length).toBe(2);
    expect(cal.issues.some((i) => i.ruleId === persistent.id && i.reason === "failed")).toBe(true);

    svc.stop();
  });

  test("persistent Shift 在派发前持久化稳定 runningMutationId，重启后精准对账", async () => {
    const root = makeTmp();
    const now = 1_700_000_000_000;
    const seenMutationIds: string[] = [];
    const persistentTask: WorkTask = {
      id: "shift-persist-1", project: "p", projectDir: root, cwd: root, task: "巡检",
      mode: "claude-bg", engine: true, startedAt: new Date(now).toISOString(), status: "exited",
    };

    const svc1 = new ShiftService({
      root,
      now: () => now,
      tasks: () => [persistentTask],
      contextTokensOf: () => 5000,
      sendPersistent: async (taskId, _job, _prompt, mutationId) => {
        const onDisk = loadShifts(root)[0];
        expect(onDisk.state.runningMutationId).toBe(mutationId);
        return { taskId, mutationId: mutationId! };
      },
      inspectOutcome: async () => ({ done: false }),
      postMain: async () => {},
      announce: async () => {},
    });

    const job = svc1.create({
      name: "持久化巡检",
      schedule: { kind: "every", everyMs: 60_000 },
      prompt: "检查指标",
      sessionTarget: "persistent",
      delivery: "silent",
    });
    const jobs = loadShifts(root);
    jobs[0].state.persistentTaskId = persistentTask.id;
    saveShifts(jobs, root);

    await svc1.runNow(job.id, { manual: true });
    const persistedMut = loadShifts(root)[0].state.runningMutationId!;
    expect(persistedMut).toStartWith(`shift:${job.id}:`);

    const svc2 = new ShiftService({
      root,
      now: () => now + 5_000,
      tasks: () => [persistentTask],
      contextTokensOf: () => 5000,
      inspectOutcome: async (_taskId, mutationId) => {
        seenMutationIds.push(mutationId);
        return { done: true, ok: true, summary: "SHIFT_OK" };
      },
      postMain: async () => {},
      announce: async () => {},
    });
    const settled = await svc2.reconcileRunning();
    expect(settled).toBe(1);
    expect(seenMutationIds).toEqual([persistedMut]);
    expect(loadShifts(root)[0].state.runningMutationId).toBeNull();
  });

  test("dates 精确日期表排序去重、计算下次触发、耗尽后日历标 schedule_exhausted", async () => {
    const root = makeTmp();
    const d1 = "2026-12-06T08:00:00.000Z";
    const d2 = "2027-01-03T08:00:00.000Z";
    const validated = validateSchedule({ kind: "dates", dates: [d2, d1, d1], tz: "Asia/Shanghai" });
    expect(validated).toEqual({ kind: "dates", dates: [d1, d2], tz: "Asia/Shanghai" });

    expect(computeNextRunAtMs(validated, Date.parse("2026-12-01T00:00:00.000Z"))).toBe(Date.parse(d1));
    expect(computeNextRunAtMs(validated, Date.parse(d1))).toBe(Date.parse(d2));
    expect(computeNextRunAtMs(validated, Date.parse(d2))).toBeNull();

    const range = listOccurrencesInRange(validated, Date.parse("2026-12-01T00:00:00.000Z"), Date.parse("2027-01-10T00:00:00.000Z"));
    expect(range).toEqual([Date.parse(d1), Date.parse(d2)]);

    let clock = Date.parse("2027-01-03T08:00:00.000Z");
    const svc = new ShiftService({
      root,
      now: () => clock,
      tasks: () => [],
      contextTokensOf: () => 0,
      launchIsolated: async (_job, prompt) => {
        expect(prompt).toContain('trigger="scheduled"');
        expect(prompt).toContain(`scheduledFor="${d2}"`);
        return { taskId: "task-dates-1", mutationId: "m-1", immediateResult: { ok: true, summary: "done" } };
      },
      postMain: async () => {},
      announce: async () => {},
    });
    const job = svc.create({
      name: "月报固定排期",
      prompt: "生成月报",
      schedule: { kind: "dates", dates: [d1, d2], tz: "Asia/Shanghai" },
      delivery: "silent",
    });
    // 模拟到最后一个日期
    const saved = svc.list();
    saved[0]!.state.nextRunAtMs = Date.parse(d2);
    saveShifts(saved, root);

    await svc.tick();
    const after = svc.get(job.id)!;
    expect(after.enabled).toBe(true);
    expect(after.state.nextRunAtMs).toBeNull();

    const cal = buildShiftCalendarOverview({ root, nowMs: clock + 1_000, days: 7 });
    expect(cal.issues.some((i) => i.ruleId === job.id && i.reason === "schedule_exhausted")).toBe(true);
    expect(cal.rules[0]!.schedule).toEqual({ kind: "calendar", instants: [d1, d2], tz: "Asia/Shanghai" });
  });

  test("连续失败 5 次自动暂停并告警，保留最多 30 条运行记录，支持 GET /api/shifts/:id 与 shift_history", async () => {
    const root = makeTmp();
    let clock = Date.parse("2026-12-01T00:00:00.000Z");
    const announcements: { title: string; body: string; isError: boolean }[] = [];
    const svc = new ShiftService({
      root,
      now: () => clock,
      tasks: () => [],
      contextTokensOf: () => 0,
      launchIsolated: async () => ({
        taskId: `t-${clock}`,
        mutationId: `m-${clock}`,
        immediateResult: { ok: false, error: "upstream 503" },
      }),
      postMain: async () => {},
      announce: async (title, body, isError) => { announcements.push({ title, body, isError }); },
    });

    const job = svc.create({
      name: "高频探测",
      prompt: "检查服务",
      schedule: { kind: "every", everyMs: 60_000, anchorMs: clock },
      delivery: "silent",
    });

    for (let i = 1; i <= MAX_CONSECUTIVE_ERRORS; i++) {
      const cur = svc.get(job.id)!;
      clock = cur.state.nextRunAtMs! + 1;
      await svc.tick();
    }

    const paused = svc.get(job.id)!;
    expect(paused.enabled).toBe(false);
    expect(paused.state.nextRunAtMs).toBeNull();
    expect(paused.state.consecutiveErrors).toBe(MAX_CONSECUTIVE_ERRORS);
    expect(announcements.some((a) => a.title.includes("自动暂停") && a.isError)).toBe(true);

    // 验证最多保留 MAX_RECENT_RUNS (30) 条记录
    expect(MAX_RECENT_RUNS).toBe(30);
    const list = loadShifts(root);
    list[0]!.recentRuns = Array.from({ length: 35 }, (_, idx) => ({
      runAt: new Date(clock + idx * 1000).toISOString(),
      scheduledFor: new Date(clock + idx * 1000).toISOString(),
      status: "ok" as const,
      summary: `run-${idx}`,
    }));
    saveShifts(list, root);
    expect(loadShifts(root)[0]!.recentRuns).toHaveLength(30);
    expect(loadShifts(root)[0]!.recentRuns[0]!.summary).toBe("run-5");

    // 验证 GET /api/shifts/:id 与 shift_history MCP 工具
    useShiftServiceForTest(svc);
    try {
      const res = await routeShifts(
        new Request(`http://127.0.0.1/api/shifts/${job.id}`),
        new URL(`http://127.0.0.1/api/shifts/${job.id}`),
      );
      expect(res?.status).toBe(200);
      const body = await res!.json() as { ok: boolean; shift: { id: string; recentRuns: unknown[] } };
      expect(body.ok).toBe(true);
      expect(body.shift.id).toBe(job.id);
      expect(body.shift.recentRuns).toHaveLength(30);

      registerShiftTools();
      const tool = findAgentTool("shift_history", "org-main");
      expect(tool).toBeTruthy();
      const hist = await tool!.handler({ mainTask: {} as WorkTask, sessionLive: true, kind: "org-main" }, { id: job.id, limit: 5 }) as any;
      expect(hist.ok).toBe(true);
      expect(hist.total_recorded).toBe(30);
      expect(hist.runs).toHaveLength(5);
      expect(hist.runs[0].summary).toBe("run-34");
    } finally {
      useShiftServiceForTest(null);
    }
  });

  test("支持显式语义规则 ID（如 work-daily-curator）创建并校验格式与重名", async () => {
    const root = makeTmp();
    const clock = Date.parse("2026-12-02T19:30:00.000Z"); // 北京时间 2026-12-03 03:30:00
    const svc = new ShiftService({ root, now: () => clock });
    const job = svc.create({
      id: "work-daily-curator",
      name: "工作整理员｜每日归档与日会草稿",
      prompt: "整理前一日 work 素材并生成日会周表草稿（严禁写飞书）",
      schedule: { kind: "cron", expr: "0 2 * * *", tz: "Asia/Shanghai" },
      roleId: "memory-curator-work",
      dir: root,
      delivery: "announce",
    });
    expect(job.id).toBe("work-daily-curator");
    // 下一次触发应为北京时间次日（2026-12-04）02:00:00 -> 2026-12-03T18:00:00.000Z
    expect(job.state.nextRunAtMs).toBe(Date.parse("2026-12-03T18:00:00.000Z"));
    expect(() => svc.create({
      id: "work-daily-curator",
      name: "重复规则",
      prompt: "x",
      schedule: { kind: "cron", expr: "0 2 * * *", tz: "Asia/Shanghai" },
    })).toThrow("已存在");
    expect(() => svc.create({
      id: "bad/id",
      name: "非法规则",
      prompt: "x",
      schedule: { kind: "cron", expr: "0 2 * * *", tz: "Asia/Shanghai" },
    })).toThrow("格式不合法");
  });

  test("parseShiftAlert 精准识别显式异常协议，不误伤常规完成摘要与 SHIFT_OK", () => {
    expect(parseShiftAlert("SHIFT_OK")).toEqual({ alert: false, body: "SHIFT_OK" });
    expect(parseShiftAlert("已完成 2026-12-04 个人范围每日归档与待审记忆候选提炼。")).toEqual({
      alert: false,
      body: "已完成 2026-12-04 个人范围每日归档与待审记忆候选提炼。",
    });
    expect(parseShiftAlert("SHIFT_ALERT: 飞书登录态已过期，无法拉取昨日会议纪要")).toEqual({
      alert: true,
      body: "飞书登录态已过期，无法拉取昨日会议纪要",
    });
    expect(parseShiftAlert("**SHIFT_BLOCKED**：缺少目录写权限\n请人工确认授权。")).toEqual({
      alert: true,
      body: "缺少目录写权限\n请人工确认授权。",
    });
    expect(parseShiftAlert("[SHIFT_ERROR] 上游服务连续返回 503")).toEqual({
      alert: true,
      body: "上游服务连续返回 503",
    });
  });

  test("announce 常规正常完成不写入主助手事项卡；仅执行失败、SHIFT_ALERT 或自动暂停才带 error 与 shift 元数据冒泡", async () => {
    const root = makeTmp();
    let clock = Date.parse("2026-12-05T02:15:00+08:00");
    const mainPosts: { text: string; meta?: ShiftMainNoticeMeta }[] = [];
    const announcements: { title: string; body: string; isError: boolean }[] = [];
    let nextResult: { ok: boolean; summary?: string; error?: string } = {
      ok: true,
      summary: "已完成 **2026-12-04** 的个人范围每日归档与待审记忆候选提炼。",
    };
    let seq = 0;

    const svc = new ShiftService({
      root,
      now: () => clock,
      tasks: () => [],
      contextTokensOf: () => 0,
      launchIsolated: async (_job, prompt) => {
        expect(prompt).toContain("SHIFT_ALERT:");
        const id = `20261205-sh${++seq}`;
        return { taskId: id, mutationId: `dispatch:${id}`, immediateResult: nextResult };
      },
      postMain: async (text, meta) => { mainPosts.push({ text, meta }); },
      announce: async (title, body, isError) => { announcements.push({ title, body, isError }); },
    });

    const job = svc.create({
      id: "private-daily-curator",
      name: "记忆整理员（个人） | 每日个人归档与记忆候选",
      prompt: "整理前一日个人归档",
      schedule: { kind: "every", everyMs: 60_000, anchorMs: clock },
      delivery: "announce",
    });

    // 1. 常规正常完成：进通知流（fyi），绝不写入主助手事项卡
    clock += 61_000;
    await svc.tick();
    expect(announcements).toHaveLength(1);
    expect(announcements[0]!.isError).toBe(false);
    expect(mainPosts).toHaveLength(0);

    // 2. 退出 0 但显式上报 SHIFT_ALERT：升级为告警通知并带 error+shift 元数据冒泡进主助手事项卡
    nextResult = { ok: true, summary: "SHIFT_ALERT: 飞书授权已过期，无法同步今日议程。" };
    clock += 61_000;
    await svc.tick();
    expect(announcements).toHaveLength(2);
    expect(announcements[1]!.isError).toBe(true);
    expect(mainPosts).toHaveLength(1);
    expect(mainPosts[0]!.text).toContain("⚠️ 定时告警");
    expect(mainPosts[0]!.text).toContain("飞书授权已过期");
    expect(mainPosts[0]!.text).not.toContain("SHIFT_ALERT");
    expect(mainPosts[0]!.meta).toEqual({
      error: true,
      shift: {
        jobId: "private-daily-curator",
        jobName: "记忆整理员（个人） | 每日个人归档与记忆候选",
        taskId: "20261205-sh2",
        status: "alert",
      },
    });

    // 3. 执行失败：带 error+shift 元数据冒泡进主助手事项卡
    nextResult = { ok: false, error: "CLI 连接超时" };
    clock += 61_000;
    await svc.tick();
    expect(mainPosts).toHaveLength(2);
    expect(mainPosts[1]!.text).toContain("⚠️ 定时异常");
    expect(mainPosts[1]!.text).toContain("CLI 连接超时");
    expect(mainPosts[1]!.meta).toMatchObject({
      error: true,
      shift: { jobId: "private-daily-curator", taskId: "20261205-sh3", status: "error" },
    });

    // 4. 连续失败达阈值自动暂停：必告警且带 auto_paused 冒泡进主助手事项卡
    for (let i = 2; i <= MAX_CONSECUTIVE_ERRORS; i++) {
      const cur = svc.get(job.id)!;
      clock = cur.state.nextRunAtMs! + 1;
      await svc.tick();
    }
    expect(svc.get(job.id)!.enabled).toBe(false);
    expect(mainPosts.at(-1)!.text).toContain("⚠️ 定时任务已自动暂停");
    expect(mainPosts.at(-1)!.meta).toMatchObject({
      error: true,
      shift: { jobId: "private-daily-curator", status: "auto_paused" },
    });
  });
});

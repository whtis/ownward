import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import type { Role } from "../roles.ts";
import { buildShiftCalendarOverview } from "./calendar.ts";
import {
  registerShiftTools,
  TASK_MAX_SHIFTS_PER_ROLE,
  TASK_MIN_SHIFT_INTERVAL_MS,
  useShiftToolsDepsForTest,
} from "./mcp-tools.ts";
import { routeShifts } from "./routes.ts";
import { computeNextRunAtMs, ERROR_BACKOFF_MS, listOccurrencesInRange, MAX_CONSECUTIVE_ERRORS, minScheduleIntervalMs, validateSchedule } from "./schedule.ts";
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
      launchIsolated: async (_job, prompt) => {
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

  test("parseShiftAlert 精准区分业务告警与显式失败协议，不误伤常规完成摘要与 SHIFT_OK", () => {
    expect(parseShiftAlert("SHIFT_OK")).toEqual({ alert: false, body: "SHIFT_OK" });
    expect(parseShiftAlert("已完成 2026-12-04 个人范围每日归档与待审记忆候选提炼。")).toEqual({
      alert: false,
      body: "已完成 2026-12-04 个人范围每日归档与待审记忆候选提炼。",
    });
    expect(parseShiftAlert("SHIFT_ALERT: 飞书登录态已过期，无法拉取昨日会议纪要")).toEqual({
      alert: true,
      severity: "alert",
      body: "飞书登录态已过期，无法拉取昨日会议纪要",
    });
    expect(parseShiftAlert("**SHIFT_BLOCKED**：缺少目录写权限\n请人工确认授权。")).toEqual({
      alert: true,
      severity: "alert",
      body: "缺少目录写权限\n请人工确认授权。",
    });
    expect(parseShiftAlert("SHIFT_PROBLEM: 日报目录不可写")).toEqual({
      alert: true,
      severity: "alert",
      body: "日报目录不可写",
    });
    expect(parseShiftAlert("[SHIFT_ERROR] 上游服务连续返回 503")).toEqual({
      alert: true,
      severity: "error",
      body: "上游服务连续返回 503",
    });
  });

  test("announce 常规正常完成不写入主助手事项卡；区分 SHIFT_ALERT（暖色告警）与执行失败/SHIFT_ERROR/自动暂停（红点出错）并触发 onSettled", async () => {
    const root = makeTmp();
    let clock = Date.parse("2026-12-05T02:15:00+08:00");
    const mainPosts: { text: string; meta?: ShiftMainNoticeMeta }[] = [];
    const announcements: { title: string; body: string; isError: boolean; meta?: any }[] = [];
    const settledTasks: string[] = [];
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
        expect(prompt).toContain("SHIFT_ERROR:");
        expect(prompt).toContain("待审草稿落盘");
        const id = `20261205-sh${++seq}`;
        return { taskId: id, mutationId: `dispatch:${id}`, immediateResult: nextResult };
      },
      postMain: async (text, meta) => { mainPosts.push({ text, meta }); return `card-${mainPosts.length}`; },
      announce: async (title, body, isError, meta) => { announcements.push({ title, body, isError, meta }); },
      onSettled: (taskId) => { settledTasks.push(taskId); },
    });

    const job = svc.create({
      id: "private-daily-curator",
      name: "记忆整理员（个人） | 每日个人归档与记忆候选",
      prompt: "整理前一日个人归档",
      schedule: { kind: "every", everyMs: 60_000, anchorMs: clock },
      delivery: "announce",
    });

    // 1. 常规正常完成：进通知流（fyi）并携带执行 taskId，绝不写入主助手事项卡，且立即回调 onSettled
    clock += 61_000;
    await svc.tick();
    expect(announcements).toHaveLength(1);
    expect(announcements[0]!.isError).toBe(false);
    expect(announcements[0]!.meta).toMatchObject({ jobId: "private-daily-curator", taskId: "20261205-sh1" });
    expect(mainPosts).toHaveLength(0);
    expect(settledTasks).toEqual(["20261205-sh1"]);

    // 2. 退出 0 但显式上报 SHIFT_ALERT：不标 error: true、不重复拼接「⚠️ 定时告警 · <Shift名>」前缀，仅带 shift.status="alert"
    nextResult = { ok: true, summary: "SHIFT_ALERT: 飞书授权已过期，无法同步今日议程。" };
    clock += 61_000;
    await svc.tick();
    expect(announcements).toHaveLength(2);
    expect(announcements[1]!.isError).toBe(true);
    expect(announcements[1]!.meta).toMatchObject({ jobId: "private-daily-curator", taskId: "20261205-sh2", threadId: "card-1" });
    expect(mainPosts).toHaveLength(1);
    expect(mainPosts[0]!.text).toBe("飞书授权已过期，无法同步今日议程。");
    expect(mainPosts[0]!.text).not.toContain("⚠️ 定时告警");
    expect(mainPosts[0]!.text).not.toContain("SHIFT_ALERT");
    expect(mainPosts[0]!.meta).toEqual({
      shift: {
        jobId: "private-daily-curator",
        jobName: "记忆整理员（个人） | 每日个人归档与记忆候选",
        taskId: "20261205-sh2",
        status: "alert",
      },
    });

    // 3. 退出 0 但显式上报 SHIFT_ERROR：仍标 error: true + shift.status="error"
    nextResult = { ok: true, summary: "SHIFT_ERROR: 日报落盘回读校验失败" };
    clock += 61_000;
    await svc.tick();
    expect(mainPosts).toHaveLength(2);
    expect(mainPosts[1]!.text).toBe("日报落盘回读校验失败");
    expect(mainPosts[1]!.meta).toEqual({
      error: true,
      shift: {
        jobId: "private-daily-curator",
        jobName: "记忆整理员（个人） | 每日个人归档与记忆候选",
        taskId: "20261205-sh3",
        status: "error",
      },
    });

    // 4. 真正执行失败：带 error: true + shift.status="error" 冒泡进主助手事项卡
    nextResult = { ok: false, error: "CLI 连接超时" };
    clock += 61_000;
    await svc.tick();
    expect(mainPosts).toHaveLength(3);
    expect(mainPosts[2]!.text).toBe("CLI 连接超时");
    expect(mainPosts[2]!.meta).toMatchObject({
      error: true,
      shift: { jobId: "private-daily-curator", taskId: "20261205-sh4", status: "error" },
    });

    // 5. 连续失败达阈值自动暂停：必告警且带 auto_paused 冒泡进主助手事项卡
    for (let i = 2; i <= MAX_CONSECUTIVE_ERRORS; i++) {
      const cur = svc.get(job.id)!;
      clock = cur.state.nextRunAtMs! + 1;
      await svc.tick();
    }
    expect(svc.get(job.id)!.enabled).toBe(false);
    expect(mainPosts.at(-1)!.text).toContain("连续失败");
    expect(mainPosts.at(-1)!.text).toContain("已自动暂停排班");
    expect(mainPosts.at(-1)!.meta).toMatchObject({
      error: true,
      shift: { jobId: "private-daily-curator", status: "auto_paused" },
    });
  });

  test("普通角色（task）强隔离自助管理 Shift：锁定归属/目录/间隔/配额/投递，禁跨角色与递归", async () => {
    const root = makeTmp();
    const workDir = join(root, "work-repo");
    const workSubDir = join(workDir, "packages", "audit");
    const privateDir = join(root, "private-repo");
    mkdirSync(workSubDir, { recursive: true });
    mkdirSync(privateDir, { recursive: true });
    const escapeLink = join(workDir, "link-to-private");
    symlinkSync(privateDir, escapeLink, process.platform === "win32" ? "junction" : "dir");

    const makeRole = (overrides: Partial<Role> & Pick<Role, "id" | "name" | "scope">): Role => ({
      description: "",
      icon: "",
      color: "",
      instructions: "",
      parentRoleId: "",
      primaryProject: "",
      type: "project",
      origin: "",
      projects: [],
      dirs: [],
      history: [],
      status: "active",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      conflict: false,
      ...overrides,
    });
    const workRole = makeRole({ id: "owner-work-std", name: "标准巡检 Owner", scope: "work", dirs: [workDir] });
    const domainRole = makeRole({ id: "domain-work-ops", name: "工作领域角色", scope: "work", dirs: [] });
    const privateRole = makeRole({ id: "owner-private-core", name: "私人核心 Owner", scope: "private", dirs: [privateDir] });
    const roleMap = new Map<string, Role>([
      [workRole.id, workRole],
      [domainRole.id, domainRole],
      [privateRole.id, privateRole],
    ]);

    const notices: { text: string; opts: any }[] = [];
    let guardError: Error | null = null;
    let manualRuns = 0;

    const svc = new ShiftService({
      root,
      now: () => Date.parse("2026-12-08T03:00:00.000Z"),
      tasks: () => [],
      contextTokensOf: () => 0,
      launchIsolated: async (job) => {
        manualRuns++;
        return {
          taskId: `t-manual-${manualRuns}`,
          mutationId: `dispatch:t-manual-${manualRuns}`,
          immediateResult: { ok: true, summary: `ran:${job.id}` },
        };
      },
      postMain: async () => {},
      announce: async () => {},
    });

    // 主助手预先创建 private 角色与无归属角色的 Shift，用于验证严格隔离
    const privateJob = svc.create({
      id: "private-secret-job",
      name: "私人盘后复盘",
      prompt: "整理私人账户复盘",
      schedule: { kind: "cron", expr: "0 20 * * *", tz: "Asia/Shanghai" },
      roleId: privateRole.id,
      delivery: "main",
    });
    const globalJob = svc.create({
      id: "global-unassigned-job",
      name: "全局提醒",
      prompt: "全局检查",
      schedule: { kind: "every", everyMs: 60_000 },
      delivery: "main",
    });

    const makeCaller = (role: Role, extraTask: Partial<WorkTask> = {}) => ({
      mainTask: {
        id: `task-${role.id}`,
        roleId: role.id,
        roleScope: role.scope,
        roleName: role.name,
        project: "p",
        projectDir: workDir,
        cwd: workDir,
        task: "配置定时任务",
        mode: "agy-bg" as const,
        engine: true,
        startedAt: "2026-12-08T03:00:00.000Z",
        status: "running" as const,
        ...extraTask,
      } as WorkTask,
      sessionLive: true,
      kind: "task" as const,
      commandId: "cmd-1",
      runId: "run-1",
    });

    useShiftServiceForTest(svc);
    useShiftToolsDepsForTest({
      guard: async () => { if (guardError) throw guardError; },
      getRole: (id) => roleMap.get(id) ?? null,
      notify: async (text, opts) => { notices.push({ text, opts }); return true; },
    });

    try {
      registerShiftTools();
      const shiftList = findAgentTool("shift_list", "task")!;
      const shiftCreate = findAgentTool("shift_create", "task")!;
      const shiftUpdate = findAgentTool("shift_update", "task")!;
      const shiftRemove = findAgentTool("shift_remove", "task")!;
      const shiftRun = findAgentTool("shift_run", "task")!;
      const shiftHistory = findAgentTool("shift_history", "task")!;
      expect([shiftList, shiftCreate, shiftUpdate, shiftRemove, shiftRun, shiftHistory].every(Boolean)).toBe(true);

      const workCaller = makeCaller(workRole);
      const domainCaller = makeCaller(domainRole);

      // 1. 跨角色与跨 scope 信息隔离：workRole 看不到 privateRole 与无归属 Shift
      const initialList = await shiftList.handler(workCaller, {}) as any;
      expect(initialList.shifts).toEqual([]);
      await expect(shiftHistory.handler(workCaller, { id: privateJob.id })).rejects.toThrow("找不到属于当前角色");
      await expect(shiftHistory.handler(workCaller, { id: globalJob.id })).rejects.toThrow("找不到属于当前角色");
      await expect(shiftUpdate.handler(workCaller, { id: privateJob.id, enabled: false })).rejects.toThrow("找不到属于当前角色");
      await expect(shiftRemove.handler(workCaller, { id: privateJob.id })).rejects.toThrow("找不到属于当前角色");
      await expect(shiftRun.handler(workCaller, { id: privateJob.id })).rejects.toThrow("找不到属于当前角色");

      // 2. 禁止指定其他 role_id、禁止 delivery="main"、禁止目录越界与软链逃逸
      await expect(shiftCreate.handler(workCaller, {
        name: "越权建单",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
        role_id: privateRole.id,
      })).rejects.toThrow("只能为自己");

      await expect(shiftCreate.handler(workCaller, {
        name: "刷屏任务",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
        delivery: "main",
      })).rejects.toThrow("不支持 main");

      await expect(shiftCreate.handler(workCaller, {
        name: "跨目录",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
        dir: privateDir,
      })).rejects.toThrow("已授权的工作目录内");

      await expect(shiftCreate.handler(workCaller, {
        name: "软链逃逸",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
        dir: escapeLink,
      })).rejects.toThrow("已授权的工作目录内");

      // 无固定目录的领域角色：显式传 dir 被拒，省略 dir 正常创建
      await expect(shiftCreate.handler(domainCaller, {
        name: "领域显式目录",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "45 8 * * *",
        dir: workDir,
      })).rejects.toThrow("未绑定固定工作目录");

      const domainCreated = await shiftCreate.handler(domainCaller, {
        id: "ttc-std-daily-audit",
        name: "标准巡检每日复核",
        prompt: "执行昨日服务标准巡检深度复核",
        schedule_kind: "cron",
        cron_expr: "45 8 * * *",
        tz: "Asia/Shanghai",
      }) as any;
      expect(domainCreated.ok).toBe(true);
      expect(domainCreated.job.roleId).toBe(domainRole.id);
      expect(domainCreated.job.dir).toBeUndefined();
      expect(domainCreated.job.delivery).toBe("announce");

      // 3. 最小触发间隔校验（every / cron / 6段秒级 cron / dates）
      expect(minScheduleIntervalMs({ kind: "cron", expr: "*/5 * * * *", tz: "Asia/Shanghai" })).toBe(TASK_MIN_SHIFT_INTERVAL_MS);
      expect(minScheduleIntervalMs({ kind: "cron", expr: "*/2 * * * *", tz: "Asia/Shanghai" })).toBe(2 * 60_000);
      await expect(shiftCreate.handler(workCaller, {
        name: "高频 every",
        prompt: "x",
        schedule_kind: "every",
        every_ms: 60_000,
      })).rejects.toThrow("不得短于 5 分钟");
      await expect(shiftCreate.handler(workCaller, {
        name: "高频 cron",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "*/2 * * * *",
      })).rejects.toThrow("不得短于 5 分钟");
      await expect(shiftCreate.handler(workCaller, {
        name: "秒级 cron",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "*/30 * * * * *",
      })).rejects.toThrow("不得短于 5 分钟");
      await expect(shiftCreate.handler(workCaller, {
        name: "高频 dates",
        prompt: "x",
        schedule_kind: "dates",
        dates: ["2026-12-09T09:00:00+08:00", "2026-12-09T09:02:00+08:00"],
      })).rejects.toThrow("不得短于 5 分钟");

      // 4. 正常 CRUD + 子目录规范化 + 手动触发 + 历史查询 + fyi 留痕通知
      const created = await shiftCreate.handler(workCaller, {
        name: "子目录巡检",
        prompt: "每 5 分钟检查一次",
        schedule_kind: "every",
        every_ms: TASK_MIN_SHIFT_INTERVAL_MS,
        dir: workSubDir,
      }) as any;
      expect(created.ok).toBe(true);
      expect(created.job.roleId).toBe(workRole.id);
      expect(created.job.dir).toBe(realpathSync(workSubDir));

      const afterList = await shiftList.handler(workCaller, {}) as any;
      expect(afterList.shifts.map((s: any) => s.id)).toEqual([created.shift_id]);

      // 禁止通过 update 修改归属角色或升级成 delivery="main"
      await expect(shiftUpdate.handler(workCaller, { id: created.shift_id, role_id: privateRole.id })).rejects.toThrow("不能修改 Shift 的归属角色");
      await expect(shiftUpdate.handler(workCaller, { id: created.shift_id, role_id: "" })).rejects.toThrow("不能修改 Shift 的归属角色");
      await expect(shiftUpdate.handler(workCaller, { id: created.shift_id, delivery: "main" })).rejects.toThrow("不支持 main");

      // 允许修改自身任务并清空 dir 回退默认目录
      const updated = await shiftUpdate.handler(workCaller, {
        id: created.shift_id,
        name: "子目录巡检（已调频）",
        dir: "",
        schedule_kind: "cron",
        cron_expr: "*/10 * * * *",
        delivery: "silent",
      }) as any;
      expect(updated.ok).toBe(true);
      expect(svc.get(created.shift_id)!.dir).toBeUndefined();
      expect(svc.get(created.shift_id)!.delivery).toBe("silent");

      const ran = await shiftRun.handler(workCaller, { id: created.shift_id }) as any;
      expect(ran.ok).toBe(true);
      expect(manualRuns).toBe(1);

      const hist = await shiftHistory.handler(workCaller, { id: created.shift_id }) as any;
      expect(hist.ok).toBe(true);
      expect(hist.runs).toHaveLength(1);
      expect(hist.runs[0].summary).toBe(`ran:${created.shift_id}`);

      // 5. Shift 触发轮次中严禁递归写/删/触发
      const insideShiftCaller = makeCaller(workRole, { shiftJobId: created.shift_id });
      await expect(shiftCreate.handler(insideShiftCaller, {
        name: "递归任务",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
      })).rejects.toThrow("严禁递归");
      await expect(shiftUpdate.handler(insideShiftCaller, { id: created.shift_id, enabled: false })).rejects.toThrow("严禁递归");
      await expect(shiftRemove.handler(insideShiftCaller, { id: created.shift_id })).rejects.toThrow("严禁递归");
      await expect(shiftRun.handler(insideShiftCaller, { id: created.shift_id })).rejects.toThrow("严禁递归");

      // 6. 非活跃 / 只读 consult 轮次禁止写入，但仍允许只读 shift_list
      guardError = new Error("当前是只读问题轮次，不能派发任务。");
      await expect(shiftCreate.handler(workCaller, {
        name: "只读轮次建单",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
      })).rejects.toThrow("只读问题轮次");
      expect(((await shiftList.handler(workCaller, {})) as any).shifts).toHaveLength(1);
      guardError = null;

      // 7. 单角色数量上限校验（10 条）
      for (let i = 2; i <= TASK_MAX_SHIFTS_PER_ROLE; i++) {
        await shiftCreate.handler(workCaller, {
          name: `定时任务-${i}`,
          prompt: `check-${i}`,
          schedule_kind: "cron",
          cron_expr: "0 9 * * *",
        });
      }
      await expect(shiftCreate.handler(workCaller, {
        name: "超出配额",
        prompt: "x",
        schedule_kind: "cron",
        cron_expr: "0 9 * * *",
      })).rejects.toThrow(`最多保留 ${TASK_MAX_SHIFTS_PER_ROLE} 条`);

      // 删除自己的任务后可正常释放名额
      const removed = await shiftRemove.handler(workCaller, { id: created.shift_id }) as any;
      expect(removed).toEqual({ ok: true, removed: true });
      expect(svc.get(created.shift_id)).toBeUndefined();

      // 审计通知均为 fyi，不打扰飞书
      expect(notices.length).toBeGreaterThanOrEqual(4);
      expect(notices.every((n) => n.opts?.source === "shift" && n.opts?.level === "fyi")).toBe(true);

      // 主助手 org-main 仍保留完整全局管理权限（不受普通角色限制）
      const orgList = await findAgentTool("shift_list", "org-main")!.handler(
        { mainTask: {} as WorkTask, sessionLive: true, kind: "org-main" },
        {},
      ) as any;
      expect(orgList.shifts.some((s: any) => s.id === privateJob.id)).toBe(true);
      expect(orgList.shifts.some((s: any) => s.id === domainCreated.shift_id)).toBe(true);
    } finally {
      useShiftToolsDepsForTest(null);
      useShiftServiceForTest(null);
    }
  });

  test("真实 /mcp/agent 网关：普通角色经 token 鉴权自助建 Shift，且空闲/只读 consult 轮与 Shift 递归轮被拦截", async () => {
    const root = makeTmp();
    const data = join(root, "data");
    const cfgDir = join(root, "cfg");
    mkdirSync(data, { recursive: true });
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ notify: { macos: false, lark: false } }));
    const script = `
      const { DATA } = await import("./util.ts"), { join } = await import("path"), { readFileSync } = await import("fs");
      const R = await import("./roles.ts"), D = await import("./dispatch.ts"), RM = await import("./agent-mcp.ts");
      const { shiftService } = await import("./shift/service.ts");
      R.useVaultForTest(join(DATA, "vault"), ["work", "private"]);
      R.createRole({ id: "owner-work", name: "工作角色", scope: "work" });
      R.createRole({ id: "owner-priv", name: "私人角色", scope: "private" });
      shiftService().create({ id: "priv-only", name: "私人排班", prompt: "x", schedule: { kind: "cron", expr: "0 9 * * *" }, roleId: "owner-priv" });
      D.addTask({ id: "task-work", roleId: "owner-work", roleScope: "work", roleName: "工作角色", mode: "agy-bg", engine: true, project: "w", projectDir: DATA, cwd: DATA, task: "建排班", status: "running", startedAt: new Date().toISOString() });
      const { createNewSessionService } = await import("./session-service.ts");
      const session = await createNewSessionService([DATA]).create({ taskId: "task-work", providerId: "agy", cwd: DATA, control: "ownward" }, { roots: [DATA], access: "workspace" });
      await (await import("./agent-tool-registry.ts")).loadAgentTools();
      RM.grantAgentTools(session.id, DATA, false, { kind: "task" });
      const { agentToolsFile } = await import("./agent-tools.ts");
      const token = JSON.parse(readFileSync(agentToolsFile(DATA, session.id), "utf8")).token;
      async function rpc(method, params) {
        const r = await RM.handleAgentMcp(new Request("http://localhost/mcp/agent", {
          method: "POST",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }));
        return await r.json();
      }
      const createArgs = { name: "shift_create", arguments: { id: "work-check", name: "工作巡检", prompt: "每天巡检", schedule_kind: "cron", cron_expr: "45 8 * * *" } };
      const idle = await rpc("tools/call", createArgs);
      const { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts");
      const bridge = new SessionRunnerBridgeStore(DATA);
      const consultCmd = bridge.reserve({ taskId: "task-work", sessionId: session.id, providerId: "agy", kind: "send-input", serializedInput: "q", clientMutationId: "consult:1" }).command;
      const consult = await rpc("tools/call", createArgs);
      bridge.advance(consultCmd.commandId, 0, true);
      const liveCmd = bridge.reserve({ taskId: "task-work", sessionId: session.id, providerId: "agy", kind: "send-input", serializedInput: "go", clientMutationId: "human:1" }).command;
      const created = await rpc("tools/call", createArgs);
      const listed = await rpc("tools/call", { name: "shift_list", arguments: {} });
      D.updateTask("task-work", { shiftJobId: "work-check" });
      const insideShift = await rpc("tools/call", { name: "shift_create", arguments: { name: "递归", prompt: "x", schedule_kind: "cron", cron_expr: "0 10 * * *" } });
      bridge.advance(liveCmd.commandId, 0, true);
      console.log(JSON.stringify({ idle, consult, created, listed, insideShift }));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...env, HOME: root, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: cfgDir, OWNWARD_SOURCE_ROOT: join(import.meta.dir, "../..") },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out.idle.result).toMatchObject({ isError: true });
    expect(out.consult.result).toMatchObject({ isError: true });
    expect(out.consult.result.content[0].text).toContain("只读问题");
    expect(out.created.result.isError).toBeUndefined();
    const createdBody = JSON.parse(out.created.result.content[0].text);
    expect(createdBody.ok).toBe(true);
    expect(createdBody.shift_id).toBe("work-check");
    expect(createdBody.job.roleId).toBe("owner-work");
    const listedBody = JSON.parse(out.listed.result.content[0].text);
    expect(listedBody.shifts.map((s: any) => s.id)).toEqual(["work-check"]);
    expect(out.insideShift.result).toMatchObject({ isError: true });
    expect(out.insideShift.result.content[0].text).toContain("严禁递归");
  });

  test("损坏的 shifts.json 显式报错且绝不静默清空覆盖原文件", async () => {
    const root = makeTmp();
    const file = join(root, "shifts.json");
    const svc = new ShiftService({ root });
    useShiftServiceForTest(svc);
    try {
      for (const bad of ["{corrupt-shifts", JSON.stringify({ version: 1 })]) {
        writeFileSync(file, bad, "utf8");
        expect(() => loadShifts(root)).toThrow(/shifts\.json/);
        expect(() => svc.create({
          name: "不应覆盖",
          prompt: "x",
          schedule: { kind: "every", everyMs: 60_000 },
        })).toThrow(/shifts\.json/);
        expect(() => svc.remove("any-id")).toThrow(/shifts\.json/);

        const getRes = await routeShifts(
          new Request("http://127.0.0.1:4517/api/shifts"),
          new URL("http://127.0.0.1:4517/api/shifts"),
          { dataRoot: root },
        );
        expect(getRes?.status).toBe(500);
        expect((await getRes!.json() as { ok: boolean }).ok).toBe(false);
        expect(readFileSync(file, "utf8")).toBe(bad);
      }
    } finally {
      useShiftServiceForTest(null);
    }
  });
});

test("今日排班取本地日界，保留凌晨记录、排除次日零点，间隔计划从真实下次运行起算", () => {
  const root = makeTmp();
  const nowMs = Date.parse("2026-12-22T04:00:00Z");
  const svc = new ShiftService({ root, now: () => nowMs });
  svc.create({ name: "巡检", prompt: "巡检", schedule: { kind: "every", everyMs: 12 * 3600_000 } });
  const saved = svc.list();
  saved[0]!.state.nextRunAtMs = Date.parse("2026-12-22T09:04:00Z");
  saved[0]!.recentRuns = ["2026-12-21T15:59:00Z", "2026-12-21T16:00:00Z", "2026-12-22T16:00:00Z"]
    .map(scheduledFor => ({ scheduledFor, runAt: scheduledFor, status: "ok" }));
  saveShifts(saved, root);
  const days = buildShiftCalendarOverview({ root, nowMs, from: "2026-12-22", days: 1, timezone: "Asia/Shanghai" });
  expect(days.entries.map(x => x.scheduledFor)).toEqual(["2026-12-21T16:00:00Z", "2026-12-22T09:04:00.000Z"]);
});

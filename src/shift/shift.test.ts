import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import { buildShiftCalendarOverview } from "./calendar.ts";
import { computeNextRunAtMs, ERROR_BACKOFF_MS } from "./schedule.ts";
import { PERSISTENT_ROTATE_TOKENS, ShiftService } from "./service.ts";
import { loadShifts, saveShifts } from "./store.ts";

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
});

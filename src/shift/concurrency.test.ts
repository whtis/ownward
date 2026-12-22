import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkTask } from "../dispatch.ts";
import { ShiftService, type ShiftServiceDeps } from "./service.ts";
import { loadShifts, saveShifts } from "./store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(overrides: ShiftServiceDeps = {}) {
  const root = mkdtempSync(join(tmpdir(), "ownward-shift-race-"));
  roots.push(root);
  let now = Date.parse("2026-12-17T01:00:00Z");
  const make = () => new ShiftService({
    root, now: () => now, tasks: () => [],
    launchIsolated: async (job) => ({ taskId: job.id, mutationId: "dispatch:" + job.id }),
    inspectOutcome: async () => ({ done: true, ok: true, summary: "完成" }),
    announce: async () => {}, postMain: async () => {}, ...overrides,
  });
  const svc = make(), other = make();
  const create = (id: string) => svc.create({
    id, name: id, prompt: id, schedule: { kind: "every", everyMs: 60_000, anchorMs: now },
  });
  return { root, svc, other, create, advance: () => { now += 60_000; } };
}

test("派发中另一入口不能重发同一排班，其他排班仍能运行，编辑与新增不丢", async () => {
  const gate = Promise.withResolvers<void>();
  const launches: string[] = [];
  const { svc, other, create } = setup({
    launchIsolated: async ({ id }) => {
      launches.push(id);
      if (launches.length === 1) await gate.promise;
      return { taskId: id, mutationId: "dispatch:" + id };
    },
  });
  create("job1");
  const first = svc.runNow("job1");
  const second = other.runNow("job1").then(() => "重复执行", (e) => e.message);
  create("job2");
  await other.runNow("job2");
  other.update("job1", { enabled: false, prompt: "已修改" });
  gate.resolve();
  await first;
  expect(await second).toContain("正在执行");
  expect(launches).toEqual(["job1", "job2"]);
  expect(svc.get("job1")).toMatchObject({ enabled: false, prompt: "已修改", state: { runningTaskId: "job1", nextRunAtMs: null } });
  expect(svc.get("job2")?.state.runningTaskId).toBe("job2");
});

test("同轮前一项派发时停掉后一项，tick 不沿用旧快照，删后同 ID 重建不接收旧结果", async () => {
  const fired: string[] = [];
  const { svc, other, create, advance } = setup({
    launchIsolated: async ({ id }) => {
      fired.push(id);
      if (id === "one") {
        other.update("two", { enabled: false });
        other.remove("one");
        create("one");
        other.update("one", { name: "替代项" });
      }
      return { taskId: id, mutationId: id, immediateResult: { ok: true } };
    },
  });
  create("one"); create("two"); advance();
  await svc.tick();
  expect(fired).toEqual(["one"]);
  expect(svc.get("two")?.enabled).toBe(false);
  expect(svc.get("one")).toMatchObject({ name: "替代项", recentRuns: [] });
});

test("两个对账者只结算和通知一次，检查期间的编辑及新建仍在", async () => {
  const gate = Promise.withResolvers<void>();
  let inspects = 0, deliveries = 0;
  const { svc, other, create } = setup({
    inspectOutcome: async () => {
      if (++inspects === 1) await gate.promise;
      return { done: true, ok: true, summary: "完成" };
    },
    announce: async () => { deliveries++; },
  });
  create("one");
  await svc.runNow("one");
  const slow = svc.reconcileRunning();
  other.update("one", { name: "新名称", enabled: false });
  create("two");
  await other.reconcileRunning();
  gate.resolve();
  await slow;
  expect(deliveries).toBe(1);
  expect(svc.get("one")).toMatchObject({ name: "新名称", enabled: false, state: { lastStatus: "ok" } });
  expect(svc.get("two")).toBeDefined();
});

test("派发失败也释放占用，保留派发期间对其他规则的删除", async () => {
  const { svc, other, create } = setup({
    launchIsolated: async () => { other.remove("two"); throw new Error("派发失败"); },
  });
  create("one"); create("two");
  await expect(svc.runNow("one")).rejects.toThrow("派发失败");
  expect(svc.get("two")).toBeUndefined();
  expect(svc.get("one")?.state).toMatchObject({ runningMutationId: null, lastStatus: "error" });
  expect(svc.get("one")?.recentRuns.map((r) => r.status)).toEqual(["error"]);
});

test("持久会话发送中崩溃，重启后手动试跑仍保留一次性正式排期", async () => {
  const gate = Promise.withResolvers<void>();
  const { root, svc, other } = setup({
    tasks: () => [{ id: "reused" } as WorkTask],
    contextTokensOf: () => 0,
    sendPersistent: async (taskId, _job, _prompt, mutationId) => {
      await gate.promise;
      return { taskId, mutationId: mutationId! };
    },
  });
  const job = svc.create({ name: "明天执行", prompt: "检查", sessionTarget: "persistent",
    schedule: { kind: "at", at: "2026-12-18T01:00:00Z" } });
  const jobs = loadShifts(root);
  jobs[0]!.state.persistentTaskId = "reused";
  saveShifts(jobs, root);
  const slow = svc.runNow(job.id);
  const disk = loadShifts(root);
  // 模拟派发者在收到回执前退出。
  Object.assign(disk[0]!.state, { dispatchingPid: 2_147_483_647 });
  saveShifts(disk, root);
  await other.reconcileRunning();
  gate.resolve();
  await expect(slow).rejects.toThrow("排班已变更");
  expect(svc.get(job.id)?.state.nextRunAtMs).toBe(job.state.nextRunAtMs);
  expect(svc.get(job.id)?.recentRuns).toMatchObject([{ status: "ok", manual: true }]);
});

test("改期和换角色对下轮生效，旧执行不删除新计划、不复用旧会话、不改变静默投递", async () => {
  const notices: string[] = [];
  const { svc, other, advance } = setup({ announce: async (title) => { notices.push(title); } });
  const job = svc.create({ name: "原计划", prompt: "旧", sessionTarget: "persistent", roleId: "first",
    delivery: "silent", schedule: { kind: "at", at: "2026-12-17T01:01:00Z" } });
  advance();
  await svc.tick();
  const next = other.update(job.id, { name: "新计划", roleId: "second", delivery: "announce",
    schedule: { kind: "at", at: "2026-12-17T02:00:00Z" } });
  await svc.reconcileRunning();
  expect(notices).toEqual([]);
  expect(svc.get(job.id)).toMatchObject({ name: "新计划", enabled: true,
    state: { nextRunAtMs: next.state.nextRunAtMs, persistentTaskId: null, runningTaskId: null } });
});

test("旧轮检查前切换持久会话的工作目录，不把旧任务号带给新目录", async () => {
  const { svc } = setup();
  const job = svc.create({ name: "巡检", prompt: "任务", dir: "/a", sessionTarget: "persistent",
    schedule: { kind: "every", everyMs: 60_000 } });
  await svc.runNow(job.id);
  expect(svc.get(job.id)?.state.persistentTaskId).toBe(job.id);
  svc.update(job.id, { dir: "/b" });
  await svc.reconcileRunning();
  expect(svc.get(job.id)?.state.persistentTaskId).toBeNull();
});

test("独立会话派发仅按本轮标识找回已登记的任务，缺少旧版未保留的进程号也能恢复", async () => {
  const tasks: WorkTask[] = [];
  const inspected: string[] = [];
  const { root, other, create } = setup({
    tasks: () => tasks,
    inspectOutcome: async (_, id) => { inspected.push(id); return { done: true, ok: true }; },
  });
  create("job");
  const jobs = loadShifts(root);
  const at = Date.parse("2026-12-17T01:00:00Z"), runAt = new Date(at).toISOString();
  Object.assign(jobs[0]!.state, { runningAtMs: at, runningMutationId: "shift:job:current", runningScheduledFor: runAt });
  jobs[0]!.recentRuns.push({ runAt, scheduledFor: runAt, status: "running", manual: true });
  saveShifts(jobs, root);
  for (const id of ["older", "current"]) tasks.push({ id, shiftJobId: "job", shiftRunId: "shift:job:" + id } as WorkTask);
  expect(await other.reconcileRunning()).toBe(1);
  expect(inspected).toEqual(["dispatch:current"]);
  expect(other.get("job")?.recentRuns).toMatchObject([{ status: "ok", taskId: "current", manual: true }]);
});

test("启动时写锁正忙，保留启动重试，stop 可取消", () => {
  const { svc, root, create } = setup();
  create("job");
  const lock = join(root, ".locks", "shifts.write.lock");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
  try {
    expect(() => svc.start()).not.toThrow();
    expect((svc as any).timer).toBeTruthy();
    svc.stop();
    expect((svc as any).timer).toBeNull();
  } finally {
    unlinkSync(lock);
    svc.stop();
  }
});

test("升级前正在执行的一次性排班改为周期后，旧轮不会删除新计划，周期首次成功仍保留", async () => {
  const { svc, root, advance } = setup();
  const job = svc.create({ name: "旧版本", prompt: "任务", schedule: { kind: "at", at: "2026-12-17T01:01:00Z" } });
  advance();
  await svc.tick();
  const jobs = loadShifts(root);
  delete jobs[0]!.state.runningConfig;
  saveShifts(jobs, root);
  svc.update(job.id, { schedule: { kind: "every", everyMs: 60_000 } });
  await svc.reconcileRunning();
  advance();
  expect(await svc.tick()).toBe(1);
  await svc.reconcileRunning();
  expect(svc.get(job.id)?.recentRuns.map((run) => run.status)).toEqual(["ok", "ok"]);
});

test("一条排班的结果暂时不可读，不阻断其他到期排班", async () => {
  const { svc, create, advance } = setup({ inspectOutcome: async () => { throw new Error("读取超时"); } });
  create("bad"); create("next");
  await svc.runNow("bad");
  advance();
  expect(await svc.tick()).toBe(1);
  expect(svc.get("bad")?.state.runningTaskId).toBe("bad");
  expect(svc.get("next")?.state.runningTaskId).toBe("next");
});

test("残缺或重复的排班行会阻止覆盖，原文件留给恢复", () => {
  const { root, svc, create } = setup();
  const job = create("first");
  const path = join(root, "shifts.json");
  for (const invalid of [null, { name: "缺少 id" }, job]) {
    const input = JSON.stringify({ version: 1, jobs: [job, invalid] });
    writeFileSync(path, input);
    expect(() => svc.update(job.id, { enabled: false })).toThrow(/shifts.json/);
    expect(readFileSync(path, "utf8")).toBe(input);
  }
});

test("首轮回执未知按已落盘的任务查询，不能重发或立即算失败", async () => {
  const tasks: WorkTask[] = [];
  const { svc, create, advance } = setup({
    tasks: () => tasks,
    launchIsolated: async (job) => {
      tasks.push({ id: "existing", shiftJobId: job.id, shiftRunId: job.state.runningMutationId } as WorkTask);
      throw Object.assign(new Error("回执未知"), { outcomeUnknown: true });
    },
    inspectOutcome: async (taskId, mutationId) => ({
      done: true, ok: taskId === "existing" && mutationId === "dispatch:existing",
    }),
  });
  create("job");
  advance();
  await svc.tick();
  expect(svc.get("job")?.state.runningTaskId).toBe("existing");
  await svc.tick();
  expect(tasks).toHaveLength(1);
  expect(svc.get("job")?.recentRuns.map((r) => r.status)).toEqual(["ok"]);
});

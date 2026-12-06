// A6（W8）：同一任务 reap 多次（流水线每段 / 接力每轮 / daemon 重启后再 reap）只出一条「编码任务结束」
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { mutateTasksAt, type WorkTask } from "./dispatch.ts";
import { markTaskRunAccepted } from "./kernel/task-status.ts";
import { announceTaskEnd, endNoticeDue, endOutcome } from "./task-end-notice.ts";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function store() {
  const root = mkdtempSync(join(tmpdir(), "ownward-end-notice-")); roots.push(root);
  const task: WorkTask = { id: "20261103-s49e", project: "p2-sandbox", projectDir: "/x", cwd: "/x", task: "给 sum.ts 加一个 multiply(a, b) 函数", mode: "claude-bg", engine: true, startedAt: "2026-11-03T08:51:29.282Z", status: "running" };
  mutateTasksAt(root, () => [task]);
  const read = (): WorkTask => JSON.parse(readFileSync(join(root, "tasks.json"), "utf8"))[0];
  const mark = (id: string, patch: Partial<WorkTask>) => mutateTasksAt(root, (ts) => { Object.assign(ts.find((t) => t.id === id)!, patch); return ts; });
  // 一次 reap：Runner 一个新 run 收尾 → reapExited 从磁盘读出任务、补上退出码交给 daemon
  const reap = (exitCode: number, runId: string): WorkTask => { mark("20261103-s49e", { status: "exited", exitCode, runId }); return read(); };
  return { root, read, mark, reap };
}

describe("announceTaskEnd", () => {
  test("同一任务 reap 两次（流水线下一段收尾）只出一条 feed；重读磁盘（daemon 重启）后也不重发", async () => {
    const s = store(), feed: string[] = [];
    const send = (t: WorkTask) => async () => { feed.push(`✅ 编码任务结束 [${t.project}] ${t.task}`); };
    let t = s.reap(0, "run-1");
    expect(await announceTaskEnd(t, send(t), s.mark)).toBe(true);
    t = s.reap(0, "run-2");                       // 下一段（实现 → 自测）又一个 run 收尾
    expect(await announceTaskEnd(t, send(t), s.mark)).toBe(false);
    t = s.reap(0, "run-3");                       // 重启后从 tasks.json 重新读出来的任务
    expect(await announceTaskEnd(t, send(t), s.mark)).toBe(false);
    expect(feed).toHaveLength(1);
    expect(s.read().endNotice).toMatchObject({ ok: true, exitCode: 0 });
  });
  test("结果翻了才是新消息：成功播过之后失败要再播一次（不许假成功），之后同样的失败不再播", async () => {
    const s = store(), feed: number[] = [];
    for (const [code, run] of [[0, "a"], [1, "b"], [1, "c"], [0, "d"]] as const) {
      const t = s.reap(code, run);
      await announceTaskEnd(t, async () => { feed.push(code); }, s.mark);
    }
    expect(feed).toEqual([0, 1, 0]);
  });
  test("send 抛错、mark 抛错（TASKS_WRITE_BUSY）都只记日志，不往外抛——reap 循环后面的失败行动卡照开", async () => {
    const s = store(), t = s.reap(1, "a"), logs: string[] = [];
    await expect(announceTaskEnd(t, async () => { throw new Error("feed 写不进"); }, s.mark, { log: (m) => logs.push(m) })).resolves.toBe(true);
    expect(endNoticeDue(s.read())).toBe(false);   // 先落盘：发送失败也不会下一轮再刷一条
    const busy = () => { throw Object.assign(new Error("tasks.json 正忙"), { code: "TASKS_WRITE_BUSY" }); };
    const t2 = { ...s.reap(0, "b") };
    await expect(announceTaskEnd(t2, async () => {}, busy, { log: (m) => logs.push(m) })).resolves.toBe(true);
    expect(logs.map((l) => l.replace(/：.*/, ""))).toEqual(["task-end [20261103-s49e] 播报失败", "task-end [20261103-s49e] 结束标记没落盘（可能重复播一次）"]);
    // daemon 的 reap 循环：播报（无论成败）之后才开 task-fail 行动卡，announceTaskEnd 不抛就不会把它挡掉
    const daemon = readFileSync(join(import.meta.dir, "daemon.ts"), "utf8");
    expect(daemon.indexOf("announceTaskEnd(t,")).toBeLessThan(daemon.indexOf("applyTaskOutcome(t)"));
    expect(daemon).toContain("try { await reapOne(t); } catch");
  });
  test("续跑新 turn（markTaskRunAccepted）：清空 endedAt/exitCode 但保留 endNotice 作为跨轮去重水位，仅结果翻转才再播", async () => {
    const s = store(), feed: boolean[] = [];
    let t = s.reap(0, "run-1");
    expect(await announceTaskEnd(t, async (ok) => { feed.push(ok); }, s.mark)).toBe(true);
    expect(s.read()).toMatchObject({ status: "exited", exitCode: 0, endNotice: { ok: true, exitCode: 0 } });

    // 续跑 Run 2：任务恢复 running、清空旧 endedAt/exitCode，刻意保留 endNotice 避免 Run 2 正常结束时重复刷屏
    markTaskRunAccepted(s.root, "20261103-s49e", { commandId: "cmd-2", runId: "run-2" });
    const mid = s.read();
    expect(mid.status).toBe("running");
    expect(mid.endedAt).toBeUndefined();
    expect(mid.exitCode).toBeUndefined();
    expect(mid.endNotice).toMatchObject({ ok: true, exitCode: 0 });

    // Run 2 正常结束（exitCode 0）→ 不重复播；Run 3 失败（exitCode 1）→ 结果翻转，重新播报
    t = s.reap(0, "run-2");
    expect(await announceTaskEnd(t, async (ok) => { feed.push(ok); }, s.mark)).toBe(false);
    markTaskRunAccepted(s.root, "20261103-s49e", { commandId: "cmd-3", runId: "run-3" });
    t = s.reap(1, "run-3");
    expect(await announceTaskEnd(t, async (ok) => { feed.push(ok); }, s.mark)).toBe(true);
    expect(feed).toEqual([true, false]);
    expect(s.read().endNotice).toMatchObject({ ok: false, exitCode: 1 });
  });
});

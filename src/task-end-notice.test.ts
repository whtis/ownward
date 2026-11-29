// A6（W8）：同一任务 reap 多次（流水线每段 / 接力每轮 / daemon 重启后再 reap）只出一条「编码任务结束」
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { mutateTasksAt, type WorkTask } from "./dispatch.ts";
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
  return { read, mark, reap };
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
    expect(daemon.indexOf("announceTaskEnd(t,")).toBeLessThan(daemon.indexOf("applyTaskOutcome(t,"));
    expect(daemon).toContain("try { await reapOne(t); } catch");
  });
});

describe("流水线任务：没到终态不算结束（M2）", () => {
  const pl = (status: string) => ({ status, runs: [], route: "code" } as any);
  test("一段收尾（running / waiting）不播；到终态播一次；终态后再 reap（重启打断报退出码 1）不算翻转", async () => {
    const s = store(), feed: boolean[] = [];
    const send = async (ok: boolean) => { feed.push(ok); };
    for (const [status, code] of [["running", 0], ["running", 0], ["waiting", 0], ["done", 0], ["done", 1]] as const) {
      s.mark("20261103-s49e", { pipeline: pl(status) } as any);
      await announceTaskEnd(s.reap(code, `r-${status}-${code}`), send, s.mark);
    }
    expect(feed).toEqual([true]);
    expect(endOutcome({ pipeline: pl("stopped"), exitCode: 0 } as any)).toBe(false);
    expect(endOutcome({ pipeline: pl("answered"), exitCode: 1 } as any)).toBe(true);
    expect(endOutcome({ pipeline: pl("running"), exitCode: 0 } as any)).toBeNull();
    expect(endOutcome({ exitCode: 1 } as any)).toBe(false);
  });
  test("停下（stopped）后从这一段重来、最后做完：终态结果翻了，再播一次", async () => {
    const s = store(), feed: boolean[] = [];
    for (const status of ["stopped", "running", "done"]) {
      s.mark("20261103-s49e", { pipeline: pl(status) } as any);
      await announceTaskEnd(s.reap(0, `r-${status}`), async (ok) => { feed.push(ok); }, s.mark);
    }
    expect(feed).toEqual([false, true]);
  });
});

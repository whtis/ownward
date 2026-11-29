import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendLedger, readLedger, sweepRequests } from "../agent-mcp.ts";
import type { WorkTask } from "../dispatch.ts";
import { dispatchTaskTool, ensureOrgMain, useOrgMainDepsForTest } from "../org-main.ts";
import {
  debatePlanTool,
  delegateWorkerTool,
  dispatchLineTool,
  listTopicsTool,
  reportTopicTool,
  useOrchestratorDepsForTest,
  type OrchestratorToolDeps,
} from "./tools.ts";
import { createTopic, getTopic } from "./topics.ts";
import { deliverPendingWakeups } from "./wakeup.ts";
import { verifyWorkerTask } from "./watcher.ts";

const roots: string[] = [];
const makeTmp = () => {
  const r = mkdtempSync(join(tmpdir(), "ownward-orch-"));
  roots.push(r);
  return r;
};

afterEach(() => {
  useOrchestratorDepsForTest(null);
  useOrgMainDepsForTest(null);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe("Topic × Master 总管操盘手闭环（Phase 3）", () => {
  test("全链路：dispatch_line 开专题 -> delegate_worker 派子任务 -> deliverPending 自动核验并唤醒 Master -> debate_plan 双脑卡片 -> report_topic 结案拦截与放行", async () => {
    const root = makeTmp();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    for (const args of [["init", "-q"], ["-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "--allow-empty", "-qm", "base"]]) {
      expect(Bun.spawnSync(["git", "-C", repo, ...args]).exitCode).toBe(0);
    }
    const baseHead = Bun.spawnSync(["git", "-C", repo, "rev-parse", "HEAD"]).stdout.toString().trim();

    const tasks: WorkTask[] = [];
    const orgTask: WorkTask = {
      id: "org-today", project: "vault", projectDir: root, cwd: root, task: "主会话",
      mode: "agy-bg", engine: true, kind: "org-main", startedAt: new Date().toISOString(), status: "exited", exitCode: 0,
    };
    tasks.push(orgTask);

    const wokenMessages: { taskId: string; text: string }[] = [];
    const notices: string[] = [];
    const grantedMasters: string[] = [];
    let seq = 0;

    const deps: OrchestratorToolDeps = {
      root,
      tasks: () => tasks,
      roles: () => [], // 模拟 Day-1 零角色开箱状态！
      guard: async () => {},
      startMaster: async (input) => {
        const t: WorkTask = {
          id: `master-${++seq}`, project: "repo", projectDir: repo, cwd: repo, task: input.prompt,
          mode: "agy-bg", engine: true, status: "running", startedAt: new Date().toISOString(), mainRequestId: input.mainRequestId,
        };
        tasks.push(t);
        return t;
      },
      grantMaster: async (tid) => { grantedMasters.push(tid); },
      startWorker: async (input) => {
        const t: WorkTask = {
          id: `worker-${++seq}`, project: "repo", projectDir: input.dir, cwd: input.dir, task: input.prompt,
          mode: "claude-bg", engine: true, status: "running", startedAt: new Date().toISOString(), startHead: baseHead,
          mainRequestId: input.mainRequestId,
          delegation: { parentTaskId: input.parentTaskId, rootTaskId: input.parentTaskId, depth: 1, purpose: "work" },
        };
        tasks.push(t);
        return t;
      },
      sendToTask: async (taskId, text) => { wokenMessages.push({ taskId, text }); return { queued: false }; },
      postAssistantNotice: async (text) => { notices.push(text); },
      debateDeps: {
        askCritic: async () => ({
          verdict: "revise",
          risks: ["缺少并发写锁会导致 topics.json 覆盖"],
          improvements: ["改用 pid+uuid 临时文件原子 rename"],
          finalPlan: "采用原子写入 + 2 层深度硬限。",
        }),
      },
    };
    useOrchestratorDepsForTest(deps);

    // 1. 总管在 0 角色状态下通过 dispatch_line 直接按目录开出 Topic × Master
    const opened: any = await dispatchLineTool(
      { mainTask: orgTask, kind: "org-main", sessionLive: true },
      { title: "重构支付回调幂等", goal: "实现回调签名校验与幂等落库，并补齐单测", master_role: "none", dir: repo },
    );
    expect(opened.topic_id).toMatch(/^tp-/);
    expect(opened.master_role).toBe("none");
    expect(grantedMasters).toEqual([opened.master_task_id]);

    const masterTask = tasks.find((t) => t.id === opened.master_task_id)!;
    const masterCaller = { mainTask: masterTask, kind: "topic-master" as const, sessionLive: true };

    // 2. Master 调用内联双脑论证 debate_plan，直接生成 Markdown 论证摘要卡并挂入 Topic
    const debate: any = await debatePlanTool(masterCaller, {
      question: "幂等键存 Redis 还是唯一索引？",
      proposal: "先落库唯一索引兜底，不引入额外组件",
    });
    expect(debate.verdict).toBe("revise");
    expect(notices[0]).toContain("双脑论证");
    expect(getTopic(opened.topic_id, root)?.debates).toHaveLength(1);

    // 3. Master 委派一线 Worker 执行
    const delegated: any = await delegateWorkerTool(masterCaller, {
      instruction: "实现幂等校验并提交 git commit",
      request_key: "impl-idempotency",
      engine: "claude",
    });
    expect(delegated.worker_task_id).toBe("worker-2");
    expect(getTopic(opened.topic_id, root)?.status).toBe("verifying");

    // 4. 模拟 Worker 先留下冲突标记并退出：Watcher 识别出冲突，阻止草率结案！
    const workerTask = tasks.find((t) => t.id === delegated.worker_task_id)!;
    writeFileSync(join(repo, "handler.ts"), "<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> feat\n");
    workerTask.status = "exited";
    workerTask.exitCode = 0;

    appendLedger({
      ev: "reported", id: delegated.request_id, outcome: "done",
      report: "已完成代码修改", title: "幂等实现", at: new Date().toISOString(),
    }, root);
    const reported = readLedger(root).filter((r) => r.id === delegated.request_id);
    const woken = await deliverPendingWakeups(reported, {
      root,
      tasks: () => tasks,
      send: async (tid, input) => { wokenMessages.push({ taskId: tid, text: input.text }); return { queued: false }; },
    });
    expect(woken).toBe(1);
    expect(wokenMessages[0]!.taskId).toBe(masterTask.id);
    expect(wokenMessages[0]!.text).toContain("客观核验（Watcher）：未通过");
    expect(wokenMessages[0]!.text).toContain("handler.ts");

    // Master 若强行不带 force 调 report_topic(done)，被 Watcher 门禁拦截！
    await expect(reportTopicTool(masterCaller, { status: "done", summary: "假装做完了" }))
      .rejects.toThrow("冲突");

    // 5. 修复冲突并真实 git commit 后，Watcher 核验通过，report_topic 顺利结案！
    writeFileSync(join(repo, "handler.ts"), "export const verifyCallback = () => true;\n");
    expect(Bun.spawnSync(["git", "-C", repo, "add", "handler.ts"]).exitCode).toBe(0);
    expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@e.invalid", "commit", "-qm", "feat: callback"]).exitCode).toBe(0);
    const cleanReceipt = await verifyWorkerTask(workerTask);
    expect(cleanReceipt.passed).toBe(true);
    expect(cleanReceipt.gitClean).toBe(true);
    expect(cleanReceipt.commitsAhead).toBe(1);

    // 更新核验记录并结案
    await (await import("./tools.ts")).verifyWorkerTool(masterCaller, { task_id: workerTask.id });
    const doneRes: any = await reportTopicTool(masterCaller, {
      status: "done",
      summary: "已完成回调幂等校验与提交核验（新增 1 commit，工作区干净）。",
    });
    expect(doneRes.status).toBe("done");
    expect(getTopic(opened.topic_id, root)?.status).toBe("done");
    expect(notices.at(-1)).toContain("专题结案");

    const listed: any = await listTopicsTool({ mainTask: orgTask, kind: "org-main", sessionLive: true }, { status: "done" });
    expect(listed.topics).toHaveLength(1);
    expect(listed.topics[0].verifications[0].passed).toBe(true);
  });

  test("TIS.ME 按日滚动会话 + Day-1 零角色 dispatch_task 直跑", async () => {
    const root = makeTmp();
    const list: WorkTask[] = [{
      id: "org-yesterday",
      project: "vault",
      projectDir: root,
      cwd: root,
      task: "昨日主会话",
      mode: "claude-bg",
      engine: true,
      kind: "org-main",
      startedAt: "2020-01-01T01:00:00.000Z", // 跨日旧会话
      status: "exited",
      exitCode: 0,
    }];
    const dispatched: any[] = [];
    let createdSessions = 0;

    useOrgMainDepsForTest({
      root,
      tasks: () => list,
      addTask: (t) => { list.push(t); },
      removeTask: (id) => { const idx = list.findIndex((x) => x.id === id); if (idx >= 0) list.splice(idx, 1); },
      updateTask: (id, patch) => { const t = list.find((x) => x.id === id); if (t) Object.assign(t, patch); },
      vaultRoot: () => root,
      sessionOf: (id) => ({ id: `sess-${id}`, nativeRef: null }),
      commands: () => [],
      createSession: async ({ taskId }) => { createdSessions++; return { id: `sess-${taskId}` }; },
      grant: async () => {},
      roles: async () => [], // 0 角色
      dispatch: async (input) => {
        dispatched.push(input);
        const t: WorkTask = { id: "worker-zero-role", project: "demo", projectDir: root, cwd: root, task: input.prompt, mode: "agy-bg", engine: true, startedAt: new Date().toISOString(), status: "running" };
        list.push(t);
        return t;
      },
    });

    // 跨日自动轮转：昨日空闲 org-main 被标记 orgRetired，新建今日清爽会话
    const todayOrg = await ensureOrgMain();
    expect(todayOrg.id).not.toBe("org-yesterday");
    expect((list.find((t) => t.id === "org-yesterday") as any).orgRetired).toBe(true);
    expect(createdSessions).toBe(1);

    // Day-1 零角色直派：role="none" + dir 直接派发成功，无需先建角色！
    const res: any = await dispatchTaskTool(
      { mainTask: todayOrg, kind: "org-main", sessionLive: true },
      { role: "none", dir: root, instruction: "帮我初始化脚手架并跑通测试" },
    );
    expect(res.task_id).toBe("worker-zero-role");
    expect(res.role).toBe("none");
    expect(dispatched[0]).toMatchObject({ role: "none", dir: root });
  });

  test("未读 reported 记录经 deliverPendingWakeups 补发唤醒后标记已读，sweepRequests 不重复唤醒", async () => {
    const root = makeTmp();
    const masterTask: WorkTask = {
      id: "m-1", project: "p", projectDir: root, cwd: root, task: "Master",
      mode: "claude-bg", engine: true, startedAt: new Date().toISOString(), status: "exited",
    };
    const workerTask: WorkTask = {
      id: "w-1", project: "p", projectDir: root, cwd: root, task: "Worker",
      mode: "claude-bg", engine: true, startedAt: new Date().toISOString(), status: "exited", exitCode: 0,
    };
    createTopic({ title: "支付幂等", goal: "补索引", masterTaskId: masterTask.id, dir: root }, root);

    appendLedger({ ev: "requested", id: "req-reported-1", roleId: "core", mainTaskId: masterTask.id, kind: "start", text: "写单测", at: new Date().toISOString() }, root);
    appendLedger({ ev: "task", id: "req-reported-1", taskId: workerTask.id, mutationId: `dispatch:${workerTask.id}`, at: new Date().toISOString() }, root);
    appendLedger({ ev: "reported", id: "req-reported-1", outcome: "done", report: "单测已全部通过", at: new Date().toISOString() }, root);

    const wokenCalls: string[] = [];
    const unreadBefore = readLedger(root).filter((r) => r.outcome && !r.read);
    expect(unreadBefore.length).toBe(1);

    const count1 = await deliverPendingWakeups(unreadBefore, {
      root,
      tasks: () => [masterTask, workerTask],
      verify: async () => ({ taskId: workerTask.id, passed: true, gitClean: true, commitsAhead: 1, changedFiles: 2, conflictFiles: [], exitCode: 0, notes: [], verifiedAt: new Date().toISOString() }),
      send: async (_mid, input) => { wokenCalls.push(input.clientMutationId || ""); return { ok: true } as any; },
    });
    expect(count1).toBe(1);
    expect(wokenCalls).toEqual(["wakeup:req-reported-1"]);

    expect(readLedger(root).filter((r) => r.outcome && !r.read).length).toBe(0);
    await sweepRequests({
      tasks: () => [masterTask, workerTask],
      session: () => null,
      command: () => null,
      terminal: () => null,
      queued: () => false,
      state: async () => ({ messages: [] }),
    }, root);
    expect(wokenCalls.length).toBe(1);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { agentToolNamesFor, findAgentTool, loadAgentTools } from "../agent-tool-registry.ts";
import type { WorkTask } from "../dispatch.ts";
import { dispatchTaskTool, ensureOrgMain, useOrgMainDepsForTest } from "../org-main.ts";
import { debatePlanTool, useOrchestratorDepsForTest } from "./tools.ts";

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

describe("主会话编排与内联双脑论证", () => {
  test("debate_plan 仅对 org-main 注册可用，Topic 相关工具已彻底退役，且输出内联双脑卡片", async () => {
    await loadAgentTools();
    const orgTools = agentToolNamesFor("org-main");
    const taskTools = agentToolNamesFor("task");
    const roomTools = agentToolNamesFor("room-member");

    expect(orgTools).toContain("debate_plan");
    for (const retired of ["dispatch_line", "list_topics", "delegate_worker", "verify_worker", "report_topic"]) {
      expect(orgTools).not.toContain(retired);
      expect(taskTools).not.toContain(retired);
      expect(roomTools).not.toContain(retired);
    }
    expect(taskTools).not.toContain("debate_plan");
    expect(roomTools).not.toContain("debate_plan");
    expect(findAgentTool("debate_plan", "org-main")).toBeDefined();
    expect(findAgentTool("debate_plan", "task")).toBeUndefined();

    const root = makeTmp();
    const orgTask: WorkTask = {
      id: "org-today", project: "vault", projectDir: root, cwd: root, task: "主会话",
      mode: "agy-bg", engine: true, kind: "org-main", startedAt: new Date().toISOString(), status: "exited", exitCode: 0,
    };
    const notices: string[] = [];
    useOrchestratorDepsForTest({
      postAssistantNotice: async (text) => { notices.push(text); },
      debateDeps: {
        askCritic: async () => ({
          verdict: "revise",
          risks: ["缺少并发写锁会导致状态覆盖"],
          improvements: ["改用 pid+uuid 临时文件原子 rename"],
          finalPlan: "采用原子写入保证并发安全。",
        }),
      },
    });

    const debate: any = await debatePlanTool(
      { mainTask: orgTask, kind: "org-main", sessionLive: true },
      { question: "幂等键存 Redis 还是唯一索引？", proposal: "先落库唯一索引兜底，不引入额外组件" },
    );
    expect(debate.verdict).toBe("revise");
    expect(notices[0]).toContain("双脑论证");

    await expect(
      debatePlanTool({ mainTask: { ...orgTask, kind: undefined }, kind: "task", sessionLive: true }, { question: "q", proposal: "p" }),
    ).rejects.toThrow("仅限总管");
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
      startedAt: "2020-01-01T01:00:00.000Z",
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
      roles: async () => [],
      dispatch: async (input) => {
        dispatched.push(input);
        const t: WorkTask = { id: "worker-zero-role", project: "demo", projectDir: root, cwd: root, task: input.prompt, mode: "agy-bg", engine: true, startedAt: new Date().toISOString(), status: "running" };
        list.push(t);
        return t;
      },
    });

    const todayOrg = await ensureOrgMain();
    expect(todayOrg.id).not.toBe("org-yesterday");
    expect((list.find((t) => t.id === "org-yesterday") as any).orgRetired).toBe(true);
    expect(createdSessions).toBe(1);

    const res: any = await dispatchTaskTool(
      { mainTask: todayOrg, kind: "org-main", sessionLive: true },
      { role: "none", dir: root, instruction: "帮我初始化脚手架并跑通测试" },
    );
    expect(res.task_id).toBe("worker-zero-role");
    expect(res.role).toBe("none");
    expect(dispatched[0]).toMatchObject({ role: "none", dir: root });
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { agentToolNamesFor, findAgentTool, loadAgentTools, type ToolCaller } from "../agent-tool-registry.ts";
import type { WorkTask } from "../dispatch.ts";
import { dispatchTaskTool, ensureOrgMain, useOrgMainDepsForTest } from "../org-main.ts";
import { debatePlanTool, useOrchestratorDepsForTest } from "./tools.ts";

const roots: string[] = [];
const makeTmp = () => {
  const r = mkdtempSync(join(tmpdir(), "ownward-orch-"));
  roots.push(r);
  return r;
};

function mainCaller(mode: WorkTask["mode"]): ToolCaller {
  const root = makeTmp();
  return {
    kind: "org-main", sessionLive: true,
    mainTask: {
      id: "org-today", project: "vault", projectDir: root, cwd: root, task: "主会话",
      mode, engine: true, kind: "org-main", startedAt: new Date().toISOString(), status: "running",
    },
  };
}

const draft = { question: "幂等键存 Redis 还是唯一索引？", proposal: "使用唯一索引", context: "不引入额外组件" };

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
    expect(findAgentTool("debate_plan", "org-main")?.inputSchema).toMatchObject({
      properties: { critic_engine: { enum: ["agy", "codex", "claude"] } },
      required: ["question", "proposal"],
    });
    expect(findAgentTool("debate_plan", "task")).toBeUndefined();

    const notices: string[] = [];
    const calls: { prompt: string; engine: string }[] = [];
    useOrchestratorDepsForTest({
      postAssistantNotice: async (text) => { notices.push(text); },
      debateDeps: {
        ask: async (prompt, engine) => {
          calls.push({ prompt, engine });
          return { verdict: "revise", risks: ["可能跨租户冲突"], improvements: ["按租户隔离"], finalPlan: "用联合唯一索引。" };
        },
      },
    });

    for (const [mode, proposer, critic] of [["codex-bg", "codex", "agy"], ["agy-bg", "agy", "codex"]] as const) {
      const debate = await debatePlanTool(mainCaller(mode), draft);
      expect(debate).toMatchObject({ ok: true, verdict: "revise", summary: { proposerEngine: proposer, criticEngine: critic } });
      expect(calls.splice(0)).toEqual([{ engine: critic, prompt: expect.stringContaining(draft.context + "\n提案：\n" + draft.proposal) }]);
      expect(notices.splice(0)).toEqual([debate.card_markdown]);
      expect(debate.card_markdown).toContain("双脑论证");
      expect(debate.card_markdown).toContain("**提案**：`" + proposer + "`");
      expect(debate.card_markdown).toContain("**质询**：`" + critic + "`");
    }

    await expect(
      debatePlanTool({ ...mainCaller("codex-bg"), kind: "task" }, draft),
    ).rejects.toThrow("仅限总管");
  });

  test("显式选择直接质询原草稿；无效值不发起调用、不发卡", async () => {
    const caller = mainCaller("claude-bg");
    const calls: string[] = [], cards: string[] = [];
    useOrchestratorDepsForTest({
      postAssistantNotice: async text => { cards.push(text); },
      debateDeps: { ask: async (_, engine) => { calls.push(engine); return { verdict: "hold", finalPlan: "等待确认" }; } },
    });
    for (const critic of ["claude", "codex", "agy"]) {
      const result = await debatePlanTool(caller, { ...draft, critic_engine: critic, post_card: false });
      expect(result).toMatchObject({ ok: true, verdict: "hold", summary: { proposerEngine: "claude", criticEngine: critic } });
    }
    for (const value of ["", " ", "pi", "other", null, 1, ["agy"]]) {
      await expect(debatePlanTool(caller, { ...draft, critic_engine: value })).rejects.toThrow("critic_engine");
    }
    await expect(debatePlanTool(caller, { ...draft, post_card: "false" })).rejects.toThrow("post_card");
    await expect(debatePlanTool(caller, { ...draft, context: 1 })).rejects.toThrow("context");
    await expect(debatePlanTool(caller, { ...draft, criticEngine: "codex" })).rejects.toThrow("criticEngine");
    expect(calls).toEqual(["claude", "codex", "agy"]);
    expect(cards).toEqual([]);
  });

  test("其他会话默认由 Codex 完善草稿再交 agy；任一步失败都不声称完成", async () => {
    const calls: string[] = [];
    const attempt = async (proposal: string, verdict: string, finalPlan = "采用联合唯一索引") => debatePlanTool(mainCaller("codebuddy-bg"), draft, {
      postAssistantNotice: async () => {},
      debateDeps: { ask: async (prompt, engine) => {
        calls.push(engine + ":" + prompt.split("\n").at(-1));
        if (engine === "codex") return { proposal };
        if (!verdict) throw new Error("timeout");
        return { verdict, finalPlan };
      } },
    });
    const done = await attempt("联合唯一索引", "proceed");
    expect(done.summary).toMatchObject({ proposerEngine: "codex", criticEngine: "agy", verdict: "proceed" });
    expect(calls.splice(0)).toEqual(["codex:使用唯一索引", "agy:联合唯一索引"]);
    const stopped = await attempt(" ", "proceed");
    expect(stopped).toMatchObject({ ok: false, verdict: "hold", summary: { failedStage: "proposal" } });
    expect(stopped.card_markdown).toContain("未执行");
    expect(calls.splice(0)).toEqual(["codex:使用唯一索引"]);
    for (const [verdict, plan] of [["", "方案"], ["unknown", "方案"], ["proceed", " "]]) {
      const failed = await attempt("新提案", verdict, plan);
      expect(failed).toMatchObject({ ok: false, verdict: "hold", summary: { failedStage: "critique" } });
      expect(failed.card_markdown).toContain("论证未完成");
      expect(calls.splice(0)).toEqual(["codex:使用唯一索引", "agy:新提案"]);
    }
  });

  test("MCP 按鉴权会话选择实际 CLI，缺失或限流不使用全局备用引擎", () => {
    // 子进程隔离会话、授权和配置。记录真正启动的 CLI，避免只断言卡片上的引擎名。
    const root = makeTmp();
    for (const engine of ["codex", "agy", "claude"]) {
      const body = `import { appendFileSync } from "node:fs";
        const args = process.argv.slice(2);
        if (args.join(" ") === "exec --help") { console.log("--effort <LEVEL>"); process.exit(0); }
        appendFileSync(${JSON.stringify(join(root, "calls"))}, "${engine}\\n");
        if (args.includes("limited")) { console.error("usage limit"); process.exit(1); }
        console.log(JSON.stringify({ verdict: "proceed", finalPlan: "from-${engine}" }));
      `;
      writeFileSync(join(root, engine), `#!${process.execPath}\n${body}`, { mode: 0o755 });
      writeFileSync(join(root, `${engine}.mjs`), body, { mode: 0o755 });
      writeFileSync(join(root, `${engine}.cmd`), `@"%dp0%\\${engine}.mjs" %*\r\n`, { mode: 0o755 });
    }
    const script = `
      import { DATA, cfg } from "./util.ts";
      import { addTask } from "./dispatch.ts";
      import { agentToolsFile } from "./agent-tools.ts";
      import { grantAgentTools, handleAgentMcp } from "./agent-mcp.ts";
      import { loadAgentTools } from "./agent-tool-registry.ts";
      import { SessionRepository } from "./sessions/repository.ts";
      cfg.activeEngine.provider = "claude";
      const { join: pJoin } = await import("node:path");
      cfg.llm = { engine: "claude", fallbackEngine: "claude", claudeBin: pJoin(DATA, "claude"), codexBin: pJoin(DATA, "codex"), agyBin: pJoin(DATA, "agy") };
      await loadAgentTools();
      async function call(providerId, n) {
        const id = "org-" + n;
        addTask({ id, kind: "org-main", mode: "claude-bg", engine: true, cwd: DATA, projectDir: DATA, status: "running" });
        new SessionRepository(DATA).reserve({ taskId: id, providerId, cwd: DATA });
        grantAgentTools(id, DATA, true, { kind: "org-main" });
        const { token } = await Bun.file(agentToolsFile(DATA, id)).json();
        const res = await handleAgentMcp(new Request("http://localhost/mcp/agent", {
          method: "POST", headers: { authorization: "Bearer " + token },
          body: JSON.stringify({ id: 1, method: "tools/call", params: { name: "debate_plan", arguments: ${JSON.stringify(draft)} } }),
        }));
        return JSON.parse((await res.json()).result.content[0].text).summary;
      }
      const results = [await call("codex", 1), await call("agy", 2)];
      cfg.llm.agyModel = "limited";
      results.push(await call("codex", 3));
      cfg.llm.agyBin = pJoin(DATA, "missing");
      results.push(await call("codex", 4));
      console.log(JSON.stringify(results));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OWNWARD_")));
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...env, HOME: root, USERPROFILE: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_PLUGINS_ROOT: join(root, "plugins") },
    });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(JSON.parse(proc.stdout.toString().trim().split("\n").at(-1)!)).toMatchObject([
      { proposerEngine: "codex", criticEngine: "agy", finalPlan: "from-agy" },
      { proposerEngine: "agy", criticEngine: "codex", finalPlan: "from-codex" },
      { verdict: "hold", failedStage: "critique" },
      { verdict: "hold", failedStage: "critique" },
    ]);
    expect(readFileSync(join(root, "calls"), "utf8").trim().split("\n")).toEqual(["agy", "codex", "agy"]);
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

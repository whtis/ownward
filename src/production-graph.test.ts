// 批 3「协作减薄」回归：话题层入口已关、dispatch_task 结论回流仍在。
// 沿用批 1 kernel/sessions/production-graph.test.ts 的做法：直接读源码断言生产图，避免起 Runner / 碰真实数据。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { AGENT_SESSION_KINDS, AGENT_TOOL_MODULES } from "./agent-tool-registry.ts";

const root = join(import.meta.dir, "..");
const source = (file: string) => readFileSync(join(root, file), "utf8");

describe("批 3「协作减薄」：话题层已移除、dispatch_task 结论回流仍在", () => {
  test("① 不加载已删除的话题层与角色常驻主会话；orchestrator 仅保留双脑论证工具", () => {
    expect(AGENT_TOOL_MODULES).not.toContain("./topics.ts");
    expect(AGENT_TOOL_MODULES).toEqual([
      "./org-main.ts",
      "./ask-user.ts",
      "./delegation.ts",
      "./orchestrator/tools.ts",
      "./shift/mcp-tools.ts",
      "./share.ts",
      "./git-hygiene.ts",
      "./plugins/mcp-gateway-tools.ts",
      "./portfolio/index.ts",
      "./rooms/tools.ts",
      "./insights/mcp-tool.ts",
    ]);
    expect(AGENT_SESSION_KINDS).toEqual(["role-main", "org-main", "task", "room-member"]);
  });

  test("② /api/topics 不再注册：workbench 路由里没有该路由；handleWorkbench 返回 null（外层 404，而不是 405/500）", async () => {
    const wb = ["src/workbench.ts", "src/assistant/routes.ts", "src/approvals/routes.ts", "src/work/routes.ts", "src/gateway/routes.ts"].map(source).join("\n");
    expect(wb).not.toContain("/api/topics");
    expect(wb).not.toContain("topicRoute");
    expect(wb).toContain("/api/approvals");
    const { handleWorkbench } = await import("./workbench.ts");
    for (const [path, method] of [["/api/topics", "GET"], ["/api/topics", "POST"], ["/api/topics/tp-0123abcd", "GET"], ["/api/topics/tp-0123abcd/close", "POST"]]) {
      const href = "http://127.0.0.1" + path, u = new URL(href);
      expect(await handleWorkbench(new Request(href, { method }), u)).toBeNull();
    }
  });

  test("③ 普通角色事项只新增 task 工具集，不恢复 topic-task 或 topicId", () => {
    expect(AGENT_SESSION_KINDS).toEqual(["role-main", "org-main", "task", "room-member"]);
    for (const file of ["src/agent-mcp.ts", "src/dispatch.ts"]) {
      const text = source(file);
      expect(text).not.toContain('"topic-task"');
      expect(text).not.toContain("topicId");
    }
  });

  test("④ daemon.ts 仍保留 dispatch_task 结论回流所需的 sweepAssistantReports / sweepAgentLedger", () => {
    const d = source("src/daemon.ts");
    expect(d).toContain("m.sweepAssistantReports()");
    expect(d).toContain("m.sweepAgentLedger()");
    expect(d).not.toContain("m.sweepPipelines()");
    expect(d).not.toContain("m.sweepTopicsNow()");
    expect(d).not.toContain("m.sweepConsultsNow()");
    expect(d).not.toContain('from "./topics-config.ts"');
  });
});

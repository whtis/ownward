// 总管内联双脑论证 MCP 工具（debate_plan，仅供 org-main 使用）。
import { MainError } from "../agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { DATA } from "../util.ts";
import { runDualBrainDebate, type DebateDeps } from "./debate.ts";

export interface OrchestratorToolDeps {
  postAssistantNotice: (text: string) => Promise<string | void>;
  debateDeps?: DebateDeps;
}

const realDeps = (): OrchestratorToolDeps => ({
  postAssistantNotice: async (text) => {
    const { appendAssistantNotice } = await import("../assistant.ts");
    return appendAssistantNotice(text, DATA).id;
  },
});

let testDeps: OrchestratorToolDeps | null = null;
export function useOrchestratorDepsForTest(deps: OrchestratorToolDeps | null): void {
  testDeps = deps;
}
const activeDeps = () => testDeps ?? realDeps();

const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export async function debatePlanTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()): Promise<unknown> {
  if (c.kind !== "org-main") throw new MainError("debate_plan 仅限总管主会话调用");
  const question = optStr(args.question);
  const proposal = optStr(args.proposal);
  if (!question || !proposal) throw new MainError("question 与 proposal 不能为空");
  const { summary, cardMarkdown } = await runDualBrainDebate({
    question,
    proposal,
    context: optStr(args.context),
    criticEngine: optStr(args.critic_engine) as any,
  }, deps.debateDeps);

  if (args.post_card !== false) {
    await deps.postAssistantNotice(cardMarkdown);
  }
  return { debate_id: summary.id, verdict: summary.verdict, summary, card_markdown: cardMarkdown };
}

registerAgentTool({
  name: "debate_plan",
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "需要双脑论证的核心架构/方案决策问题" },
      proposal: { type: "string", description: "当前拟定的方案草稿" },
      context: { type: "string", description: "可选背景约束" },
      critic_engine: { type: "string", enum: ["claude", "codex"], description: "可选：指定独立反方审视引擎" },
      post_card: { type: "boolean", description: "是否将内联双脑论证摘要卡直接投递到主对话流（默认 true）" },
    },
    required: ["question", "proposal"],
    additionalProperties: false,
  },
  description: "内联双脑方案论证（Proposer vs Critic）：引入独立审视视角对关键方案做 1 轮有界质询，输出风险、收敛建议并以内联卡片展示给用户。",
  handler: (c, a) => debatePlanTool(c, a),
});

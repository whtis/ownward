// 总管内联双脑论证 MCP 工具（debate_plan，仅供 org-main 使用）。
import { MainError } from "../agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { ORG_MAIN_PROVIDERS } from "../org-main.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { DATA } from "../util.ts";
import { CRITIC_ENGINES, runDualBrainDebate, type DebateDeps } from "./debate.ts";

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

const properties = {
  question: { type: "string", description: "需要双脑论证的核心架构/方案决策问题" },
  proposal: { type: "string", description: "当前主会话拟定的方案草稿" },
  context: { type: "string", description: "可选背景约束" },
  critic_engine: { type: "string", enum: CRITIC_ENGINES, description: "默认省略。仅用户点名反方时指定，由该引擎直接质询当前会话的草稿。" },
  post_card: { type: "boolean", description: "是否将内联双脑论证摘要卡直接投递到主对话流（默认 true）" },
};

export async function debatePlanTool(c: ToolCaller, args: Record<string, unknown>, deps = activeDeps()) {
  if (c.kind !== "org-main") throw new MainError("debate_plan 仅限总管主会话调用");
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) throw new MainError(`debate_plan 不支持参数 ${key}`);
  }
  const question = optStr(args.question);
  const proposal = optStr(args.proposal);
  if (!question || !proposal) throw new MainError("question 与 proposal 不能为空");
  const requested = optStr(args.critic_engine);
  const criticEngine = CRITIC_ENGINES.find(engine => engine === requested);
  if (args.critic_engine !== undefined && !criticEngine) {
    throw new MainError(`critic_engine 仅支持 ${CRITIC_ENGINES.join("、")}`);
  }
  if (args.post_card !== undefined && typeof args.post_card !== "boolean") throw new MainError("post_card 必须是布尔值");
  if (args.context !== undefined && typeof args.context !== "string") throw new MainError("context 必须是字符串");

  // 按鉴权会话认提案来源，不能用全局偏好推断当前事卡的引擎。
  const sessionEngine = c.sessionId
    ? new SessionRepository(DATA).getById(c.sessionId)?.providerId
    : ORG_MAIN_PROVIDERS.find(p => c.mainTask.mode === `${p}-bg`);
  if (!sessionEngine) throw new MainError("无法确定当前主会话的提案引擎");
  const { summary, cardMarkdown } = await runDualBrainDebate({
    question,
    proposal,
    context: optStr(args.context),
    sessionEngine,
    criticEngine,
  }, deps.debateDeps);

  if (args.post_card !== false) {
    await deps.postAssistantNotice(cardMarkdown);
  }
  return { ok: !summary.failedStage, debate_id: summary.id, verdict: summary.verdict, summary, card_markdown: cardMarkdown };
}

registerAgentTool({
  name: "debate_plan",
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties,
    required: ["question", "proposal"],
    additionalProperties: false,
  },
  description: "内联双脑论证，默认 Codex 提案、agy 质询。agy 主会话由 agy 提案、Codex 质询。其他引擎的草稿先交 Codex 完善。只质询一轮，返回风险、建议和摘要卡。",
  handler: (c, a) => debatePlanTool(c, a),
});

// 主会话提交草稿。默认复用 Codex / agy 会话的提案，只让另一方质询一次。
import type { SessionProviderId } from "../sessions/repository.ts";

export const CRITIC_ENGINES = ["agy", "codex", "claude"] as const;
type CriticEngine = typeof CRITIC_ENGINES[number];

export interface DebateSummary {
  id: string;
  question: string;
  verdict: "proceed" | "revise" | "hold";
  proposerEngine: SessionProviderId;
  criticEngine: CriticEngine;
  failedStage?: "proposal" | "critique";
  risks: string[];
  improvements: string[];
  finalPlan: string;
  at: string;
}

export interface DebateInput {
  question: string;
  proposal: string;
  context?: string;
  sessionEngine: SessionProviderId;
  criticEngine?: CriticEngine;
}

export interface DebateDeps {
  ask?: (prompt: string, engine: CriticEngine) => Promise<Record<string, unknown> | null>;
}

async function askEngine(prompt: string, engine: CriticEngine): Promise<Record<string, unknown> | null> {
  // llmJson 在 CLI 缺失或限流时可能换引擎，双脑论证必须由指定的那一方作答。
  const { queryProviderJson } = await import("../llm.ts");
  return (await queryProviderJson(engine, prompt, { timeoutMs: 60_000 })).value;
}

export function renderDebateCard(summary: DebateSummary): string {
  const badge = summary.failedStage ? "⚠️ 论证未完成"
    : summary.verdict === "proceed" ? "✅ 建议推进" : summary.verdict === "revise" ? "🛠️ 修正后推进" : "⏸️ 建议暂缓";
  const lines = [
    `### 🧠 双脑论证 · ${badge}`,
    `- **议题**：${summary.question}`,
    `- **提案**：\`${summary.proposerEngine}\`${summary.failedStage === "proposal" ? "（未完成）" : ""}`,
    `- **质询**：\`${summary.criticEngine}\`${summary.failedStage === "proposal" ? "（未执行）" : summary.failedStage ? "（未完成）" : ""}`,
  ];
  if (summary.risks.length) {
    lines.push(`- **关键风险**：`, ...summary.risks.map((r) => `  - ${r}`));
  }
  if (summary.improvements.length) {
    lines.push(`- **收敛建议**：`, ...summary.improvements.map((i) => `  - ${i}`));
  }
  lines.push(`- **${summary.failedStage ? "下一步" : "收敛方案"}**：${summary.finalPlan}`);
  return lines.join("\n");
}

export async function runDualBrainDebate(
  input: DebateInput,
  deps: DebateDeps = {},
): Promise<{ summary: DebateSummary; cardMarkdown: string }> {
  const question = String(input.question || "").trim().slice(0, 500);
  const draft = String(input.proposal || "").trim().slice(0, 8_000);
  const context = typeof input.context === "string" ? input.context.trim().slice(0, 4_000) : "";
  if (!question || !draft) throw new Error("debate_plan 需要非空的 question 与 proposal");

  // 显式指定反方时沿用当前会话的提案。其他引擎的默认论证需先由 Codex 根据草稿形成提案。
  const { sessionEngine, criticEngine: explicit } = input;
  const needsProposal = !explicit && sessionEngine !== "codex" && sessionEngine !== "agy";
  const proposerEngine = needsProposal ? "codex" : sessionEngine;
  const criticEngine = explicit ?? (sessionEngine === "agy" ? "codex" : "agy");
  const ask = deps.ask ?? askEngine;
  const finish = (result: Pick<DebateSummary, "verdict" | "risks" | "improvements" | "finalPlan" | "failedStage">) => {
    const summary: DebateSummary = {
      id: `deb-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`,
      question, proposerEngine, criticEngine, ...result, at: new Date().toISOString(),
    };
    return { summary, cardMarkdown: renderDebateCard(summary) };
  };
  const incomplete = (failedStage: DebateSummary["failedStage"]) => finish({
    failedStage, verdict: "hold",
    risks: [failedStage === "proposal" ? "Codex 未返回有效提案" : "质询引擎未返回有效结论和收敛方案"],
    improvements: [], finalPlan: "请重试或人工复核关键边界后再推进。",
  });

  const topic = [`议题：${question}`, ...(context ? [`背景：${context}`] : [])];
  let proposal = draft;
  if (needsProposal) {
    const prompt = [
      "你是提案人（Proposer）。仅依据以下材料完善草稿，保留原意和约束，给出可执行方案。不要使用工具。",
      '只输出严格 JSON：{"proposal":"完整提案"}',
      ...topic,
      `草稿：\n${draft}`,
    ].join("\n");
    const result = await ask(prompt, "codex").catch(() => null);
    proposal = typeof result?.proposal === "string" ? result.proposal.trim().slice(0, 8_000) : "";
    if (!proposal) return incomplete("proposal");
  }

  const prompt = [
    "你是独立架构评审官（Critic）。请审视下方议题与提案，指出真实边界风险、遗漏约束与最小可行修正。不要使用工具，只输出严格 JSON：",
    '{"verdict":"proceed|revise|hold","risks":["风险1"],"improvements":["建议1"],"finalPlan":"收敛后的执行要点（200字内）"}',
    ...topic,
    `提案：\n${proposal}`,
  ].join("\n");
  const raw = await ask(prompt, criticEngine).catch(() => null);
  const verdict = typeof raw?.verdict === "string" ? raw.verdict.trim() : "";
  const finalPlan = typeof raw?.finalPlan === "string" ? raw.finalPlan.trim().slice(0, 600) : "";
  if (!finalPlan || (verdict !== "proceed" && verdict !== "revise" && verdict !== "hold")) return incomplete("critique");

  const listOf = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 240)).slice(0, 5) : [];
  return finish({ verdict, risks: listOf(raw.risks), improvements: listOf(raw.improvements), finalPlan });
}

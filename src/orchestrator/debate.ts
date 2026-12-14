// 内联双脑论证工具（V4：替代 V3 沉重的 1,200 行独立 vets 抽屉）：
// 在主会话内由 Proposer 提交方案，Critic（默认异构引擎视角）在 1 轮有界质询中找出盲点、风险与改进建议，
// 直接产出内联 Markdown 论证摘要卡。
import { probeInstalledClis } from "../config/cli-probe.ts";
import { cfg } from "../util.ts";

export interface DebateSummary {
  id: string;
  question: string;
  verdict: "proceed" | "revise" | "hold";
  criticEngine: string;
  risks: string[];
  improvements: string[];
  finalPlan: string;
  at: string;
}

export interface DebateInput {
  question: string;
  proposal: string;
  context?: string;
  criticEngine?: "agy" | "claude" | "codex";
}

export interface DebateDeps {
  askCritic?: (prompt: string, engine: "agy" | "claude" | "codex") => Promise<Record<string, unknown> | null>;
}

const VERDICTS = new Set(["proceed", "revise", "hold"] as const);

function pickCriticEngine(explicit?: string): "agy" | "claude" | "codex" {
  if (explicit === "codex" || explicit === "claude" || explicit === "agy") return explicit;
  const active = String(cfg.activeEngine?.provider || cfg.dispatch?.defaults?.provider || "claude").trim();
  const clis = probeInstalledClis();
  if (active === "claude" && clis.codex.installed) return "codex";
  if (active === "codex" && clis.claude.installed) return "claude";
  if (active === "agy" && clis.codex.installed) return "codex";
  if (active === "agy" && clis.claude.installed) return "claude";
  if (clis.codex.installed) return "codex";
  if (clis.claude.installed) return "claude";
  if (clis.agy.installed) return "agy";
  return "claude";
}

export function renderDebateCard(summary: DebateSummary): string {
  const badge = summary.verdict === "proceed" ? "✅ 建议推进" : summary.verdict === "revise" ? "🛠️ 修正后推进" : "⏸️ 建议暂缓";
  const lines = [
    `### 🧠 双脑论证 · ${badge}`,
    `- **议题**：${summary.question}`,
    `- **审视视角**：\`${summary.criticEngine}\``,
  ];
  if (summary.risks.length) {
    lines.push(`- **关键风险**：`, ...summary.risks.map((r) => `  - ${r}`));
  }
  if (summary.improvements.length) {
    lines.push(`- **收敛建议**：`, ...summary.improvements.map((i) => `  - ${i}`));
  }
  lines.push(`- **收敛方案**：${summary.finalPlan}`);
  return lines.join("\n");
}

export async function runDualBrainDebate(
  input: DebateInput,
  deps: DebateDeps = {},
): Promise<{ summary: DebateSummary; cardMarkdown: string }> {
  const question = String(input.question || "").trim().slice(0, 500);
  const proposal = String(input.proposal || "").trim().slice(0, 8_000);
  const context = typeof input.context === "string" ? input.context.trim().slice(0, 4_000) : "";
  if (!question || !proposal) throw new Error("debate_plan 需要非空的 question 与 proposal");

  const criticEngine = pickCriticEngine(input.criticEngine);
  const prompt = [
    "你是独立架构评审官（Critic）。请审视下方议题与提案，指出真实边界风险、遗漏约束与最小可行修正，输出严格 JSON：",
    '{"verdict":"proceed|revise|hold","risks":["风险1"],"improvements":["建议1"],"finalPlan":"收敛后的执行要点（200字内）"}',
    "",
    `议题：${question}`,
    ...(context ? [`背景：${context}`] : []),
    `提案：\n${proposal}`,
  ].join("\n");

  const ask = deps.askCritic ?? (async (p, engine) => {
    const { llmJson } = await import("../llm.ts");
    const model = engine === "codex" ? (cfg.llm?.codexModel || undefined) : engine === "claude" ? (cfg.llm?.claudeModel || undefined) : undefined;
    return await llmJson(p, { timeoutMs: 60_000, engine, ...(model ? { model } : {}) });
  });

  let raw: Record<string, unknown> | null = null;
  try {
    raw = await ask(prompt, criticEngine);
  } catch {
    raw = null;
  }

  const verdictRaw = typeof raw?.verdict === "string" ? raw.verdict.trim() : "";
  const verdict = VERDICTS.has(verdictRaw as any) ? (verdictRaw as DebateSummary["verdict"]) : (raw ? "revise" : "hold");
  const listOf = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, 240)).slice(0, 5) : [];

  const risks = listOf(raw?.risks);
  const improvements = listOf(raw?.improvements);
  const finalPlan = typeof raw?.finalPlan === "string" && raw.finalPlan.trim()
    ? raw.finalPlan.trim().slice(0, 600)
    : (raw ? proposal.slice(0, 300) : "评审引擎暂不可用，请人工复核关键边界后再推进。");

  const summary: DebateSummary = {
    id: `deb-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`,
    question,
    verdict,
    criticEngine: input.criticEngine || criticEngine,
    risks: risks.length ? risks : (raw ? [] : ["独立评审引擎未返回结构化结论"]),
    improvements,
    finalPlan,
    at: new Date().toISOString(),
  };

  return { summary, cardMarkdown: renderDebateCard(summary) };
}

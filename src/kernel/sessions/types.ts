import type { SessionAskCard } from "../../ask-questions.ts";

export interface DevMsg { role: "user" | "assistant" | "tool" | "system" | "thinking"; text: string; name?: string; ts: string; images?: string[]; /* /api/agent-image/... URL，agent 眼里的图 */
  /** 结构化提问卡（ask_question / AskUserQuestion）：投影在 name="AskUserQuestion" 的工具行上，主对话直接渲染多题可点选卡片 */
  askUser?: SessionAskCard;
  /** 验证类命令（测试 / verify / 类型检查）的结论：ok=true 通过 / false 失败 / null 跑过但退出码说明不了结果（被管道、|| true 吞了）。
   *  只来自 provider 的结构化退出状态（Claude tool_result.is_error、Codex exit_code），不从输出文本猜（src/verify-commands.ts） */
  verify?: { label: string; scope?: string /* 实际跑的那一段（bun test src/a.test.ts）：同名不同范围的不互相覆盖 */; ok: boolean | null; trust: string }; }
export interface DevImage { media_type: string; data: string; }
export type AgentControl = "ownward" | "external" | "observing";
export interface PlanStep { text: string; status: "pending" | "in_progress" | "completed"; }
export interface TokenUsage { input?: number; output?: number; total?: number; }

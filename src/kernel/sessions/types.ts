import type { SessionAskCard } from "../../ask-questions.ts";
import type { SessionReceipt } from "../../session-receipts.ts";

export type ToolOutcome = "ok" | "error" | "partial" | "denied" | "unknown";
export interface TurnEnd {
  type: "completed" | "failed" | "interrupted" | "unknown-outcome" | string;
  at: string;
  commandId?: string;
  reason?: string;
}

export interface DevMsg { role: "user" | "assistant" | "tool" | "system" | "thinking"; text: string; name?: string; ts: string; images?: string[]; /* /api/agent-image/... URL，agent 眼里的图 */
  quote?: import("../../message-quote.ts").MessageQuote;
  /** 稳定工具调用 ID（AGY toolCallId / Claude tool_use_id / Codex item.id / Pi toolCallId），用于三端去重计数与关联结果 */
  callId?: string;
  /** 规范工具名（Bash / Read / Edit / apply_edits / $ …），出错行不再丢失工具身份 */
  toolName?: string;
  /** 显式结构化工具结果状态；仅结果/完成态消息携带，纯调用行不填，杜绝无依据绿勾 */
  outcome?: ToolOutcome;
  /** 原始命令退出码（AGY Bash / Codex command_execution） */
  exitCode?: number;
  /** 经工具结果证实已写入/修改的文件路径（AGY apply_edits 含部分成功、Edit/Write 成功回包、Codex file_change） */
  editedPaths?: string[];
  /** 结构化提问卡（ask_question / AskUserQuestion）：投影在 name="AskUserQuestion" 的工具行上，主对话直接渲染多题可点选卡片 */
  askUser?: SessionAskCard;
  /** 验证类命令（测试 / verify / 类型检查）的结论：ok=true 通过 / false 失败 / null 跑过但退出码说明不了结果（被管道、|| true 吞了）。
   *  只来自 provider 的结构化退出状态（Claude tool_result.is_error、Codex exit_code），不从输出文本猜（src/verify-commands.ts） */
  verify?: { label: string; scope?: string /* 实际跑的那一段（bun test src/a.test.ts）：同名不同范围的不互相覆盖 */; ok: boolean | null; trust: string };
  /** 结构化交付/拍板回执（name="delivery-receipt"）：纯展示投影，绝不进 Runner journal 或模型上下文 */
  receipt?: SessionReceipt; }
export interface DevImage { media_type: string; data: string; }
export type AgentControl = "ownward" | "external" | "observing";
export interface PlanStep { text: string; status: "pending" | "in_progress" | "completed"; }
export interface TokenUsage { input?: number; output?: number; total?: number; }

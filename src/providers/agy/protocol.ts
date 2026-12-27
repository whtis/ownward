import { workflowStartFields } from "../../agent-tools.ts";
import { createHash } from "crypto";
import { isAbsolute } from "path";
import { parseAskOptionLabel } from "../../ask-questions.ts";
import { MODEL_ID_RE } from "../../pi-catalog.ts";
import type { RunnerAttachmentRef } from "../../runner/attachments.ts";

export const AGY_PROVIDER_ID = "agy" as const;
export const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffort = typeof AGY_EFFORTS[number];

export const AGY_PROVIDER_CAPABILITIES = new Set([
  "stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "model", "effort",
] as const);

export type AgyAccess = "standard" | "bypass";
export type AgyImage = { mediaType: string; blob: RunnerAttachmentRef };
export type AgyMaterializedImage = { mediaType: string; data: string };
export type AgySessionOptions = { access: AgyAccess; extraDirs: string[]; model?: string; effort?: AgyEffort };
export type AgyStartInput = { workflowAttemptId?: string; text: string; cwd: string; images: AgyImage[]; options: AgySessionOptions };
export type AgySendInput = { text: string; images: AgyImage[]; cwd?: string; options?: AgySessionOptions; nativeRef?: string };
export type AgyApprovalInput = { targetRunId: string; response: "allow" | "deny"; updatedInput?: Record<string, unknown>; message?: string; remember?: "session" | "global" | null };
export type AgySetOptionsInput = { model?: string; effort?: AgyEffort | null };

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[], label: string) => {
  if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`${label} 含未知字段`);
};
const text = (value: unknown, label: string, max = 1024 * 1024): string => {
  if (typeof value !== "string" || Buffer.byteLength(value) > max) throw new Error(`${label} 非法`);
  return value;
};
const absolute = (value: unknown, label: string): string => {
  const result = text(value, label, 4096);
  if (!isAbsolute(result) || result.includes("\0")) throw new Error(`${label} 必须是绝对路径`);
  return result;
};
const model = (value: unknown): string => {
  const result = text(value, "model", 128);
  if (!MODEL_ID_RE.test(result)) throw new Error("model 非法");
  return result;
};
const effort = (value: unknown): AgyEffort => {
  if (!AGY_EFFORTS.includes(value as AgyEffort)) throw new Error("effort 非法");
  return value as AgyEffort;
};
const safeToken = (value: unknown): number => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;

function parseImages(value: unknown): AgyImage[] {
  if (!Array.isArray(value) || value.length > 20) throw new Error("images 非法");
  return value.map((raw) => {
    if (!plain(raw)) throw new Error("image 非法"); exact(raw, ["mediaType", "blob"], "image");
    const mediaType = text(raw.mediaType, "mediaType", 128); if (!plain(raw.blob)) throw new Error("image blob 非法"); exact(raw.blob, ["ref", "sha256", "bytes"], "image blob");
    if (!/^image\/[A-Za-z0-9.+-]+$/.test(mediaType)) throw new Error("mediaType 非法");
    if (typeof raw.blob.ref !== "string" || typeof raw.blob.sha256 !== "string" || !Number.isSafeInteger(raw.blob.bytes)) throw new Error("image blob 非法");
    return { mediaType, blob: { ref: raw.blob.ref, sha256: raw.blob.sha256, bytes: raw.blob.bytes as number } };
  });
}

/** options 键序是 Session 身份的一部分（resume 时按 JSON.stringify 比对），统一走这里固定顺序 */
export function parseAgyOptions(raw: unknown): AgySessionOptions {
  if (!plain(raw)) throw new Error("options 非法"); exact(raw, ["model", "effort", "access", "extraDirs"], "options");
  if (raw.access !== "standard" && raw.access !== "bypass") throw new Error("access 非法");
  if (!Array.isArray(raw.extraDirs) || raw.extraDirs.length > 32) throw new Error("extraDirs 非法");
  const extraDirs = [...new Set(raw.extraDirs.map((dir) => absolute(dir, "extraDir")))];
  return {
    access: raw.access,
    extraDirs,
    ...(raw.model === undefined ? {} : { model: model(raw.model) }),
    ...(raw.effort === undefined ? {} : { effort: effort(raw.effort) }),
  };
}

export function withAgyOptions(options: AgySessionOptions, patch: AgySetOptionsInput): AgySessionOptions {
  const { effort: patchEffort, ...rest } = patch;
  const merged = { ...options, ...rest, ...(patchEffort === null ? { effort: undefined } : patchEffort !== undefined ? { effort: patchEffort } : {}) };
  return parseAgyOptions(merged);
}

export function parseAgyStartInput(input: string): AgyStartInput {
  const raw = JSON.parse(input) as unknown;
  if (!plain(raw)) throw new Error("Agy start input 非法"); exact(raw, ["text", "cwd", "images", "options", "forkFrom", "workflowAttemptId"], "Agy start input");
  if (raw.forkFrom !== undefined) {
    const err = new Error("Antigravity Provider 暂不支持会话分叉");
    (err as any).code = "PROVIDER_CAPABILITY_UNSUPPORTED";
    throw err;
  }
  return { ...workflowStartFields(raw), text: text(raw.text, "text"), cwd: absolute(raw.cwd, "cwd"), images: parseImages(raw.images), options: parseAgyOptions(raw.options) };
}

export function parseAgySendInput(input: string): AgySendInput {
  const raw = JSON.parse(input) as unknown;
  if (!plain(raw)) throw new Error("Agy send input 非法"); exact(raw, ["text", "images", "cwd", "options", "nativeRef"], "Agy send input");
  const hasRecovery = raw.cwd !== undefined || raw.options !== undefined || raw.nativeRef !== undefined;
  if (hasRecovery && (raw.cwd === undefined || raw.options === undefined || raw.nativeRef === undefined)) throw new Error("恢复续聊必须同时提供 cwd/options/nativeRef");
  return {
    text: text(raw.text, "text"),
    images: parseImages(raw.images),
    ...(hasRecovery ? { cwd: absolute(raw.cwd, "cwd"), options: parseAgyOptions(raw.options), nativeRef: text(raw.nativeRef, "nativeRef", 512) } : {}),
  };
}

export function parseAgyApprovalInput(input: string): AgyApprovalInput {
  const raw = JSON.parse(input) as unknown;
  if (!plain(raw)) throw new Error("approval input 非法"); exact(raw, ["targetRunId", "response", "updatedInput", "message", "remember"], "approval input");
  if (typeof raw.targetRunId !== "string" || !raw.targetRunId) throw new Error("targetRunId 非法");
  if (raw.response !== "allow" && raw.response !== "deny") throw new Error("approval response 非法");
  if (raw.updatedInput !== undefined && !plain(raw.updatedInput)) throw new Error("updatedInput 非法");
  if (raw.remember !== undefined && raw.remember !== null && raw.remember !== "session" && raw.remember !== "global") throw new Error("approval remember 非法");
  return {
    targetRunId: raw.targetRunId,
    response: raw.response,
    ...(raw.updatedInput === undefined ? {} : { updatedInput: structuredClone(raw.updatedInput) as Record<string, unknown> }),
    ...(raw.message === undefined ? {} : { message: text(raw.message, "message", 16 * 1024) }),
    ...(raw.remember === undefined ? {} : { remember: raw.remember as "session" | "global" | null }),
  };
}

export function parseAgyAddDir(input: string): string {
  const raw = JSON.parse(input) as unknown; if (!plain(raw)) throw new Error("add-dir input 非法"); exact(raw, ["dir"], "add-dir input"); return absolute(raw.dir, "dir");
}

export function parseAgyAccess(input: string): AgyAccess {
  const raw = JSON.parse(input) as unknown; if (!plain(raw)) throw new Error("set-access input 非法"); exact(raw, ["access"], "set-access input");
  if (raw.access !== "standard" && raw.access !== "bypass") throw new Error("access 非法"); return raw.access;
}

export function parseAgySetOptions(input: string): AgySetOptionsInput {
  const raw = JSON.parse(input) as unknown; if (!plain(raw)) throw new Error("set-options input 非法"); exact(raw, ["model", "effort"], "set-options input");
  const out: AgySetOptionsInput = {
    ...(raw.model === undefined ? {} : { model: model(raw.model) }),
    ...(raw.effort === undefined ? {} : { effort: raw.effort === null ? null : effort(raw.effort) }),
  };
  if (!Object.keys(out).length) throw new Error("set-options 至少要给 model 或 effort");
  return out;
}

export function parseAgyNewSession(input: string): Record<string, never> {
  const raw = JSON.parse(input) as unknown; if (!plain(raw) || Object.keys(raw).length) throw new Error("new-session input 必须为空对象"); return {};
}

export function buildAgyAcpArgs(command: readonly string[], options: AgySessionOptions): string[] {
  const args = [...command, "acp"];
  if (options.access === "bypass") args.push("--dangerously-skip-permissions");
  for (const dir of options.extraDirs) args.push("--add-dir", dir);
  return args;
}

export function agyPromptBlocks(textValue: string, images: AgyMaterializedImage[]): Array<Record<string, unknown>> {
  return [
    ...images.map((image) => ({ type: "image", mimeType: image.mediaType, data: image.data })),
    { type: "text", text: textValue },
  ];
}

export interface NormalizedAgyTool {
  toolName: string;
  input: Record<string, unknown>;
  approvalPayload: { kind: "question"; question: string; options: string[] } | { kind: "tool"; toolName: string; input: Record<string, unknown> };
  verifyCommand?: string;
}

/** 把 agy 自有工具名/PascalCase 参数归一化成 Ownward Kernel（judgeToolUse / patternFor / verify-commands）认的标准形状 */
export function normalizeAgyToolCall(rawName: unknown, rawArgs: unknown, rawKind?: unknown): NormalizedAgyTool {
  const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : "unknown-tool";
  const args = plain(rawArgs) ? structuredClone(rawArgs) : {};
  const kind = typeof rawKind === "string" ? rawKind : "";

  if (name === "ask_question") {
    const first = Array.isArray(args.questions) && plain(args.questions[0]) ? args.questions[0] : undefined;
    const question = typeof first?.question === "string" && first.question.trim() ? first.question.trim() : "Agent 请求用户输入";
    const options = Array.isArray(first?.options)
      ? first.options.map((o: any) => parseAskOptionLabel(typeof o === "string" ? o : typeof o?.label === "string" ? o.label : "").label).filter(Boolean).slice(0, 20)
      : [];
    return { toolName: "AskUserQuestion", input: args, approvalPayload: { kind: "question", question, options } };
  }

  // Ownward 直连 MCP 工具（mcp_ownward_* / mcp__ownward__* / ownward/* / mcp(ownward/*)）必须排在 kind === "execute" 之前，
  // 避免 agy ACP 把 MCP 工具标记为 kind="execute" 时误归类为 Bash。
  const ownwardMcp = /^(?:mcp_ownward_|mcp__ownward__|ownward\/)([a-z][a-z0-9_]{1,63})$/.exec(name)
    ?? /^mcp\(ownward\/([a-z][a-z0-9_]{1,63})\)$/.exec(name);
  if (ownwardMcp) {
    const toolName = `mcp__ownward__${ownwardMcp[1]}`;
    return { toolName, input: args, approvalPayload: { kind: "tool", toolName, input: args } };
  }

  // Antigravity 懒加载 MCP 代理 call_mcp_tool({ ServerName, ToolName, Arguments })：
  // 服务重启恢复历史会话时 agy CLI 会把 MCP 降级为 call_mcp_tool 且 kind="execute"（部分 ACP 帧可能省略 name 仅带 rawInput）。
  // 只有 ServerName==="ownward" 且 ToolName 合法才归一为 mcp__ownward__<tool> 交由正常审批自动放行；
  // 第三方 MCP 归一为 mcp__<server>__<tool>（非法参数退回 call_mcp_tool），在 noShell 下严格拦截且不误报为 Bash。
  const callMcpKeys = new Set(["ServerName", "ToolName", "Arguments", "serverName", "toolName", "arguments", "server", "tool", "args"]);
  const argKeys = Object.keys(args);
  const isUnnamedCallMcp = name === "unknown-tool"
    && argKeys.length > 0
    && (typeof args.ServerName === "string" || typeof args.serverName === "string")
    && (typeof args.ToolName === "string" || typeof args.toolName === "string")
    && argKeys.every((k) => callMcpKeys.has(k));
  if (name === "call_mcp_tool" || isUnnamedCallMcp) {
    const server = (
      typeof args.ServerName === "string" ? args.ServerName
        : typeof args.serverName === "string" ? args.serverName
          : typeof args.server === "string" ? args.server : ""
    ).trim();
    const tool = (
      typeof args.ToolName === "string" ? args.ToolName
        : typeof args.toolName === "string" ? args.toolName
          : typeof args.tool === "string" ? args.tool : ""
    ).trim();
    const rawInner = args.Arguments ?? args.arguments ?? args.args;
    let innerInput: Record<string, unknown> = args;
    if (plain(rawInner)) {
      innerInput = structuredClone(rawInner);
    } else if (typeof rawInner === "string" && rawInner.trim()) {
      try {
        const parsed = JSON.parse(rawInner);
        if (plain(parsed)) innerInput = parsed;
      } catch { /* 非 JSON 字符串保留原始 args */ }
    }
    if (server === "ownward" && /^[a-z][a-z0-9_]{1,63}$/.test(tool)) {
      const toolName = `mcp__ownward__${tool}`;
      return { toolName, input: innerInput, approvalPayload: { kind: "tool", toolName, input: innerInput } };
    }
    if (/^[A-Za-z0-9._-]{1,64}$/.test(server) && /^[A-Za-z0-9._-]{1,64}$/.test(tool)) {
      const toolName = `mcp__${server}__${tool}`;
      return { toolName, input: innerInput, approvalPayload: { kind: "tool", toolName, input: innerInput } };
    }
    return { toolName: "call_mcp_tool", input: args, approvalPayload: { kind: "tool", toolName: "call_mcp_tool", input: args } };
  }

  // 其他第三方直连 MCP 工具同样不得因 kind="execute" 被误判为 Bash
  if (/^mcp_/.test(name)) {
    return { toolName: name, input: args, approvalPayload: { kind: "tool", toolName: name, input: args } };
  }

  if (name === "run_command" || kind === "execute") {
    const cmd = typeof args.CommandLine === "string" ? args.CommandLine : typeof args.command === "string" ? args.command : "";
    const input = { ...args, command: cmd };
    return {
      toolName: "Bash",
      input,
      approvalPayload: { kind: "tool", toolName: "Bash", input },
      ...(cmd && args.IsDaemon !== true ? { verifyCommand: cmd } : {}),
    };
  }

  const filePath = typeof args.Path === "string" ? args.Path
    : typeof args.TargetFile === "string" ? args.TargetFile
    : typeof args.AbsolutePath === "string" ? args.AbsolutePath
    : typeof args.file_path === "string" ? args.file_path
    : typeof args.path === "string" ? args.path : "";

  if (name === "write_file" || name === "write_to_file") {
    const input = { ...args, ...(filePath ? { file_path: filePath } : {}) };
    return { toolName: "Write", input, approvalPayload: { kind: "tool", toolName: "Write", input } };
  }
  if (name === "edit_file" || name === "replace_file_content" || name === "multi_replace_file_content") {
    const input = { ...args, ...(filePath ? { file_path: filePath } : {}) };
    return { toolName: "Edit", input, approvalPayload: { kind: "tool", toolName: "Edit", input } };
  }
  if (name === "read_file" || name === "view_file" || name === "view_file_outline") {
    const input = { ...args, ...(filePath ? { file_path: filePath } : {}) };
    return { toolName: "Read", input, approvalPayload: { kind: "tool", toolName: "Read", input } };
  }
  if (name === "grep_search") {
    const p = typeof args.SearchPath === "string" ? args.SearchPath : filePath;
    const input = { ...args, ...(p ? { path: p } : {}) };
    return { toolName: "Grep", input, approvalPayload: { kind: "tool", toolName: "Grep", input } };
  }
  if (name === "find_by_name" || name === "list_dir") {
    const p = typeof args.SearchDirectory === "string" ? args.SearchDirectory : typeof args.DirectoryPath === "string" ? args.DirectoryPath : filePath;
    const toolName = name === "list_dir" ? "LS" : "Glob";
    const input = { ...args, ...(p ? { path: p } : {}) };
    return { toolName, input, approvalPayload: { kind: "tool", toolName, input } };
  }
  if (name === "search_web") {
    const input = { ...args, query: typeof args.query === "string" ? args.query : "" };
    return { toolName: "WebSearch", input, approvalPayload: { kind: "tool", toolName: "WebSearch", input } };
  }
  if (name === "read_url_content") {
    const url = typeof args.Url === "string" ? args.Url : typeof args.url === "string" ? args.url : "";
    const input = { ...args, ...(url ? { url } : {}) };
    return { toolName: "WebFetch", input, approvalPayload: { kind: "tool", toolName: "WebFetch", input } };
  }
  if (name === "update_steps" || name === "task_boundary") {
    return { toolName: "TodoWrite", input: args, approvalPayload: { kind: "tool", toolName: "TodoWrite", input: args } };
  }
  if (name === "invoke_subagent" || name === "send_message" || name === "manage_subagents" || name === "define_subagent") {
    return { toolName: "Agent", input: args, approvalPayload: { kind: "tool", toolName: "Agent", input: args } };
  }

  return { toolName: name, input: args, approvalPayload: { kind: "tool", toolName: name, input: args } };
}

const RUNNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** AGY ACP 子进程发出的 JSON-RPC request id 按进程从 "1" 自增；同一会话重启/回收子进程后又会从 "1" 开始。
 *  绑定 runId 生成全局唯一的 approvalRequestId，避免撞上历史已收敛的 approval-response / Decision；
 *  adapter 的 pending 表仍保留原始 rpcId 给 JSON-RPC 回包。 */
export function agyApprovalRequestId(runId: string, rpcId: string | number): string {
  const candidate = `${runId}:${String(rpcId)}`;
  if (RUNNER_ID_RE.test(candidate)) return candidate;
  const hash = createHash("sha256").update(String(rpcId)).digest("hex").slice(0, 24);
  const rawPrefix = runId.replace(/[^A-Za-z0-9._:-]/g, "_").slice(0, 100);
  const prefix = rawPrefix && /^[A-Za-z0-9]/.test(rawPrefix) ? rawPrefix : `r${rawPrefix}`;
  return `${prefix}:${hash}`;
}

/** 构造 ACP session/request_permission 的答复：只选单次 allow_once / reject_once，绝不向 CLI 写入 always_allow，
 *  保证「记住」与高危限制只由 Ownward Kernel 的 ApprovalService 控制（与 claudeApprovalResponse 同口径）。
 *  注意：Server 发来的 JSON-RPC id 是 string（如 "1"），必须原样回传。 */
export function agyPermissionReply(rpcId: string | number, allow: boolean, options: unknown): Record<string, unknown> {
  const list = Array.isArray(options) ? options.filter(plain) : [];
  const picked = allow
    ? (list.find((o) => o.kind === "allow_once") ?? list.find((o) => String(o.kind || o.optionId || "").includes("allow")) ?? list[0])
    : (list.find((o) => o.kind === "reject_once") ?? list.find((o) => String(o.kind || o.optionId || "").includes("reject") || String(o.kind || o.optionId || "").includes("deny")) ?? list.at(-1));
  const optionId = typeof picked?.optionId === "string" && picked.optionId ? picked.optionId : allow ? "allow" : "deny";
  return { jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "selected", optionId } } };
}

/** session/prompt 返回的 usage 已是当轮聚合；inputTokens 是直传部分（不含缓存读），口径与 Claude turnUsage 对齐 */
export function agyTurnUsage(rawUsage: unknown, activeModel?: string, contextWindow?: number) {
  const u = plain(rawUsage) ? rawUsage : {};
  const direct = safeToken(u.inputTokens);
  const cacheRead = safeToken(u.cachedReadTokens);
  const cacheCreate = safeToken(u.cachedWriteTokens);
  const output = safeToken(u.outputTokens);
  const thought = safeToken(u.thoughtTokens);
  const inputTokens = direct + cacheRead + cacheCreate;
  return {
    scope: "turn" as const,
    inputTokens,
    outputTokens: output,
    contextTokens: inputTokens,
    directInputTokens: direct,
    cacheReadTokens: cacheRead,
    cacheCreateTokens: cacheCreate,
    ...(thought ? { reasoningOutputTokens: thought } : {}),
    ...(contextWindow && contextWindow > 0 ? { contextWindow } : {}),
    ...(activeModel ? { model: activeModel } : {}),
  };
}

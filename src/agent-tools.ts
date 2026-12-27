// 主会话与任务工具的跨引擎注入约定（V4 Phase 2：Claude / Antigravity ACP / Codex 三引擎全量拉平）：
// daemon 写一份 data/agent-tools/<sessionId>.json（url + token，0600），Runner 在 spawn / session/new / exec 时
// 按引擎各自的标准机制注入 /mcp/agent，且统一通过环境变量传递 Bearer token（绝不进 ps argv 明文）。
// 没有这份文件的会话（纯无工具任务、Provider canary 的临时数据根）参数和环境都不变。
//
// 本文件保持零 daemon 依赖：Runner 进程直接引用。
import { readFileSync } from "fs";
import { join } from "path";

/** 历史角色主会话缺省工具名（老文件没有 tools 字段时的兜底） */
export const AGENT_TOOL_NAMES = ["list_my_tasks", "start_task", "continue_task"] as const;
export const AGENT_TOKEN_ENV = "OWNWARD_AGENT_TOKEN";
/** Claude Code 等一次 MCP 工具调用的上限（毫秒） */
export const MCP_TOOL_TIMEOUT_ENV = "MCP_TOOL_TIMEOUT";
/** 主会话不要 shell 时禁掉的工具（子代理继承该限制） */
export const NO_SHELL_TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"] as const;
/** 禁用会话内临时定时器工具：引导模型统一走 Ownward 持久化的 Shift 调度器，避免会话退出后定时丢失 */
export const EPHEMERAL_CRON_TOOLS = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"] as const;

export interface AgentToolsFile {
  url: string;
  token: string;
  noShell?: true;
  workflowAttemptId?: string;
  kind?: string;
  tools?: string[];
  toolTimeoutMs?: number;
}

export interface AgyMcpServerHttp {
  type: "http";
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

export interface AgyMcpServerStdio {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

export type AgyMcpServer = AgyMcpServerHttp | AgyMcpServerStdio;

const MCP_NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** 解析受信配置（providers.agy.mcpServers）里声明的额外 stdio MCP Server，供 agy acp 在 session/new 与 session/resume 时同步预加载，
 *  绕开插件登录态异步重载竞态。只接受规范形状且禁止覆盖保留名 ownward。 */
export function parseAgyExtraMcpServers(raw: unknown): AgyMcpServerStdio[] {
  if (!Array.isArray(raw)) return [];
  const out: AgyMcpServerStdio[] = [], seen = new Set<string>(["ownward"]);
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const command = typeof r.command === "string" ? r.command.trim() : "";
    if (!name || !MCP_NAME.test(name) || seen.has(name) || !command || command.includes("\0")) continue;
    const args = Array.isArray(r.args)
      ? r.args.filter((a): a is string => typeof a === "string" && !a.includes("\0"))
      : [];
    const env: { name: string; value: string }[] = [];
    if (Array.isArray(r.env)) {
      for (const e of r.env) {
        if (e && typeof e === "object" && typeof (e as any).name === "string" && typeof (e as any).value === "string" && (e as any).name && !(e as any).name.includes("\0") && !(e as any).value.includes("\0")) {
          env.push({ name: (e as any).name, value: (e as any).value });
        }
      }
    } else if (r.env && typeof r.env === "object") {
      for (const [k, v] of Object.entries(r.env as Record<string, unknown>)) {
        if (typeof v === "string" && k && !k.includes("\0") && !v.includes("\0")) env.push({ name: k, value: v });
      }
    }
    seen.add(name);
    out.push({ name, command, args, env });
  }
  return out;
}

export function agentToolsFile(dataRoot: string, sessionId: string): string {
  return join(dataRoot, "agent-tools", `${encodeURIComponent(sessionId)}.json`);
}

const TOOL_NAME = /^[a-z][a-z0-9_]{1,63}$/;
export function toolNamesOf(v: unknown): readonly string[] {
  if (!Array.isArray(v)) return AGENT_TOOL_NAMES;
  const names = v.filter((x): x is string => typeof x === "string" && TOOL_NAME.test(x));
  return names.length && names.length === v.length ? [...new Set(names)] : AGENT_TOOL_NAMES;
}

/** 标志随已授权的 Runner 首轮命令传递，不能仅凭易丢失的授权文件决定是否允许 shell。 */
export function workflowStartFields(input: Record<string, unknown>): { workflowAttemptId?: string } {
  const id = input.workflowAttemptId;
  if (id === undefined) return {};
  if (typeof id !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(id) || input.forkFrom !== undefined) {
    throw new Error("工作流首轮身份无效");
  }
  return { workflowAttemptId: id };
}

function readParsedAgentToolsFile(dataRoot: string | undefined, sessionId: string, workflowAttemptId?: string): {
  url: string;
  token: string;
  noShell: boolean;
  kind?: string;
  tools: readonly string[];
  timeout: number;
} | null {
  let v: Partial<AgentToolsFile> | undefined;
  try {
    if (dataRoot) v = JSON.parse(readFileSync(agentToolsFile(dataRoot, sessionId), "utf8"));
  } catch { /* 只有普通会话允许没有授权文件 */ }
  if ((workflowAttemptId || v?.kind === "workflow") && (!workflowAttemptId || v?.kind !== "workflow"
    || v.workflowAttemptId !== workflowAttemptId || v.noShell !== true
    || typeof v.token !== "string" || !v.token.startsWith(encodeURIComponent(sessionId) + ".")
    || typeof v.url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/mcp\/agent$/.test(v.url)
    || !Array.isArray(v.tools) || v.tools.length !== 1 || v.tools[0] !== "workflow_files")) {
    throw new Error("工作流工具授权无效");
  }
  if (typeof v?.url !== "string" || typeof v?.token !== "string" || !v.url || !v.token) return null;
  const timeout = typeof v.toolTimeoutMs === "number" && Number.isFinite(v.toolTimeoutMs) && v.toolTimeoutMs >= 1000
    ? Math.floor(v.toolTimeoutMs) : 0;
  return { url: v.url, token: v.token, noShell: v.noShell === true, kind: v.kind, tools: toolNamesOf(v.tools), timeout };
}

export function hasWorkflowTools(dataRoot: string, sessionId: string, attemptId: string): boolean {
  try { return readParsedAgentToolsFile(dataRoot, sessionId, attemptId)?.kind === "workflow"; }
  catch { return false; }
}

/** Claude Code 参数：--mcp-config + --allowedTools + 禁用临时 Cron 工具（noShell 时一并禁掉写/执行工具）。 */
export function agentToolArgs(url: string, opts: { noShell?: boolean; tools?: readonly string[]; toolTimeoutMs?: number; allowEphemeralCron?: boolean } = {}): string[] {
  const timeout = opts.toolTimeoutMs && opts.toolTimeoutMs >= 1000 ? Math.floor(opts.toolTimeoutMs) : 0;
  const config = {
    mcpServers: {
      ownward: {
        type: "http",
        url,
        headers: { Authorization: `Bearer \${${AGENT_TOKEN_ENV}}` },
        ...(timeout ? { timeout } : {}),
      },
    },
  };
  const tools = opts.tools?.length ? opts.tools : AGENT_TOOL_NAMES;
  const disallowed = [
    ...(opts.noShell ? NO_SHELL_TOOLS : []),
    ...(opts.allowEphemeralCron ? [] : EPHEMERAL_CRON_TOOLS),
  ];
  return [
    "--mcp-config",
    JSON.stringify(config),
    "--allowedTools",
    tools.map((n) => `mcp__ownward__${n}`).join(","),
    ...(disallowed.length ? ["--disallowedTools", disallowed.join(",")] : []),
  ];
}

/** Claude Code 读取入口 */
export function readAgentTools(dataRoot: string | undefined, sessionId: string, provider = "claude", workflowAttemptId?: string): { args: string[]; env: Record<string, string> } | null {
  if (workflowAttemptId && provider !== "claude") throw new Error("该 Provider 不支持工作流");
  const parsed = readParsedAgentToolsFile(dataRoot, sessionId, workflowAttemptId);
  if (!parsed) return null;
  const codebuddy = provider === "codebuddy";
  if (codebuddy && !(parsed.kind === "org-main" && parsed.noShell)) return null;
  const args = agentToolArgs(parsed.url, { noShell: parsed.noShell, tools: parsed.tools, toolTimeoutMs: parsed.timeout });
  if (codebuddy) args.push("--tools", "Read,Glob,Grep", "--strict-mcp-config");
  if (parsed.kind === "workflow") args.push("--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "");
  return {
    args,
    env: { [AGENT_TOKEN_ENV]: parsed.token, ...(parsed.timeout ? { [MCP_TOOL_TIMEOUT_ENV]: String(parsed.timeout) } : {}) },
  };
}

/** Antigravity ACP JSON-RPC session/new 与 session/resume 的 HTTP MCP Server 描述（走 stdin JSON-RPC，不进 argv） */
export function agyMcpServers(url: string, token: string): AgyMcpServerHttp[] {
  return [{
    type: "http",
    name: "ownward",
    url,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  }];
}

/** Antigravity ACP 读取入口 */
export function readAgyAgentTools(dataRoot: string | undefined, sessionId: string, workflowAttemptId?: string): { mcpServers: AgyMcpServerHttp[]; env: Record<string, string>; noShell: boolean } | null {
  const parsed = readParsedAgentToolsFile(dataRoot, sessionId, workflowAttemptId);
  if (!parsed) return null;
  return {
    noShell: parsed.noShell,
    mcpServers: agyMcpServers(parsed.url, parsed.token),
    env: { [AGENT_TOKEN_ENV]: parsed.token },
  };
}

/** Codex CLI `--config` MCP 注入参数（密钥通过 bearer_token_env_var 从子进程环境变量读取，不暴露在 ps argv 中）。
 *  显式设置 default_tools_approval_mode="approve" 只对 Ownward 自身受鉴权且按 kind 过滤的 /mcp/agent 生效：
 *  noShell 主会话启用 approval_policy="never" + read-only 沙箱、普通会话采用非交互 workspace-write 时，
 *  Codex 默认 auto 模式会对未标 readOnlyHint 的编排工具（dispatch_task / follow_task / ask_user 等）触发
 *  "MCP tool call requires approval, but approval policy is never"，预批 ownward 服务可放行编排而不放松原生沙箱。 */
export function codexAgentToolArgs(url: string, opts: { toolTimeoutMs?: number } = {}): string[] {
  const args = [
    "--config",
    `mcp_servers.ownward.url=${JSON.stringify(url)}`,
    "--config",
    `mcp_servers.ownward.bearer_token_env_var=${JSON.stringify(AGENT_TOKEN_ENV)}`,
    "--config",
    'mcp_servers.ownward.default_tools_approval_mode="approve"',
  ];
  if (opts.toolTimeoutMs && opts.toolTimeoutMs >= 1000) {
    args.push("--config", `mcp_servers.ownward.tool_timeout_sec=${Math.ceil(opts.toolTimeoutMs / 1000)}`);
  }
  return args;
}

/** Codex CLI 读取入口 */
export function readCodexAgentTools(dataRoot: string | undefined, sessionId: string, workflowAttemptId?: string): { args: string[]; env: Record<string, string>; noShell: boolean; kind?: string } | null {
  const parsed = readParsedAgentToolsFile(dataRoot, sessionId, workflowAttemptId);
  if (!parsed) return null;
  return {
    noShell: parsed.noShell,
    ...(parsed.kind ? { kind: parsed.kind } : {}),
    args: [
      ...(parsed.kind === "workflow" ? [
        "--ignore-user-config", "--ignore-rules", "--config", "mcp_servers={}", "--config", "project_doc_max_bytes=0",
        "--web-search", "disabled",
        ...["view_image", "image_generation", "goals", "shell_snapshot", "plugins", "apps", "hooks", "computer_use", "multi_agent", "multi_agent_v2",
          "skill_mcp_dependency_install"].flatMap(k => ["--config", `features.${k}=false`]),
      ] : []),
      ...codexAgentToolArgs(parsed.url, { toolTimeoutMs: parsed.timeout }),
    ],
    env: { [AGENT_TOKEN_ENV]: parsed.token },
  };
}

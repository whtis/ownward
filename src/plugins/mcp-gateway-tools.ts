// 远程 MCP 连接器在 `/mcp/agent` 网关上的通用透传工具：
// 为什么不把长桥 160+ 个工具、IBKR 20+ 个工具直接平铺进每个会话的 tools/list：
// 平铺会让每个普通编码会话每轮多背 3~4 万 token 的工具 Schema，且易触碰模型函数数量上限。
// 采用与 Codex `plugin-management` / ToolSearch 一致的「按需列工具 + 网关守卫调用」两步法，
// 所有引擎（Claude / Codex / Antigravity + 主助手）零配置共享同一份 OAuth 2.1 登录态与只读安全墙。

import { AGENT_SESSION_KINDS, registerAgentTool } from "../agent-tool-registry.ts";
import { callRemoteMcpTool, listRemoteMcpAppStatuses, listRemoteMcpTools } from "./mcp-oauth.ts";

registerAgentTool({
  name: "app_mcp_tools",
  kinds: AGENT_SESSION_KINDS,
  annotations: { readOnlyHint: true },
  description:
    "查看 Ownward 已接入的外部应用/券商远程 MCP 连接器状态（如 ibkr、longbridge 及自定义远程 MCP），或按关键词检索某个已连接应用的只读工具列表与参数 Schema。不传 app 时返回所有应用连接状态。",
  inputSchema: {
    type: "object",
    properties: {
      app: {
        type: "string",
        description: "可选：要查看工具的应用 ID，例如 'ibkr' 或 'longbridge'。留空则列出全部应用及其授权连接状态。",
      },
      query: {
        type: "string",
        description: "可选：按工具名或描述过滤的关键词（如 'position'、'option'、'quote'、'order'）。",
      },
    },
  },
  handler: async (_caller, args) => {
    const appId = typeof args.app === "string" ? args.app.trim().toLowerCase() : "";
    if (!appId) {
      return {
        apps: listRemoteMcpAppStatuses(),
        hint: "对 status='connected' 的应用传入 app 参数查看具体可用只读工具；若要直接看 IBKR + 长桥双账户资产汇总，优先调用 portfolio_overview。",
      };
    }
    const q = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const tools = await listRemoteMcpTools(appId);
    const matched = q
      ? tools.filter((t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q))
      : tools;
    return {
      app: appId,
      totalReadOnlyTools: tools.length,
      matchedCount: matched.length,
      tools: matched.slice(0, 40).map((t) => ({
        name: t.name,
        description: t.description.slice(0, 240),
        inputSchema: t.inputSchema,
      })),
    };
  },
});

registerAgentTool({
  name: "app_mcp_call",
  kinds: AGENT_SESSION_KINDS,
  annotations: { readOnlyHint: true },
  description:
    "调用已连接远程 MCP 应用（如 ibkr、longbridge 或其他已授权三方应用）上的只读工具。写操作（下单/撤单/改单/转账）会被 Ownward 网关硬性拦截。",
  inputSchema: {
    type: "object",
    properties: {
      app: {
        type: "string",
        description: "目标应用 ID，例如 'ibkr' 或 'longbridge'",
      },
      tool: {
        type: "string",
        description: "要调用的工具名（可先通过 app_mcp_tools 查询）",
      },
      argumentsJson: {
        type: "string",
        description: "传给该工具的 JSON 对象字符串，例如 '{\"symbols\":[\"NVDA.US\"]}'；无参数可不传或传 '{}'",
      },
    },
    required: ["app", "tool"],
  },
  handler: async (_caller, args) => {
    const appId = String(args.app || "").trim().toLowerCase();
    const toolName = String(args.tool || "").trim();
    if (!appId || !toolName) throw new Error("必须提供 app 与 tool");
    let parsedArgs: Record<string, unknown> = {};
    if (typeof args.argumentsJson === "string" && args.argumentsJson.trim()) {
      let raw: unknown;
      try {
        raw = JSON.parse(args.argumentsJson);
      } catch (e) {
        throw new Error(`argumentsJson 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("argumentsJson 解析后必须是 JSON 对象");
      }
      parsedArgs = raw as Record<string, unknown>;
    }
    return await callRemoteMcpTool(appId, toolName, parsedArgs);
  },
});

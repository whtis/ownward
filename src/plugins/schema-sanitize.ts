// 标准三方插件与远程 MCP 工具的 Schema 归一化与只读安全守卫。
//
// 为什么要有这一层：
// 1. FastMCP（Python `list[str] | None`）和 OpenAPI 生成的 MCP 工具常带 `anyOf`、数组 `type: ["string", "null"]`、
//    空 `required: []` 或缺失 `properties` 的 `object`；直接塞给 `registerAgentTool` 会被 Gemini FunctionDeclaration
//    严格校验拒绝。这里将其无损归约为三引擎（Claude / Codex / Gemini ACP）全部兼容的 JSON Schema 子集。
// 2. 券商远程 MCP（IBKR / 长桥）暴露上百个工具，其中包含下单、撤单、改单、转账等写操作；网关层在只读模式下通过正向/负向
//    双重规则将其硬拦截在门外，绝不依赖大模型自觉。

const VALID_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);

/** 展开标准插件包（Claude Code / Codex / Ownward）中的目录宏。 */
export function expandPluginMacros(value: string, pluginDir: string): string {
  return value
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginDir)
    .replaceAll("${CODEX_PLUGIN_ROOT}", pluginDir)
    .replaceAll("${OWNWARD_PLUGIN_ROOT}", pluginDir)
    .replaceAll("${PLUGIN_ROOT}", pluginDir);
}

function sanitizeNode(raw: unknown, depth = 0): Record<string, unknown> {
  if (depth > 8 || !raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "string" };
  }
  const src = raw as Record<string, unknown>;
  const desc = typeof src.description === "string" && src.description.trim()
    ? { description: src.description.trim().slice(0, 600) }
    : {};

  // 解包 nullable anyOf / oneOf，例如 FastMCP 生成的 anyOf: [{type: "array", ...}, {type: "null"}]
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = src[key];
    if (Array.isArray(branches) && branches.length > 0) {
      const nonNull = branches.filter((b) => !(b && typeof b === "object" && (b as any).type === "null"));
      const picked = nonNull[0] ?? branches[0];
      const inner = sanitizeNode(picked, depth + 1);
      return { ...inner, ...desc };
    }
  }

  let t: string | undefined;
  if (typeof src.type === "string" && VALID_TYPES.has(src.type)) {
    t = src.type;
  } else if (Array.isArray(src.type)) {
    const found = src.type.find((x): x is string => typeof x === "string" && VALID_TYPES.has(x));
    if (found) t = found;
  } else if (src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)) {
    t = "object";
  } else if (src.items) {
    t = "array";
  } else if (Array.isArray(src.enum)) {
    t = "string";
  }

  if (!t) return { type: "string", ...desc };

  if (t === "object") {
    const rawProps = src.properties && typeof src.properties === "object" && !Array.isArray(src.properties)
      ? src.properties as Record<string, unknown>
      : {};
    const properties: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (!k || k.includes("\0")) continue;
      properties[k] = sanitizeNode(v, depth + 1);
    }
    const req = Array.isArray(src.required)
      ? [...new Set(src.required.filter((x): x is string => typeof x === "string" && !!x && x in properties))]
      : [];
    return {
      type: "object",
      properties,
      ...(req.length ? { required: req } : {}),
      ...desc,
    };
  }

  if (t === "array") {
    return {
      type: "array",
      items: sanitizeNode(src.items, depth + 1),
      ...desc,
    };
  }

  if (t === "string" && Array.isArray(src.enum)) {
    const vals = [...new Set(src.enum.filter((x): x is string => typeof x === "string" && x.length > 0))];
    if (vals.length > 0) {
      return { type: "string", enum: vals, ...desc };
    }
  }

  return { type: t, ...desc };
}

/** 将任意外部 MCP 工具的 inputSchema 归一化为通过 validateAgentToolSchema 的顶层 object schema。 */
export function sanitizeMcpInputSchema(raw: unknown): Record<string, unknown> {
  const out = sanitizeNode(raw, 0);
  if (out.type !== "object") {
    return { type: "object", properties: {} };
  }
  return out;
}

const MUTATING_VERB_RE = /(?:^|[_.-])(place|submit|stage|cancel|modify|replace|amend|delete|remove|withdraw|transfer|deposit|execute|create|update|insert|upsert|patch|post|put|send|revoke|reset|clear|close_position|liquidate|buy|sell|trade_order)(?:$|[_.-])/i;
const SAFE_QUERY_RE = /(?:^|[_.-])(get|list|read|query|search|fetch|find|view|show|check|status|summary|overview|balance|balances|position|positions|quote|quotes|candlestick|candlesticks|kline|history|historical|chain|chains|expiry|expiries|greeks|detail|details|info|news|watchlist|orders|trades|executions|cash|margin|account|accounts|portfolio)(?:$|[_.-])/i;

export interface ToolAccessPolicy {
  mode?: "read-only" | "all";
  allowTools?: readonly string[];
  denyTools?: readonly string[];
}

/** 判断一个外部 MCP 工具在给定安全策略下是否允许暴露与调用。默认对远程连接器采用严格只读策略。 */
export function isReadOnlyMcpTool(
  tool: { name: string; description?: string; annotations?: Record<string, unknown> },
  policy: ToolAccessPolicy = { mode: "read-only" },
): boolean {
  const name = tool.name.trim();
  if (!name) return false;
  if (policy.denyTools?.includes(name)) return false;
  if (policy.allowTools?.length) return policy.allowTools.includes(name);
  if (policy.mode === "all") return true;

  const ann = tool.annotations;
  if (ann) {
    if (ann.destructiveHint === true || ann.readOnlyHint === false) return false;
    if (ann.readOnlyHint === true && !MUTATING_VERB_RE.test(name)) return true;
  }
  if (MUTATING_VERB_RE.test(name)) return false;
  // 若工具名既无明确只读词根又在描述中声明会提交/修改/撤销订单，一律拦截
  const desc = String(tool.description || "");
  if (/\b(place|submit|cancel|modify|replace|amend|withdraw|transfer)\s+(an?\s+)?(order|orders|trade|funds|position)/i.test(desc)) {
    return false;
  }
  if (/提交订单|下单|撤单|改单|划转资金|转账/.test(desc) && !/不会下单|只读|查询/.test(desc)) {
    return false;
  }
  return SAFE_QUERY_RE.test(name) || !MUTATING_VERB_RE.test(name);
}

/** 将外部插件名与工具名拼接为合法的 `/mcp/agent` 工具标识符（`^[a-z][a-z0-9_]{1,63}$`）。 */
export function buildAgentToolName(prefix: string, rawToolName: string): string {
  const cleanPrefix = prefix.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "plg";
  const cleanTool = rawToolName.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
  const combined = cleanTool.startsWith(`${cleanPrefix}_`) ? cleanTool : `${cleanPrefix}_${cleanTool}`;
  const normalized = /^[a-z]/.test(combined) ? combined : `p_${combined}`;
  return normalized.slice(0, 63).replace(/_+$/g, "");
}

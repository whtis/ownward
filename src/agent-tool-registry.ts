// agent 工具注册表（daemon 侧）：/mcp/agent 下发给 CLI 的工具都在这里登记，按会话 kind 过滤。
//
// 为什么要有这一层：角色主会话（role-main）之外要加 Ownward 主会话（org-main，多角色编排设计第 4 节），
// 两种会话拿到的工具集不同（org-main 多 list_roles / consult_role），而工具的实现散在各自的模块里
// （role-main.ts 三个任务工具、consult-role.ts）。各模块只管「登记」，/mcp/agent 的 tools/list、tools/call
// 都从这里读，role-main.ts 不用为每个新工具改一次 TOOLS 表和 if 链。
//
// 登记发生在模块加载时，所以处理请求前要先 loadAgentTools()：AGENT_TOOL_MODULES 列出所有会登记工具的模块，
// 新模块加一行即可。模块加载失败不吞：工具少了是要让人看见的（规则 9）。
//
// 和 agent-tools.ts 的分工：那边是 Runner 进程也要用的零依赖文件（授权文件格式、CLI 参数拼接）；
// 这边只在 daemon 进程里跑，可以引任务表等重依赖。
import type { WorkTask } from "./dispatch.ts";
import { isLabEnabled, type LabFeatureId } from "./labs.ts";
import { workflowFilesTool } from "./workflows/tools.ts";

/** 带工具的会话种类：role-main = 角色主会话（kind: "role-main" 的任务）；org-main = Ownward 主会话（全局一条）；room-member = 协作室成员 */
export type AgentSessionKind = "role-main" | "org-main" | "task" | "room-member" | "workflow";
/** 允许插件注册的会话类型。工作流为封闭集合，不能加入通配插件授权。 */
export const AGENT_SESSION_KINDS: readonly AgentSessionKind[] = ["role-main", "org-main", "task", "room-member"] as const;

/** 调用者：由 /mcp/agent 按 token → session → 任务查出来，工具参数里没有「我是谁」 */
export interface ToolCaller { mainTask: WorkTask; sessionLive: boolean; kind: AgentSessionKind; sessionId?: string; commandId?: string; runId?: string }

export interface AgentToolDef {
  name: string;
  /** 写给模型看的规则：每个进程都会重新加载，模型压缩上下文后也还在（DESIGN 4.4） */
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  /** 哪些会话种类能看到、能调这个工具 */
  kinds: readonly AgentSessionKind[];
  /** 可选：挂靠实验室开关；对应实验未开启时不会暴露给模型、调用也会被拒绝 */
  lab?: LabFeatureId;
  /** 抛 Error 即 isError 回给模型（message 截 800 字）；返回值 JSON 化放进 content[0].text */
  handler: (caller: ToolCaller, args: Record<string, unknown>) => Promise<unknown>;
}

const registry = new Map<string, AgentToolDef>();

const SCHEMA_TYPES = new Set(["object", "array", "string", "number", "integer", "boolean"]);

function validateSchemaNode(toolName: string, node: unknown, path: string): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    throw new Error(`agent tool ${toolName} schema ${path} 必须是对象`);
  }
  const rec = node as Record<string, unknown>;
  if ("enum" in rec && rec.type !== "string") {
    throw new Error(`agent tool ${toolName} schema ${path}.enum 必须配合 type: "string"`);
  }
  if (typeof rec.type !== "string" || !SCHEMA_TYPES.has(rec.type)) {
    throw new Error(`agent tool ${toolName} schema ${path}.type 不合法: ${String(rec.type)}`);
  }
  if ("enum" in rec) {
    if (!Array.isArray(rec.enum) || rec.enum.length === 0) {
      throw new Error(`agent tool ${toolName} schema ${path}.enum 不能为空数组`);
    }
    const seen = new Set<string>();
    for (let i = 0; i < rec.enum.length; i++) {
      const item = rec.enum[i];
      // Gemini GenerateContentRequest FunctionDeclaration 严禁 enum 含空字符串（会直接 400 INVALID_ARGUMENT）
      if (typeof item !== "string" || item.length === 0) {
        throw new Error(`agent tool ${toolName} schema ${path}.enum[${i}] 必须是非空字符串`);
      }
      if (seen.has(item)) {
        throw new Error(`agent tool ${toolName} schema ${path}.enum 含重复值: ${item}`);
      }
      seen.add(item);
    }
  }
  if (rec.type === "object") {
    if (!rec.properties || typeof rec.properties !== "object" || Array.isArray(rec.properties)) {
      throw new Error(`agent tool ${toolName} schema ${path}.properties 必须是对象`);
    }
    const props = rec.properties as Record<string, unknown>;
    for (const [key, child] of Object.entries(props)) {
      validateSchemaNode(toolName, child, `${path}.properties.${key}`);
    }
    if ("required" in rec) {
      if (!Array.isArray(rec.required) || rec.required.length === 0) {
        throw new Error(`agent tool ${toolName} schema ${path}.required 不能为空数组（无必填项请省略）`);
      }
      const reqSeen = new Set<string>();
      for (const key of rec.required) {
        if (typeof key !== "string" || !key || !(key in props)) {
          throw new Error(`agent tool ${toolName} schema ${path}.required 引用了未定义属性: ${String(key)}`);
        }
        if (reqSeen.has(key)) {
          throw new Error(`agent tool ${toolName} schema ${path}.required 含重复属性: ${key}`);
        }
        reqSeen.add(key);
      }
    }
  } else if (rec.type === "array") {
    validateSchemaNode(toolName, rec.items, `${path}.items`);
  }
}

export function validateAgentToolSchema(toolName: string, schema: Record<string, unknown>): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || schema.type !== "object") {
    throw new Error(`agent tool ${toolName} 顶层 inputSchema.type 必须是 "object"`);
  }
  validateSchemaNode(toolName, schema, "inputSchema");
}

/** 同名重复登记按后者为准（测试里会反复 import）。name 必须是 CLI 工具名允许的字符 */
export function registerAgentTool(def: AgentToolDef): void {
  if (def.kinds.includes("workflow") || def.name === workflowFilesTool.name) throw new Error("工作流工具不能动态注册");
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(def.name)) throw new Error(`agent tool 名字不合法: ${def.name}`);
  if (!def.kinds.length) throw new Error(`agent tool ${def.name} 没有指定 kinds`);
  validateAgentToolSchema(def.name, def.inputSchema);
  registry.set(def.name, def);
}

function isToolEnabled(def: AgentToolDef): boolean {
  return !def.lab || isLabEnabled(def.lab);
}

export function agentToolsFor(kind: AgentSessionKind): AgentToolDef[] {
  if (kind === "workflow") return isToolEnabled(workflowFilesTool) ? [workflowFilesTool] : [];
  return [...registry.values()].filter((d) => d.kinds.includes(kind) && isToolEnabled(d));
}
export function agentToolNamesFor(kind: AgentSessionKind): string[] { return agentToolsFor(kind).map((d) => d.name); }
export function findAgentTool(name: unknown, kind: AgentSessionKind): AgentToolDef | undefined {
  if (typeof name !== "string") return undefined;
  if (kind === "workflow") return agentToolsFor(kind).find((tool) => tool.name === name);
  const d = registry.get(name);
  return d && d.kinds.includes(kind) && isToolEnabled(d) ? d : undefined;
}
export function disabledLabForTool(name: unknown, kind: AgentSessionKind): LabFeatureId | null {
  if (typeof name !== "string") return null;
  const d = registry.get(name);
  return d && d.kinds.includes(kind) && d.lab && !isLabEnabled(d.lab) ? d.lab : null;
}
/** 给 tools/list 的形状（不带 handler / kinds） */
export function agentToolListFor(kind: AgentSessionKind): { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[] {
  return agentToolsFor(kind).map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) }));
}

/** 所有会登记工具的模块。新模块加一行；路径相对本文件 */
export const AGENT_TOOL_MODULES: readonly string[] = [
  "./org-main.ts",
  "./ask-user.ts",
  "./delegation.ts",
  "./orchestrator/tools.ts",
  "./shift/mcp-tools.ts",
  "./share.ts",
  "./git-hygiene.ts",
  "./plugins/mcp-gateway-tools.ts",
  "./portfolio/index.ts",
  "./rooms/tools.ts",
  "./insights/mcp-tool.ts",
];
let loaded: Promise<void> | null = null;
/** 处理 /mcp/agent 请求、给会话发授权文件之前调一次；之后是空操作（同时加载 ~/.ownward/plugins 工具） */
export function loadAgentTools(): Promise<void> {
  if (!loaded) loaded = (async () => {
    for (const m of AGENT_TOOL_MODULES) await import(m);
    const { loadPlugins } = await import("./plugins/loader.ts");
    await loadPlugins();
  })().catch((e) => { loaded = null; throw e; });
  return loaded;
}
/** 只给测试：清空后重新登记 */
export function resetAgentToolsForTest(): void { registry.clear(); loaded = null; }

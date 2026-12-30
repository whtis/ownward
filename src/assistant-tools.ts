// 仅记录 /mcp/agent 已完成鉴权和工具查找的主会话调用。进度只暴露工具名、起点，
// 与 Runner 完成事件互补；进程重启后不能据此判定某次调用成功或失败。
import type { AgentToolDef, ToolCaller } from "./agent-tool-registry.ts";

interface Activity { tool: string; startedAt: string }
const active = new Set<Activity & { scope: string }>();
const turnKey = (sessionId: string, runId: string, commandId: string) => JSON.stringify([sessionId, runId, commandId]);

export function getActiveAssistantTools(sessionId: string, runId: string, commandId: string): Activity[] {
  const scope = turnKey(sessionId, runId, commandId);
  return [...active].filter(call => call.scope === scope).map(({ tool, startedAt }) => ({ tool, startedAt }));
}

export function isReadOnlyTool(tool: AgentToolDef): boolean {
  return tool.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true;
}

// history:read 超时仍会返回 session 元数据。只看结构化错误，不扫描会话内容中的错误字样。
function failed(result: any): boolean {
  return result?.isError === true || result?.ok === false || !!result?.error;
}

export function hasAssistantToolError(tool: string, result: unknown): boolean {
  if (failed(result)) return true;
  if (tool !== "clawd_sessions") return false;
  const payload = result as any;
  if (failed(payload?.history)) return true;
  // Codex 将网关的 JSON 结果放在 MCP text 块内，后续块可能还有队列提示。
  const text = typeof result === "string" ? result : payload?.content?.[0]?.text;
  if (typeof text !== "string") return false;
  try {
    const parsed = JSON.parse(text);
    return failed(parsed) || failed(parsed?.history);
  } catch { return false; }
}

type Reply = { text: string; ok: boolean };
interface Read { scope: string; tool: AgentToolDef; reply: Promise<Reply>; expires: number }
const reads = new Map<string, Read>();
const TTL_MS = 15_000;
const MAX_READS = 32;

// 定时回收空闲后的快照。定时器不捕获某个请求或结果，被驱逐的快照即可释放。
let sweepTimer: ReturnType<typeof setTimeout> | undefined;
function sweep(): void {
  sweepTimer = undefined;
  const now = Date.now();
  for (const [key, read] of reads) if (read.expires <= now) reads.delete(key);
  if (reads.size) sweepTimer = setTimeout(sweep, TTL_MS).unref();
}

// readOnlyHint 也可能表示可轮询的实时状态。仅对指定 Persona 详情、指定会话的历史快照
// 合并相同请求；列表、通用 RPC、状态查询及未知参数始终透传。参数顺序不影响命中。
function snapshotKey(scope: string, taskId: string, tool: AgentToolDef, args: Record<string, unknown>): string | undefined {
  if (tool.name === "clawd_personas") {
    if (Object.keys(args).length !== 1 || typeof args.personaId !== "string" || !args.personaId.trim()) return;
  } else if (tool.name === "clawd_sessions") {
    if (typeof args.sessionId !== "string" || !args.sessionId.trim() ||
        ("includeHistory" in args && args.includeHistory !== true) ||
        ("historyLimit" in args && !Number.isSafeInteger(args.historyLimit)) ||
        Object.keys(args).some(k => !["sessionId", "historyLimit", "includeHistory"].includes(k))) return;
  } else return;
  return JSON.stringify([scope, taskId, tool.name, Object.keys(args).sort().map(k => [k, args[k]])]);
}

function completeSnapshot(tool: string, value: any, args: Record<string, unknown>): boolean {
  if (tool === "clawd_personas") return value?.personaId === args.personaId;
  return value?.session?.sessionId === args.sessionId && value.liveRuntime === null &&
    !failed(value.session) && Array.isArray(value.history?.messages);
}

function invalidate(scope: string): void {
  for (const [key, read] of reads) if (read.scope === scope) reads.delete(key);
}

/** 每次调用仍先走 callerFor 和 findAgentTool。只复用已序列化快照，队列提示等请求级信息由网关另加。 */
export async function callAgentTool(caller: ToolCaller, tool: AgentToolDef, args: Record<string, unknown>): Promise<Reply> {
  const { sessionId, runId, commandId } = caller;
  if (caller.kind !== "org-main" || caller.mainTask.kind !== "org-main" || !caller.sessionLive || !sessionId || !runId || !commandId) {
    return { text: JSON.stringify(await tool.handler(caller, args)), ok: true };
  }
  const scope = turnKey(sessionId, runId, commandId);
  const readOnly = isReadOnlyTool(tool);
  const key = readOnly ? snapshotKey(scope, caller.mainTask.id, tool, args) : undefined;
  const now = Date.now();
  const hit = key && reads.get(key);
  if (hit && hit.tool === tool && hit.expires > now) return hit.reply;

  if (!readOnly) invalidate(scope);
  const call = { scope, tool: tool.name, startedAt: new Date(now).toISOString() };
  active.add(call);
  let keep = false;
  const invoke = async (): Promise<Reply> => {
    const value = await tool.handler(caller, args);
    const text = JSON.stringify(value);
    const ok = !hasAssistantToolError(tool.name, value);
    if (key && ok && text && Buffer.byteLength(text) <= 64 * 1024 && completeSnapshot(tool.name, value, args)) {
      keep = true;
    }
    return { text, ok };
  };
  const reply = invoke();
  if (key) {
    reads.delete(key);
    if (reads.size >= MAX_READS) reads.delete(reads.keys().next().value);
    reads.set(key, { scope, tool, reply, expires: now + 45_000 });
    sweepTimer ??= setTimeout(sweep, TTL_MS).unref();
  }
  try {
    return await reply;
  } finally {
    active.delete(call);
    if (!readOnly) invalidate(scope);
    const entry = key && reads.get(key);
    if (entry && entry.reply === reply) {
      if (!keep) reads.delete(key);
      else entry.expires = Date.now() + TTL_MS;
    }
  }
}

// 运行洞察轻量脱敏元数据日志（严格零正文、零参数、零输出，只记工具名/耗时/结果与压缩计数）。
// 写入失败静默吞掉，绝不阻塞主业务路径（/mcp/agent 或 session-compact）。
import { appendFileSync } from "fs";
import { join } from "path";
import { DATA, ensureDir } from "../util.ts";

export interface McpCallLogEntry {
  id: string;
  at: string;
  tool: string;
  callerKind: string;
  taskId: string;
  roleId: string;
  ok: boolean;
  durationMs: number;
}

export interface CompactLogEntry {
  id: string;
  at: string;
  taskId: string;
  ctxTokens: number;
  source: "auto" | "manual";
}

export const mcpCallsFile = (root = DATA) => join(root, "insights", "mcp-calls.jsonl");
export const compactsFile = (root = DATA) => join(root, "insights", "compacts.jsonl");

export function appendMcpCall(
  entry: Omit<McpCallLogEntry, "id" | "at"> & { id?: string; at?: string },
  root = DATA,
): void {
  try {
    ensureDir(join(root, "insights"));
    const row: McpCallLogEntry = {
      id: entry.id || `mcp-${crypto.randomUUID().slice(0, 12)}`,
      at: entry.at || new Date().toISOString(),
      tool: String(entry.tool || "").slice(0, 80),
      callerKind: String(entry.callerKind || "").slice(0, 32),
      taskId: String(entry.taskId || "").slice(0, 128),
      roleId: String(entry.roleId || "").slice(0, 128),
      ok: entry.ok === true,
      durationMs: Math.max(0, Math.round(Number(entry.durationMs) || 0)),
    };
    appendFileSync(mcpCallsFile(root), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch {
    // 观测日志不可阻塞业务调用
  }
}

export function appendCompactEvent(
  entry: Omit<CompactLogEntry, "id" | "at"> & { id?: string; at?: string },
  root = DATA,
): void {
  try {
    ensureDir(join(root, "insights"));
    const row: CompactLogEntry = {
      id: entry.id || `cmp-${crypto.randomUUID().slice(0, 12)}`,
      at: entry.at || new Date().toISOString(),
      taskId: String(entry.taskId || "").slice(0, 128),
      ctxTokens: Math.max(0, Math.round(Number(entry.ctxTokens) || 0)),
      source: entry.source === "manual" ? "manual" : "auto",
    };
    appendFileSync(compactsFile(root), JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch {
    // 观测日志不可阻塞压缩巡检
  }
}

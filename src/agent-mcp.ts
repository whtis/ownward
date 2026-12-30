// Agent MCP 网关与异步任务台账（V4：移除长期角色主会话 role-main，保留 /mcp/agent 与请求台账）。
import { appendFileSync, chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { timingSafeEqual } from "crypto";
import { DATA, dashboardPort, ensureDir, log } from "./util.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { agentToolsFile, toolNamesOf, type AgentToolsFile } from "./agent-tools.ts";
import { agentToolListFor, agentToolNamesFor, disabledLabForTool, findAgentTool, loadAgentTools, type AgentSessionKind, type ToolCaller } from "./agent-tool-registry.ts";
import { labDisabledMessage } from "./labs.ts";
export type { ToolCaller } from "./agent-tool-registry.ts";
import { LOST_AFTER_MS, judgeCommand, realCommandDeps, type CommandDeps, type CommandOutcome } from "./command-report.ts";
import { appendMcpCall } from "./insights/mcp-log.ts";
import { callAgentTool, isReadOnlyTool } from "./assistant-tools.ts";
import { assistantQueueHint } from "./assistant-queue-hint.ts";

export { reportFromCommand, type TurnMsg } from "./command-report.ts";

export const DEDUPE_MS = 10 * 60_000;

/** 长期控制会话（org-main 及历史遗留 role-main）不算独立工作事项，不进收割与回收。 */
export function isWorkTask(t: Pick<WorkTask, "kind">): boolean {
  return t.kind !== "role-main" && t.kind !== "org-main";
}

// ---- 台账：data/roles/main-requests.jsonl，只追加。requested → task → reported → read ----
export type MainOutcome = CommandOutcome;
export interface MainRequest {
  id: string;
  roleId: string;
  mainTaskId: string;
  kind: "start" | "continue";
  text: string;
  at: string;
  delegationPurpose?: "work" | "review" | "research";
  taskId?: string;
  mutationId?: string;
  userMsgId?: string;
  dispatchDir?: string;
  threadId?: string;
  /** 用户原话中显式提及的 Ownward 分享 token，允许新派发的任务原地更新对应分享页。 */
  shareIds?: string[];
  outcome?: MainOutcome;
  report?: string;
  truncated?: boolean;
  title?: string;
  reportedAt?: string;
  read?: boolean;
}
export type LedgerEvent =
  | { ev: "requested"; id: string; roleId: string; mainTaskId: string; kind: "start" | "continue"; text: string; at: string; taskId?: string; mutationId?: string; userMsgId?: string; dispatchDir?: string; threadId?: string; shareIds?: string[]; delegationPurpose?: "work" | "review" | "research" }
  | { ev: "task"; id: string; taskId: string; mutationId: string; at: string }
  | { ev: "reported"; id: string; outcome: MainOutcome; report: string; truncated?: boolean; title?: string; at: string }
  | { ev: "read"; ids: string[]; at: string }
  | { ev: "dirty"; mainTaskId: string; files: number; at: string };

const ledgerFile = (root = DATA) => join(root, "roles", "main-requests.jsonl");

export function appendLedger(e: LedgerEvent, root = DATA): void {
  ensureDir(join(root, "roles"));
  appendFileSync(ledgerFile(root), JSON.stringify(e) + "\n", { mode: 0o600 });
}

export function foldLedger(raw: string): MainRequest[] {
  const m = new Map<string, MainRequest>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: LedgerEvent;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.ev === "requested") { const { ev: _ev, ...rest } = e; m.set(e.id, rest); }
    else if (e.ev === "task") { const r = m.get(e.id); if (r) { r.taskId = e.taskId; r.mutationId = e.mutationId; } }
    else if (e.ev === "reported") { const r = m.get(e.id); if (r && !r.outcome) Object.assign(r, { outcome: e.outcome, report: e.report, truncated: e.truncated, title: e.title, reportedAt: e.at }); }
    else if (e.ev === "read") for (const id of e.ids) { const r = m.get(id); if (r) r.read = true; }
  }
  return [...m.values()];
}

export function readLedger(root = DATA): MainRequest[] {
  try { return foldLedger(readFileSync(ledgerFile(root), "utf8")); } catch { return []; }
}

const chains = new Map<string, Promise<unknown>>();
export function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  chains.set(key, next);
  return next;
}

export class MainError extends Error {
  constructor(msg: string, readonly code = "AGENT_TOOL_REFUSED") { super(msg); }
}

export const newRequestId = () => `mreq-${crypto.randomUUID().slice(0, 12)}`;

export const taskStatus = (t: WorkTask, s: any): string =>
  (s?.pending || []).length ? "等用户批准"
    : s?.turn === "running" ? "进行中"
    : t.uncertain ? "结果未知"
    : t.exitCode && t.exitCode !== 0 ? `上一轮没成功（退出码 ${t.exitCode}）` : "空闲";

/** 签发 /mcp/agent 工具授权文件（跨引擎通用：claude / agy / codex 均可按 sessionId 读取注入）。
 *  返回 true 表示既有会话的工具清单发生了变化（如热切换实验室开关），调用方可据此轮转常驻进程重新握手。 */
export function grantAgentTools(sessionId: string, root = DATA, noShell = false, opts: { kind?: AgentSessionKind; toolTimeoutMs?: number; workflowAttemptId?: string } = {}): boolean {
  const f = agentToolsFile(root, sessionId), kind = opts.kind ?? "org-main";
  const tools = agentToolNamesFor(kind);
  const toolTimeoutMs = opts.toolTimeoutMs && opts.toolTimeoutMs >= 1000 ? Math.floor(opts.toolTimeoutMs) : undefined;
  let existing: Partial<AgentToolsFile> | null = null;
  try { existing = JSON.parse(readFileSync(f, "utf8")); } catch { /* 新建 */ }
  if (kind === "workflow" && (!opts.workflowAttemptId || !noShell || tools.length !== 1 || tools[0] !== "workflow_files")) {
    throw new MainError("工作流需要启用受限文件工具和 noShell");
  }
  if (existing && ((kind === "workflow") !== (existing.kind === "workflow") || existing.workflowAttemptId !== opts.workflowAttemptId)) {
    throw new MainError("禁止更改工作流会话的工具类别");
  }
  const token = typeof existing?.token === "string" && existing.token ? existing.token : "";
  const prevTools = JSON.stringify([...toolNamesOf(existing?.tools)].sort());
  const nextTools = JSON.stringify([...toolNamesOf(tools)].sort());
  const url = `http://127.0.0.1:${dashboardPort()}/mcp/agent`;
  const same = token
    && existing?.url === url
    && (existing?.noShell === true) === noShell
    && (existing?.kind ?? "org-main") === kind
    && prevTools === nextTools
    && (existing?.toolTimeoutMs ?? undefined) === toolTimeoutMs;
  if (same) return false;
  ensureDir(join(root, "agent-tools"));
  chmodSync(join(root, "agent-tools"), 0o700);
  const body: AgentToolsFile = {
    url,
    token: token || `${encodeURIComponent(sessionId)}.${crypto.randomUUID().replaceAll("-", "")}`,
    ...(noShell ? { noShell: true } : {}),
    kind,
    ...(kind === "workflow" ? { workflowAttemptId: opts.workflowAttemptId } : {}),
    tools: [...toolNamesOf(tools)],
    ...(toolTimeoutMs ? { toolTimeoutMs } : {}),
  };
  const tmp = `${f}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
  renameSync(tmp, f);
  // 配对重启后 Runner 会重新读取地址，单纯的端口变化不需要另开主会话。
  return !!token && prevTools !== nextTools;
}

export async function guardCallerLive(c: ToolCaller): Promise<void> {
  if (!c.sessionLive) throw new MainError("当前会话没有进行中的一轮（可能已被停止），不能继续派发任务。");
  const { SessionRepository } = await import("./sessions/repository.ts");
  const { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts");
  const s = new SessionRepository(DATA).getByTaskId(c.mainTask.id);
  const commands = s ? new SessionRunnerBridgeStore(DATA).list(s.id) : [];
  if (c.commandId || c.kind === "task") {
    const active = commands.find((x) => x.commandId === c.commandId && x.runId === c.runId && x.taskId === c.mainTask.id && !x.terminal && ["start-run", "resume-run", "send-input"].includes(x.kind));
    if (!s || s.control !== "ownward" || !active) {
      throw new MainError("原派工轮次已结束或输入权已释放，不能继续派发任务。");
    }
    if (String(active.clientMutationId || "").startsWith("consult:")) {
      throw new MainError("当前是只读问题轮次，不能派发任务。");
    }
  }
}

export const guard = guardCallerLive;

export function unreadReports(mainTaskId: string, root = DATA): MainRequest[] {
  return readLedger(root).filter((r) => r.mainTaskId === mainTaskId && r.outcome && !r.read);
}

export function reportsBlock(list: MainRequest[]): string {
  if (!list.length) return "";
  return [
    "你上次说话之后回来的任务结论（用户已经看到了，不用复述）：",
    ...list.map((r) => `- 任务 ${r.taskId || "?"}「${r.title || r.text.slice(0, 40)}」：${r.outcome}\n${r.report}`),
  ].join("\n");
}

export type SweepDeps = CommandDeps;
let sweeping = false;
let sweepDirty = false;

export async function sweepRequests(deps: SweepDeps, root = DATA, now = Date.now()): Promise<number> {
  let n = 0;
  const tasks = deps.tasks();
  const existingLedger = readLedger(root);
  for (const r of existingLedger) {
    if (r.outcome) continue;
    try { n += await sweepOne(r); } catch (e) { log(`agent ledger sweep [${r.id}]: ${(e as Error)?.message || e}`); }
  }
  return n;

  async function sweepOne(r: MainRequest): Promise<number> {
    let count = 0;
    const age = now - (Date.parse(r.at) || 0);
    const report = (outcome: MainOutcome, text: string, title?: string, truncated?: boolean) => {
      const reportedAt = new Date(now).toISOString();
      appendLedger({ ev: "reported", id: r.id, outcome, report: text, ...(truncated ? { truncated } : {}), ...(title ? { title } : {}), at: reportedAt }, root);
      count++;
    };
    let taskId = r.taskId, mutationId = r.mutationId;
    if (!taskId) {
      const owned = tasks.find((t) => t.mainRequestId === r.id);
      if (!owned) {
        if (age > LOST_AFTER_MS) report("failed", "任务没开出来，也不确定卡在哪一步，需要的话重新说一遍。");
        return count;
      }
      taskId = owned.id;
      mutationId = `dispatch:${owned.id}`;
      appendLedger({ ev: "task", id: r.id, taskId, mutationId, at: new Date(now).toISOString() }, root);
    }
    const t = tasks.find((x) => x.id === taskId);
    if (!t) { report("failed", "这个任务已经不在了，结果带不回来。"); return count; }
    const title = t.title || t.task.slice(0, 60);
    const out = await judgeCommand(deps, t, mutationId!, age);
    if (out) report(out.outcome, out.report, title, out.truncated);
    return count;
  }
}

let sweepInFlight: Promise<void> | null = null;
/** 并发调用不丢也不抢跑：正在扫时只记 dirty，并返回同一个在途 Promise（含 dirty 尾重跑）——
 *  终态唤醒按「落台账 → 投影回主对话」顺序 await 时，台账一定已经写完，不会被 10s 定时那一轮抢在前面而退回等下一个 10s。 */
export function sweepAgentLedger(): Promise<void> {
  if (!existsSync(ledgerFile())) return Promise.resolve();
  if (sweeping && sweepInFlight) { sweepDirty = true; return sweepInFlight; }
  sweeping = true;
  sweepInFlight = (async () => {
    try {
      do {
        sweepDirty = false;
        await sweepRequests(await realCommandDeps());
      } while (sweepDirty && existsSync(ledgerFile()));
    } finally {
      sweeping = false;
      sweepInFlight = null;
    }
  })();
  return sweepInFlight;
}

// ---- MCP JSON-RPC HTTP Handler (/mcp/agent) ----
const MCP_BODY_MAX = 64 * 1024;
const rpc = (id: unknown, result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json" } });
const rpcError = (id: unknown, code: number, message: string, status = 200) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }), { status, headers: { "Content-Type": "application/json" } });

async function callerFor(req: Request): Promise<ToolCaller | null> {
  const token = /^Bearer (\S+)$/.exec(req.headers.get("authorization") || "")?.[1] || "";
  const at = token.indexOf(".");
  if (at <= 0) return null;
  let sessionId = "";
  try { sessionId = decodeURIComponent(token.slice(0, at)); } catch { return null; }
  let expected = "", grantKind = "", grantAttemptId = "", noShell = false;
  try {
    const parsed = JSON.parse(readFileSync(agentToolsFile(DATA, sessionId), "utf8"));
    expected = String(parsed.token || "");
    grantKind = String(parsed.kind || "");
    noShell = parsed.noShell === true;
    grantAttemptId = parsed.workflowAttemptId;
  } catch { return null; }
  const a = Buffer.from(token), b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const { SessionRepository } = await import("./sessions/repository.ts");
  const session = new SessionRepository(DATA).getById(sessionId);
  if (!session || session.control !== "ownward") return null;
  const { SessionRunnerBridgeStore } = await import("./kernel/sessions/bridge-store.ts");
  const active = new SessionRunnerBridgeStore(DATA).list(session.id).filter((c) => !c.terminal && ["start-run", "resume-run", "send-input"].includes(c.kind));
  const activeTasks = new Set(active.map((c) => c.taskId));
  if (activeTasks.size > 1) return null;
  const activeTaskId = active[0]?.taskId;
  const mainTask = loadTasks().find((t) =>
    session.taskIds.includes(t.id)
    && (!activeTaskId || t.id === activeTaskId)
    && (t.kind === "org-main" || (t.engine && !t.kind && !t.verticalId && (t.roleId || t.workflowAttemptId)))
  );
  if (!mainTask) return null;
  // 工作流不要求绑定角色。授权、会话、任务有一个指向工作流就必须全部匹配，失败时绝不回退普通工具。
  if (grantKind === "workflow" || session.workflowAttemptId || mainTask.workflowAttemptId) {
    const command = active[0];
    if (grantKind !== "workflow" || !noShell || !session.workflowAttemptId
      || grantAttemptId !== session.workflowAttemptId || mainTask.workflowAttemptId !== session.workflowAttemptId || session.taskIds.length !== 1
      || session.id !== mainTask.id || session.access !== "workspace" || session.extraDirs?.length
      || session.cwd !== mainTask.cwd || !mainTask.roomId || !mainTask.roomSeat || active.length > 1
      || (command && (command.kind !== "start-run" || command.providerId !== session.providerId
        || command.clientMutationId !== `dispatch:${mainTask.id}`))) return null;
    return { mainTask, kind: "workflow", sessionId: session.id, sessionLive: !!command,
      commandId: command?.commandId, runId: command?.runId };
  }
  const kind: AgentSessionKind = mainTask.kind === "org-main"
    ? "org-main"
    : grantKind === "room-member" && mainTask.roomId
      ? "room-member"
      : "task";
  const command = active.find((c) => c.taskId === mainTask.id);
  return { mainTask, kind, sessionId: session.id, sessionLive: !!command, ...(command ? { commandId: command.commandId, runId: command.runId } : {}) };
}

export async function handleAgentMcp(req: Request): Promise<Response> {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (req.headers.get("origin") || req.headers.get("cookie")) return new Response("forbidden", { status: 403 });
  const caller = await callerFor(req);
  if (!caller) return rpcError(null, -32001, "unauthorized", 401);
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MCP_BODY_MAX) return rpcError(null, -32600, "请求太大", 413);
  let msg: any;
  try { msg = JSON.parse(raw); } catch { return rpcError(null, -32700, "JSON 不合法", 400); }
  const { id, method, params } = msg ?? {};
  if (method === "notifications/initialized" || (typeof method === "string" && method.startsWith("notifications/"))) {
    return new Response(null, { status: 202 });
  }
  if (method === "initialize") {
    return rpc(id, { protocolVersion: String(params?.protocolVersion || "2025-03-26"), capabilities: { tools: {} }, serverInfo: { name: "ownward", version: "4" } });
  }
  if (method === "ping") return rpc(id, {});
  await loadAgentTools();
  if (method === "tools/list") return rpc(id, { tools: agentToolListFor(caller.kind) });
  if (method !== "tools/call") return rpcError(id, -32601, "method not found");
  const tool = findAgentTool(params?.name, caller.kind);
  if (!tool) {
    const disabledLab = disabledLabForTool(params?.name, caller.kind);
    if (disabledLab) {
      return rpc(id, { content: [{ type: "text", text: labDisabledMessage(disabledLab) }], isError: true });
    }
    return rpcError(id, -32602, `没有这个工具: ${params?.name}`);
  }
  const args = params?.arguments && typeof params.arguments === "object" ? params.arguments as Record<string, unknown> : {};
  const startedAt = Date.now();
  try {
    const { text, ok } = await callAgentTool(caller, tool, args);
    appendMcpCall({
      tool: tool.name,
      callerKind: caller.kind,
      taskId: caller.mainTask.id,
      roleId: caller.mainTask.roleId || "",
      ok,
      durationMs: Date.now() - startedAt,
    });
    const content = [{ type: "text", text }];
    if (ok && caller.kind === "org-main" && isReadOnlyTool(tool)) {
      // 查询结果可以复用，队列提示必须每次重新核对。
      const hint = await assistantQueueHint(caller);
      if (hint) content.push({ type: "text", text: hint });
    }
    return rpc(id, { content });
  } catch (e: any) {
    appendMcpCall({
      tool: tool.name,
      callerKind: caller.kind,
      taskId: caller.mainTask.id,
      roleId: caller.mainTask.roleId || "",
      ok: false,
      durationMs: Date.now() - startedAt,
    });
    log(`agent tool ${tool.name} [${caller.kind} ${caller.mainTask.id}]: ${e?.message || e}`);
    return rpc(id, { content: [{ type: "text", text: String(e?.message || e).slice(0, 800) }], isError: true });
  }
}

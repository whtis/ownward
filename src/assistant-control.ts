import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadTasks } from "./dispatch.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore, type QueuedItem } from "./kernel/sessions/input-queue.ts";
import { readStableRunnerSnapshot } from "./kernel/sessions/service.ts";
import { activeVault } from "./roles.ts";
import { RunnerClient } from "./runner/client.ts";
import { RunnerCommandJournal, type RunnerCommandRecord, type RunnerEventRecord } from "./runner/journals.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { DATA } from "./util.ts";
import { getActiveAssistantTools, hasAssistantToolError } from "./assistant-tools.ts";

export type AssistantControlRequest =
  | { action: "stop"; target: string }
  | { action: "withdraw"; target: string }
  | { action: "resolve"; target: string; confirm: "MARK_UNKNOWN_OUTCOME" };

export type AssistantTurnPhase = "starting" | "thinking" | "tool" | "responding" | "waiting";

export interface AssistantTurnStep {
  tool: string;
  detail?: string;
  at: string;
  error?: boolean;
}

export interface AssistantActiveTurn {
  commandId: string;
  messageId?: string;
  sessionId?: string;
  waiting: boolean;
  startedAt?: string;
  lastEventAt?: string;
  phase?: AssistantTurnPhase;
  currentTool?: { tool: string; detail?: string };
  runningTools?: { tool: string; startedAt: string }[];
  lastProgress?: string;
  stepCount?: number;
  errorCount?: number;
  recentSteps?: AssistantTurnStep[];
  partial?: string;
  model?: string;
  effort?: string;
  contextTokens?: number;
}

export interface AssistantTurnControl {
  active?: AssistantActiveTurn;
  queued: { queueId: string; messageId: string }[];
  stalled?: { commandId: string; messageId?: string };
}

const TURN_KINDS = new Set(["start-run", "resume-run", "send-input"]);
const TERMINAL = new Set(["completed", "failed", "interrupted", "unknown-outcome"]);
const RECOVER_AFTER_MS = 300_000;
const RECENT_STEPS_MAX = 8;
const PARTIAL_MAX = 240;
const PAYLOAD_CACHE_MAX = 512;
const payloadCache = new Map<string, unknown>();

export const assistantMessageId = (mutation?: string) => mutation?.startsWith("assistant:") ? mutation.slice("assistant:".length) : undefined;

function readCachedPayload(readRaw: (event: RunnerEventRecord) => string | undefined, event: RunnerEventRecord): unknown {
  if (!event.payloadRef) return null;
  const key = event.payloadSha256 || event.payloadRef;
  if (payloadCache.has(key)) {
    const hit = payloadCache.get(key);
    payloadCache.delete(key);
    payloadCache.set(key, hit);
    return hit;
  }
  let parsed: unknown = null;
  try {
    const raw = readRaw(event);
    if (raw) {
      try { parsed = JSON.parse(raw); } catch { parsed = raw; }
    }
  } catch {
    return null;
  }
  if (payloadCache.size >= PAYLOAD_CACHE_MAX) {
    const oldest = payloadCache.keys().next().value;
    if (oldest !== undefined) payloadCache.delete(oldest);
  }
  payloadCache.set(key, parsed);
  return parsed;
}

function normalizeToolName(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.startsWith("mcp__ownward__")) return s.slice("mcp__ownward__".length);
  const flatOwnward = /^mcp_ownward_([a-z][a-z0-9_]{1,63})$/.exec(s);
  if (flatOwnward) return flatOwnward[1]!;
  if (s === "read_file" || s === "view_file" || s === "view_file_outline") return "Read";
  if (s === "grep_search") return "Grep";
  if (s === "find_by_name") return "Glob";
  if (s === "list_dir") return "LS";
  return s.slice(0, 64);
}

function shortenPath(raw: string, vaultRoot?: string): string {
  const p = raw.replace(/\s+/g, " ").trim();
  if (!p) return "";
  const normP = p.replace(/\\/g, "/");
  if (vaultRoot) {
    const cleanRoot = vaultRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleanRoot && normP.startsWith(cleanRoot + "/")) return normP.slice(cleanRoot.length + 1).slice(0, 72);
  }
  if (normP.startsWith("/") || /^[A-Za-z]:\//.test(normP)) {
    const parts = normP.replace(/^[A-Za-z]:\//, "").split("/").filter(Boolean);
    if (parts.length > 3) return parts.slice(-3).join("/").slice(0, 72);
  }
  return p.slice(0, 72);
}

function summarizeToolDetail(tool: string, input: any, vaultRoot?: string): string {
  if (!input || typeof input !== "object") return "";
  const str = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
  if (tool === "Read" || tool === "Grep" || tool === "Glob" || tool === "LS") {
    const target = str(input.file_path) || str(input.Path) || str(input.path) || str(input.pattern) || str(input.query);
    return target ? shortenPath(target, vaultRoot) : "";
  }
  if (tool === "dispatch_task") {
    const role = str(input.role);
    if (role && role !== "none") return role.slice(0, 60);
    const dir = str(input.dir);
    return dir ? shortenPath(dir, vaultRoot) : "";
  }
  if (tool === "follow_task") return str(input.task_id).slice(0, 60);
  if (tool === "list_tasks") return str(input.role).slice(0, 60);
  if (tool === "list_roles") return "";
  if (tool === "propose_role") return str(input.name).slice(0, 60);
  if (tool === "ask_user") {
    const qs = Array.isArray(input.questions) ? input.questions : [];
    const first = qs[0] && typeof qs[0] === "object" ? str((qs[0] as any).header) || str((qs[0] as any).question) : "";
    return first.slice(0, 50);
  }
  const fallback = str(input.query) || str(input.pattern) || str(input.title) || str(input.name) || str(input.role) || str(input.task_id) || str(input.url);
  return fallback.slice(0, 60);
}

function summarizeActiveProgress(input: {
  active: BridgeCommand;
  own: readonly RunnerEventRecord[];
  waiting: boolean;
  readPayload?: (event: RunnerEventRecord) => unknown;
  vaultRoot?: string;
  meta?: { model?: string; effort?: string };
}): Omit<AssistantActiveTurn, "commandId" | "messageId" | "sessionId" | "waiting"> {
  const { active, own, waiting, readPayload, vaultRoot, meta } = input;
  let startedAt = active.createdAt || undefined;
  let lastEventAt: string | undefined;
  let phase: AssistantTurnPhase = "starting";
  let currentTool: { tool: string; detail?: string } | undefined;
  let stepCount = 0;
  let errorCount = 0;
  const recentSteps: AssistantTurnStep[] = [];
  const toolSteps = new Map<string, AssistantTurnStep>();
  let partial = "";
  let lastProgress = "";
  let model = meta?.model || undefined;
  let effort = meta?.effort || undefined;
  let contextTokens: number | undefined;

  const pushStep = (tool: string, detail: string, at: string, error = false, approval = false, callId?: string) => {
    if (!tool) return;
    const prev = recentSteps[recentSteps.length - 1];
    // 同一工具调用常连续产出 message-completed(tools) 与 approval-requested：2 秒内同名同参数去重，不重复计数
    if (approval && prev && prev.tool === tool && (prev.detail || "") === detail && Math.abs((Date.parse(at) || 0) - (Date.parse(prev.at) || 0)) <= 2_500) {
      if (error && !prev.error) { prev.error = true; errorCount++; }
      return;
    }
    stepCount++;
    if (error) errorCount++;
    const step = { tool, ...(detail ? { detail } : {}), at, ...(error ? { error: true } : {}) };
    recentSteps.push(step);
    if (callId) toolSteps.set(callId, step);
    if (recentSteps.length > RECENT_STEPS_MAX) recentSteps.shift();
  };

  for (const row of own) {
    if (row.commandId !== active.commandId) continue;
    if (row.at && (!lastEventAt || row.at > lastEventAt)) lastEventAt = row.at;
    if (row.type === "started" && row.at) {
      startedAt = row.at;
      continue;
    }
    if (row.type === "dispatching") continue;
    const body: any = readPayload && row.payloadRef ? readPayload(row) : null;
    if (row.type === "session-updated" && body && typeof body === "object") {
      if (typeof body.model === "string" && body.model.trim()) model = body.model.trim();
      continue;
    }
    if (row.type === "usage" && body && typeof body === "object") {
      if (body.scope === "request" && Number.isFinite(body.contextTokens) && body.contextTokens > 0) {
        contextTokens = Math.round(body.contextTokens);
      }
      if (typeof body.model === "string" && body.model.trim()) model = body.model.trim();
      continue;
    }
    if (row.type === "delta") {
      const chunk = typeof body === "string" ? body : (typeof body?.text === "string" ? body.text : "");
      if (chunk) {
        partial = (partial + chunk).slice(-PARTIAL_MAX * 2);
        phase = "responding";
        currentTool = undefined;
      }
      continue;
    }
    if (row.type === "approval-requested") {
      if (body && typeof body === "object" && body.kind === "tool" && typeof body.toolName === "string") {
        const tool = normalizeToolName(body.toolName);
        const detail = summarizeToolDetail(tool, body.input, vaultRoot);
        if (tool) {
          pushStep(tool, detail, row.at, false, true);
          currentTool = { tool, ...(detail ? { detail } : {}) };
          phase = "tool";
          partial = "";
        }
      }
      continue;
    }
    if (row.type === "message-completed" && body) {
      if (typeof body === "string") {
        if (body.trim()) {
          partial = body.trim().slice(-PARTIAL_MAX);
          lastProgress = partial;
          phase = "responding";
          currentTool = undefined;
        }
        continue;
      }
      if (typeof body !== "object") continue;
      if (body.role === "assistant" && typeof body.text === "string" && body.text.trim()) {
        lastProgress = body.text.trim().slice(-PARTIAL_MAX);
      }
      if (body.role === "tool" && body.error) {
        const last = toolSteps.get(body.callId) ?? recentSteps[recentSteps.length - 1];
        if (last && !last.error) {
          last.error = true;
          errorCount++;
        } else {
          pushStep("tool", "", row.at, true);
        }
        currentTool = undefined;
        phase = "thinking";
        partial = "";
        continue;
      }
      if (body.role === "tool-result" && Array.isArray(body.results)) {
        for (const result of body.results) {
          const step = toolSteps.get(result?.callId);
          const name = normalizeToolName(result?.name) || step?.tool;
          if (!result?.is_error && !result?.error && !(name && hasAssistantToolError(name, result?.content))) continue;
          const failed = step ?? recentSteps.findLast(s => !s.error && (!name || s.tool === name));
          if (!failed?.error) {
            errorCount++;
            if (failed) failed.error = true;
          }
        }
        currentTool = undefined;
        phase = "thinking";
        partial = "";
        continue;
      }
      if (typeof body.type === "string" && body.item && typeof body.item === "object") {
        if (body.role === "thinking") {
          phase = "thinking";
          currentTool = undefined;
        } else if (body.role === "tool") {
          const item = body.item;
          const kind = body.type;
          const rawName = kind === "mcp_tool_call"
            ? (item.invocation?.tool || item.tool || item.name || "mcp")
            : kind === "web_search" ? "WebSearch"
            : kind === "command_execution" ? "Bash"
            : kind === "file_change" ? "Edit"
            : kind;
          const tool = normalizeToolName(rawName);
          const detail = kind === "mcp_tool_call"
            ? summarizeToolDetail(tool, item.invocation?.arguments ?? item.arguments ?? item.input, vaultRoot)
            : summarizeToolDetail(tool, item, vaultRoot);
          const failed = (Number.isFinite(item.exit_code) && item.exit_code !== 0) || item.status === "failed" || !!item.error
            || (kind === "mcp_tool_call" && hasAssistantToolError(tool, item.result));
          pushStep(tool, detail, row.at, failed);
          currentTool = undefined;
          phase = "thinking";
          partial = "";
        }
        continue;
      }
      if (typeof body.model === "string" && body.model.trim()) model = body.model.trim();
      const tools = Array.isArray(body.tools) ? body.tools.filter((x: any) => x && typeof x.name === "string") : [];
      if (tools.length > 0) {
        for (const item of tools) {
          const tool = normalizeToolName(item.name);
          const detail = summarizeToolDetail(tool, item.input, vaultRoot);
          pushStep(tool, detail, row.at, false, false, item.id);
          currentTool = { tool, ...(detail ? { detail } : {}) };
        }
        phase = "tool";
        partial = "";
      } else if ((!body.role || body.role === "assistant") && typeof body.text === "string" && body.text.trim()) {
        partial = body.text.trim().slice(-PARTIAL_MAX);
        phase = "responding";
        currentTool = undefined;
      } else if (Array.isArray(body.thinking) && body.thinking.length > 0) {
        phase = "thinking";
        currentTool = undefined;
      }
    }
  }

  const runningTools = waiting ? [] : getActiveAssistantTools(active.sessionId, active.runId, active.commandId);
  if (waiting) phase = "waiting";
  else if (runningTools.length) {
    phase = "tool";
    if (currentTool?.tool !== runningTools[0]!.tool) currentTool = { tool: runningTools[0]!.tool };
  }
  const cleanPartial = partial.replace(/\s+/g, " ").trim().slice(-PARTIAL_MAX);
  return {
    ...(startedAt ? { startedAt } : {}),
    ...(lastEventAt ? { lastEventAt } : {}),
    phase,
    ...(runningTools.length ? { runningTools } : {}),
    ...(lastProgress && phase !== "responding" ? { lastProgress: lastProgress.replace(/\s+/g, " ").trim() } : {}),
    ...(currentTool && phase === "tool" ? { currentTool } : {}),
    ...(stepCount > 0 ? { stepCount } : {}),
    ...(errorCount > 0 ? { errorCount } : {}),
    ...(recentSteps.length > 0 ? { recentSteps } : {}),
    ...(cleanPartial && phase === "responding" ? { partial: cleanPartial } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(contextTokens ? { contextTokens } : {}),
  };
}

export function assistantSessionBindings() {
  const repository = new SessionRepository(DATA);
  return loadTasks().filter(t => t.kind === "org-main" && !t.orgRetired).flatMap(task => {
    const session = repository.getByTaskId(task.id);
    return session && !session.archive && !session.isolated && session.control === "ownward" ? [{ task, session }] : [];
  });
}

export function assistantBindingFor(request: AssistantControlRequest) {
  const bindings = assistantSessionBindings();
  if (request.action === "withdraw") {
    const queues = new SessionInputQueueStore(DATA);
    return bindings.find(({ session }) => queues.list(session.id).some(row => row.id === request.target));
  }
  const command = new SessionRunnerBridgeStore(DATA).list().find(c => c.commandId === request.target);
  return bindings.find(({ session }) => session.id === command?.sessionId);
}

export function projectAssistantControl(input: {
  commands: BridgeCommand[];
  queued: QueuedItem[];
  activeIds: ReadonlySet<string> | null;
  events: readonly RunnerEventRecord[];
  receipts?: readonly RunnerCommandRecord[];
  now: number;
  readPayload?: (event: RunnerEventRecord) => unknown;
  vaultRoot?: string;
  meta?: { model?: string; effort?: string };
}): AssistantTurnControl {
  const queued = input.queued.flatMap((row) => {
    const messageId = assistantMessageId(row.clientMutationId);
    return messageId ? [{ queueId: row.id, messageId }] : [];
  });
  if (!input.activeIds) return { queued };
  const activeIds = input.activeIds;
  const relevant = input.commands.filter((row) => !row.terminal && (TURN_KINDS.has(row.kind) || row.kind === "new-session"));
  const ended = new Set(input.events.filter((row) => TERMINAL.has(row.type)).map((row) => row.commandId));
  const active = relevant.findLast((row) => TURN_KINDS.has(row.kind) && activeIds.has(row.commandId) && !ended.has(row.commandId));
  if (active) {
    const own = input.events.filter((row) => row.runId === active.runId);
    const settled = new Set(own.filter((row) => row.type === "completed" || row.type === "failed").map((row) => row.commandId));
    const approved = new Set(input.receipts?.filter((row) => row.kind === "approval-response" && row.runId === active.runId && settled.has(row.commandId)).map((row) => row.approvalRequestId));
    const waiting = own.some((row) => row.type === "approval-requested" && !approved.has(row.approvalRequestId));
    const progress = summarizeActiveProgress({
      active,
      own,
      waiting,
      readPayload: input.readPayload,
      vaultRoot: input.vaultRoot,
      meta: input.meta,
    });
    return {
      queued,
      active: {
        commandId: active.commandId,
        messageId: assistantMessageId(active.clientMutationId),
        sessionId: active.sessionId,
        waiting,
        ...progress,
      },
    };
  }
  const stalled = relevant.find((row) => !activeIds.has(row.commandId) && input.now - Date.parse(row.createdAt) >= RECOVER_AFTER_MS);
  return { queued, ...(stalled && { stalled: { commandId: stalled.commandId, messageId: assistantMessageId(stalled.clientMutationId) } }) };
}

/** Fetch live ownership only while there is a candidate. Offline Runner cannot prove a stale turn. */
export async function assistantTurnControls(): Promise<AssistantTurnControl[]> {
  const root = DATA;
  try {
    const bindings = assistantSessionBindings();
    const bindingBySession = new Map(bindings.map((b) => [b.session.id, b]));
    const ids = new Set(bindingBySession.keys());
    if (!ids.size) return [];
    const queue = new SessionInputQueueStore(root);
    const bridge = new SessionRunnerBridgeStore(root);
    const liveCommands = () => bridge.list().filter(c => ids.has(c.sessionId) && !c.terminal);
    let commands = liveCommands();
    let activeIds: Set<string> | null = null;
    if (commands.some(row => TURN_KINDS.has(row.kind) || row.kind === "new-session")) {
      let client: RunnerClient | undefined;
      try {
        client = new RunnerClient(root, 600);
        const { body } = await client.request("ping", {});
        if (Array.isArray(body.activeRuns) && body.activeRuns.every((value) => typeof value === "string")) activeIds = new Set(body.activeRuns);
      } catch (error) {
        // Kernel drain also checks the instance lock. A timeout/permission failure says nothing about ownership.
        const code = (error as NodeJS.ErrnoException)?.code;
        if ((code === "ENOENT" || code === "ECONNREFUSED") && !existsSync(join(root, "runner", ".instance-lock"))) activeIds = new Set();
      } finally { client?.close(); }
      commands = liveCommands();
    }
    const queuedSessions = new Set(queue.sessions().filter(id => ids.has(id)));
    const candidates = new Set([...commands.map(c => c.sessionId), ...queuedSessions]);
    const hasActive = activeIds && commands.some(c => activeIds.has(c.commandId));
    // 复用增量缓存的 Runner 快照，避免 1.5s 轮询主助手时反复整文件同步解析十几 MB 的 events.jsonl
    const snapshot = hasActive ? readStableRunnerSnapshot(root) : null;
    let vaultRoot: string | undefined;
    if (hasActive) {
      try { vaultRoot = activeVault().root; } catch { /* ignore */ }
    }
    const readPayload = snapshot ? (event: RunnerEventRecord) => readCachedPayload((e) => snapshot.journal.readPayload(e), event) : undefined;
    return [...candidates].map(id => {
      const binding = bindingBySession.get(id);
      const sessionEvents = snapshot ? (snapshot.bySession.get(id) ?? []) : [];
      const sessionReceipts = snapshot
        ? (snapshot.commandsBySession?.get(id) ?? []).filter(c => c.kind === "approval-response")
        : [];
      return projectAssistantControl({
        commands: commands.filter(c => c.sessionId === id),
        queued: queuedSessions.has(id) ? queue.list(id) : [],
        activeIds,
        events: sessionEvents,
        receipts: sessionReceipts,
        now: Date.now(),
        readPayload,
        vaultRoot,
        meta: binding ? {
          model: binding.session.model || binding.task.model,
          effort: binding.session.effort || binding.task.effort,
        } : undefined,
      });
    }).filter(control => control.active || control.stalled || control.queued.length);
  } catch { return []; }
}

export function assistantControlTarget(root: string, sessionId: string, target: string) {
  const bridge = new SessionRunnerBridgeStore(root).list(sessionId);
  const row = bridge.find((command) => command.commandId === target && !command.terminal && (TURN_KINDS.has(command.kind) || command.kind === "new-session"));
  if (!row) return null;
  const receipt = new RunnerCommandJournal(root).find(row.commandId);
  if (receipt && (receipt.sessionId !== row.sessionId || receipt.runId !== row.runId || receipt.providerId !== row.providerId)) return null;
  return row;
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadTasks } from "./dispatch.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore, type QueuedItem } from "./kernel/sessions/input-queue.ts";
import { RunnerClient } from "./runner/client.ts";
import { RunnerCommandJournal, RunnerEventJournal, type RunnerCommandRecord, type RunnerEventRecord } from "./runner/journals.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { DATA } from "./util.ts";

export type AssistantControlRequest =
  | { action: "stop"; target: string }
  | { action: "withdraw"; target: string }
  | { action: "resolve"; target: string; confirm: "MARK_UNKNOWN_OUTCOME" };

export interface AssistantTurnControl {
  active?: { commandId: string; messageId?: string; sessionId?: string; waiting: boolean };
  queued: { queueId: string; messageId: string }[];
  stalled?: { commandId: string; messageId?: string };
}

const TURN_KINDS = new Set(["start-run", "resume-run", "send-input"]);
const TERMINAL = new Set(["completed", "failed", "interrupted", "unknown-outcome"]);
const RECOVER_AFTER_MS = 300_000;
export const assistantMessageId = (mutation?: string) => mutation?.startsWith("assistant:") ? mutation.slice("assistant:".length) : undefined;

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
    return { queued, active: { commandId: active.commandId, messageId: assistantMessageId(active.clientMutationId), sessionId: active.sessionId, waiting } };
  }
  const stalled = relevant.find((row) => !activeIds.has(row.commandId) && input.now - Date.parse(row.createdAt) >= RECOVER_AFTER_MS);
  return { queued, ...(stalled && { stalled: { commandId: stalled.commandId, messageId: assistantMessageId(stalled.clientMutationId) } }) };
}

/** Fetch live ownership only while there is a candidate. Offline Runner cannot prove a stale turn. */
export async function assistantTurnControls(): Promise<AssistantTurnControl[]> {
  const root = DATA;
  try {
    const ids = new Set(assistantSessionBindings().map(b => b.session.id));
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
    const events = hasActive ? new RunnerEventJournal(root).readStrict() : [];
    const receipts = hasActive ? new RunnerCommandJournal(root).readStrict().filter(c => c.kind === "approval-response") : [];
    return [...candidates].map(id => projectAssistantControl({
      commands: commands.filter(c => c.sessionId === id), queued: queuedSessions.has(id) ? queue.list(id) : [],
      activeIds, events: events.filter(e => e.sessionId === id), receipts: receipts.filter(r => r.sessionId === id), now: Date.now(),
    })).filter(control => control.active || control.stalled || control.queued.length);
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

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadTasks } from "./dispatch.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore, type QueuedItem } from "./kernel/sessions/input-queue.ts";
import { orgMainTask } from "./org-main.ts";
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

export function assistantSessionBinding() {
  const task = orgMainTask(loadTasks());
  const session = task && new SessionRepository(DATA).getByTaskId(task.id);
  if (!task || !session || session.archive || session.isolated || session.control !== "ownward") return null;
  return { task, session };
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
    const approved = new Set(input.receipts?.filter((row) => row.kind === "approval-response" && settled.has(row.commandId)).map((row) => row.approvalRequestId));
    const waiting = own.some((row) => row.type === "approval-requested" && !approved.has(row.approvalRequestId));
    return { queued, active: { commandId: active.commandId, messageId: assistantMessageId(active.clientMutationId), sessionId: active.sessionId, waiting } };
  }
  const stalled = relevant.find((row) => !activeIds.has(row.commandId) && input.now - Date.parse(row.createdAt) >= RECOVER_AFTER_MS);
  return { queued, ...(stalled && { stalled: { commandId: stalled.commandId, messageId: assistantMessageId(stalled.clientMutationId) } }) };
}

/** Fetch live ownership only while there is a candidate. Offline Runner cannot prove a stale turn. */
export async function assistantTurnControl(): Promise<AssistantTurnControl> {
  const root = DATA;
  try {
    const binding = assistantSessionBinding();
    if (!binding) return { queued: [] };
    const id = binding.session.id;
    const queue = new SessionInputQueueStore(root);
    const bridge = new SessionRunnerBridgeStore(root);
    const commands = bridge.list(id);
    let activeIds: Set<string> | null = null;
    if (commands.some((row) => !row.terminal && (TURN_KINDS.has(row.kind) || row.kind === "new-session"))) {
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
    }
    // Re-read after IPC so a freshly settled or dequeued item is not offered as actionable.
    const current = bridge.list(id);
    const hasActive = activeIds && current.some((row) => activeIds!.has(row.commandId));
    const events = hasActive ? new RunnerEventJournal(root).readStrict().filter((event) => event.sessionId === id) : [];
    const receipts = hasActive ? new RunnerCommandJournal(root).readStrict().filter((row) => row.sessionId === id && row.kind === "approval-response") : [];
    return projectAssistantControl({ commands: current, queued: queue.list(id), activeIds, events, receipts, now: Date.now() });
  } catch { return { queued: [] }; }
}

export function assistantControlTarget(root: string, sessionId: string, target: string) {
  const bridge = new SessionRunnerBridgeStore(root).list(sessionId);
  const row = bridge.find((command) => command.commandId === target && !command.terminal && (TURN_KINDS.has(command.kind) || command.kind === "new-session"));
  if (!row) return null;
  const receipt = new RunnerCommandJournal(root).find(row.commandId);
  if (receipt && (receipt.sessionId !== row.sessionId || receipt.runId !== row.runId || receipt.providerId !== row.providerId)) return null;
  return row;
}

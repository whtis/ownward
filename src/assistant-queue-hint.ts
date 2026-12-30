import type { ToolCaller } from "./agent-tool-registry.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
import { DATA } from "./util.ts";

// 只送“有后续”信号。排队正文仍可撤回，不能提前交给模型或改变当前轮授权。
export async function assistantQueueHint(caller: ToolCaller, root = DATA): Promise<string | undefined> {
  const { mainTask, kind, sessionLive, sessionId, runId, commandId } = caller;
  if (kind !== "org-main" || mainTask.kind !== kind || !sessionLive || !sessionId || !runId || !commandId) return;
  try {
    const queued = new SessionInputQueueStore(root).queuedSoloIds()
      .filter(q => q.sessionId === sessionId && q.taskId === mainTask.id && q.clientMutationId.startsWith("assistant:"));
    if (!queued.length) return;
    const command = new SessionRunnerBridgeStore(root).list(sessionId).find(c =>
      !c.terminal && c.commandId === commandId && c.runId === runId && c.taskId === mainTask.id &&
      ["send-input", "start-run", "resume-run"].includes(c.kind));
    if (!command?.clientMutationId?.startsWith("assistant:")) return;
    const { readThread, resolveThreadRoot } = await import("./assistant.ts");
    const all = readThread(root);
    const current = all.findIndex(m => m.role === "user" && `assistant:${m.id}` === command.clientMutationId);
    if (current < 0) return;
    const topic = resolveThreadRoot(all, all[current]!.id);
    if (!topic) return;
    const ids = new Set(queued.map(q => q.clientMutationId));
    if (all.some((m, i) => i > current && m.role === "user" && ids.has(`assistant:${m.id}`) && m.threadId === topic)) {
      return "【会话状态】本话题有后续消息排队。请依据已有证据尽快答完当前问题，避免重复查询。后续消息会单独送达，请勿猜测内容、提前执行或因此另派任务。";
    }
  } catch { /* 辅助提示读不到不能影响原工具返回 */ }
}

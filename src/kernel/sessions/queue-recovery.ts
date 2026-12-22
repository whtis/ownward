// 只恢复未送出的排队输入。有可能已到达 Runner 的批次只能查回执，不能重放。
import { join } from "path";
import { log } from "../../util.ts";
import { createBreaker } from "../../heartbeat-breaker.ts";
import type { SessionInputAuthority } from "./input-authority.ts";
import { mergeQueued, type SessionInputQueueStore } from "./input-queue.ts";
import { bridgeCommandDisposition, type SessionRunnerBridgeStore } from "./bridge-store.ts";
import { durableRunnerReceipt } from "./runner-consumer.ts";
import type { TurnSubmission } from "./turn-submission.ts";

/** 每会话同一时刻只跑一个 flush：漏掉的触发会被下一次轮询/下一轮收尾再叫起来 */
const ACTIVE_QUEUE_DRAINS = new Map<string, Promise<void>>();

export class QueueRecovery {
  constructor(
    private readonly queue: SessionInputQueueStore,
    private readonly bridge: SessionRunnerBridgeStore,
    private readonly authority: SessionInputAuthority,
    private readonly turns: TurnSubmission,
  ) {}

  private get dataRoot(): string { return this.queue.dataRoot; }
  /** 本轮收尾：把忙时队列合并成一条发出。一次只发一段（斜杠命令独占一帧），剩下的下一轮接着发。 */
  drainQueue(sessionId: string): Promise<void> {
    const key = `${this.dataRoot}\0${sessionId}`, existing = ACTIVE_QUEUE_DRAINS.get(key); if (existing) return existing;
    const work = this.flushQueue(sessionId).catch((error: any) => log(`session queue [${sessionId}] flush 异常: ${String(error?.code || error?.message || error)}`)).finally(() => ACTIVE_QUEUE_DRAINS.delete(key));
    ACTIVE_QUEUE_DRAINS.set(key, work); return work;
  }
  private batchOwnerAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error: any) { return error?.code !== "ESRCH"; }
  }

  private settlePrevious(sessionId: string): boolean {
    const previous = this.queue.pendingBatch(sessionId);
    if (!previous) return true;
    const { commandId, ownerPid } = previous;
    const command = this.bridge.list(sessionId).find((entry) => entry.commandId === commandId);
    if (command && durableRunnerReceipt(this.dataRoot, command)) this.queue.settleBatch(sessionId, commandId, false);
    else if (command ? bridgeCommandDisposition(command) === "rejected" : !this.batchOwnerAlive(ownerPid)) this.queue.settleBatch(sessionId, commandId, true);
    else if (command?.terminal) this.queue.settleBatch(sessionId, commandId, false);
    else return false;
    return true;
  }

  private async flushQueue(sessionId: string): Promise<void> {
    const before = this.authority.forQueue(sessionId);
    if (!before || !this.settlePrevious(sessionId)) return;
    if (createBreaker(join(this.dataRoot, "heartbeat")).gate("runner") !== "go") return;
    const first = this.queue.list(sessionId)[0];
    if (!first || await this.turns.busy(before, first.solo === true)) return;
    // 已排队的消息随下一次接管重新获得输入权；已开始的这次出队不能借用新租约。
    const s = this.authority.forQueue(sessionId, before);
    if (!s || this.turns.hasTurnSubmission(sessionId)) return;
    for (;;) {
      const identity = { commandId: crypto.randomUUID(), runId: crypto.randomUUID() };
      const batch = this.queue.beginBatch(s.id, identity.commandId, s.taskIds);
      if (!batch.length) return;
      const taskId = batch[0].taskId ?? s.taskIds[0] ?? s.id;
      const { text, images } = mergeQueued(batch);
      if (!text.trim() && !images.length) { this.queue.settleBatch(s.id, identity.commandId, false); continue; }
      const solo = batch.length === 1 && batch[0].solo ? batch[0].clientMutationId : undefined;
      try {
        await this.turns.submitTurn(s, taskId, { text, images, ...(solo ? { clientMutationId: solo } : {}) }, identity, batch);
        this.queue.settleBatch(s.id, identity.commandId, false);
      } catch (error: any) {
        const command = this.bridge.list(s.id).find((entry) => entry.commandId === identity.commandId);
        if (!command || bridgeCommandDisposition(command) === "rejected") this.queue.settleBatch(s.id, identity.commandId, true);
        log(`session queue [${taskId}] flush failed: ${String(error?.code || error?.message || error)}`);
      }
      return;
    }
  }
}

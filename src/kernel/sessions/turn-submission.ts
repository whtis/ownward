// 只有这里可以为用户输入预占 Runner 命令。直发、接力和出队共享回执、决定与快照语义。
import type { SessionRecord } from "../../sessions/repository.ts";
import type { SessionInput, SessionMutationResult } from "./contracts.ts";
import type { BridgeCommand, SessionRunnerBridgeStore } from "./bridge-store.ts";
import { parseQueued, type SessionInputQueueStore, type QueuedItem } from "./input-queue.ts";
import { taskIdFor, type SessionInputAuthority } from "./input-authority.ts";
import { inputForRunner, durableRunnerReceipt, KernelMutationError, KernelSessionPolicyError, type RunnerSessionConsumer, type RunnerCommandReceipt } from "./runner-consumer.ts";
import { log } from "../../util.ts";
import { hasShareContextEnvelope, wrapShareContext } from "../../share-envelope.ts";
import { takeTurnNotices } from "./turn-notices.ts";
import { preSnapshot, recordTurnSnapshot } from "../../turn-snapshots.ts";
import { validateImageInputs } from "../../image-input.ts";
import { hasWorkflowTools } from "../../agent-tools.ts";

/** 识别纯上下文维护轮（自动 /compact 或无图手打 /compact [指令]）：不改写任务终态/endedAt，不吞掉业务通知或打快照。 */
export function isCompactMaintenanceTurn(text: string, images?: readonly unknown[], clientMutationId?: string): boolean {
  if (clientMutationId?.startsWith("compact:")) return true;
  return !(images && images.length > 0) && /^\/compact(?:\s|$)/.test(text.trim());
}
const ACTIVE_TURN_SUBMISSIONS = new Map<string, Promise<SessionMutationResult>>();

export class TurnSubmission {
  constructor(
    private readonly runner: RunnerSessionConsumer,
    private readonly bridge: SessionRunnerBridgeStore,
    private readonly queue: SessionInputQueueStore,
    private readonly authority: SessionInputAuthority,
    readonly busy: (session: SessionRecord, heldCounts?: boolean) => Promise<boolean>,
    private readonly consume: (command: BridgeCommand) => Promise<void>,
  ) {}

  private get dataRoot(): string { return this.bridge.dataRoot; }
  submitting(commandId: string): boolean {
    return ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(commandId));
  }
  private submissionKey(commandId: string): string { return `${this.dataRoot}\0${commandId}`; }
  hasTurnSubmission(sessionId: string): boolean {
    return ACTIVE_TURN_SUBMISSIONS.size > 0 && this.bridge.list(sessionId).some((entry) => !entry.terminal && ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(entry.commandId)));
  }
  async markTaskAccepted(taskId: string, command: BridgeCommand, recover = false): Promise<void> {
    const { markTaskRunAccepted } = await import("../task-status.ts");
    markTaskRunAccepted(this.dataRoot, taskId, command, recover);
  }
  /** 入站图片与对话附件同一套判据（image-input.ts：类型白名单 + 魔数嗅探 + 规范 base64 + 大小/张数）。
   *  必须拦在这里：再往下 stageRunnerAttachment 只认 base64 与 blob 上限，声明成 image/png 的
   *  HTML、超限的原图都会一路写进 journal，要到 provider 才炸，而那时错误已经不是人话了。 */
  private assertImages(input: SessionInput): void {
    const checked = validateImageInputs(input.images);
    if (checked.ok !== true) throw new KernelSessionPolicyError("SESSION_IMAGE_INVALID", checked.msg);
  }
  async send(id: string, input: SessionInput, workflowAttemptId?: string): Promise<SessionMutationResult> {
    this.assertImages(input);
    let s = this.authority.open(id);
    // 授权单独由内部调度器传入，网关不能通过伪造 clientMutationId 或消息字段追加输入。
    if (s.workflowAttemptId !== workflowAttemptId || (s.workflowAttemptId
      && (s.nativeRef || input.clientMutationId !== `dispatch:${s.id}` || this.bridge.list(s.id).length
        || !hasWorkflowTools(this.dataRoot, s.id, s.workflowAttemptId)))) {
      throw new KernelSessionPolicyError("SESSION_WORKFLOW_LOCKED", "工作流节点只允许调度器派发首轮输入");
    }
    const taskId = taskIdFor(s, id);
    if (input.clientMutationId !== undefined && (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.clientMutationId))) throw new KernelSessionPolicyError("SESSION_MUTATION_ID_INVALID", "clientMutationId 非法");
    // 客户端重试（同 clientMutationId + 同内容）走原路复用 identity，不能当新消息排队——
    // 排了就等于把同一句话说两遍。判断口径与 bridge.reserve 的复用条件逐字一致。
    const retry = () => input.clientMutationId && this.bridge.find({ taskId, sessionId: s.id, providerId: s.providerId, kind: s.nativeRef ? "resume-run" : "start-run", serializedInput: JSON.stringify({ text: input.text, images: input.images ?? [] }), clientMutationId: input.clientMutationId });
    if (retry()) return this.submitTurn(s, taskId, input);
    // 判忙会同步上一轮的 nativeRef，也可能让出执行权给释放租约、接力或并发重试。
    const busy = this.queue.pendingBatch(s.id) || this.queue.list(s.id).length || await this.busy(s, input.solo === true);
    s = this.authority.open(taskId, s);
    if ((busy || this.hasTurnSubmission(s.id)) && !retry()) {
      if (s.workflowAttemptId) throw new KernelSessionPolicyError("SESSION_WORKFLOW_LOCKED", "工作流节点不能排队追加输入");
      this.queue.push(s.id, { ...parseQueued(input.text, input.images ?? [], input.clientMutationId, input.solo), taskId }, s.taskIds[0] ?? s.id);
      return { queued: true };
    }
    return this.submitTurn(s, taskId, input);
  }
  /** 真正下发一轮（不再判忙）：send 的直发路径和队列 flush 共用，两边的 identity/幂等语义必须一致。 */
  async submitTurn(s: SessionRecord, taskId: string, input: SessionInput, identity?: RunnerCommandReceipt, queuedItems?: readonly QueuedItem[]): Promise<SessionMutationResult> {
    this.runner.require(s.providerId, input.images?.length ? "images" : "stream");
    const kind = s.nativeRef ? "resume-run" : "start-run";
    const serialized = JSON.stringify({ text: input.text, images: input.images ?? [] });
    const reserved = this.bridge.reserve({ taskId, sessionId: s.id, providerId: s.providerId, kind, serializedInput: serialized, identity, queuedItems, ...(input.clientMutationId ? { clientMutationId: input.clientMutationId } : {}) });
    const key = this.submissionKey(reserved.command.commandId);
    // 同一条客户端重试共享提交，避免一次拒绝作废 bridge 后另一份 IPC 才被接收。
    const inFlight = ACTIVE_TURN_SUBMISSIONS.get(key);
    if (inFlight) return inFlight;
    const submit = Promise.resolve().then(() => this.postTurn(s, taskId, input, reserved)).finally(() => ACTIVE_TURN_SUBMISSIONS.delete(key));
    ACTIVE_TURN_SUBMISSIONS.set(key, submit);
    return submit;
  }
  private async postTurn(s: SessionRecord, taskId: string, input: SessionInput, reserved: { command: BridgeCommand; reused: boolean }): Promise<SessionMutationResult> {
    if (reserved.reused) {
      if (durableRunnerReceipt(this.dataRoot, reserved.command)) {
        if (reserved.command.clientMutationId === `dispatch:${taskId}`) {
          try { await this.markTaskAccepted(taskId, reserved.command, true); } catch { /* Journal evidence stays available for recovery. */ }
        }
        if (!reserved.command.terminal) void this.consume(reserved.command).catch(() => {});
        return { queued: false, commandId: reserved.command.commandId, runId: reserved.command.runId };
      }
      throw new KernelMutationError("RUNNER_REQUEST_OUTCOME_UNKNOWN", "原命令的结果仍未知，请按 commandId 查询", reserved.command, true);
    }
    const initialDispatch = input.clientMutationId === `dispatch:${taskId}`;
    const compactMaintenance = !initialDispatch && isCompactMaintenanceTurn(input.text, input.images, input.clientMutationId);
    let notices: ReturnType<typeof takeTurnNotices> = null, submitting = false;
    try {
      // 只为新命令取决定，/compact 维护轮不消费业务通知。
      if (!compactMaintenance) notices = takeTurnNotices(this.dataRoot, { sessionId: s.id, taskIds: s.taskIds }, input.text, { commandId: reserved.command.commandId, runId: reserved.command.runId });
      let text = notices?.text ?? input.text;
      // 普通续聊带分享摘要。org-main 按 threadId 在 orgMainOutgoing 注入，避免跨对话卡片串味。
      if (!initialDispatch && !compactMaintenance && !s.taskIds.some((tid) => tid.startsWith("org-main"))
          && text && !/^\/\S/.test(text.trim()) && !hasShareContextEnvelope(text)) {
        try {
          const { listSharesForContext } = await import("../../share.ts");
          const taskShares = listSharesForContext({ taskIds: s.taskIds });
          if (taskShares.length) text = wrapShareContext(taskShares) + text;
        } catch { /* 分享索引读取失败不阻塞正常消息发送 */ }
      }
      // 学习证据需要 Runner 动手前完成的基线。其余快照保持异步，提交成功才落 start。
      const skillBaseline = initialDispatch ? preSnapshot(this.dataRoot, taskId, undefined, { roleSkillSourceOnly: true }) : null;
      if (skillBaseline) await skillBaseline;
      const preShot = compactMaintenance ? null : (skillBaseline ?? preSnapshot(this.dataRoot, taskId));
      // 准备期间切换了 nativeRef 就不能再沿用预占的命令。连接之后、真正写入之前还要核对一次租约与授权。
      const current = this.authority.open(taskId, s);
      if (current.nativeRef !== s.nativeRef) throw new KernelSessionPolicyError("SESSION_RUN_CHANGED", "会话已切换，请刷新后重试");
      const providerInput = inputForRunner(this.dataRoot, current, { ...input, text });
      submitting = true;
      await this.runner.submit(taskId, current, reserved.command.kind as "start-run" | "resume-run" | "send-input", providerInput, reserved.command, this.authority.guard(taskId, current));
      if (preShot) void recordTurnSnapshot(this.dataRoot, taskId, { commandId: reserved.command.commandId, runId: reserved.command.runId, phase: "start" }, { pre: preShot });
    } catch (error: any) {
      // IPC 之前失败可以确定没投递，提交后只认 Runner 明确拒收，结果未知不得自动重放。
      if (!submitting || (error instanceof KernelMutationError && !error.outcomeUnknown)) {
        const code = error?.code || "RUNNER_SUBMIT_REJECTED";
        try { notices?.release(code); }
        catch { log(`decision notice release deferred [${reserved.command.commandId}]`); }
        try { this.bridge.abandon(reserved.command.commandId, code); }
        catch { log(`rejection projection failed [${reserved.command.commandId}]`); }
      }
      throw error;
    }
    if (!compactMaintenance) {
      try { await this.markTaskAccepted(taskId, reserved.command); }
      catch (error: any) { log(`task accepted projection deferred [${taskId}] code=${String(error?.code || error?.name || "TASK_PROJECTION_FAILED")}`); }
    }
    void this.consume(reserved.command).catch(() => {}); return { queued: false, commandId: reserved.command.commandId, runId: reserved.command.runId };
  }
}

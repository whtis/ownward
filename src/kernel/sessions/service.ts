import { appendFileSync, existsSync } from "fs";
import { join } from "path";
import { SessionRepository, SessionRepositoryError, type SessionProviderId, type SessionRecord } from "../../sessions/repository.ts";
import { readRunJournalStrict, reduceRuns } from "../../runs/repository.ts";
import type { KernelGrantedAccess, KernelSessionDto, KernelSessionGrants, KernelSessionState, SessionInput, SessionMutationResult, SessionService } from "./contracts.ts";
import { expandCodexHome, durableRunnerReceipt, matchesRunnerIdentity, runnerCommandEvents, runnerCommandRecord, KernelMutationError, KernelSessionPolicyError, projectRunnerEvent, PROVIDER_CAPABILITIES, RunnerSessionConsumer, validateDirectoryGrant, type RunnerCommandReceipt } from "./runner-consumer.ts";
import { RunnerCommandJournal, RunnerEventJournal, type RunnerEventRecord } from "../../runner/journals.ts";
import { bridgeCommandDisposition, SessionRunnerBridgeStore, type BridgeCommand } from "./bridge-store.ts";
import { SessionInputQueueStore, type QueuedView } from "./input-queue.ts";
import { cfg, log } from "../../util.ts";
import { clearInitialHistory, writeInitialHistory } from "./initial-history.ts";
import { recordTurnSnapshot } from "../../turn-snapshots.ts";
import { assertProviderOptions, defaultCodexModel } from "../../session-options.ts";
import type { RememberChoice } from "../../approval.ts";
import { approveAllGranted } from "./approval-sweep.ts";
import { releaseIdleAgyPresence, type AgyLockReleaseOptions } from "../../agy-sessions.ts";
import { SessionInputAuthority, assertOperable, taskIdFor } from "./input-authority.ts";
import { matchesQuote, taskQuoteId, wrapMessageQuote, QUOTE_MISMATCH, type MessageQuote } from "../../message-quote.ts";
import { TurnSubmission } from "./turn-submission.ts";
import { QueueRecovery } from "./queue-recovery.ts";
import { SessionHistory } from "./session-history.ts";
import { readCodexThreadTier } from "../../codex-thread-tier.ts";
import { currentCodexLiveCatalog, readCodexCliDefaults } from "../../codex-catalog.ts";
import { readStableRunnerSnapshot, type RunnerSnapshot } from "./runner-snapshot.ts";

export { readStableRunnerSnapshot, clearStableRunnerSnapshotCache, type RunnerSnapshot } from "./runner-snapshot.ts";
export { shellQuote, resumeFor, mergeExternalHistory, SESSION_STATE_CACHE_LIMIT, DISK_PROJECTION_MIN_EVENTS } from "./session-history.ts";
export { isCompactMaintenanceTurn } from "./turn-submission.ts";

/** 挂起等后台任务汇报的 run（commandId）。只在内存：daemon 重启后不认识就当忙，退回排队，不会更糟 */
const HELD_COMMANDS = new Set<string>();
function heldNotice(dataRoot: string, event: RunnerEventRecord): boolean {
  try { const raw = new RunnerEventJournal(dataRoot).readPayload(event); return !!raw && JSON.parse(raw)?.category === "background_waiting"; } catch { return false; }
}

/** 分叉时拷进新会话界面的历史上限：只影响显示，原生上下文由 Provider 完整分叉 */
const FORK_HISTORY_LIMIT = 2_000;
export interface SessionServiceOptions { roots?: string[]; agyLockRelease?: AgyLockReleaseOptions; }
const ACTIVE_SESSION_CONSUMERS = new Map<string, Promise<void>>();
// consume 循环是 daemon 向 Runner 拉事件的**唯一**节奏源：turn 跑着的整段时间它都在转。
// 定死 50ms 时，一轮里真正在流字的只占少数——等 API 首字、跑长 Bash、等用户审批这些空窗期
// 同样按 20 次/秒空拉。改成有事件就贴着 50ms 走、空转则指数退到 500ms：流式手感不变
// （一有事件立刻回到最小间隔），空窗期的空拉降一个数量级。退避只影响空窗之后**第一帧**的
// 可见延迟，上限 500ms。
//
// 别高估这一项的收益（2026-09-09 实测，避免后人重复推错因果）：单次空拉本身很便宜——
// 客户端往返 0.056ms、Runner 侧 query-command 的 readStrict+filter 0.22ms、
// 有事件时 bridge.advance 0.94ms（788 条命令的 400KB 文件全量重写）。60 次/秒满打满算
// 也就 4% 单核。当时观测到的 daemon 40% / runner 12% 三条加起来解释不了，真正的大头没找到，
// 别拿这段注释当「CPU 问题已解决」的凭据。这里省的是空窗期的无谓唤醒，不是那 40%。
const SYNC_POLL_MIN_MS = 50, SYNC_POLL_MAX_MS = 500;
// consume 一拉到 approval-requested 就通知 daemon 挂的审批投影立刻跑一轮：命中「总是批准」亚秒放行。
// 以前只有 60s 定时 sweep，规则命中也要等最多一分钟，人往往先看到审批卡片自己点了。
let approvalRequestedListener: ((dataRoot: string) => void) | null = null;
export function onRunnerApprovalRequested(listener: ((dataRoot: string) => void) | null): void { approvalRequestedListener = listener; }
// consume 一拉到任务 turn（start-run/resume-run/send-input）到达终态就异步通知 daemon：
// 按「sweepAgentLedger 落台账 → sweepAssistantReports 投影回主对话」顺序立即唤醒，把 10s 轮询尾延迟压到亚秒；
// 控制命令（interrupt / set-options / approval-response）不触发业务回报。
export type RunnerTurnTerminalInfo = { sessionId: string; taskId: string; commandId: string; runId: string; kind: BridgeCommand["kind"] };
let turnTerminalListener: ((dataRoot: string, info: RunnerTurnTerminalInfo) => void) | null = null;
export function onRunnerTurnTerminal(listener: ((dataRoot: string, info: RunnerTurnTerminalInfo) => void) | null): void { turnTerminalListener = listener; }

export class KernelSessionService implements SessionService {
  private readonly authority: SessionInputAuthority;
  private readonly repo: SessionRepository; private readonly runner: RunnerSessionConsumer; private readonly bridge: SessionRunnerBridgeStore; private readonly queue: SessionInputQueueStore;
  private readonly inflightStates = new Map<string, Promise<KernelSessionState>>();
  private readonly turns: TurnSubmission;
  private readonly recovery: QueueRecovery;
  private readonly history: SessionHistory;
  private readonly agyLockRelease?: AgyLockReleaseOptions;
  readonly roots: string[];
  constructor(readonly dataRoot: string, options: SessionServiceOptions = {}, runner?: RunnerSessionConsumer) {
    this.repo = new SessionRepository(dataRoot); this.runner = runner ?? new RunnerSessionConsumer(dataRoot); this.bridge = new SessionRunnerBridgeStore(dataRoot); this.queue = new SessionInputQueueStore(dataRoot);
    this.authority = new SessionInputAuthority(this.repo, (s) => this.recoverHistoryReset(s));
    this.history = new SessionHistory(this.repo, this.runner, this.bridge, this.queue);
    this.turns = new TurnSubmission(this.runner, this.bridge, this.queue, this.authority,
      (s, heldCounts) => this.busy(s, heldCounts), (command) => this.consume(command));
    this.recovery = new QueueRecovery(this.queue, this.bridge, this.authority, this.turns);
    this.roots = options.roots ?? []; this.agyLockRelease = options.agyLockRelease;
  }

  dispose(): void { this.history.dispose(); }
  cacheSizeForTest(): number { return this.history.cacheSizeForTest(); }
  projectionStatsForTest() { return this.history.projectionStatsForTest(); }
  indexSignature(id: string, snapshot?: RunnerSnapshot, record?: SessionRecord) {
    return this.history.indexSignature(id, snapshot, record);
  }
  projectForIndex(id: string, snapshot?: RunnerSnapshot, record?: SessionRecord) {
    return this.history.projectForIndex(id, snapshot, record);
  }
  send(id: string, input: SessionInput, workflowAttemptId?: string): Promise<SessionMutationResult> {
    if (input.quote) {
      // 在最后一次异步准备（附件/协作回报）之后复核。与 TurnSubmission 的首次租约检查之间不让出执行权。
      const { quote, ...rest } = input;
      this.checkQuote(id, quote);
      return this.turns.send(id, { ...rest, text: wrapMessageQuote(quote) + rest.text, solo: true }, workflowAttemptId);
    }
    return this.turns.send(id, input, workflowAttemptId);
  }
  checkQuote(id: string, quote: MessageQuote): void {
    const session = this.authority.open(id);
    const state = this.history.conversation(session, readStableRunnerSnapshot(this.dataRoot));
    if (state.pending.length) throw new KernelSessionPolicyError("SESSION_QUOTE_PENDING", "请先处理待办请求，再引用回复");
    const source = state.messages.findLast(m => m.role === quote.role && taskQuoteId(id, m) === quote.messageId);
    if (!source || !matchesQuote(source, quote)) throw new KernelSessionPolicyError("SESSION_QUOTE_INVALID", QUOTE_MISMATCH);
  }
  private session(id: string): SessionRecord {
    const s = this.repo.getByTaskId(id) ?? this.repo.getById(id); if (!s) throw new KernelSessionPolicyError("SESSION_NOT_FOUND", `Session 不存在: ${id}`);
    return s;
  }
  private dto(s: SessionRecord): KernelSessionDto { return { id: s.id, providerId: s.providerId, nativeRef: s.nativeRef, cwd: s.cwd, control: s.control, recoverable: s.recoverable, taskIds: [...s.taskIds], ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), operability: s.archive||s.isolated||s.source==="legacy" ? "read-only" : "active", ...(s.archive ? { archiveState: s.archive.state } : {}) }; }
  private validateAccessGrant(access: KernelGrantedAccess): void { if ((access === "full-access" || access === "bypass") && cfg.architecture?.allowFullAccess !== true) throw new KernelSessionPolicyError("SESSION_ACCESS_NOT_GRANTED", "Kernel 配置未授予 full access"); }
  private providerHome(providerId:SessionProviderId,value:string|undefined,roots:string[]):string|undefined { if(value===undefined)return undefined;if(providerId!=="codex")throw new KernelSessionPolicyError("SESSION_PROVIDER_HOME_INVALID","仅 Codex 支持 providerHome");return validateDirectoryGrant(expandCodexHome(value),roots); }
  private providerOptions(providerId:SessionProviderId,model?:string,effort?:string):void{try{assertProviderOptions(providerId,model,effort);}catch(error){throw new KernelSessionPolicyError("PROVIDER_INPUT_INVALID",error instanceof Error?error.message:"options 非法");}}
  private effectiveOptions(providerId:SessionProviderId,model?:string,effort?:string,previous?:SessionRecord):{model?:string;effort?:string}{
    const same=previous?.providerId===providerId;
    const effectiveModel=model??(same?previous.model:undefined)??(providerId==="codex"?defaultCodexModel(cfg.llm?.codexModel):undefined);
    let effectiveEffort=effort??(same?previous.effort:undefined);
    // 同引擎切换型号时，若未显式传入新档位且旧档位不被新型号支持（如 agy 无档位模型或未声明默认档的型号），清除旧档位而不误报冲突
    if(same&&model!==undefined&&model!==previous?.model&&effort===undefined&&effectiveEffort!==undefined){
      try{assertProviderOptions(providerId,effectiveModel,effectiveEffort);}catch{effectiveEffort=undefined;}
    }
    this.providerOptions(providerId,effectiveModel,effectiveEffort);
    return{...(effectiveModel?{model:effectiveModel}:{}),...(effectiveEffort?{effort:effectiveEffort}:{})};
  }
  async create(input: { taskId: string; workflowAttemptId?: string; providerId: SessionProviderId; cwd: string; control?: "ownward" | "observing" | "external"; providerHome?: string; extraDirs?: string[]; model?: string; effort?: string }, grants: KernelSessionGrants): Promise<KernelSessionDto> {
    this.validateAccessGrant(grants.access);const options=this.effectiveOptions(input.providerId,input.model,input.effort),cwd = validateDirectoryGrant(input.cwd, grants.roots), extraDirs = (input.extraDirs ?? []).map((dir) => validateDirectoryGrant(dir, grants.roots)),providerHome=this.providerHome(input.providerId,input.providerHome,grants.roots);
    const created = this.repo.reserve({ ...input, ...options, ...(providerHome?{providerHome}:{}), cwd, extraDirs, access: grants.access }); return this.dto(this.session(created.id));
  }
  async adopt(input: { taskId: string; providerId: SessionProviderId; nativeRef: string; providerHome?: string; cwd: string; control?: "ownward" | "observing" | "external" }, grants: KernelSessionGrants): Promise<KernelSessionDto> {
    this.validateAccessGrant(grants.access); const cwd = validateDirectoryGrant(input.cwd, grants.roots),providerHome=this.providerHome(input.providerId,input.providerHome,grants.roots);input={...input,...(providerHome?{providerHome}:{})};
    // SessionStart 的确定性身份是主链；Provider history 只是可重试的 copy-forward。
    const adopted = this.repo.bind({ ...input, cwd, source: "adopted" }); this.repo.updateGrants(adopted.id, { access: grants.access });
    try { await this.history.ensureInitialHistory(adopted, true); } catch { /* identity is durable; later state/refresh retries history */ }
    return this.dto(this.session(adopted.id));
  }
  private activeRun(session: SessionRecord, expectedActiveId?: string): string {
    const active = reduceRuns(readRunJournalStrict(this.dataRoot)).filter((r) => r.sessionId === session.id && r.providerId === session.providerId && r.status === "running").at(-1);
    if (expectedActiveId !== undefined && (!active || (active.runId !== expectedActiveId && active.commandId !== expectedActiveId)
        || runnerCommandEvents(this.dataRoot, active).some((event) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type)))) {
      throw new KernelSessionPolicyError("SESSION_RUN_CHANGED", "会话的执行轮次已变化，请刷新后重试");
    }
    if (!active) throw new KernelSessionPolicyError("SESSION_ACTIVE_RUN_REQUIRED", "Session 没有可验证的 active Run");
    return active.runId;
  }
  /** 「总是批准」→ 记成自动批准规则。Runner 模式以前只把 remember 透传给 Provider，规则从没落盘：
   *  点「总是（全局）」等于只批本次，同类命令下一条照弹（2026-09-14 28 号机实测）。尽力而为——记不下来不影响本次已批准。 */
  private pendingApproval(session: SessionRecord, requestId: string, runId: string): RunnerEventRecord { const commands = new RunnerCommandJournal(this.dataRoot).readStrict(), events = new RunnerEventJournal(this.dataRoot).readStrict(), requested = events.find((e) => e.type === "approval-requested" && e.sessionId === session.id && e.runId === runId && e.approvalRequestId === requestId); if (!requested) throw new KernelSessionPolicyError("SESSION_APPROVAL_NOT_PENDING", "审批请求不存在或不属于当前 Run"); const answered = commands.filter((c) => c.kind === "approval-response" && c.sessionId === session.id && c.runId === runId && c.approvalRequestId === requestId).some((c) => events.some((e) => e.commandId === c.commandId && ["completed", "failed"].includes(e.type))); if (answered) throw new KernelSessionPolicyError("SESSION_APPROVAL_NOT_PENDING", "审批请求已经处理"); return requested; }
  private async sync(command: BridgeCommand): Promise<boolean> { const events = await this.runner.syncCommand(command.taskId, command.commandId, command.cursor), wasTerminal = command.terminal;
    if (command.clientMutationId === `dispatch:${command.taskId}` && events.some((e) => e.type === "dispatching" || e.type === "started") && durableRunnerReceipt(this.dataRoot, command)) {
      try { await this.turns.markTaskAccepted(command.taskId, command, true); } catch { /* Task projection can be retried from the durable journals. */ }
    } let cursor = command.cursor, terminal = command.terminal, asked = false; for (const event of events) { cursor = Math.max(cursor, event.sequence); terminal ||= ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type); asked ||= event.type === "approval-requested"; if (event.type === "approval-requested") HELD_COMMANDS.delete(command.commandId); else if (event.type === "provider-notice" && heldNotice(this.dataRoot, event)) HELD_COMMANDS.add(command.commandId); } if (terminal) HELD_COMMANDS.delete(command.commandId); if (events.length) this.bridge.advance(command.commandId, cursor, terminal); command.cursor = cursor; command.terminal = terminal; if (terminal && !wasTerminal) {
      const compactMaintenance = !!command.clientMutationId?.startsWith("compact:");
      if (!compactMaintenance) void recordTurnSnapshot(this.dataRoot, command.taskId, { commandId: command.commandId, runId: command.runId, phase: "end" }, { requireStart: true });
      if (!compactMaintenance && (command.kind === "start-run" || command.kind === "resume-run" || command.kind === "send-input")) {
        const listener = turnTerminalListener, root = this.dataRoot;
        const info: RunnerTurnTerminalInfo = { sessionId: command.sessionId, taskId: command.taskId, commandId: command.commandId, runId: command.runId, kind: command.kind };
        if (listener) queueMicrotask(() => { try { listener(root, info); } catch { /* 通知失败退回 10s 定时 sweep */ } });
      }
    } if (asked) try { approvalRequestedListener?.(this.dataRoot); } catch { /* 通知失败退回 60s 定时 sweep */ } return terminal; }
  private reserveControl(s: SessionRecord, taskId: string, kind: BridgeCommand["kind"], input: unknown, options: { targetRunId?: string; authorizedRoots?: string[]; authorizedAccess?: KernelGrantedAccess } = {}): BridgeCommand { return this.bridge.reserve({ taskId, sessionId: s.id, providerId: s.providerId, kind, serializedInput: JSON.stringify(input), ...options }).command; }
  private async finishControl(taskId: string, command: BridgeCommand): Promise<void> { try { await this.runner.waitTerminal(taskId, command.commandId, 5_000, command.cursor, command); } finally { const events = runnerCommandEvents(this.dataRoot, command), cursor = events.reduce((n, e) => Math.max(n, e.sequence), command.cursor), terminal = events.some((e) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(e.type)); if (events.length) this.bridge.advance(command.commandId, cursor, terminal); } }
  private recoverHistoryReset(s: SessionRecord): SessionRecord {
    const pending = s.pendingHistoryReset;
    if (!pending) return s;
    const bridge = this.bridge.list(s.id).find((entry) => entry.commandId === pending.commandId);
    const record = new RunnerCommandJournal(this.dataRoot).find(pending.commandId);
    const terminal = record?.sessionId === s.id && record.providerId === s.providerId && record.kind === "new-session"
      ? runnerCommandEvents(this.dataRoot, record).find((event) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type)) : undefined;
    if (!terminal && (!bridge || !bridgeCommandDisposition(bridge) || record)) return s;
    const completed = terminal?.type === "completed";
    const settled = this.repo.finishHistoryReset(s.id, pending.commandId, completed);
    if (completed) {
      this.queue.clear(s.id);
      clearInitialHistory(this.dataRoot, s.id);
      this.history.reset(s.id);
    }
    return settled;
  }
  private writableSession(id:string):SessionRecord{const s=this.recoverHistoryReset(this.session(id));if(s.pendingHistoryReset)throw new KernelSessionPolicyError("SESSION_HISTORY_RESET_PENDING","新会话切换尚未收敛，拒绝恢复旧 Provider ref");return s;}
  private consume(command: BridgeCommand): Promise<void> {
    const key = `${this.dataRoot}\0${command.commandId}`, existing = ACTIVE_SESSION_CONSUMERS.get(key); if (existing) return existing;
    // 命令收敛（本轮跑完/失败/被中断）就是队列该发下一段的时刻——flush 挂在这儿，不另起定时器
    const work = (async () => {
      if (!this.bridge.markError(command.commandId)) return;
      try {
        let idle = SYNC_POLL_MIN_MS;
        while (!command.terminal) {
          const cursor = command.cursor;
          if (await this.sync(command)) break;
          // CLI 可以在另一个进程里提交并确认拒收。无 Runner 事件时，看 bridge 是否已在磁盘上收敛。
          if (command.cursor === 0 && this.bridge.isTerminal(command.commandId)) break;
          idle = command.cursor > cursor ? SYNC_POLL_MIN_MS : Math.min(idle * 2, SYNC_POLL_MAX_MS);
          await Bun.sleep(idle);
        }
      } catch (error: any) {
        this.bridge.markError(command.commandId, String(error?.code || error?.name || "RUNNER_BRIDGE_ERROR"));
        throw error;
      }
    })().finally(() => { ACTIVE_SESSION_CONSUMERS.delete(key); if (!this.queue.empty()) void this.recovery.drainQueue(command.sessionId); });
    ACTIVE_SESSION_CONSUMERS.set(key, work); return work;
  }
  private pendingCommands(sessionId?: string): BridgeCommand[] {
    // 先过滤再 await：正在提交的一轮由 postTurn 在接收后启动消费，提前消费会一直轮询被拒收的命令。
    return this.bridge.list(sessionId).filter((c) => !c.terminal && !this.turns.submitting(c.commandId));
  }
  private async reconcile(session: SessionRecord): Promise<void> {
    if (session.archive) return;
    for (const command of this.pendingCommands(session.id)) {
      if (!(await this.sync(command))) void this.consume(command).catch(() => {});
    }
    if (!this.queue.empty() && (this.queue.pendingBatch(session.id) || this.queue.list(session.id).length)) void this.recovery.drainQueue(session.id);
  }
  async resumePending(): Promise<void> {
    for (const command of this.pendingCommands()) {
      if (!(await this.sync(command))) void this.consume(command).catch(() => {});
    }
    this.resumeQueued();
  }
  /** Wake queued inputs on recovery or backoff expiry without polling unresolved Runner commands. */
  resumeQueued(): void {
    for (const sessionId of this.queue.sessions()) void this.recovery.drainQueue(sessionId);
  }
  async drainUnknown(input: { sessionId: string; commandId: string; confirm: string }): Promise<{ commandId: string; runId: string; outcome: string }> {
    if (input.confirm !== "MARK_UNKNOWN_OUTCOME") throw new KernelSessionPolicyError("SESSION_DRAIN_CONFIRM_REQUIRED", "必须明确确认 unknown-outcome");
    const pending = () => this.bridge.list(input.sessionId).find((c) => c.commandId === input.commandId && !c.terminal);
    const command = pending();
    if (!command) throw new KernelSessionPolicyError("SESSION_DRAIN_NOT_PENDING", "指定 command 不是 pending");
    const s = this.session(input.sessionId);
    assertOperable(s, "stop");
    const terminalTypes = ["completed", "failed", "interrupted", "unknown-outcome"];
    const evidence = () => {
      const record = new RunnerCommandJournal(this.dataRoot).find(command.commandId);
      if (record && (!matchesRunnerIdentity(command, record) || record.kind !== command.kind)) throw new KernelSessionPolicyError("SESSION_DRAIN_RUNNER_UNVERIFIED", "Runner 命令身份冲突");
      const events = record ? runnerCommandEvents(this.dataRoot, record) : [];
      return { record, events, terminal: events.find((event) => terminalTypes.includes(event.type)) };
    };
    let { record, events, terminal } = evidence();
    if (!terminal) {
      const age = Date.now() - Date.parse(command.createdAt);
      if (!Number.isFinite(age) || age < 300_000) throw new KernelSessionPolicyError("SESSION_DRAIN_TOO_RECENT", "command 尚未达到安全 drain 等待时间");
      if (this.turns.submitting(command.commandId)) throw new KernelSessionPolicyError("SESSION_DRAIN_ACTIVE", "Kernel 仍在提交该命令，拒绝 drain");
      try {
        const { RunnerClient } = await import("../../runner/client.ts");
        const client = new RunnerClient(this.dataRoot, 1_000);
        try {
          const { body } = await client.request("ping", {});
          if (!Array.isArray(body.activeRuns) || body.activeRuns.some((id) => typeof id !== "string")) throw new KernelSessionPolicyError("SESSION_DRAIN_RUNNER_UNVERIFIED", "Runner 未返回可验证的 activeRuns");
          if (body.activeRuns.includes(command.commandId) || body.activeRuns.includes(command.runId)) throw new KernelSessionPolicyError("SESSION_DRAIN_ACTIVE", "Runner 仍在执行该 Run，拒绝 drain");
        } finally { client.close(); }
      } catch (error: any) {
        if (error instanceof KernelSessionPolicyError) throw error;
        // ENOENT alone may mean a starting/shutting-down Runner still holds the lock.
        if (!/ENOENT|ECONNREFUSED/.test(String(error?.code || error)) || existsSync(join(this.dataRoot, "runner", ".instance-lock"))) {
          throw new KernelSessionPolicyError("SESSION_DRAIN_RUNNER_UNVERIFIED", "无法验证 Runner 是否仍持有该命令");
        }
      }
      if (!pending()) throw new KernelSessionPolicyError("SESSION_DRAIN_NOT_PENDING", "指定 command 已收敛");
      const latest = evidence();
      if (!latest.terminal && ((!record && latest.record) || latest.events.length !== events.length || this.turns.submitting(command.commandId))) {
        throw new KernelSessionPolicyError("SESSION_DRAIN_RUNNER_UNVERIFIED", "Runner 命令状态刚刚变化，请刷新后重试");
      }
      ({ record, events, terminal } = latest);
      if (!terminal && record) {
        const journal = new RunnerEventJournal(this.dataRoot);
        try {
          terminal = journal.append({ eventId: `drain:${new Bun.CryptoHasher("sha256").update(command.commandId).digest("hex")}`, type: "unknown-outcome", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, reason: "runner_lost_ownership" }).record;
          events.push(terminal);
        } catch (error) {
          ({ events, terminal } = evidence());
          if (!terminal) throw error;
        }
      }
    }
    if (terminal) {
      for (const event of events.filter((item) => item.sequence > command.cursor)) projectRunnerEvent(this.dataRoot, command.taskId, event);
    }
    const outcome = terminal?.type ?? "unknown-outcome", batch = this.queue.pendingBatch(s.id);
    appendFileSync(join(this.dataRoot, "session-drain-audit.jsonl"), JSON.stringify({ at: new Date().toISOString(), sessionId: command.sessionId, commandId: command.commandId, runId: command.runId, confirmation: input.confirm, outcome, evidence: terminal ? "runner-journal" : "kernel-reservation-only", ...(batch?.commandId === command.commandId ? { queueIds: batch.items.map((item) => item.id) } : {}) }) + "\n", { mode: 0o600 });
    if (terminal && outcome !== "unknown-outcome") this.bridge.advance(command.commandId, terminal.sequence, true);
    else this.bridge.markUnknown(command.commandId, terminal?.sequence);
    this.recoverHistoryReset(this.session(s.id));
    if (batch?.commandId === command.commandId) this.queue.settleBatch(s.id, command.commandId, false);
    return { commandId: command.commandId, runId: command.runId, outcome };
  }
  private async conversationState(s: SessionRecord, snapshot: RunnerSnapshot, batch = false): Promise<KernelSessionState> {
    const state = this.history.conversation(s, snapshot);
    if (s.providerId !== "codex" || !s.nativeRef) return state;
    const tier = await readCodexThreadTier(expandCodexHome(s.providerHome || "codex"), s.nativeRef, batch ? "peek" : "read");
    return tier ? { ...state, codexServiceTier: tier } : state;
  }
  async states(ids: readonly string[]): Promise<Map<string,KernelSessionState>>{const out=new Map<string,KernelSessionState>();const sessions=[] as SessionRecord[];for(const id of ids)try{const s=this.session(id);if(s.archive){out.set(id,this.history.archivedState(s));continue;}if(s.isolated){out.set(id,this.history.isolatedState(s));continue;}await this.history.ensureInitialHistory(s);await this.reconcile(s);sessions.push(s);}catch{}const snapshot=readStableRunnerSnapshot(this.dataRoot);for(const s of sessions)out.set(taskIdFor(s,s.taskIds.find(id=>ids.includes(id))??s.id),await this.conversationState(s, snapshot, true));return out;}
  async state(id:string):Promise<KernelSessionState>{
    const existing = this.inflightStates.get(id);
    if (existing) return structuredClone(await existing);
    const pending = this.loadState(id).finally(() => {
      if (this.inflightStates.get(id) === pending) this.inflightStates.delete(id);
    });
    this.inflightStates.set(id, pending);
    return await pending;
  }
  private async loadState(id:string):Promise<KernelSessionState>{const persisted=this.repo.getById(id)??this.repo.getByTaskId(id);if(persisted?.archive)return this.history.archivedState(persisted);if(persisted?.isolated)return this.history.isolatedState(persisted);let s=this.recoverHistoryReset(this.session(id));try{await this.history.ensureInitialHistory(s);await this.reconcile(s);s=this.recoverHistoryReset(this.session(id));const snapshot=readStableRunnerSnapshot(this.dataRoot);return await this.conversationState(s, snapshot);}catch(error:any){const code=String(error?.code||"");if(!code.startsWith("RUNNER_")&&!/ENOENT|ECONNREFUSED|connect/i.test(String(error)))throw error;s=this.session(id);const snapshot=readStableRunnerSnapshot(this.dataRoot);return{...await this.conversationState(s, snapshot),stale:true,errorCode:code||"RUNNER_UNAVAILABLE"};}}
  async refreshHistory(id:string):Promise<KernelSessionState>{let s=this.session(id);if(s.archive)throw new KernelSessionPolicyError("SESSION_ARCHIVED_READ_ONLY","归档 Session 不得调用 Provider 刷新历史");await this.history.ensureInitialHistory(s,true);if(s.providerId==="agy"&&s.nativeRef){try{await this.history.syncExternalHistory(s);}catch(error){log(`session [${s.id}] syncExternalHistory failed: ${error instanceof Error?error.message:String(error)}`);}}this.history.invalidate(s.id);s=this.session(id);const snapshot=readStableRunnerSnapshot(this.dataRoot);return await this.conversationState(s, snapshot);}
  async handoff(id:string,input:{providerId:SessionProviderId;model?:string;effort?:string;reason?:string;confirmUnknownOutcome?:boolean}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;inPlace?:true}>{
    const old = this.authority.open(id), taskId = taskIdFor(old, id);
    assertOperable(old);
    const options = this.effectiveOptions(input.providerId, input.model, input.effort, old);
    if(old.providerId===input.providerId&&(input.model===undefined||old.model===input.model)&&(input.effort===undefined||old.effort===input.effort))throw new KernelSessionPolicyError("SESSION_HANDOFF_SAME_PROVIDER","Provider、模型和思考深度均未变化");
    // 同 Provider 只是换模型/深度：就地改，不接力。接力会新建 Session 并只带 40 条截断快照——原生上下文全丢，
    // 而两家 CLI 本来就支持带新参数续聊。老客户端（安卓/iOS）仍打 handoff 接口，在这里统一改道。
    if(old.providerId===input.providerId){const r=await this.reconfigure(id,{...(input.model!==undefined?{model:input.model}:{}),...(input.effort!==undefined?{effort:input.effort}:{})});return{queued:r.queued,...(r.commandId?{commandId:r.commandId}:{}),...(r.runId?{runId:r.runId}:{}),...(r.outcomeUnknown!==undefined?{outcomeUnknown:r.outcomeUnknown}:{}),sessionId:r.sessionId,providerId:r.providerId,inPlace:true as const};}
    this.runner.require(input.providerId,"stream");await this.reconcile(old);
    if(await this.busy(old))throw new KernelSessionPolicyError("SESSION_HANDOFF_RUNNING","当前轮仍在运行，不能接力");
    if (this.queue.list(old.id).length || this.queue.pendingBatch(old.id)) throw new KernelSessionPolicyError("SESSION_HANDOFF_QUEUED", "存在待发送消息，不能接力");
    const oldState=this.history.conversation(old);if(oldState.pending.length)throw new KernelSessionPolicyError("SESSION_HANDOFF_PENDING","存在待处理审批，不能接力");
    const journal = new RunnerCommandJournal(this.dataRoot);
    // Kernel 在 RPC 前写 accepted。若 Runner 没收到这条预留，它不能盖过之前待确认的未知结果。
    const latestRun = reduceRuns(readRunJournalStrict(this.dataRoot))
      .filter((run) => run.sessionId === old.id)
      .sort((a, b) => b.firstSequence - a.firstSequence)
      .find((run) => run.status !== "accepted" || journal.find(run.commandId));
    const unknown = latestRun?.status === "unknown_outcome" && old.confirmedUnknownRunId !== latestRun.runId;
    if(unknown&&!input.confirmUnknownOutcome)throw new KernelSessionPolicyError("SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED","最新 Run 结果未知，需明确确认后接力；不会重放旧命令");
    if(unknown&&input.confirmUnknownOutcome)this.repo.confirmHandoffUnknown(old.id,latestRun!.runId);
    const reason=(input.reason||(old.providerId===input.providerId?"用户调整模型配置":"用户主动切换引擎")).slice(0,512),transcript=oldState.messages.slice(-40).map(m=>`${m.role}: ${m.text.slice(0,2000)}`).join("\n").slice(-32_000);
    const envelope=this.history.roleEnvelopeOf(old),prompt=["你正在接手另一个 Provider 未完成的任务。请先检查工作区实际状态，再继续执行；不要重放任何旧工具调用或命令。",`接力原因：${reason}`,...(envelope?[envelope]:[]),"以下是有界历史快照：",transcript||"（无可用历史）"].join("\n\n");
    let moved: ReturnType<SessionRepository["handoff"]>;
    try {
      moved = this.repo.handoff({ taskId, expectedSessionId: old.id, expectedControlVersion: old.controlVersion ?? null, expectedResetId: old.historyResetCommandId ?? null,
        providerId: input.providerId, ...options, reason });
    } catch (error) {
      if (error instanceof SessionRepositoryError && error.message === "SESSION_HANDOFF_STALE")
        throw new KernelSessionPolicyError("SESSION_HANDOFF_STALE", "会话或输入权已变更，请刷新后重试");
      throw error;
    }
    try {
      const receipt = await this.turns.submitTurn(moved.current, taskId,
        { text: prompt, clientMutationId: `handoff:${moved.previous.id}:${input.providerId}` });
      this.history.invalidate(moved.previous.id);
      this.history.invalidate(moved.current.id);
      return { ...receipt, sessionId: moved.current.id, providerId: input.providerId };
    } catch (error: any) {
      if (error?.outcomeUnknown !== true) {
        if (typeof error?.commandId === "string") this.bridge.abandon(error.commandId, String(error?.code || "RUNNER_SUBMIT_REJECTED"));
        try { this.repo.rollbackHandoff(moved.current.id); }
        catch (rollback) {
          if (rollback instanceof SessionRepositoryError && rollback.message === "SESSION_HANDOFF_CONTROL_CONFLICT")
            throw new KernelSessionPolicyError("SESSION_HANDOFF_STALE", "接力未送达，原共享会话的输入权与当前会话不同，已保留当前会话，请刷新");
          throw rollback;
        }
      }
      throw error;
    }
  }
  /** 分叉：新开一条独立 Session，带着原会话的完整上下文与配置（Provider/模型/深度/权限/目录）继续。
   *  原会话**只读不写**——不判忙、不 reconcile、不抢输入权、不动它的队列和审批：用户要的就是两边各干各的。
   *  原生上下文的分叉推迟到新会话首轮（inputForRunner 带 forkFrom）：claude 用 --resume <ref> --fork-session，
   *  原会话本轮在跑时 adapter 先等它这一轮结束，免得把半截工具调用分叉过去；codex 复制 rollout 截到最后一个完整轮次。
   *  界面历史这里当场拷一份（初始历史快照），新会话打开就能看到分叉前聊过什么。 */
  async fork(id:string,input:{taskId:string;inheritCodexServiceTier?:"priority"|"default"},grants:KernelSessionGrants):Promise<KernelSessionDto>{
    const origin=this.recoverHistoryReset(this.session(id));assertOperable(origin);
    if(origin.pendingHistoryReset)throw new KernelSessionPolicyError("SESSION_HISTORY_RESET_PENDING","原会话正在切换新会话，稍后再分叉");
    if(!origin.nativeRef)throw new KernelSessionPolicyError("SESSION_FORK_NATIVE_REF_REQUIRED","原会话还没有可分叉的原生会话（至少要跑完一轮）");
    this.runner.require(origin.providerId,"fork");
    // Ownward 的分叉依赖 exec resume 识别复制件，保留独立开关。
    if(origin.providerId==="codex"&&cfg.providers?.codex?.fork!==true)throw new KernelSessionPolicyError("SESSION_FORK_UNSUPPORTED","Codex 会话分叉已关闭，请在设置的模型页开启");
    const access=origin.access??"workspace";this.validateAccessGrant(access);
    // 新会话同样过目录授权：原会话的目录可能已经不在允许范围里了
    validateDirectoryGrant(origin.cwd,grants.roots);for(const dir of origin.extraDirs??[])validateDirectoryGrant(dir,grants.roots);
    if(origin.providerHome)this.providerHome(origin.providerId,origin.providerHome,grants.roots);
    const forkServiceTier = input.inheritCodexServiceTier;
    if (forkServiceTier !== undefined) {
      const home = expandCodexHome(origin.providerHome || "codex");
      if (origin.providerId !== "codex" || await readCodexThreadTier(home, origin.nativeRef, "verify") !== forkServiceTier) {
        throw new KernelSessionPolicyError("SESSION_FORK_TIER_CHANGED", "原会话的服务档位已变化或无法确认，请刷新后重试");
      }
      const current = this.session(id);
      if (current.id !== origin.id || current.updatedAt !== origin.updatedAt || current.nativeRef !== origin.nativeRef) {
        throw new KernelSessionPolicyError("SESSION_FORK_TIER_CHANGED", "原会话已更新，请刷新后重试");
      }
      if (forkServiceTier === "priority") {
        const model = origin.model || readCodexCliDefaults({ home }).model;
        if (!currentCodexLiveCatalog(home)?.models.some(m => m.slug === model && m.fast)) {
          throw new KernelSessionPolicyError("SESSION_FORK_TIER_UNAVAILABLE", "无法确认当前模型支持 Fast，请使用默认档位分叉");
        }
      }
    }
    const history=this.history.conversation(origin).messages,kept=history.slice(-FORK_HISTORY_LIMIT),at=new Date().toISOString();
    let created:SessionRecord;
    try{created=this.repo.fork({taskId:input.taskId,originId:origin.id});}
    catch(error){if(error instanceof SessionRepositoryError&&/^SESSION_FORK_/.test(error.message))throw new KernelSessionPolicyError(error.message,error.message==="SESSION_FORK_TASK_EXISTS"?"分叉目标任务已存在":"原会话还没有可分叉的原生会话");throw error;}
    writeInitialHistory(this.dataRoot,{sessionId:created.id,providerId:created.providerId,nativeRef:origin.nativeRef,...(forkServiceTier ? { forkServiceTier } : {}),messages:[
      ...(history.length>kept.length?[{role:"system" as const,name:"history",text:`（更早的 ${history.length-kept.length} 条历史未拷贝显示，分叉后的上下文仍是完整的）`,ts:kept[0]?.ts??at}]:[]),
      ...kept,{role:"system",name:"fork",text:"已从原会话分叉：以上是分叉时的历史，之后的对话与原会话互不影响",ts:at}]});
    return this.dto(this.session(created.id));
  }
  /** 同 Provider 就地改模型/思考深度。两家 CLI 原生都支持带着新参数续聊（claude --resume 加 --model/--effort；
   *  codex exec -m … resume <thread>，2026-09-05 实测 rollout 里逐轮记录的 model 随之切换），所以不走跨 Provider 的
   *  「新建 Session + 重放有界历史」——那条路会丢掉原生上下文（只剩 40 条截断快照）还多花一轮 token。
   *  排队消息不挡：它们是对同一个会话说的，换个模型照样该发；待处理审批要挡：claude 侧要重启 CLI，审批会随进程一起没。 */
  async reconfigure(id:string,input:{model?:string;effort?:string}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;model?:string;effort?:string}>{
    let s = this.authority.open(id);
    assertOperable(s);
    const taskId = taskIdFor(s, id), options = this.effectiveOptions(s.providerId, input.model, input.effort, s);
    const effortCleared=s.effort!==undefined&&options.effort===undefined;
    const patch:{model?:string;effort?:string|null}={...(options.model!==undefined&&options.model!==s.model?{model:options.model}:{}),...(effortCleared?{effort:null}:options.effort!==undefined&&options.effort!==s.effort?{effort:options.effort}:{})};
    if(!Object.keys(patch).length)throw new KernelSessionPolicyError("SESSION_RECONFIGURE_NOOP","模型和思考深度均未变化");
    this.runner.require(s.providerId,"set-options");await this.reconcile(s);
    if(await this.busy(s))throw new KernelSessionPolicyError("SESSION_RECONFIGURE_RUNNING","当前轮仍在运行，等结束或中断后再改");
    s = this.authority.open(taskId, s);
    if(this.history.conversation(s).pending.length)throw new KernelSessionPolicyError("SESSION_RECONFIGURE_PENDING","存在待处理审批，先处理完再改");
    const command=this.reserveControl(s,taskId,"set-options",patch);let receipt:RunnerCommandReceipt;
    // 确定性失败（Runner 明确拒绝/失败）要把 bridge 上这条控制命令作废，否则它会一直算「进行中」把会话卡成 busy；
    // 结果未知（超时/断线）则留着，按 commandId 补查——与 handoff 同一套处置
    try{receipt=await this.runner.submit(taskId,s,"set-options",patch,command,this.authority.guard(taskId,s));await this.finishControl(taskId,command);}
    catch(error:any){if(error?.outcomeUnknown!==true)this.bridge.abandon(command.commandId,String(error?.code||"RUNNER_CONTROL_FAILED"));throw error;}
    this.repo.updateOptions(s.id,patch);this.history.invalidate(s.id);
    return{queued:false,...receipt,sessionId:s.id,providerId:s.providerId,...(options.model?{model:options.model}:{}),...(options.effort?{effort:options.effort}:{})};
  }
  /** 会话是不是还在跑：以 bridge 里未终态的命令为准，并当场向 Runner 同步一次。
   *  主线程已经答完、只是挂着等后台任务汇报（Runner 发过 background_waiting）的 run 不算忙：新消息直接下发，
   *  adapter 会把挂起的那轮收尾、在同一个 CLI 里接着跑（后台任务不受影响）。挂着审批卡时仍算忙。
   *  不能只看本地快照——快照过期会把「已经空闲」判成忙（消息白排队）或反过来（撞 provider_busy）。 */
  private async busy(s: SessionRecord, heldCounts = false): Promise<boolean> {
    for (const command of this.bridge.list(s.id).filter((c) => !c.terminal)) if (!(await this.sync(command)) && !this.bridge.isTerminal(command.commandId) && (heldCounts || !HELD_COMMANDS.has(command.commandId))) return true;
    return false;
  }
  /** 撤回一条还没发出的排队消息（按稳定 id）。
   *  撤不到如实回 removed:false——多半是本轮刚结束、这条已经合并发出了，必须让调用方看见（规则 9）。 */
  async removeQueued(id: string, queueId: string): Promise<{ removed: boolean; queued: QueuedView[] }> {
    const s = this.session(id); assertOperable(s);
    return { removed: this.queue.remove(s.id, queueId), queued: this.queue.view(s.id) };
  }
  async resume(id: string, input: SessionInput) { const s = this.session(id);assertOperable(s);this.runner.require(s.providerId,"resume");if(!s.nativeRef)throw new KernelSessionPolicyError("SESSION_NATIVE_REF_REQUIRED","Session 缺少 Provider ref");return this.send(id,input); }
  async interrupt(id: string, expectedActiveId?: string): Promise<SessionMutationResult | void> {
    const s = this.session(id);
    assertOperable(s, "stop");
    const taskId = taskIdFor(s, id);
    await this.reconcile(s);
    const runId = this.activeRun(s, expectedActiveId);
    const command = this.reserveControl(s, taskId, "interrupt", { runId }, { targetRunId: runId });
    try {
      const receipt = await this.runner.interrupt(s, runId, command);
      await this.finishControl(taskId, command);
      return { queued: false, ...receipt };
    } catch (error: any) {
      if (error instanceof KernelMutationError && !error.outcomeUnknown && !runnerCommandRecord(this.dataRoot, command)) {
        this.bridge.abandon(command.commandId, error.code);
      }
      if (expectedActiveId !== undefined && error?.code === "RUNNER_CONTROL_FAILED" && /run_not_active/.test(error.message)) {
        throw new KernelSessionPolicyError("SESSION_RUN_CHANGED", "会话的执行轮次已变化，请刷新后重试");
      }
      throw error;
    }
  }
  async respondApproval(id:string,requestId:string,response:{allow:boolean;message?:string;remember?:RememberChoice|null}):Promise<SessionMutationResult|void>{const s=this.session(id);assertOperable(s,"approval");const taskId=taskIdFor(s,id);this.runner.require(s.providerId,"approval");await this.reconcile(s);const runId=this.activeRun(s);const requested=this.pendingApproval(s,requestId,runId);const toRunner={...response,remember:response.remember==="window"?null:response.remember},command=this.reserveControl(s,taskId,"approval-response",{requestId,response:toRunner},{targetRunId:runId}),receipt=await this.runner.approval(s,runId,requestId,toRunner,command);await this.finishControl(taskId,command);void requested;/* 「记住」的规则由 ApprovalService.decide 写（唯一入口）。remember 透传给 Runner 协议只作记录：Claude adapter 的 control_response 不带 updatedPermissions、Codex 没有审批协议，CLI 侧不会记「总是允许」（protocol.ts claudeApprovalResponse，评审第 12 条） */return{queued:false,...receipt};}
  async addDirectory(id:string,dir:string):Promise<SessionMutationResult|void>{const s=this.session(id);assertOperable(s);const taskId=taskIdFor(s,id);this.runner.require(s.providerId,"add-dir");const actual=validateDirectoryGrant(dir,this.roots),command=this.reserveControl(s,taskId,"add-dir",{dir:actual},{authorizedRoots:this.roots}),receipt=await this.runner.submit(taskId,s,"add-dir",{dir:actual},command);await this.finishControl(taskId,command);this.repo.updateGrants(s.id,{addDirectory:actual});this.history.invalidate(s.id);return{queued:false,...receipt};}
  async acquireControl(id:string,owner:"ownward"|"observing"):Promise<{sessionId:string;control:"ownward"|"observing"|"external";released?:boolean;deferred?:boolean}>{
    const s=this.session(id);assertOperable(s);
    if(owner==="ownward"){
      if(reduceRuns(readRunJournalStrict(this.dataRoot)).some(run=>run.sessionId===s.id&&run.status==="running"))throw new KernelSessionPolicyError("SESSION_CONTROL_BUSY","Run 执行中不能接管输入权");
      if(s.control!=="ownward"&&s.providerId==="agy"&&s.nativeRef){
        try{
          await releaseIdleAgyPresence(s.nativeRef,undefined,this.agyLockRelease);
        }catch(error:any){
          throw new KernelSessionPolicyError("SESSION_EXTERNAL_ACTIVE",error instanceof Error?error.message:"该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管");
        }
      }
      const saved=this.repo.setControl(s.id,"ownward",s.controlVersion ?? null);
      if(s.control!=="ownward"&&s.providerId==="agy"&&s.nativeRef){
        try{await this.history.syncExternalHistory(saved);}catch(error){log(`session [${saved.id}] external history sync skipped: ${error instanceof Error?error.message:String(error)}`);}
      }
      // 接管回来 = 队列重新有资格发（释放输入权期间 flush 会一直拒绝，见 flushQueue 的租约校验）
      if(!this.queue.empty())void this.recovery.drainQueue(saved.id);
      return{sessionId:saved.id,control:saved.control};
    }
    const prevControl=s.control;
    const saved=this.repo.setControl(s.id,"observing",s.controlVersion ?? null);
    let releaseInfo:{released?:boolean;deferred?:boolean}={};
    if(typeof this.runner.releaseSession==="function"){
      try{
        const r=await this.runner.releaseSession(s);
        releaseInfo={released:r.released,deferred:r.deferred};
      }catch(error:any){
        const code=String(error?.code||""),msg=String(error?.message||error);
        const runnerAbsent=code==="RUNNER_UNAVAILABLE"||code==="RUNNER_PROVIDER_UNAVAILABLE"||/ENOENT|ECONNREFUSED|connect|未注册/i.test(msg);
        if(!runnerAbsent){
          try{this.repo.setControl(s.id,prevControl,saved.controlVersion ?? null);}catch{/* 保留并发更新的租约 */}
          throw error;
        }
      }
    }
    return{sessionId:saved.id,control:saved.control,...releaseInfo};
  }
  /** 切会话权限。codex 是沙箱（写盘范围），claude/codebuddy 是审批：放开 = 全部放行，派发时没选 bypass 也能在会话里放开。
   *  轮次里切（人多半正对着一张审批卡）：adapter 不打断这一轮、只改下一轮的启动参数；本轮已经挂着的工具审批这里当场放行，
   *  之后本轮再冒出来的由审批投影按会话授权收掉（approval-sweep.approveAllGranted）。提问（AskUserQuestion）永远等人答。 */
  async setAccess(id:string,access:KernelGrantedAccess):Promise<(SessionMutationResult&{providerId:SessionProviderId;running:boolean;approved?:number})|void>{const s=this.session(id);assertOperable(s);const taskId=taskIdFor(s,id);this.runner.require(s.providerId,"set-access");if(s.access!=="full-access"&&s.access!=="bypass")this.validateAccessGrant(access);const providerAccess=s.providerId!=="codex"?(access==="workspace"?"standard":"bypass"):(access==="workspace"?"workspace-write":"full-access")/* codebuddy 与 claude 同 access 语义(见 runner-consumer 投影与 inputForRunner)，不能归到 codex 侧，否则 set-access acceptance 校验必抛 CONTROL_GRANT_INVALID */,command=this.reserveControl(s,taskId,"set-access",{access:providerAccess},{authorizedAccess:access});let receipt:RunnerCommandReceipt;
    // 确定性失败（Runner 拒收/明确失败）把 bridge 上这条控制命令作废，否则它一直算「进行中」把会话卡成 busy（同 reconfigure）
    try{receipt=await this.runner.submit(taskId,s,"set-access",{access:providerAccess},command);await this.finishControl(taskId,command);}
    catch(error:any){if(error?.outcomeUnknown!==true)this.bridge.abandon(command.commandId,String(error?.code||"RUNNER_CONTROL_FAILED"));throw error;}
    this.repo.updateGrants(s.id,{access});this.history.invalidate(s.id);
    const running=reduceRuns(readRunJournalStrict(this.dataRoot)).some(run=>run.sessionId===s.id&&run.status==="running"),approved=running&&approveAllGranted(access)&&PROVIDER_CAPABILITIES[s.providerId].has("approval")?await this.approvePendingForAccess(s,taskId):0;
    if(running&&approveAllGranted(access))try{approvalRequestedListener?.(this.dataRoot);}catch{/* 兜底是 60s 定时 sweep */}
    return{queued:false,...receipt,providerId:s.providerId,running,...(approved?{approved}:{})};}
  /** 切到全部放行的那一刻，本轮已经挂着的工具审批当场放行（提问不替人答）。逐条尽力而为：一条放不了不挡切换本身，审批投影还会再收一遍 */
  /** 切到全部放行那一刻本轮挂着的工具审批：交给 ApprovalService（审批唯一入口）放行、记审计、收敛 Decision */
  private async approvePendingForAccess(s:SessionRecord,taskId:string):Promise<number>{
    const { approvalService } = await import("../approval/service.ts");
    return approvalService(this.dataRoot).settleAllAccess(this,s.id,taskId);
  }
  async newSession(id: string): Promise<string> {
    const s = this.writableSession(id);
    assertOperable(s);
    const taskId = taskIdFor(s, id);
    this.runner.require(s.providerId, "new-session");
    const command = this.reserveControl(s, taskId, "new-session", {});
    this.repo.beginHistoryReset(s.id, command.commandId);
    try {
      await this.runner.submit(taskId, s, "new-session", {}, command);
      await this.finishControl(taskId, command);
    } catch (error: any) {
      if (error instanceof KernelMutationError && !error.outcomeUnknown && !runnerCommandRecord(this.dataRoot, command)) {
        this.bridge.abandon(command.commandId, error.code);
      }
      this.recoverHistoryReset(this.session(s.id));
      throw error;
    }
    this.recoverHistoryReset(this.session(s.id));
    return "已开启新会话";
  }
}

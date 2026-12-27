import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, relative } from "path";
import { AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES } from "../../runner/agent-images.ts";
import { readRunnerAttachment } from "../../runner/attachments.ts";
import type { RunnerCommandRecord, RunnerReasonCode } from "../../runner/journals.ts";
import type { ProviderEventInput, RunnerProvider } from "../../runner/server.ts";
import { emitCoreLog } from "../../kernel/observability/contracts.ts";
import { classifyVerifyCommand, verifyOutcome } from "../../verify-commands.ts";
import { killTree } from "../../process-tree.ts";
import { resolveSpawnCommand } from "../../spawn-command.ts";
import { readAgyTranscript } from "./transcript.ts";
import { readAgyAgentTools, type AgyMcpServer, type AgyMcpServerStdio } from "../../agent-tools.ts";
import {
  AGY_PROVIDER_CAPABILITIES, AGY_PROVIDER_ID, agyApprovalRequestId, agyPermissionReply, agyPromptBlocks, agyTurnUsage, buildAgyAcpArgs,
  normalizeAgyToolCall, parseAgyAccess, parseAgyAddDir, parseAgyApprovalInput, parseAgyNewSession, parseAgySendInput,
  parseAgySetOptions, parseAgyStartInput, withAgyOptions, type AgyImage, type AgyMaterializedImage, type AgySessionOptions,
} from "./protocol.ts";

// ACP 1.5 的顶层 --settings 不传入 acp。--cli_dir_name 只换 CLI 设置/日志目录，登录、对话仍在原 app data。
function noShellCliSettings(dataRoot: string, cliRoot: string, workflow = false): string {
  let base: Record<string, any> = {};
  try { base = JSON.parse(readFileSync(join(cliRoot, "settings.json"), "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (workflow) base = {}; // 节点不继承本地插件、自定义 MCP 和权限白名单
  const permissions = base.permissions ?? {};
  const guarded = ["command(*)", "write_file(*)"];
  // Ownward 自身受鉴权且按 kind 过滤的 /mcp/agent 工具在审批策略里恒放行；
  // 即使本机 settings.json 未配置 permissions.allow，也在 noShell 隔离配置里预放行 mcp(ownward/*)，
  // 避免 list_roles / dispatch_task 等编排工具每次多走一轮 1s 级审批往返；原生命令、写文件与第三方 MCP 保持严拦。
  const allow: string[] = (permissions.allow ?? []).filter((rule: string) => !/^(command|write_file)\(/.test(rule) && (!rule.startsWith("mcp(") || rule.startsWith("mcp(ownward/")));
  const ownward = workflow ? "mcp(ownward/workflow_files)" : "mcp(ownward/*)";
  if (!allow.includes(ownward)) allow.push(ownward);
  const settings = { ...base, toolPermission: "strict", permissions: {
    ...permissions,
    allow,
    ask: [...(permissions.ask ?? []), ...guarded],
  } };
  const parent = join(dataRoot, "runner", "tmp");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "agy-noshell-"));
  try { writeFileSync(join(dir, "settings.json"), JSON.stringify(settings), { mode: 0o600 }); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  return dir;
}

const MAX_NOSHELL_RECOVERY = 2;

function noShellRecoveryPrompt(tools: readonly string[]): string {
  const list = tools.length ? tools.join("、") : "受限工具";
  return `【系统提示】刚才调用的工具（${list}）在当前只读主会话（noShell）中被禁止，Antigravity 因此中止了上一步。不要再调用任何 shell 命令、写文件工具或非 Ownward 的第三方 MCP 工具（如 agy-fast）；请仅使用只读文件工具（Read/Grep/Glob）或 Ownward 内置工具（如 list_roles / list_tasks / dispatch_task / ask_user），直接给用户回复或把任务派给对应角色完成。`;
}

function mergePromptUsage(prev: unknown, next: unknown): unknown {
  if (!plain(prev)) return next;
  if (!plain(next)) return prev;
  return {
    ...next,
    outputTokens: safeToken(prev.outputTokens) + safeToken(next.outputTokens),
    thoughtTokens: safeToken(prev.thoughtTokens) + safeToken(next.thoughtTokens),
  };
}

/** 从已完成的 AGY 编辑类工具（Edit / Write / agy-fast apply_edits）提取真实落盘路径；
 *  失败时不把未写入路径计入；bestEffort 部分成功时只提 Applied 段里的实际成功路径。 */
export function extractAgyEditedPaths(toolName: string, input: Record<string, unknown>, outText: string, isError: boolean): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (p: unknown) => {
    const s = typeof p === "string" ? p.trim() : "";
    if (s && !s.startsWith("{") && !seen.has(s)) { seen.add(s); out.push(s.slice(0, 300)); }
  };
  if (toolName === "Edit" || toolName === "Write") {
    if (!isError) add(input.file_path ?? input.Path ?? input.TargetFile ?? input.AbsolutePath ?? input.path);
    return out;
  }
  if (/apply_edits$/i.test(toolName)) {
    if (input.dryRun === true) return out;
    const appliedSection = /(?:^|\n)Applied:\n([\s\S]*?)(?:\n\n|$)/.exec(outText)?.[1];
    if (appliedSection) {
      for (const line of appliedSection.split("\n")) {
        const m = /^\s*-\s+([^:\n]+?)(?::|\s*$)/.exec(line);
        if (m) add(m[1]);
      }
      if (out.length) return out;
    }
    if (!isError && Array.isArray(input.edits)) {
      for (const entry of input.edits) if (plain(entry)) add(entry.path);
    }
  }
  return out;
}

type EventInput = ProviderEventInput;
type RpcWaiter = { method: string; resolve: (value: any) => void; reject: (error: Error) => void; timer?: ReturnType<typeof setTimeout> };
type PendingApproval = { requestId: string; rpcId: string | number; runId: string; options: unknown[]; reserved: boolean };

type Turn = {
  command: RunnerCommandRecord;
  queue: AsyncEventQueue;
  interruptRequested: boolean;
  terminal: boolean;
  started: boolean;
  sessionUpdateEmitted: boolean;
  killOnSettle: boolean;
  textBuf: string;
  deltaBuf: string;
  deltaBytes: number;
  deltaTimer?: ReturnType<typeof setTimeout>;
  /** 这一轮是 `/compact`：本轮 usage_update 报的是压缩前的旧占用，不能当成上下文；成功后发 compact_ok 让投影清零 */
  compact?: boolean;
  thinkingBuf: string;
  seenTools: Set<string>;
  completedTools: Set<string>;
  toolNames: Map<string, string>;
  toolInputs: Map<string, Record<string, unknown>>;
  verifyCmds: Map<string, string>;
  /** noShell 模式下被 adapter 主动 reject_once 拦截的工具名；真实 agy acp 收到拒绝会直接结束本轮，用于触发有界纠偏或透出真实原因 */
  noShellDeniedTools: string[];
  recoveredAfterNoShellDeny: boolean;
  completion: Promise<void>;
  complete: () => void;
};

type AgySession = {
  sessionId: string;
  noShell?: boolean;
  workflowAttemptId?: string;
  cwd: string;
  options: AgySessionOptions;
  nativeRef?: string;
  acpLoadedRef?: string;
  appliedModel?: string;
  appliedEffort?: string;
  activeModel?: string;
  defaultModelId?: string;
  configOptions?: any[];
  commands: string[];
  ctxWindow: number;
  needsRespawn: boolean;
  releaseAfterTurn: boolean;
  initialized: boolean;
  proc?: Bun.Subprocess;
  idleTimer?: ReturnType<typeof setTimeout>;
  generation: number;
  nextRpcId: number;
  rpcWaiters: Map<number, RpcWaiter>;
  seenToolIds: Set<string>;
  turn?: Turn;
  operation?: string;
  controlOperation?: string;
  pending: Map<string, PendingApproval>;
  mutex: AsyncMutex;
  stderrTail: string;
  invalidLines: number;
  consecutiveInvalidLines: number;
  droppedFrames: number;
};

export type AgyProviderOptions = {
  handshakeTimeoutMs?: number;
  interruptGraceMs?: number;
  maxInvalidLines?: number;
  maxStdoutBufferBytes?: number;
  stderrRingBytes?: number;
  deltaFlushMs?: number;
  deltaMaxBytes?: number;
  idleTtlMs?: number;
  extraMcpServers?: readonly AgyMcpServerStdio[];
  dataRoot?: string;
};

class ProviderError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const providerError = (code: string, message: string) => new ProviderError(code, message);

class AsyncMutex {
  private tail = Promise.resolve();
  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prior = this.tail;
    this.tail = this.tail.then(() => gate);
    await prior;
    try { return await fn(); } finally { release(); }
  }
}

class AsyncEventQueue {
  private values: EventInput[] = [];
  private waiters: Array<(value: IteratorResult<EventInput>) => void> = [];
  private ended = false;
  push(value: EventInput): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.values.push(value);
  }
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true });
  }
  async *iterate(): AsyncGenerator<EventInput> {
    while (true) {
      if (this.values.length) { yield this.values.shift()!; continue; }
      if (this.ended) return;
      const next = await new Promise<IteratorResult<EventInput>>((resolve) => this.waiters.push(resolve));
      if (next.done) return;
      yield next.value;
    }
  }
}

const at = () => new Date().toISOString();
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const safeToken = (value: unknown): number => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;

function extractToolOutputText(update: Record<string, unknown>): string {
  if (plain(update.rawOutput) && typeof update.rawOutput.output === "string" && update.rawOutput.output.trim()) {
    return update.rawOutput.output;
  }
  if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const block of update.content) {
      if (!plain(block)) continue;
      if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block.type === "content" && plain(block.content) && block.content.type === "text" && typeof block.content.text === "string") parts.push(block.content.text);
    }
    if (parts.length) return parts.join("\n");
  }
  if (plain(update.rawOutput) && plain(update.rawOutput.error) && typeof update.rawOutput.error.message === "string") {
    return update.rawOutput.error.message;
  }
  return "";
}

function classifyRpcError(err: unknown): { category: "auth_expired" | "rate_limited" | "api_error" | "resume_not_found" | "pending_question_text_only"; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  let code = 0, msg = raw;
  try {
    const parsed = JSON.parse(raw);
    if (plain(parsed)) {
      if (typeof parsed.code === "number") code = parsed.code;
      if (typeof parsed.message === "string") msg = parsed.message;
      if (plain(parsed.data) && typeof parsed.data.details === "string") msg = `${msg}: ${parsed.data.details}`;
    }
  } catch { /* non-JSON message */ }
  if (code === -32000 || /auth|login|credential|unauthenticated|sign in/i.test(msg)) return { category: "auth_expired", message: msg };
  if (/rate.?limit|quota|429|resource_exhausted/i.test(msg)) return { category: "rate_limited", message: msg };
  if (/conversation.*not found|session.*not found|not_found/i.test(msg)) return { category: "resume_not_found", message: msg };
  if (/images\s+can['’]t\s+answer\s+the\s+agent['’]s\s+pending\s+question/i.test(msg)) return { category: "pending_question_text_only", message: msg };
  return { category: "api_error", message: msg };
}

export class AgyRunnerProvider implements RunnerProvider {
  readonly id = AGY_PROVIDER_ID;
  readonly version = "1.0.0";
  readonly capabilities = AGY_PROVIDER_CAPABILITIES;
  private readonly sessions = new Map<string, AgySession>();
  private readonly eventSequences = new Map<string, number>();
  private closing = false;
  readonly metrics = { invalidLines: 0, droppedFrames: 0, notices: 0, aggregatedDeltas: 0, rpcTimeouts: 0, idleReaped: 0 };
  private readonly options: Required<Omit<AgyProviderOptions, "dataRoot" | "extraMcpServers">> & { dataRoot?: string; extraMcpServers: readonly AgyMcpServerStdio[] };

  constructor(
    private readonly agyCommand: readonly string[] = ["agy"],
    private readonly env: Record<string, string | undefined> = process.env,
    options: AgyProviderOptions = {},
  ) {
    if (!agyCommand.length || agyCommand.some((part) => !part)) throw new Error("Antigravity command 非法");
    this.options = {
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? 30_000,
      interruptGraceMs: options.interruptGraceMs ?? 5_000,
      maxInvalidLines: options.maxInvalidLines ?? 3,
      maxStdoutBufferBytes: options.maxStdoutBufferBytes ?? AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES,
      stderrRingBytes: options.stderrRingBytes ?? 16 * 1024,
      deltaFlushMs: options.deltaFlushMs ?? 250,
      deltaMaxBytes: options.deltaMaxBytes ?? 512,
      idleTtlMs: options.idleTtlMs ?? 20 * 60_000,
      extraMcpServers: options.extraMcpServers ? options.extraMcpServers.map((s) => ({ ...s, args: [...s.args], env: s.env.map((e) => ({ ...e })) })) : [],
      dataRoot: options.dataRoot,
    };
  }

  getMetrics() {
    return { ...this.metrics, activeSessions: [...this.sessions.values()].filter((s) => !!s.turn).length };
  }

  readHistory(input: { nativeRef: string }): Promise<import("../../runner/server.ts").RunnerHistoryMessage[]> {
    return Promise.resolve().then(() => readAgyTranscript(input.nativeRef, this.env.HOME));
  }

  /** 释放底层常驻 agy acp 进程（含 presence 锁），确保外部终端可安全 `agy --conversation` 续聊，
   *  且下次重新接管回 Ownward 时一定会冷起新进程并走 `session/resume` 同步最新状态。 */
  async releaseSession(sessionId: string): Promise<{ released: boolean; deferred: boolean }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { released: true, deferred: false };
    await this.awaitTerminalCleanup(session);
    const current = this.sessions.get(sessionId);
    if (!current) return { released: true, deferred: false };
    return await current.mutex.run(async () => {
      if (current.turn && !current.turn.terminal) {
        current.needsRespawn = true;
        current.releaseAfterTurn = true;
        return { released: false, deferred: true };
      }
      if (current.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在变更配置，稍后再释放");
      await this.stopProcess(current, false);
      if (this.sessions.get(sessionId) === current) this.sessions.delete(sessionId);
      return { released: true, deferred: false };
    });
  }

  async close(): Promise<void> { await this.shutdown(); }

  async shutdown(): Promise<void> {
    this.closing = true;
    for (const session of this.sessions.values()) {
      await session.mutex.run(async () => {
        const turn = session.turn;
        if (turn && !turn.terminal) { turn.terminal = true; turn.queue.end(); }
        this.rejectAllRpcs(session, providerError("PROVIDER_UNAVAILABLE", "Antigravity Provider 正在关闭"));
        await this.stopProcess(session, true);
      });
    }
    this.sessions.clear();
  }

  async abort(command: RunnerCommandRecord): Promise<void> {
    const session = this.sessions.get(command.sessionId);
    if (!session) return;
    await session.mutex.run(async () => {
      const turn = session.turn;
      if (!turn || turn.command.commandId !== command.commandId) return;
      turn.terminal = true;
      turn.queue.end();
      this.rejectAllRpcs(session, providerError("PROVIDER_UNAVAILABLE", "Provider 所有权已收回"));
      await this.stopProcess(session, true);
    });
  }

  async *execute(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    try {
      if (this.closing) throw providerError("PROVIDER_UNAVAILABLE", "Antigravity Provider 正在关闭");
      switch (command.kind) {
        case "start-run": yield* this.start(command, input); return;
        case "resume-run": yield* this.resume(command, input); return;
        case "send-input": yield* this.send(command, input); return;
        case "interrupt": yield* this.interrupt(command); return;
        case "approval-response": yield* this.approval(command, input); return;
        case "add-dir": yield* this.addDir(command, input); return;
        case "set-access": yield* this.setAccess(command, input); return;
        case "set-options": yield* this.setOptions(command, input); return;
        case "new-session": yield* this.newSession(command, input); return;
        default: throw providerError("PROVIDER_CAPABILITY_UNSUPPORTED", `Antigravity Provider 不支持 ${(command as RunnerCommandRecord).kind}`);
      }
    } catch (error) {
      if (error instanceof ProviderError || typeof (error as any)?.code === "string") throw error;
      throw providerError("PROVIDER_INPUT_INVALID", error instanceof Error ? error.message : "Antigravity command 非法");
    } finally {
      this.eventSequences.delete(command.commandId);
    }
  }

  private event(command: RunnerCommandRecord, type: EventInput["type"], extra: Partial<EventInput> = {}, durability?: EventInput["durability"]): EventInput {
    const sequence = (this.eventSequences.get(command.commandId) ?? 0) + 1;
    this.eventSequences.set(command.commandId, sequence);
    const hash = new Bun.CryptoHasher("sha256").update(command.commandId).digest("hex").slice(0, 24);
    const eventId = `agy:${hash}:${sequence}`;
    if (eventId.length > 128) throw providerError("PROVIDER_PROTOCOL_ERROR", "eventId 超出协议边界");
    return { eventId, type, at: at(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, ...extra, ...(durability ? { durability } : {}) } as EventInput;
  }

  private validateCwd(cwd: string): string {
    try {
      const canonical = realpathSync(cwd);
      if (!statSync(canonical).isDirectory()) throw new Error("not directory");
      return canonical;
    } catch {
      throw providerError("PROVIDER_CWD_INVALID", "Antigravity cwd 不存在或不是目录");
    }
  }

  private makeSession(sessionId: string, cwd: string, options: AgySessionOptions, nativeRef?: string): AgySession {
    return {
      sessionId,
      cwd: this.validateCwd(cwd),
      options,
      nativeRef,
      commands: [],
      ctxWindow: 0,
      needsRespawn: false,
      releaseAfterTurn: false,
      initialized: false,
      generation: 0,
      nextRpcId: 1,
      rpcWaiters: new Map(),
      seenToolIds: new Set(),
      pending: new Map(),
      mutex: new AsyncMutex(),
      stderrTail: "",
      invalidLines: 0,
      consecutiveInvalidLines: 0,
      droppedFrames: 0,
    };
  }

  private materializeImages(images: AgyImage[]): AgyMaterializedImage[] {
    if (!images.length) return [];
    if (!this.options.dataRoot) throw providerError("PROVIDER_INPUT_INVALID", "Antigravity 图片需要 Runner dataRoot 读取授权 blob");
    return images.map((image) => ({ mediaType: image.mediaType, data: readRunnerAttachment(this.options.dataRoot!, image.blob) }));
  }

  private async awaitTerminalCleanup(session: AgySession | undefined): Promise<void> {
    const finishing = session?.turn?.terminal ? session.turn.completion : undefined;
    if (!finishing) return;
    const settled = await Promise.race([finishing.then(() => true), Bun.sleep(this.options.interruptGraceMs).then(() => false)]);
    if (!settled) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity terminal turn 清理超时");
  }

  private requireSession(command: RunnerCommandRecord): AgySession {
    const session = this.sessions.get(command.sessionId);
    if (!session) throw providerError("PROVIDER_SESSION_NOT_FOUND", "Antigravity session 不存在");
    return session;
  }

  private async *start(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const parsed = parseAgyStartInput(input), existing = this.sessions.get(command.sessionId);
    if (existing) {
      await this.awaitTerminalCleanup(existing);
      await existing.mutex.run(async () => {
        if (existing.turn || existing.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在执行");
        await this.stopProcess(existing, false);
      });
    }
    const session = this.makeSession(command.sessionId, parsed.cwd, parsed.options);
    session.workflowAttemptId = parsed.workflowAttemptId;
    this.sessions.set(command.sessionId, session);
    yield* this.runTurn(session, command, parsed.text, this.materializeImages(parsed.images));
  }

  private async *send(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const parsed = parseAgySendInput(input);
    let session = this.sessions.get(command.sessionId);
    if (session) await this.awaitTerminalCleanup(session);
    if (!session) {
      if (!parsed.cwd || !parsed.options || !parsed.nativeRef) throw providerError("PROVIDER_SESSION_NOT_FOUND", "Runner 重启后续聊必须显式携带 nativeRef/cwd/options");
      session = this.makeSession(command.sessionId, parsed.cwd, parsed.options, parsed.nativeRef);
      this.sessions.set(command.sessionId, session);
    } else if (parsed.nativeRef) {
      if (!session.nativeRef || parsed.nativeRef !== session.nativeRef || this.validateCwd(parsed.cwd!) !== session.cwd || JSON.stringify(parsed.options) !== JSON.stringify(session.options)) {
        throw providerError("PROVIDER_INPUT_INVALID", "send-input recovery snapshot 与当前 Session 冲突");
      }
    }
    yield* this.runTurn(session, command, parsed.text, this.materializeImages(parsed.images));
  }

  private async *resume(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const parsed = parseAgySendInput(input);
    if (!parsed.cwd || !parsed.options || !parsed.nativeRef) throw providerError("PROVIDER_INPUT_INVALID", "resume-run 必须显式携带 nativeRef/cwd/options");
    let session = this.sessions.get(command.sessionId);
    const cwd = this.validateCwd(parsed.cwd);
    if (session) await this.awaitTerminalCleanup(session);
    session = this.sessions.get(command.sessionId);
    if (session) {
      await session.mutex.run(() => {
        if (session!.turn || session!.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在执行或变更配置");
        if (session!.nativeRef !== parsed.nativeRef || session!.cwd !== cwd || JSON.stringify(session!.options) !== JSON.stringify(parsed.options)) {
          throw providerError("PROVIDER_INPUT_INVALID", "resume-run recovery snapshot 与当前 Session 冲突");
        }
      });
    } else {
      session = this.makeSession(command.sessionId, cwd, parsed.options, parsed.nativeRef);
      this.sessions.set(command.sessionId, session);
    }
    yield* this.runTurn(session, command, parsed.text, this.materializeImages(parsed.images));
  }

  private async *runTurn(session: AgySession, command: RunnerCommandRecord, promptText: string, images: AgyMaterializedImage[]): AsyncIterable<EventInput> {
    await this.awaitTerminalCleanup(session);
    let complete!: () => void;
    const completion = new Promise<void>((resolve) => { complete = resolve; });
    const queue = new AsyncEventQueue();
    const turn: Turn = {
      command, queue, interruptRequested: false, terminal: false, started: false, sessionUpdateEmitted: false,
      killOnSettle: false, textBuf: "", deltaBuf: "", deltaBytes: 0, thinkingBuf: "", seenTools: new Set(), completedTools: new Set(),
      toolNames: new Map(), toolInputs: new Map(), verifyCmds: new Map(), noShellDeniedTools: [], recoveredAfterNoShellDeny: false, completion, complete,
    };
    await session.mutex.run(() => {
      if (session.turn || session.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在执行或变更配置");
      this.clearIdleTimer(session);
      session.turn = turn;
      session.operation = "turn";
    });
    try {
      void this.driveTurn(session, turn, promptText, images);
      yield* queue.iterate();
    } finally {
      this.clearDeltaTimer(turn);
      try {
        if (turn.killOnSettle || session.needsRespawn || session.releaseAfterTurn) await this.stopProcess(session, true);
        await session.mutex.run(() => {
          if (session.turn === turn) { session.turn = undefined; session.operation = undefined; }
          for (const [id, p] of session.pending) if (p.runId === command.runId) session.pending.delete(id);
          if (session.releaseAfterTurn) {
            session.releaseAfterTurn = false;
            session.needsRespawn = false;
            if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
          } else if (session.proc && this.sessions.get(session.sessionId) === session) {
            this.armIdleTimer(session);
          }
        });
      } finally {
        turn.complete();
      }
    }
  }

  private async driveTurn(session: AgySession, turn: Turn, promptText: string, images: AgyMaterializedImage[]): Promise<void> {
    const command = turn.command;
    turn.compact = !images.length && /^\/compact(?:\s|$)/.test(promptText.trim());
    try {
      await this.ensureAcpSession(session, turn);
      if (turn.terminal) return;
      if (!turn.started) {
        turn.started = true;
        turn.queue.push(this.event(command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {}));
      }
      this.emitSessionUpdate(session, turn);

      let res = await this.rpc(session, "session/prompt", {
        sessionId: session.nativeRef!,
        prompt: agyPromptBlocks(promptText, images),
      });
      let mergedUsage: unknown = res?.usage;
      const allNoShellDenied: string[] = [];
      let recoveryAttempts = 0;
      while (
        !turn.terminal &&
        session.noShell &&
        res?.stopReason !== "cancelled" &&
        !turn.interruptRequested &&
        turn.noShellDeniedTools.length > 0 &&
        !turn.recoveredAfterNoShellDeny &&
        recoveryAttempts < MAX_NOSHELL_RECOVERY
      ) {
        for (const tool of turn.noShellDeniedTools) if (!allNoShellDenied.includes(tool)) allNoShellDenied.push(tool);
        turn.noShellDeniedTools = [];
        turn.recoveredAfterNoShellDeny = false;
        recoveryAttempts++;
        this.flushAssistantSegment(session, turn, []);
        res = await this.rpc(session, "session/prompt", {
          sessionId: session.nativeRef!,
          prompt: agyPromptBlocks(session.workflowAttemptId ? "当前工作流仅允许 workflow_files，请使用此工具或说明阻塞原因。" : noShellRecoveryPrompt(allNoShellDenied), []),
        });
        mergedUsage = mergePromptUsage(mergedUsage, res?.usage);
      }
      if (turn.terminal) return;

      this.flushAssistantSegment(session, turn, []);
      const cancelled = res?.stopReason === "cancelled" || turn.interruptRequested;
      if (session.noShell && !cancelled && turn.noShellDeniedTools.length > 0 && !turn.recoveredAfterNoShellDeny) {
        for (const tool of turn.noShellDeniedTools) if (!allNoShellDenied.includes(tool)) allNoShellDenied.push(tool);
        this.notice(turn, "api_error", {
          message: `主会话（只读 noShell）拦截了不允许的工具（${allNoShellDenied.join("、")}），Antigravity 因此提前中止了本轮。请把涉及代码仓或命令的活直接派给对应角色执行。`,
        });
      }
      turn.queue.push(this.event(command, "usage", {
        payload: JSON.stringify(agyTurnUsage(mergedUsage, session.activeModel, session.ctxWindow)),
      }, "best-effort"));

      // 2026-12-01 实测：agy 的 /compact 那一轮只报一次压缩前的占用（比压之前还略大），之后不再报新值；
      // 不清零的话 lastCompactCtx 对不上，每 15 分钟就把同一批空闲会话再压一遍
      if (turn.compact && !cancelled) this.notice(turn, "compact_ok", {});
      turn.terminal = true;
      turn.queue.push(this.event(command, cancelled ? "interrupted" : "completed", cancelled ? { reason: "user_interrupt" } : {}));
      turn.queue.end();
    } catch (error: any) {
      if (turn.terminal) return;
      this.flushAssistantSegment(session, turn, []);
      if (turn.interruptRequested) {
        if (!turn.started) {
          turn.started = true;
          turn.queue.push(this.event(command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {}));
        }
        turn.terminal = true;
        turn.queue.push(this.event(command, "interrupted", { reason: "user_interrupt" }));
        turn.queue.end();
        return;
      }
      turn.killOnSettle = true;
      const code = typeof error?.code === "string" ? error.code : "";
      if (code === "PROVIDER_UNAVAILABLE" && !turn.started) {
        this.notice(turn, "api_error", { message: error.message || "无法启动 Antigravity CLI" });
        turn.terminal = true;
        turn.queue.push(this.event(command, "failed", { reason: "provider_unavailable" }));
        turn.queue.end();
        return;
      }
      const classified = classifyRpcError(error);
      this.notice(turn, classified.category, { message: classified.message.slice(0, 2_000), ...(session.stderrTail ? { tail: session.stderrTail } : {}) });
      if (!turn.started) {
        turn.started = true;
        turn.queue.push(this.event(command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {}));
      }
      turn.terminal = true;
      const reason: RunnerReasonCode = code === "PROVIDER_PROTOCOL_ERROR" ? "provider_protocol_error"
        : code === "PROVIDER_NO_ACK" ? "provider_no_progress"
        : code === "PROVIDER_EXIT" ? "provider_exit"
        : "provider_result_error";
      turn.queue.push(this.event(command, "failed", { reason }));
      turn.queue.end();
    }
  }

  private async ensureAcpSession(session: AgySession, turn: Turn): Promise<void> {
    if (session.needsRespawn && session.proc) {
      session.needsRespawn = false;
      await this.stopProcess(session, true);
    }
    if (!session.proc) await this.spawn(session);
    if (!session.initialized) {
      await this.rpc(session, "initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "ownward", version: "1.0.0" },
      }, this.options.handshakeTimeoutMs);
      session.initialized = true;
    }

    if (!turn.started) {
      turn.started = true;
      turn.queue.push(this.event(turn.command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {}));
    }

    const ownwardMcp = readAgyAgentTools(this.options.dataRoot, session.sessionId, session.workflowAttemptId)?.mcpServers ?? [];
    const seenMcp = new Set(ownwardMcp.map((s) => s.name));
    const mcpServers: AgyMcpServer[] = [
      ...ownwardMcp,
      ...(session.noShell ? [] : this.options.extraMcpServers.filter((s) => !seenMcp.has(s.name))),
    ];
    if (!session.nativeRef) {
      const created = await this.rpc(session, "session/new", {
        cwd: session.cwd,
        mcpServers,
        ...(session.options.extraDirs.length ? { additionalDirectories: session.options.extraDirs } : {}),
      }, this.options.handshakeTimeoutMs);
      const id = typeof created?.sessionId === "string" ? created.sessionId.trim() : "";
      if (!id) throw providerError("PROVIDER_PROTOCOL_ERROR", "agy acp session/new 缺少 sessionId");
      session.nativeRef = id;
      session.acpLoadedRef = id;
      this.captureSessionMeta(session, created);
      if (session.noShell) {
        await this.rpc(session, "session/set_mode", { sessionId: id, modeId: "default" }, this.options.handshakeTimeoutMs);
      } else if (session.options.access === "standard") {
        await this.rpc(session, "session/set_mode", { sessionId: id, modeId: "accept-edits" }, this.options.handshakeTimeoutMs).catch(() => {});
      }
    } else if (session.acpLoadedRef !== session.nativeRef) {
      const resumed = await this.rpc(session, "session/resume", {
        sessionId: session.nativeRef,
        cwd: session.cwd,
        mcpServers,
        ...(session.options.extraDirs.length ? { additionalDirectories: session.options.extraDirs } : {}),
      }, this.options.handshakeTimeoutMs);
      const id = typeof resumed?.sessionId === "string" ? resumed.sessionId.trim() : "";
      if (!id || id !== session.nativeRef) throw providerError("PROVIDER_PROTOCOL_ERROR", "agy acp session/resume nativeRef 不一致");
      session.acpLoadedRef = id;
      this.captureSessionMeta(session, resumed);
      if (session.noShell) {
        await this.rpc(session, "session/set_mode", { sessionId: id, modeId: "default" }, this.options.handshakeTimeoutMs);
      } else if (session.options.access === "standard") {
        await this.rpc(session, "session/set_mode", { sessionId: id, modeId: "accept-edits" }, this.options.handshakeTimeoutMs).catch(() => {});
      }
    }

    await this.applySessionOptions(session);
  }

  private captureSessionMeta(session: AgySession, res: any): void {
    if (Array.isArray(res?.configOptions)) session.configOptions = res.configOptions;
    if (typeof res?.models?.currentModelId === "string" && res.models.currentModelId) {
      session.defaultModelId = res.models.currentModelId;
      session.activeModel ??= res.models.currentModelId;
    }
  }

  private async applySessionOptions(session: AgySession): Promise<void> {
    const ref = session.nativeRef!;
    if (session.options.model !== undefined && session.appliedModel !== session.options.model) {
      const modelOpt = session.configOptions?.find((c: any) => c?.id === "model" || c?.category === "model");
      const inFamily = Array.isArray(modelOpt?.options) && modelOpt.options.some((o: any) => o?.value === session.options.model);
      if (inFamily) {
        const updated = await this.rpc(session, "session/set_config_option", { sessionId: ref, configId: modelOpt.id || "model", value: session.options.model }, this.options.handshakeTimeoutMs);
        if (Array.isArray(updated?.configOptions)) session.configOptions = updated.configOptions;
      } else {
        await this.rpc(session, "session/set_model", { sessionId: ref, modelId: session.options.model }, this.options.handshakeTimeoutMs);
      }
      session.appliedModel = session.options.model;
      session.activeModel = session.options.model;
    }
    if (session.options.effort !== undefined && session.appliedEffort !== session.options.effort) {
      const effortOpt = session.configOptions?.find((c: any) => c?.id === "thought_level" || c?.category === "thought_level");
      const configId = effortOpt?.id || "thought_level";
      const updated = await this.rpc(session, "session/set_config_option", { sessionId: ref, configId, value: session.options.effort }, this.options.handshakeTimeoutMs);
      if (Array.isArray(updated?.configOptions)) session.configOptions = updated.configOptions;
      session.appliedEffort = session.options.effort;
    }
  }

  private async *interrupt(command: RunnerCommandRecord): AsyncIterable<EventInput> {
    const session = this.requireSession(command);
    let turn!: Turn;
    await session.mutex.run(() => {
      turn = session.turn!;
      if (!turn || turn.terminal || turn.command.runId !== command.runId) throw providerError("PROVIDER_RUN_NOT_ACTIVE", "目标 run 不在执行");
      if (session.controlOperation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity control command 正在处理");
      session.controlOperation = command.commandId;
      turn.interruptRequested = true;
    });
    try {
      yield this.event(command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {});
      if (session.nativeRef && session.proc) {
        this.writeJson(session, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: session.nativeRef } });
      }
      const settled = await Promise.race([
        turn.completion.then(() => true),
        Bun.sleep(this.options.interruptGraceMs).then(() => false),
      ]);
      if (!settled) {
        turn.killOnSettle = true;
        this.rejectAllRpcs(session, providerError("PROVIDER_EXIT", "interrupt timeout kill"));
        await this.stopProcess(session, true);
        await Promise.race([turn.completion, Bun.sleep(500)]);
      }
      yield this.event(command, "completed");
    } finally {
      await session.mutex.run(() => { if (session.controlOperation === command.commandId) session.controlOperation = undefined; });
    }
  }

  private async *approval(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const session = this.requireSession(command), parsed = parseAgyApprovalInput(input), requestId = command.approvalRequestId!;
    let pending!: PendingApproval;
    await session.mutex.run(() => {
      pending = session.pending.get(requestId)!;
      if (!pending || pending.reserved || pending.runId !== parsed.targetRunId || session.turn?.command.runId !== parsed.targetRunId) {
        throw providerError("PROVIDER_APPROVAL_STALE", "审批请求已处理、过期或绑定不匹配");
      }
      if (session.controlOperation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity control command 正在处理");
      session.controlOperation = command.commandId;
      pending.reserved = true;
    });
    try {
      yield this.event(command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {});
      const reply = agyPermissionReply(pending.rpcId, parsed.response === "allow", pending.options);
      if (!this.writeJson(session, reply)) throw providerError("PROVIDER_UNAVAILABLE", "Antigravity approval 写入失败");
      await session.mutex.run(() => session.pending.delete(requestId));
      yield this.event(command, "completed");
    } catch (error) {
      await session.mutex.run(() => { pending.reserved = false; });
      throw error;
    } finally {
      await session.mutex.run(() => { if (session.controlOperation === command.commandId) session.controlOperation = undefined; });
    }
  }

  private async *addDir(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const dir = parseAgyAddDir(input);
    if (!this.sessions.has(command.sessionId)) { yield this.event(command, "started"); yield this.event(command, "completed"); return; }
    yield* this.reconfigure(command, "add-dir", async (session) => {
      session.options = { ...session.options, extraDirs: [...new Set([...session.options.extraDirs, dir])] };
    });
  }

  private async *setAccess(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const access = parseAgyAccess(input), session = this.sessions.get(command.sessionId);
    if (!session) { yield this.event(command, "started"); yield this.event(command, "completed"); return; }
    await this.awaitTerminalCleanup(session);
    let live = false;
    await session.mutex.run(() => {
      live = !!session.turn && !session.turn.terminal;
      if (live) return;
      if (session.turn || session.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在执行或变更配置");
      session.operation = "set-access";
    });
    if (live) {
      yield this.event(command, "started");
      await session.mutex.run(() => { session.options = withAgyOptions(session.options, {}); session.options = { ...session.options, access }; session.needsRespawn = true; });
      yield this.event(command, "completed");
      return;
    }
    try {
      yield this.event(command, "started");
      await this.stopProcess(session, false);
      session.options = { ...session.options, access };
      yield this.event(command, "completed");
    } finally {
      await session.mutex.run(() => { if (session.operation === "set-access") session.operation = undefined; });
    }
  }

  private async *setOptions(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    const patch = parseAgySetOptions(input), session = this.sessions.get(command.sessionId);
    if (!session) { withAgyOptions({ access: "standard", extraDirs: [] }, patch); yield this.event(command, "started"); yield this.event(command, "completed"); return; }
    const next = withAgyOptions(session.options, patch);
    yield* this.reconfigure(command, "set-options", async (target) => {
      target.options = next;
      if (next.effort === undefined) target.appliedEffort = undefined;
    }, false);
  }

  private async *newSession(command: RunnerCommandRecord, input: string): AsyncIterable<EventInput> {
    parseAgyNewSession(input);
    if (!this.sessions.get(command.sessionId)) {
      yield this.event(command, "started");
      yield this.event(command, "session-updated", { payload: JSON.stringify({ nativeRef: null }) });
      yield this.event(command, "completed");
      return;
    }
    const session = this.requireSession(command);
    await this.reserveIdle(session, "new-session");
    try {
      yield this.event(command, "started");
      await this.stopProcess(session, false);
      session.nativeRef = undefined;
      session.acpLoadedRef = undefined;
      session.appliedModel = undefined;
      session.appliedEffort = undefined;
      session.seenToolIds.clear();
      session.pending.clear();
      yield this.event(command, "session-updated", { payload: JSON.stringify({ nativeRef: null }) });
      yield this.event(command, "completed");
    } finally {
      await session.mutex.run(() => { if (session.operation === "new-session") session.operation = undefined; });
    }
  }

  private async *reconfigure(command: RunnerCommandRecord, operation: string, mutate: (session: AgySession) => Promise<void>, stopProc = true): AsyncIterable<EventInput> {
    const session = this.requireSession(command);
    await this.reserveIdle(session, operation);
    try {
      yield this.event(command, "started");
      if (stopProc) await this.stopProcess(session, false);
      await mutate(session);
      yield this.event(command, "completed");
    } finally {
      await session.mutex.run(() => {
        if (session.operation === operation) session.operation = undefined;
        if (session.proc && !session.turn && !session.operation && this.sessions.get(session.sessionId) === session) this.armIdleTimer(session);
      });
    }
  }

  private async reserveIdle(session: AgySession, operation: string): Promise<void> {
    await this.awaitTerminalCleanup(session);
    await session.mutex.run(() => {
      if (session.turn || session.operation) throw providerError("PROVIDER_SESSION_BUSY", "Antigravity session 正在执行或变更配置");
      session.operation = operation;
    });
  }

  private async spawn(session: AgySession): Promise<void> {
    const generation = ++session.generation;
    const cleanEnv: Record<string, string | undefined> = { ...this.env };
    // 剥掉父 Antigravity 会话注入的环境变量，防止子 agy 串进父会话的 LS / Conversation ID
    for (const key of Object.keys(cleanEnv)) {
      if (key.startsWith("ANTIGRAVITY_") || key.startsWith("CLAUDE_CODE_") || key.startsWith("CODEBUDDY_")) delete cleanEnv[key];
    }
    const agentTools = readAgyAgentTools(this.options.dataRoot, session.sessionId, session.workflowAttemptId);
    if (agentTools) Object.assign(cleanEnv, agentTools.env);
    session.initialized = false;
    session.acpLoadedRef = undefined;
    session.appliedModel = undefined;
    session.appliedEffort = undefined;
    session.stderrTail = "";
    session.noShell = agentTools?.noShell === true;
    let proc: Bun.Subprocess;
    let cliDir: string | undefined;
    try {
      const args = buildAgyAcpArgs(this.agyCommand, session.noShell ? { access: "standard", extraDirs: [] } : session.options);
      if (session.noShell) {
        const cliRoot = join(cleanEnv.HOME || homedir(), ".gemini", "antigravity-cli");
        cliDir = noShellCliSettings(this.options.dataRoot!, cliRoot, !!session.workflowAttemptId);
        args.push("--cli_dir_name", relative(cliRoot, cliDir));
      }
      proc = Bun.spawn(resolveSpawnCommand(args, { env: cleanEnv }), {
        cwd: session.cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: cleanEnv,
      });
    } catch {
      if (cliDir) rmSync(cliDir, { recursive: true, force: true });
      throw providerError("PROVIDER_UNAVAILABLE", "无法启动 Antigravity CLI");
    }
    if (cliDir) void proc.exited.then(() => rmSync(cliDir, { recursive: true, force: true })).catch(() => {});
    session.proc = proc;
    void this.readStdout(session, proc, generation);
    void this.readStderr(session, proc, generation);
    void proc.exited.then((code) => this.onExit(session, proc, generation, code));
  }

  private rpc(session: AgySession, method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    const id = session.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && timeoutMs > 0 ? setTimeout(() => {
        session.rpcWaiters.delete(id);
        this.metrics.rpcTimeouts++;
        reject(providerError("PROVIDER_NO_ACK", `Antigravity ACP ${method} 超时`));
      }, timeoutMs) : undefined;
      session.rpcWaiters.set(id, { method, resolve, reject, ...(timer ? { timer } : {}) });
      if (!this.writeJson(session, { jsonrpc: "2.0", id, method, params })) {
        if (timer) clearTimeout(timer);
        session.rpcWaiters.delete(id);
        reject(providerError("PROVIDER_UNAVAILABLE", `Antigravity ACP ${method} 写入失败`));
      }
    });
  }

  private rejectAllRpcs(session: AgySession, error: Error): void {
    for (const [id, waiter] of session.rpcWaiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      session.rpcWaiters.delete(id);
      waiter.reject(error);
    }
  }

  private async readStdout(session: AgySession, proc: Bun.Subprocess, generation: number): Promise<void> {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (Buffer.byteLength(buffer) > this.options.maxStdoutBufferBytes) throw providerError("PROVIDER_PROTOCOL_ERROR", "Antigravity stdout 半行超过上限");
        let newline;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim() && session.proc === proc && session.generation === generation) this.parseLine(session, line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim() && session.proc === proc && session.generation === generation) this.parseLine(session, buffer);
    } catch (error) {
      const err = error instanceof ProviderError ? error : providerError("PROVIDER_PROTOCOL_ERROR", error instanceof Error ? error.message : "Antigravity stream parse error");
      this.rejectAllRpcs(session, err);
      try { proc.kill("SIGKILL"); } catch {}
    }
  }

  private async readStderr(session: AgySession, proc: Bun.Subprocess, generation: number): Promise<void> {
    try {
      const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (session.proc !== proc || session.generation !== generation) return;
        session.stderrTail = (session.stderrTail + decoder.decode(value, { stream: true })).slice(-this.options.stderrRingBytes);
      }
    } catch { /* stderr 仅作有界诊断 */ }
  }

  private parseLine(session: AgySession, line: string): void {
    let raw: unknown;
    try { raw = JSON.parse(line); }
    catch {
      session.invalidLines++;
      session.consecutiveInvalidLines++;
      this.metrics.invalidLines++;
      emitCoreLog({ event: "agy-invalid-json-line", moduleType: "provider", moduleId: this.id, operation: "decode-frame", runId: session.turn?.command.runId, sessionId: session.sessionId, eventId: session.turn?.command.commandId, errorClass: "PROVIDER_FRAME_INVALID", msg: `consecutive=${session.consecutiveInvalidLines} bytes=${Buffer.byteLength(line)}` });
      if (session.consecutiveInvalidLines >= this.options.maxInvalidLines) {
        this.rejectAllRpcs(session, providerError("PROVIDER_PROTOCOL_ERROR", "Antigravity 连续输出非法 JSON"));
        try { session.proc?.kill("SIGKILL"); } catch {}
      }
      return;
    }
    session.consecutiveInvalidLines = 0;
    this.handleFrame(session, raw);
  }

  private handleFrame(session: AgySession, raw: unknown): void {
    if (!plain(raw)) { session.droppedFrames++; this.metrics.droppedFrames++; return; }

    // 1. JSON-RPC Response（我们发出的请求回包）
    if (raw.id !== undefined && raw.method === undefined) {
      const numId = typeof raw.id === "number" ? raw.id : Number(raw.id);
      const waiter = session.rpcWaiters.get(numId);
      if (!waiter) { session.droppedFrames++; this.metrics.droppedFrames++; return; }
      if (waiter.timer) clearTimeout(waiter.timer);
      session.rpcWaiters.delete(numId);
      if (raw.error !== undefined) waiter.reject(new Error(JSON.stringify(raw.error)));
      else waiter.resolve(raw.result);
      return;
    }

    // 2. Server -> Client Request（例如 session/request_permission，注意 raw.id 实测为 string "1"）
    if (raw.id !== undefined && typeof raw.method === "string") {
      if (raw.method === "session/request_permission") {
        this.handlePermissionRequest(session, raw.id as string | number, plain(raw.params) ? raw.params : {});
        return;
      }
      this.writeJson(session, { jsonrpc: "2.0", id: raw.id, error: { code: -32601, message: `Unsupported method: ${raw.method}` } });
      return;
    }

    // 3. Notification（session/update）
    if (raw.method === "session/update" && plain(raw.params) && plain(raw.params.update)) {
      this.handleSessionUpdate(session, raw.params.update);
      return;
    }

    session.droppedFrames++;
    this.metrics.droppedFrames++;
  }

  private handlePermissionRequest(session: AgySession, rpcId: string | number, params: Record<string, unknown>): void {
    const turn = session.turn;
    if (!turn || turn.terminal) {
      const deny = agyPermissionReply(rpcId, false, params.options);
      this.writeJson(session, deny);
      return;
    }
    const requestId = agyApprovalRequestId(turn.command.runId, rpcId);
    const tc = plain(params.toolCall) ? params.toolCall : {};
    const tcId = typeof tc.toolCallId === "string" ? tc.toolCallId : "";
    const tcName = (typeof tc.name === "string" && tc.name.trim()) ? tc.name : (tcId ? turn.toolNames.get(tcId) : undefined);
    const normalized = normalizeAgyToolCall(tcName, tc.args ?? tc.rawInput, tc.kind);
    // 受限主会话只把读工具、用户提问和 Ownward MCP 交给正常审批。未知原生工具与外部 MCP 不能成为旁路。
    if (session.workflowAttemptId ? normalized.toolName !== "mcp__ownward__workflow_files"
      : session.noShell && !normalized.toolName.startsWith("mcp__ownward__") &&
        !["Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "AskUserQuestion"].includes(normalized.toolName)) {
      turn.noShellDeniedTools.push(normalized.toolName);
      turn.recoveredAfterNoShellDeny = false;
      const deny = Array.isArray(params.options) && params.options.some((o) => o?.kind === "reject_once")
        ? agyPermissionReply(rpcId, false, params.options)
        : { jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "cancelled" } } };
      this.writeJson(session, deny);
      return;
    }
    const options = Array.isArray(params.options) ? params.options : [];
    session.pending.set(requestId, { requestId, rpcId, runId: turn.command.runId, options, reserved: false });
    turn.queue.push(this.event(turn.command, "approval-requested", {
      approvalRequestId: requestId,
      payload: JSON.stringify(normalized.approvalPayload),
    }));
  }

  private handleSessionUpdate(session: AgySession, update: Record<string, unknown>): void {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      session.configOptions = update.configOptions;
      const modelOpt = update.configOptions.find((c: any) => c?.id === "model" || c?.category === "model");
      if (typeof modelOpt?.currentValue === "string" && modelOpt.currentValue) session.activeModel = modelOpt.currentValue;
      return;
    }
    if (kind === "available_commands_update" && Array.isArray(update.availableCommands)) {
      session.commands = update.availableCommands
        .map((c: any) => (plain(c) && typeof c.name === "string" ? c.name.trim() : ""))
        .filter(Boolean)
        .slice(0, 300);
      if (session.turn && !session.turn.terminal && session.nativeRef) {
        session.turn.sessionUpdateEmitted = false;
        this.emitSessionUpdate(session, session.turn);
      }
      return;
    }

    const turn = session.turn;
    if (!turn || turn.terminal) return;

    if (kind === "usage_update") {
      const used = safeToken(update.used), size = safeToken(update.size);
      if (size > 0) session.ctxWindow = size;
      if (used > 0 && !turn.compact) {
        turn.queue.push(this.event(turn.command, "usage", {
          payload: JSON.stringify({
            scope: "request",
            inputTokens: used,
            outputTokens: 0,
            contextTokens: used,
            ...(session.activeModel ? { model: session.activeModel } : {}),
          }),
        }, "best-effort"));
      }
      return;
    }

    if (kind === "agent_thought_chunk" && plain(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
      turn.thinkingBuf += update.content.text;
      return;
    }

    if (kind === "agent_message_chunk" && plain(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
      const chunk = update.content.text;
      if (!chunk) return;
      if (chunk.trim()) turn.recoveredAfterNoShellDeny = true;
      turn.textBuf += chunk;
      this.appendDelta(turn, chunk);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!toolCallId) return;
      const normalized = normalizeAgyToolCall(update.name, update.args ?? update.rawInput, update.kind);
      if (!turn.seenTools.has(toolCallId)) {
        turn.seenTools.add(toolCallId);
        turn.toolNames.set(toolCallId, normalized.toolName);
        turn.toolInputs.set(toolCallId, normalized.input);
        const seenInPriorTurn = session.seenToolIds.has(toolCallId);
        if (!seenInPriorTurn) {
          if (session.seenToolIds.size >= 2000) session.seenToolIds.clear();
          session.seenToolIds.add(toolCallId);
          if (normalized.verifyCommand && classifyVerifyCommand(normalized.verifyCommand)) {
            turn.verifyCmds.set(toolCallId, normalized.verifyCommand);
          }
          this.flushAssistantSegment(session, turn, [{ id: toolCallId, name: normalized.toolName, input: normalized.input }]);
          // update_steps 同步投影到会话计划条
          if (update.name === "update_steps" && plain(update.args) && Array.isArray(update.args.steps)) {
            const plan = update.args.steps.filter(plain).map((s) => ({
              text: String(s.title ?? "").slice(0, 200),
              status: s.status === "done" ? "completed" : s.status === "in_progress" ? "in_progress" : "pending",
            }));
            turn.queue.push(this.event(turn.command, "message-completed", { payload: JSON.stringify({ role: "plan", type: "plan_update", item: { plan } }) }));
          }
        }
      }

      const status = typeof update.status === "string" ? update.status : "";
      if ((status === "completed" || status === "failed") && !turn.completedTools.has(toolCallId)) {
        turn.completedTools.add(toolCallId);
        const resolvedToolName = turn.toolNames.get(toolCallId) ?? normalized.toolName;
        const savedInput = turn.toolInputs.get(toolCallId) ?? normalized.input;
        turn.toolInputs.delete(toolCallId);
        const outText = extractToolOutputText(update).trim();
        const rawOut = plain(update.rawOutput) ? update.rawOutput : {};
        const exitCode = typeof rawOut.exit_code === "number" && Number.isInteger(rawOut.exit_code) ? rawOut.exit_code : undefined;
        const isError = status === "failed" || Boolean(rawOut.error) || (exitCode !== undefined && exitCode !== 0 && resolvedToolName === "Bash");
        const editedPaths = extractAgyEditedPaths(resolvedToolName, savedInput, outText, isError);

        if (isError) {
          const outcome = /Partial edit applied/i.test(outText)
            ? "partial"
            : /permission check failed|rejected|denied|用户拒绝|Blocked by approval policy/i.test(outText)
              ? "denied"
              : "error";
          turn.queue.push(this.event(turn.command, "message-completed", {
            payload: JSON.stringify({
              role: "tool",
              error: true,
              callId: toolCallId,
              toolName: resolvedToolName,
              outcome,
              ...(exitCode !== undefined ? { exitCode } : {}),
              ...(editedPaths.length ? { editedPaths } : {}),
              content: [outText || (exitCode !== undefined ? `exit ${exitCode}` : "工具失败，未返回详情")],
            }),
          }));
        } else {
          if (resolvedToolName.startsWith("mcp__ownward__")) turn.recoveredAfterNoShellDeny = true;
          if (outText || editedPaths.length) {
            turn.queue.push(this.event(turn.command, "message-completed", {
              payload: JSON.stringify({
                role: "tool-result",
                results: [{
                  callId: toolCallId,
                  name: resolvedToolName,
                  outcome: "ok",
                  ...(exitCode !== undefined ? { exitCode } : {}),
                  ...(editedPaths.length ? { editedPaths } : {}),
                  content: outText ? outText.slice(0, 2000) : editedPaths.join("\n").slice(0, 2000),
                }],
              }),
            }));
          }
        }

        const verifyCmd = turn.verifyCmds.get(toolCallId);
        if (verifyCmd) {
          turn.verifyCmds.delete(toolCallId);
          const v = classifyVerifyCommand(verifyCmd);
          if (v && exitCode !== undefined) {
            turn.queue.push(this.event(turn.command, "message-completed", {
              payload: JSON.stringify({
                role: "verification",
                results: [{ callId: toolCallId, label: v.label, scope: v.scope, command: verifyCmd.replace(/\s+/g, " ").slice(0, 200), trust: v.trust, ok: verifyOutcome(v.trust, exitCode === 0) }],
              }),
            }));
          }
        }
      }
      return;
    }
  }

  private clearDeltaTimer(turn: Turn): void {
    if (turn.deltaTimer) { clearTimeout(turn.deltaTimer); turn.deltaTimer = undefined; }
  }

  /** 正文分片聚合（与 textBuf 解耦）：既保留实时流式手感，又大幅压低每块 100B 触发一次 Runner durableBlob + fsync 的写放大 */
  private appendDelta(turn: Turn, chunk: string): void {
    if (!chunk || turn.terminal) return;
    turn.deltaBuf += chunk;
    turn.deltaBytes += Buffer.byteLength(chunk);
    if (turn.deltaBytes >= this.options.deltaMaxBytes) { this.flushDelta(turn); return; }
    if (!turn.deltaTimer && this.options.deltaFlushMs > 0) {
      turn.deltaTimer = setTimeout(() => { turn.deltaTimer = undefined; if (!turn.terminal) this.flushDelta(turn); }, this.options.deltaFlushMs);
      turn.deltaTimer.unref?.();
    }
  }

  private flushDelta(turn: Turn): void {
    this.clearDeltaTimer(turn);
    turn.deltaBytes = 0;
    if (!turn.deltaBuf || turn.terminal) { turn.deltaBuf = ""; return; }
    const text = turn.deltaBuf;
    turn.deltaBuf = "";
    this.metrics.aggregatedDeltas++;
    turn.queue.push(this.event(turn.command, "delta", { payload: JSON.stringify({ role: "assistant", text }) }, "best-effort"));
  }

  private flushAssistantSegment(session: AgySession, turn: Turn, tools: Array<{ id: string; name: string; input: Record<string, unknown> }>): void {
    this.flushDelta(turn);
    const text = turn.textBuf;
    const thinking = turn.thinkingBuf.trim() ? [turn.thinkingBuf.trim()] : [];
    turn.textBuf = "";
    turn.thinkingBuf = "";
    if (!text.trim() && !thinking.length && !tools.length) return;
    turn.queue.push(this.event(turn.command, "message-completed", {
      payload: JSON.stringify({
        role: "assistant",
        text,
        thinking,
        tools,
        ...(session.activeModel ? { model: session.activeModel } : {}),
      }),
    }));
  }

  private emitSessionUpdate(session: AgySession, turn: Turn): void {
    if (!turn.started || turn.sessionUpdateEmitted || !session.nativeRef) return;
    turn.sessionUpdateEmitted = true;
    turn.queue.push(this.event(turn.command, "session-updated", {
      nativeRef: session.nativeRef,
      payload: JSON.stringify({
        nativeRef: session.nativeRef,
        ...(session.activeModel ? { model: session.activeModel } : {}),
        commands: session.commands,
      }),
    }));
  }

  private notice(turn: Turn, category: "rate_limited" | "auth_expired" | "api_error" | "resume_not_found" | "pending_question_text_only" | "stderr" | "compact_ok", detail: Record<string, unknown>): void {
    this.metrics.notices++;
    turn.queue.push(this.event(turn.command, "provider-notice", { payload: JSON.stringify({ category, ...detail }) }, "best-effort"));
  }

  private onExit(session: AgySession, proc: Bun.Subprocess, generation: number, code: number): void {
    if (session.proc !== proc || session.generation !== generation) return;
    this.clearIdleTimer(session);
    session.proc = undefined;
    session.initialized = false;
    session.acpLoadedRef = undefined;
    this.rejectAllRpcs(session, providerError("PROVIDER_EXIT", `Antigravity ACP exited (${code})${session.stderrTail ? `: ${session.stderrTail}` : ""}`));
    const turn = session.turn;
    if (!turn || turn.terminal) return;
    this.flushDelta(turn);
    if (session.stderrTail) this.notice(turn, "stderr", { tail: session.stderrTail });
    if (!turn.started) {
      turn.started = true;
      turn.queue.push(this.event(turn.command, "started", session.nativeRef ? { nativeRef: session.nativeRef } : {}));
    }
    turn.terminal = true;
    turn.queue.push(this.event(turn.command, turn.interruptRequested ? "interrupted" : "failed", turn.interruptRequested ? { reason: "user_interrupt", exitCode: code } : { reason: "provider_exit", exitCode: code }));
    turn.queue.end();
  }

  private writeJson(session: AgySession, value: Record<string, unknown>): boolean {
    try {
      const stdin = session.proc?.stdin as any;
      if (!stdin) return false;
      const result = stdin.write(JSON.stringify(value) + "\n");
      stdin.flush?.();
      return result !== false && result !== 0;
    } catch {
      return false;
    }
  }

  private clearIdleTimer(session: AgySession): void {
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
  }

  /** 空闲常驻进程 TTL：避免 agy acp + 子 MCP 进程在无任务活动后常驻数小时泄漏；回收时保留 nativeRef，下一轮无感走 session/resume */
  private armIdleTimer(session: AgySession): void {
    this.clearIdleTimer(session);
    if (this.closing || this.options.idleTtlMs <= 0 || !session.proc || session.turn || session.operation) return;
    const expectedGen = session.generation;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined;
      void this.reapIdleSession(session, expectedGen);
    }, this.options.idleTtlMs);
    session.idleTimer.unref?.();
  }

  private async reapIdleSession(session: AgySession, expectedGen: number): Promise<void> {
    if (this.closing || this.sessions.get(session.sessionId) !== session) return;
    await session.mutex.run(async () => {
      if (this.closing || this.sessions.get(session.sessionId) !== session) return;
      if (session.turn || session.operation || session.pending.size || session.releaseAfterTurn) return;
      if (session.generation !== expectedGen || !session.proc) return;
      await this.stopProcess(session, false);
      this.metrics.idleReaped++;
    });
  }

  private async stopProcess(session: AgySession, settleActive: boolean): Promise<void> {
    if (session.turn && !settleActive) throw providerError("PROVIDER_SESSION_BUSY", "不能停止 active Antigravity turn");
    this.clearIdleTimer(session);
    const proc = session.proc;
    if (!proc) return;
    session.proc = undefined;
    session.initialized = false;
    session.acpLoadedRef = undefined;
    session.generation++;
    this.rejectAllRpcs(session, providerError("PROVIDER_EXIT", "Antigravity 进程已停止"));
    await killTree(proc);
  }
}

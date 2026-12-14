import { readFileSync, realpathSync, statSync } from "fs";
import { agentToolsFile } from "../../agent-tools.ts";
import { emitCoreLog } from "../../kernel/observability/contracts.ts";
import type { RunnerCommandRecord, RunnerReasonCode } from "../../runner/journals.ts";
import type { ProviderEventInput, RunnerHistoryMessage, RunnerProvider } from "../../runner/server.ts";
import { readPiTranscriptAsync } from "../transcript-history-async.ts";
import { signalProcessTree } from "../../process-tree.ts";
import { resolveSpawnCommand } from "../../spawn-command.ts";
import {
  buildPiArgs, parsePiNewSession, parsePiSendInput, parsePiSetOptions, parsePiStartInput, PI_PROVIDER_CAPABILITIES, PI_PROVIDER_ID, piNativeRef, withPiOptions,
  type PiOptions,
} from "./protocol.ts";

type Event = ProviderEventInput;
type UsageTotals = { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; costUsd: number; contextTokens: number; turns: number };

type Turn = {
  command: RunnerCommandRecord; proc?: Bun.Subprocess; queue: Queue; terminal: boolean; completion: Promise<void>; complete: () => void;
  interrupted: boolean; interrupting: boolean; timedOut: boolean; failure?: { reason: RunnerReasonCode; message: string };
  turnError?: string; lastModel?: string;
  started: boolean; sawTurnEnd: boolean; plannedSessionId: string; resumeRef?: string; finalText?: string;
  outputDone?: Promise<void>; stderrDone?: Promise<void>; stderrTail: string; stderrEmitted: boolean; lastActivityAt: number;
  watchdog?: ReturnType<typeof setInterval>;
  pendingDeltaKey?: string; pendingDelta: string; pendingDeltaBytes: number; deltaTimer?: ReturnType<typeof setTimeout>;
  usage: UsageTotals;
};
type Session = { id: string; cwd: string; options: PiOptions; nativeRef?: string; turn?: Turn; operation?: string };

class ProviderError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const fail = (code: string, message: string) => new ProviderError(code, message);

class Queue { values: Event[] = []; waiters: Array<(v: IteratorResult<Event>) => void> = []; ended = false; push(v: Event) { if (this.ended) return; const w = this.waiters.shift(); w ? w({ value: v, done: false }) : this.values.push(v); } end() { if (this.ended) return; this.ended = true; for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true }); } async *iterate() { while (true) { if (this.values.length) { yield this.values.shift()!; continue; } if (this.ended) return; const n = await new Promise<IteratorResult<Event>>((r) => this.waiters.push(r)); if (n.done) return; yield n.value; } } }

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const token = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : 0;
const money = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const now = () => new Date().toISOString();

/** 第一次使用某 --session-id 时 pi 在 stderr 印出的无害提示，避免覆盖真正错误原因 */
const BENIGN_STDERR = /^Warning: No project session found with id '[^'\n]*'; creating a new session with that id\.[ \t]*\r?(?:\n|$)/gm;
/** 单行上限：pi 的 system 帧实测 84KB，8MiB 足够容纳任何合法 JSONL 行 */
const PI_MAX_LINE_BYTES = 8 * 1024 * 1024;
/** 工具结果进 journal 的界：每条 2000、单帧合计 8000（同 claude adapter 口径） */
const TOOL_TEXT_MAX = 2_000, TOOL_TEXT_TOTAL = 8_000;

export type PiProviderOptions = { dataRoot?: string; maxInvalidLines?: number; maxStdoutBufferBytes?: number; stderrRingBytes?: number; processExitGraceMs?: number; idleTimeoutMs?: number; interruptGraceMs?: number; deltaFlushMs?: number; deltaMaxBytes?: number };

export class PiRunnerProvider implements RunnerProvider {
  readonly id = PI_PROVIDER_ID; readonly version = "1.0.0"; readonly capabilities = PI_PROVIDER_CAPABILITIES;
  readonly metrics = { invalidLines: 0, droppedFrames: 0, notices: 0, aggregatedDeltas: 0, systemFramesSkipped: 0, agentEndFramesDropped: 0 };
  private sessions = new Map<string, Session>(); private sequences = new Map<string, number>(); private closing = false;
  private options: Required<Omit<PiProviderOptions, "dataRoot">> & { dataRoot?: string };
  constructor(private command: readonly string[] = ["pi"], private env: Record<string, string | undefined> = process.env, options: PiProviderOptions = {}) {
    if (!command.length || command.some((x) => !x)) throw new Error("pi command 非法");
    this.options = {
      maxInvalidLines: options.maxInvalidLines ?? 3, maxStdoutBufferBytes: options.maxStdoutBufferBytes ?? PI_MAX_LINE_BYTES,
      stderrRingBytes: options.stderrRingBytes ?? 16 * 1024, processExitGraceMs: options.processExitGraceMs ?? 5_000,
      idleTimeoutMs: options.idleTimeoutMs ?? 15 * 60_000, interruptGraceMs: options.interruptGraceMs ?? 5_000,
      deltaFlushMs: options.deltaFlushMs ?? 250, deltaMaxBytes: options.deltaMaxBytes ?? 512, dataRoot: options.dataRoot,
    };
  }
  /** 历史读取走独立 Worker 线程，不信任调用方传入的任意 providerHome，仅使用受控环境变量 */
  readHistory(input: { nativeRef: string }): Promise<RunnerHistoryMessage[]> {
    return readPiTranscriptAsync(piNativeRef(input.nativeRef), this.env.PI_CODING_AGENT_DIR, this.env.HOME);
  }
  async close() { await this.shutdown(); }
  getMetrics() { return { ...this.metrics, activeSessions: [...this.sessions.values()].filter((s) => !!s.turn).length }; }
  async shutdown() { this.closing = true; const turns = [...this.sessions.values()].map((s) => s.turn).filter(Boolean) as Turn[]; for (const t of turns) { t.terminal = true; t.queue.end(); this.signal(t, "SIGKILL"); } await Promise.allSettled(turns.map((t) => t.proc?.exited)); this.sessions.clear(); }
  async abort(command: RunnerCommandRecord) { const t = this.sessions.get(command.sessionId)?.turn; if (!t || t.command.commandId !== command.commandId) return; t.terminal = true; t.queue.end(); this.signal(t, "SIGKILL"); await t.proc?.exited.catch(() => -1); }

  async *execute(command: RunnerCommandRecord, input: string): AsyncIterable<Event> {
    try {
      if (this.closing) throw fail("PROVIDER_UNAVAILABLE", "pi Provider 正在关闭");
      switch (command.kind) {
        case "start-run": yield* this.start(command, input); return;
        case "resume-run": yield* this.resume(command, input); return;
        case "send-input": yield* this.send(command, input); return;
        case "interrupt": yield* this.interrupt(command); return;
        case "new-session": parsePiNewSession(input);
          if (!this.sessions.get(command.sessionId)) { yield this.event(command, "started", {}); yield this.event(command, "session-updated", { payload: JSON.stringify({ nativeRef: null }) }); yield this.event(command, "completed", {}); return; }
          yield* this.configure(command, "new-session", (s) => { s.nativeRef = undefined; }); return;
        case "set-options": {
          const patch = parsePiSetOptions(input), existing = this.sessions.get(command.sessionId);
          if (!existing) { yield this.event(command, "started"); yield this.event(command, "completed"); return; }
          const next = withPiOptions(existing.options, patch);
          yield* this.configure(command, "set-options", (s) => { s.options = next; }); return;
        }
        case "add-dir": throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi 没有额外目录协议（--add-dir 不存在）");
        case "set-access": throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi 没有沙箱协议，无法按会话改访问级别");
        case "approval-response": throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi 不提供可验证的审批响应协议");
        default: throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", `pi Provider 不支持 ${(command as any).kind}`);
      }
    } catch (e) { if (e instanceof ProviderError || typeof (e as any)?.code === "string") throw e; throw fail("PROVIDER_INPUT_INVALID", e instanceof Error ? e.message : "pi input 非法"); }
    finally { this.sequences.delete(command.commandId); }
  }

  private event(c: RunnerCommandRecord, type: Event["type"], extra: Partial<Event> = {}, durability?: Event["durability"]): Event { const sequence = (this.sequences.get(c.commandId) ?? 0) + 1; this.sequences.set(c.commandId, sequence); const h = new Bun.CryptoHasher("sha256").update(c.commandId).digest("hex").slice(0, 24); return { eventId: `pi:${h}:${sequence}`, type, at: now(), commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: c.providerId, ...extra, ...(durability ? { durability } : {}) } as Event; }
  private cwd(value: string) { try { const v = realpathSync(value); if (!statSync(v).isDirectory()) throw 0; return v; } catch { throw fail("PROVIDER_CWD_INVALID", "pi cwd 不存在或不是目录"); } }

  private async *start(c: RunnerCommandRecord, input: string) {
    const p = parsePiStartInput(input);
    if (p.images.length) throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi Provider 不支持图片入参");
    await this.awaitTerminalCleanup(this.sessions.get(c.sessionId));
    const prior = this.sessions.get(c.sessionId);
    if (prior?.turn || prior?.operation) throw fail("PROVIDER_SESSION_BUSY", "pi session 正在执行");
    const s: Session = { id: c.sessionId, cwd: this.cwd(p.cwd), options: p.options };
    this.sessions.set(c.sessionId, s);
    yield* this.turn(s, c, p.text, p.forkFrom);
  }
  private async *resume(c: RunnerCommandRecord, input: string) {
    const p = parsePiSendInput(input);
    if (!p.cwd || !p.options || !p.nativeRef) throw fail("PROVIDER_INPUT_INVALID", "resume-run 必须显式携带 cwd/options/nativeRef");
    if (p.images.length) throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi Provider 不支持图片入参");
    await this.awaitTerminalCleanup(this.sessions.get(c.sessionId));
    const cwd = this.cwd(p.cwd), prior = this.sessions.get(c.sessionId);
    if (prior?.turn || prior?.operation) throw fail("PROVIDER_SESSION_BUSY", "pi session 正在执行");
    if (prior && (prior.nativeRef !== p.nativeRef || prior.cwd !== cwd || !this.sameOptions(prior.options, p.options))) throw fail("PROVIDER_INPUT_INVALID", "resume-run 与已有 Session 身份冲突");
    const s: Session = prior ?? { id: c.sessionId, cwd, options: p.options, nativeRef: p.nativeRef };
    this.sessions.set(c.sessionId, s);
    yield* this.turn(s, c, p.text);
  }
  private async *send(c: RunnerCommandRecord, input: string) {
    const p = parsePiSendInput(input);
    if (p.images.length) throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "pi Provider 不支持图片入参");
    let s = this.sessions.get(c.sessionId);
    if (!s && p.cwd && p.options && p.nativeRef) { s = { id: c.sessionId, cwd: this.cwd(p.cwd), options: p.options, nativeRef: p.nativeRef }; this.sessions.set(c.sessionId, s); }
    if (!s) throw fail("PROVIDER_SESSION_NOT_FOUND", "pi session 不存在");
    await this.awaitTerminalCleanup(s);
    if (p.nativeRef) { const cwd = this.cwd(p.cwd!); if (p.nativeRef !== s.nativeRef || cwd !== s.cwd || !this.sameOptions(p.options!, s.options)) throw fail("PROVIDER_INPUT_INVALID", "恢复字段与 Session 冲突"); }
    yield* this.turn(s, c, p.text);
  }
  private async *configure(c: RunnerCommandRecord, op: string, mutate: (s: Session) => void): AsyncIterable<Event> {
    const s = this.sessions.get(c.sessionId);
    await this.awaitTerminalCleanup(s);
    if (!s) throw fail("PROVIDER_SESSION_NOT_FOUND", "pi session 不存在");
    if (s.turn || s.operation) throw fail("PROVIDER_SESSION_BUSY", "pi session 正在执行");
    s.operation = op;
    try { yield this.event(c, "started", s.nativeRef ? { nativeRef: s.nativeRef } : {}); mutate(s); if (op === "new-session") yield this.event(c, "session-updated", { payload: JSON.stringify({ nativeRef: null }) }); yield this.event(c, "completed"); }
    finally { s.operation = undefined; }
  }
  private async *interrupt(c: RunnerCommandRecord): AsyncIterable<Event> {
    const s = this.sessions.get(c.sessionId), t = s?.turn;
    if (!t || t.command.runId !== c.runId || t.terminal) throw fail("PROVIDER_RUN_NOT_ACTIVE", "目标 run 不在执行");
    if (t.interrupting) throw fail("PROVIDER_SESSION_BUSY", "pi interrupt 已在处理");
    t.interrupting = true;
    yield this.event(c, "started", s!.nativeRef ? { nativeRef: s!.nativeRef } : {});
    t.interrupted = true;
    if (!this.signal(t, "SIGINT")) { t.interrupted = false; t.interrupting = false; throw fail("PROVIDER_UNAVAILABLE", "pi interrupt 失败"); }
    const exited = await Promise.race([t.proc!.exited.then(() => true), Bun.sleep(this.options.interruptGraceMs).then(() => false)]);
    if (!exited) { this.signal(t, "SIGKILL"); await t.proc!.exited.catch(() => -1); }
    yield this.event(c, "completed");
  }

  private async *turn(s: Session, c: RunnerCommandRecord, prompt: string, forkFrom?: string): AsyncIterable<Event> {
    if (s.turn || s.operation) throw fail("PROVIDER_SESSION_BUSY", "pi session 正在执行");
    const q = new Queue(); let complete!: () => void; const completion = new Promise<void>((resolve) => { complete = resolve; });
    // 只把 plannedSessionId 传给 CLI；直到 pi 回显 `session` 帧才落到 s.nativeRef，
    // 避免 spawn 失败或首帧前中断把未确认的 UUID 永久污染进 Session 身份。
    const plannedSessionId = s.nativeRef ?? crypto.randomUUID();
    const t: Turn = {
      command: c, queue: q, terminal: false, completion, complete, interrupted: false, interrupting: false, timedOut: false,
      started: false, sawTurnEnd: false, plannedSessionId, resumeRef: s.nativeRef, stderrTail: "", stderrEmitted: false,
      lastActivityAt: Date.now(), pendingDelta: "", pendingDeltaBytes: 0,
      usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: 0, contextTokens: 0, turns: 0 },
    };
    s.turn = t;
    try {
      const noShell = readPiNoShell(this.options.dataRoot, s.id);
      const spawnEnv = { ...this.env };
      const args = resolveSpawnCommand(buildPiArgs(this.command, { sessionId: plannedSessionId, text: prompt, options: s.options, ...(forkFrom ? { forkFrom } : {}), noShell }), { env: spawnEnv });
      let proc: Bun.Subprocess;
      try { proc = Bun.spawn(args, { cwd: s.cwd, env: spawnEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" }); }
      catch { throw fail("PROVIDER_UNAVAILABLE", "无法启动 pi CLI"); }
      t.proc = proc;
      if (s.options.extraDirs.length) { this.metrics.notices++; q.push(this.event(c, "provider-notice", { payload: JSON.stringify({ category: "provider_warning", message: `pi 没有额外目录协议，以下目录未授权给 pi：${s.options.extraDirs.join("、")}` }) }, "best-effort")); }
      this.armWatchdog(t);
      t.outputDone = this.stdout(s, t);
      t.stderrDone = this.stderr(t);
      void proc.exited.then(async (code) => { await Promise.allSettled([t.outputDone, t.stderrDone]); this.exited(s, t, code); });
      yield* q.iterate();
    } finally {
      this.clearDeltaTimer(t); clearInterval(t.watchdog);
      if (t.proc) { const exited = await Promise.race([t.proc.exited.then(() => true), Bun.sleep(this.options.processExitGraceMs).then(() => false)]); if (!exited) { this.signal(t, "SIGKILL"); await t.proc.exited.catch(() => -1); } }
      if (s.turn === t) s.turn = undefined;
      t.complete();
    }
  }

  private async awaitTerminalCleanup(s: Session | undefined): Promise<void> {
    const finishing = s?.turn?.terminal ? s.turn.completion : undefined; if (!finishing) return;
    await Promise.race([finishing, Bun.sleep(this.options.processExitGraceMs + 1_000)]);
  }

  private async stdout(s: Session, t: Turn) {
    const reader = (t.proc!.stdout as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
    let buffer = "", bad = 0;
    try {
      while (true) {
        const n = await reader.read(); if (n.done) break;
        this.touch(t);
        buffer += decoder.decode(n.value, { stream: true });
        if (Buffer.byteLength(buffer) > this.options.maxStdoutBufferBytes) throw fail("PROVIDER_PROTOCOL_ERROR", "pi stdout 半行超过上限");
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          if (!line.trim()) continue;
          try { this.frame(s, t, JSON.parse(line)); bad = 0; }
          catch (e) { if (e instanceof SyntaxError) { this.metrics.invalidLines++; if (++bad >= this.options.maxInvalidLines) throw fail("PROVIDER_PROTOCOL_ERROR", "pi 连续输出非法 JSON"); } else throw e; }
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) { try { this.frame(s, t, JSON.parse(buffer)); } catch (e) { if (e instanceof SyntaxError) throw fail("PROVIDER_PROTOCOL_ERROR", "pi EOF 留下非法半行"); throw e; } }
    } catch (e) { t.failure = { reason: t.interrupted ? "user_interrupt" : "provider_protocol_error", message: e instanceof Error ? e.message : "stream parse error" }; this.signal(t, "SIGKILL"); }
  }
  private async stderr(t: Turn) { try { const reader = (t.proc!.stderr as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder(); while (true) { const n = await reader.read(); if (n.done) break; this.touch(t); t.stderrTail = (t.stderrTail + decoder.decode(n.value, { stream: true })).slice(-this.options.stderrRingBytes); } t.stderrTail = (t.stderrTail + decoder.decode()).slice(-this.options.stderrRingBytes); } catch { this.metrics.droppedFrames++; this.logDrop(t, "stderr-read-error"); } }

  private frame(s: Session, t: Turn, raw: unknown) {
    if (t.terminal || !plain(raw) || typeof raw.type !== "string") { this.metrics.droppedFrames++; this.logDrop(t, "invalid-frame"); return; }
    const c = t.command;
    if (!t.started) { t.started = true; t.queue.push(this.event(c, "started", t.resumeRef ? { nativeRef: t.resumeRef } : {})); }
    const type = raw.type;
    if (type === "session") {
      let id: string;
      try { id = piNativeRef(raw.id); } catch { t.failure = { reason: "provider_protocol_error", message: "pi session 帧缺合法 id" }; this.signal(t, "SIGKILL"); return; }
      if (id !== t.plannedSessionId) { t.failure = { reason: "provider_protocol_error", message: `pi nativeRef 漂移（期望 ${t.plannedSessionId}，实际 ${id}）` }; this.signal(t, "SIGKILL"); return; }
      s.nativeRef = id;
      t.queue.push(this.event(c, "session-updated", { nativeRef: id, payload: JSON.stringify({ nativeRef: id }) }));
      return;
    }
    if (type === "agent_start" || type === "turn_start" || type === "thinking_level_changed" || type === "queue_update" || type === "entry_appended" || type === "session_info_changed" || type === "compaction_start" || type === "compaction_end") return;
    if (type === "message_start" || type === "message_end") {
      const message = plain(raw.message) ? raw.message : undefined;
      if (message?.role !== "assistant") { this.metrics.systemFramesSkipped++; return; }
      const text = assistantText(message);
      if (text) t.finalText = text;
      return;
    }
    if (type === "agent_end") {
      this.metrics.agentEndFramesDropped++;
      const messages = Array.isArray(raw.messages) ? raw.messages : [];
      for (let i = messages.length - 1; i >= 0; i--) { const m = messages[i]; if (plain(m) && m.role === "assistant") { const text = assistantText(m); if (text) t.finalText = text; break; } }
      return;
    }
    if (type === "message_update") {
      const ev = plain(raw.assistantMessageEvent) ? raw.assistantMessageEvent : undefined;
      if (!ev || t.terminal) { this.metrics.droppedFrames++; this.logDrop(t, "message_update:no-event"); return; }
      if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) this.appendDelta(t, `text:${typeof ev.contentIndex === "number" ? ev.contentIndex : 0}`, ev.delta);
      return;
    }
    if (type === "tool_execution_update" || type === "tool_execution_start") return;
    if (type === "tool_execution_end") {
      const name = typeof raw.toolName === "string" ? raw.toolName.slice(0, 80) : "tool";
      const callId = typeof raw.toolCallId === "string" && raw.toolCallId.trim() ? raw.toolCallId.trim().slice(0, 128) : undefined;
      const text = toolResultText(raw);
      if (raw.isError === true) {
        t.queue.push(this.event(c, "message-completed", {
          payload: JSON.stringify({
            role: "tool",
            error: true,
            ...(callId ? { callId } : {}),
            toolName: name,
            outcome: "error",
            content: text || "工具失败，未返回详情",
          }),
        }));
        return;
      }
      if (!text) return;
      t.queue.push(this.event(c, "message-completed", {
        payload: JSON.stringify({ role: "tool-result", results: [{ ...(callId ? { callId } : {}), name, outcome: "ok", content: text }] }),
      }));
      return;
    }
    if (type === "turn_end") {
      this.flushDelta(t);
      const message = plain(raw.message) ? raw.message : undefined;
      if (!message) { this.metrics.droppedFrames++; this.logDrop(t, "turn_end:no-message"); return; }
      t.sawTurnEnd = true;
      const stop = typeof message.stopReason === "string" ? message.stopReason : "";
      if (stop === "error") {
        const errMsg = typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage.slice(0, 500) : "pi 模型返回 error";
        t.turnError = errMsg;
        this.notice(t, "api_error", errMsg);
      } else {
        t.turnError = undefined;
      }
      if (stop === "aborted") t.interrupted = true;
      const model = piModelId(message);
      if (model) t.lastModel = model;
      const frame = assistantFrame(message);
      if (frame.text || frame.thinking.length || frame.tools.length) t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "assistant", ...frame }) }));
      const usage = usageOf(message);
      this.addUsage(t, usage);
      if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite) {
        t.queue.push(this.event(c, "usage", { payload: JSON.stringify({ scope: "request", ...usagePayload(usage), ...(model ? { model } : {}) }) }, "best-effort"));
      }
      return;
    }
    if (type === "agent_settled") {
      this.flushDelta(t);
      if (t.finalText && !t.sawTurnEnd) { const text = t.finalText; t.sawTurnEnd = true; t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "assistant", thinking: [], text, tools: [] }) })); }
      if (raw.aborted === true || t.interrupted) return this.terminal(t, "interrupted", "user_interrupt");
      // 与 claude-code / codex 对齐：模型明确返回 stopReason=error 时收成 failed(provider_result_error)，绝不伪装成 completed
      if (t.turnError) return this.terminal(t, "failed", "provider_result_error");
      return this.terminal(t, "completed");
    }
    this.metrics.droppedFrames++; this.logDrop(t, `unknown-type:${type}`);
  }

  private clearDeltaTimer(t: Turn): void { if (t.deltaTimer) { clearTimeout(t.deltaTimer); t.deltaTimer = undefined; } }
  private appendDelta(t: Turn, key: string, suffix: string): void {
    if (!suffix || t.terminal) return;
    if (t.pendingDelta && t.pendingDeltaKey !== key) this.flushDelta(t);
    t.pendingDeltaKey = key;
    t.pendingDelta += suffix;
    t.pendingDeltaBytes += Buffer.byteLength(suffix);
    if (t.pendingDeltaBytes >= this.options.deltaMaxBytes) { this.flushDelta(t); return; }
    if (!t.deltaTimer && this.options.deltaFlushMs > 0) {
      t.deltaTimer = setTimeout(() => { t.deltaTimer = undefined; if (!t.terminal) this.flushDelta(t); }, this.options.deltaFlushMs);
      t.deltaTimer.unref?.();
    }
  }
  private flushDelta(t: Turn): void {
    this.clearDeltaTimer(t);
    t.pendingDeltaBytes = 0;
    if (!t.pendingDelta || t.terminal) { t.pendingDelta = ""; t.pendingDeltaKey = undefined; return; }
    const text = t.pendingDelta; t.pendingDelta = ""; t.pendingDeltaKey = undefined; this.metrics.aggregatedDeltas++;
    t.queue.push(this.event(t.command, "delta", { payload: JSON.stringify({ role: "assistant", text }) }, "best-effort"));
  }
  private addUsage(t: Turn, u: ReturnType<typeof usageOf>): void {
    t.usage.input += u.input; t.usage.cacheRead += u.cacheRead; t.usage.cacheWrite += u.cacheWrite; t.usage.output += u.output; t.usage.reasoning += u.reasoning; t.usage.costUsd += u.costUsd; t.usage.turns++;
    t.usage.contextTokens = Math.max(t.usage.contextTokens, u.input + u.cacheRead + u.cacheWrite);
  }
  private notice(t: Turn, category: string, message: string): void { this.metrics.notices++; t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category, message }) }, "best-effort")); }
  private flushStderr(t: Turn): void {
    const tail = t.stderrTail.replace(BENIGN_STDERR, "");
    if (!tail.trim() || t.stderrEmitted || t.terminal) return;
    t.stderrEmitted = true; this.metrics.notices++;
    const category = /model .* not found|unknown model/i.test(tail) ? "provider_warning" : /auth|login|credential|token expired|api key/i.test(tail) ? "auth_expired" : /rate.?limit|429/i.test(tail) ? "rate_limited" : "stderr";
    t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category, source: "stderr", tail }) }, "best-effort"));
  }
  private terminal(t: Turn, type: "completed" | "failed" | "interrupted", reason?: RunnerReasonCode, detail?: Record<string, unknown>) {
    if (t.terminal) return;
    this.flushDelta(t);
    if (detail?.message) this.notice(t, "api_error", String(detail.message));
    if (t.usage.turns) {
      const s = this.sessions.get(t.command.sessionId);
      const model = t.lastModel || s?.options.model;
      t.queue.push(this.event(t.command, "usage", {
        payload: JSON.stringify({
          scope: "turn",
          ...usagePayload(t.usage, t.usage.contextTokens),
          ...(model ? { model } : {}),
          numTurns: t.usage.turns,
        }),
      }, "best-effort"));
    }
    t.terminal = true;
    if (type === "interrupted" && !t.started) { t.started = true; t.queue.push(this.event(t.command, "started", t.resumeRef ? { nativeRef: t.resumeRef } : {})); }
    t.queue.push(this.event(t.command, type, { ...(reason ? { reason } : {}), ...(typeof detail?.exitCode === "number" ? { exitCode: detail.exitCode } : {}) }));
    t.queue.end();
  }
  private exited(s: Session, t: Turn, code: number) {
    if (s.turn !== t || t.terminal) return;
    this.flushStderr(t);
    if (t.failure) return this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.failure.reason, { exitCode: code, message: t.failure.message });
    this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.timedOut ? "provider_no_progress" : "provider_exit", { exitCode: code });
  }
  private sameOptions(a: PiOptions, b: PiOptions): boolean { return JSON.stringify(a) === JSON.stringify(b); }
  private touch(t: Turn): void { t.lastActivityAt = Date.now(); }
  private signal(t: Turn, signal: NodeJS.Signals): boolean { return signalProcessTree(t.proc, signal); }
  private armWatchdog(t: Turn): void { if (this.options.idleTimeoutMs <= 0) return; const interval = Math.max(10, Math.min(60_000, Math.floor(this.options.idleTimeoutMs / 4))); t.watchdog = setInterval(() => { if (t.terminal || t.timedOut || Date.now() - t.lastActivityAt <= this.options.idleTimeoutMs) return; t.timedOut = true; this.signal(t, "SIGTERM"); setTimeout(() => { if (!t.terminal) this.signal(t, "SIGKILL"); }, this.options.interruptGraceMs); }, interval); }
  private logDrop(t: Turn, reason: string): void { emitCoreLog({ event: "pi-frame-dropped", moduleType: "provider", moduleId: this.id, operation: "decode-frame", runId: t.command.runId, sessionId: t.command.sessionId, eventId: t.command.commandId, errorClass: "PROVIDER_FRAME_DROPPED", msg: `reason=${reason} total=${this.metrics.droppedFrames}` }); }
}

function readPiNoShell(dataRoot: string | undefined, sessionId: string): boolean {
  if (!dataRoot) return false;
  try { const v = JSON.parse(readFileSync(agentToolsFile(dataRoot, sessionId), "utf8")) as { noShell?: unknown }; return v?.noShell === true; } catch { return false; }
}

function assistantFrame(message: Record<string, unknown>): { thinking: string[]; text: string; tools: { id?: string; name: string; input: unknown }[] } {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const thinking: string[] = [], texts: string[] = [], tools: { id?: string; name: string; input: unknown }[] = [];
  for (const b of blocks) {
    if (!plain(b)) continue;
    if (b.type === "text" && typeof b.text === "string" && b.text) texts.push(b.text);
    else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) thinking.push(b.thinking.trim().slice(0, TOOL_TEXT_MAX));
    else if (b.type === "toolCall" && typeof b.name === "string") tools.push({ ...(typeof b.id === "string" ? { id: b.id } : {}), name: b.name.slice(0, 80), input: plain(b.arguments) ? b.arguments : {} });
  }
  return { thinking, text: texts.join("\n"), tools };
}
function assistantText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks.filter((b): b is Record<string, unknown> => plain(b) && b.type === "text" && typeof b.text === "string").map((b) => String(b.text)).join("\n");
}
function piModelId(message: Record<string, unknown>): string | undefined {
  const provider = typeof message.provider === "string" ? message.provider : "", model = typeof message.model === "string" ? message.model : "";
  if (!model) return provider || undefined;
  return provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
}
function usageOf(message: Record<string, unknown>) {
  const u = plain(message.usage) ? message.usage : {};
  const cost = plain(u.cost) ? u.cost : {};
  return { input: token(u.input), cacheRead: token(u.cacheRead), cacheWrite: token(u.cacheWrite), output: token(u.output), reasoning: token(u.reasoning), costUsd: money(cost.total) ?? 0 };
}
function usagePayload(u: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; costUsd: number }, contextTokensOverride?: number) {
  const inputTokens = u.input + u.cacheRead + u.cacheWrite;
  return { inputTokens, directInputTokens: u.input, cacheReadTokens: u.cacheRead, cacheCreateTokens: u.cacheWrite, outputTokens: u.output, contextTokens: contextTokensOverride ?? inputTokens, reasoningOutputTokens: u.reasoning, ...(u.costUsd ? { costUsd: u.costUsd } : {}) };
}
function toolResultText(raw: Record<string, unknown>): string {
  const result = plain(raw.result) ? raw.result : {};
  const parts = Array.isArray(result.content) ? result.content : [];
  const texts: string[] = [];
  for (const p of parts) {
    if (!plain(p)) continue;
    if (p.type === "text" && typeof p.text === "string") texts.push(p.text);
    else if (p.type === "image") texts.push("[图片]");
    else if (p.type === "json") texts.push(JSON.stringify(p.json ?? p));
  }
  const structured = plain(result.structuredContent) ? result.structuredContent : {};
  const exit = Number.isFinite(structured.exit_code) && structured.exit_code !== 0 ? `\n(exit ${structured.exit_code})` : "";
  let out = "";
  for (const part of texts) {
    if (out.length >= TOOL_TEXT_TOTAL) break;
    out += (out ? "\n" : "") + part.slice(0, TOOL_TEXT_MAX);
  }
  return `${out.slice(0, TOOL_TEXT_TOTAL)}${exit}`;
}

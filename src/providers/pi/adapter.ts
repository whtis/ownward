import { readFileSync, realpathSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { agentToolsFile } from "../../agent-tools.ts";
import { emitCoreLog } from "../../kernel/observability/contracts.ts";
import type { RunnerCommandRecord, RunnerReasonCode } from "../../runner/journals.ts";
import type { ProviderEventInput, RunnerHistoryMessage, RunnerProvider } from "../../runner/server.ts";
import {
  buildPiArgs, parsePiNewSession, parsePiSendInput, parsePiSetOptions, parsePiStartInput, PI_PROVIDER_CAPABILITIES, PI_PROVIDER_ID, piNativeRef, withPiOptions,
  type PiImage, type PiOptions,
} from "./protocol.ts";

type Event = ProviderEventInput;
type UsageTotals = { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; costUsd: number; contextTokens: number; turns: number };

type Turn = {
  command: RunnerCommandRecord; proc?: Bun.Subprocess; queue: Queue; terminal: boolean; completion: Promise<void>; complete: () => void;
  interrupted: boolean; interrupting: boolean; timedOut: boolean; failure?: { reason: RunnerReasonCode; message: string };
  started: boolean; sawTurnEnd: boolean; resumeRef?: string; finalText?: string;
  outputDone?: Promise<void>; stderrDone?: Promise<void>; stderrTail: string; stderrEmitted: boolean; lastActivityAt: number;
  watchdog?: ReturnType<typeof setInterval>;
  pendingDeltaKey?: string; pendingDelta: string; pendingDeltaBytes: number; deltaTimer?: ReturnType<typeof setTimeout>;
  usage: UsageTotals;
};
/** awaitingRef：本轮是我们自己挑的新 pi session id（新建/新会话），还没被 `session` 帧确认 */
type Session = { id: string; cwd: string; options: PiOptions; nativeRef?: string; turn?: Turn; operation?: string };

class ProviderError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const fail = (code: string, message: string) => new ProviderError(code, message);

class Queue { values: Event[] = []; waiters: Array<(v: IteratorResult<Event>) => void> = []; ended = false; push(v: Event) { if (this.ended) return; const w = this.waiters.shift(); w ? w({ value: v, done: false }) : this.values.push(v); } end() { if (this.ended) return; this.ended = true; for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true }); } async *iterate() { while (true) { if (this.values.length) { yield this.values.shift()!; continue; } if (this.ended) return; const n = await new Promise<IteratorResult<Event>>((r) => this.waiters.push(r)); if (n.done) return; yield n.value; } } }

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const token = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : 0;
const money = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const now = () => new Date().toISOString();

/** 每轮 pi 都会在 stderr 说这一句（第一次用这个 --session-id 时）：它什么也没解释，
 *  留着就会把真正的失败原因顶成「⚠️ stderr: Warning: No project session found…」（同 codex 的 stdin 提示） */
const BENIGN_STDERR = /^Warning: No project session found with id '[^'\n]*'; creating a new session with that id\.[ \t]*\r?(?:\n|$)/gm;
/** 单行上限：pi 的 system 帧实测 84KB（整段 system prompt），没有图片入参，8MiB 足够容纳任何合法半行 */
const PI_MAX_LINE_BYTES = 8 * 1024 * 1024;
/** 工具结果进 journal 的界：每条 2000、单帧合计 8000（同 claude adapter 的口径） */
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
  /** 会话历史的真相是 pi 自己的 session JSONL（~/.pi/agent/sessions/--<path>--/<ts>_<id>.jsonl） */
  readHistory(input: { nativeRef: string; providerHome?: string }) { return readPiTranscript(input.nativeRef, input.providerHome, this.env); }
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
          // 同 Claude/Codex：Runner 重启后没唤醒过的会话，丢上下文只需让 Kernel 清掉 nativeRef。
          // 这里必须真的丢掉 nativeRef —— pi 的 --session-id 「存在则续」，留着它新会话会接着上一段上下文跑。
          if (!this.sessions.get(command.sessionId)) { yield this.event(command, "started", {}); yield this.event(command, "session-updated", { payload: JSON.stringify({ nativeRef: null }) }); yield this.event(command, "completed", {}); return; }
          yield* this.configure(command, "new-session", (s) => { s.nativeRef = undefined; }); return;
        case "set-options": {
          // 同 codex：每轮独立进程，改内存 options 即可，下一轮 `--model/--thinking` 生效。
          // Runner 重启后没有内存态就直接 completed —— 没有旧参数可改，下一轮 resume-run 本来就显式携带 Kernel 持久化的 options。
          const patch = parsePiSetOptions(input), existing = this.sessions.get(command.sessionId);
          if (!existing) { yield this.event(command, "started"); yield this.event(command, "completed"); return; }
          const next = withPiOptions(existing.options, patch);   // 先算好：非法组合在 started 之前就拒绝
          yield* this.configure(command, "set-options", (s) => { s.options = next; }); return;
        }
        // pi 没有沙箱/审批/额外目录协议：这几个必须显式拒绝，让 Kernel 走它自己的降级，
        // 绝不能「收下命令回 completed」让用户以为权限改了。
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
    // 原会话正在跑也能分叉：pi 的 --fork 只读原 session 文件、复制出一份新的（实测 parentSession 指回原件）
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
    // 与 start/resume 同一道等待：上一轮终态已落盘、进程还在收尾的那一小段里，排队消息不能被判忙丢掉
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
    // 实测：pi 收到 SIGINT 直接退出，既不吐 agent_settled 也不收尾半行 —— 所以「停没停住」只能看进程
    const exited = await Promise.race([t.proc!.exited.then(() => true), Bun.sleep(this.options.interruptGraceMs).then(() => false)]);
    if (!exited) { this.signal(t, "SIGKILL"); await t.proc!.exited.catch(() => -1); }
    yield this.event(c, "completed");
  }

  private async *turn(s: Session, c: RunnerCommandRecord, prompt: string, forkFrom?: string): AsyncIterable<Event> {
    if (s.turn || s.operation) throw fail("PROVIDER_SESSION_BUSY", "pi session 正在执行");
    const q = new Queue(); let complete!: () => void; const completion = new Promise<void>((resolve) => { complete = resolve; });
    // 新建 pi session 时 id 由我们自己挑（UUID）：pi 的 --session-id「不存在则建、存在则续」，
    // 直接拿 Kernel sessionId 当 id 会让 new-session 之后的一轮又续上旧上下文 —— 那是错的语义。
    const sessionId = s.nativeRef ?? crypto.randomUUID();
    const t: Turn = { command: c, queue: q, terminal: false, completion, complete, interrupted: false, interrupting: false, timedOut: false, started: false, sawTurnEnd: false, resumeRef: s.nativeRef, stderrTail: "", stderrEmitted: false, lastActivityAt: Date.now(), pendingDelta: "", pendingDeltaBytes: 0, usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: 0, contextTokens: 0, turns: 0 } };
    s.turn = t;
    // sessionId 是本轮要用的：resume 用已有 ref，新建用刚生成的；pi 的 `session` 帧会回显它
    s.nativeRef = sessionId;
    try {
      // pi 没有 CLI 级 MCP 注入（MCP 走 ~/.pi/agent/mcp.json）：主助手只能拿到已装扩展的工具，
      // 但有 noShell 标记时至少把内置的 read/bash/edit/write 关掉，别让主助手直接改盘。
      const noShell = readPiNoShell(this.options.dataRoot, s.id);
      const args = buildPiArgs(this.command, { sessionId, text: prompt, options: s.options, ...(forkFrom ? { forkFrom } : {}), noShell });
      let proc: Bun.Subprocess;
      try { proc = Bun.spawn(args, { cwd: s.cwd, env: { ...this.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true }); }
      catch { throw fail("PROVIDER_UNAVAILABLE", "无法启动 pi CLI"); }
      t.proc = proc;
      // pi 没有沙箱也没有 add-dir：Kernel 给的额外目录在这里必须说出来（不能假装生效，也不能因此拒跑整轮）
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

  /** 终态事件已经发出、但 turn 的 finally 还没跑完（回收进程 + 清 s.turn）的那一小段窗口里，
   *  下一轮撞进来就是 PROVIDER_SESSION_BUSY：run 立刻 failed 且一个字没产出，而消息已经进了
   *  command journal 照样上屏（codex 2026-08-31 实撞，这里照抄那道等待）。等不到就照旧报忙，不假装成功。 */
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
      // 第一帧：`{version, id, timestamp, cwd}`。id 才是权威 nativeRef（实测就等于我们给的 --session-id）
      let id: string;
      try { id = piNativeRef(raw.id); } catch { t.failure = { reason: "provider_protocol_error", message: "pi session 帧缺合法 id" }; this.signal(t, "SIGKILL"); return; }
      if (s.nativeRef && s.nativeRef !== id) { t.failure = { reason: "provider_protocol_error", message: `pi nativeRef 漂移（期望 ${s.nativeRef}，实际 ${id}）` }; this.signal(t, "SIGKILL"); return; }
      s.nativeRef = id;
      t.queue.push(this.event(c, "session-updated", { nativeRef: id, payload: JSON.stringify({ nativeRef: id }) }));
      return;
    }
    if (type === "agent_start" || type === "turn_start" || type === "thinking_level_changed" || type === "queue_update" || type === "entry_appended" || type === "session_info_changed" || type === "compaction_start" || type === "compaction_end") return;   // 内部时序，无对外语义
    // ── 大帧区：system / user / toolResult 的 message 帧与 agent_end 一律不进 journal ──
    // 实测（v1.7.0）：message_start/message_end 的 system 帧带完整 system prompt（单帧 84KB），
    // agent_end.messages[] 同样把整段 system prompt 带上（单帧 81KB）。整帧落盘会撑爆 journal 与
    // 帧上限校验（RUNNER_MAX_FRAME_BYTES），也会把所有 payload blob 预算吃掉。
    if (type === "message_start" || type === "message_end") {
      const message = plain(raw.message) ? raw.message : undefined;
      if (message?.role === "system") { this.metrics.systemFramesSkipped++; return; }
      if (message?.role !== "assistant") { this.metrics.systemFramesSkipped++; return; }
      // assistant 的 message_end 是权威内容，但紧随其后的 turn_end.message 是同一份且还带 usage：
      // 只在最后没有 turn_end 的畸形轮次里兜底（finalText），正常情况下一条 message-completed 都不发。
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
      // 只把正文送出去：thinking_delta / toolcall_delta 都不进 delta（思考与工具调用由 turn_end 的整条消息投影，
      // 逐字增量落盘只会放大写放大，且正文与思考混在 partial 里会串行）
      if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) this.appendDelta(t, `text:${typeof ev.contentIndex === "number" ? ev.contentIndex : 0}`, ev.delta);
      return;
    }
    if (type === "tool_execution_update") return;   // 半成品结果：量大且随后必有一条 end，丢掉
    if (type === "tool_execution_start") return;    // 工具调用行由 turn_end 的 toolCall 块投影
    if (type === "tool_execution_end") {
      const name = typeof raw.toolName === "string" ? raw.toolName.slice(0, 80) : "tool";
      const text = toolResultText(raw);
      if (raw.isError === true) { if (text) t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "tool", error: true, content: text }) })); return; }
      if (!text) return;
      // claude/agy 的既有工具结果形状（Kernel 的 applyMessage 只认它）：{role:"tool-result", results:[{name,content}]}
      t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "tool-result", results: [{ name, content: text }] }) }));
      return;
    }
    if (type === "turn_end") {
      this.flushDelta(t);
      const message = plain(raw.message) ? raw.message : undefined;
      if (!message) { this.metrics.droppedFrames++; this.logDrop(t, "turn_end:no-message"); return; }
      t.sawTurnEnd = true;
      const stop = typeof message.stopReason === "string" ? message.stopReason : "";
      if (stop === "error") this.notice(t, "api_error", typeof message.errorMessage === "string" && message.errorMessage ? message.errorMessage.slice(0, 500) : "pi 模型返回 error");
      if (stop === "aborted") t.interrupted = true;
      const model = piModelId(message);
      const frame = assistantFrame(message);
      if (frame.text || frame.thinking.length || frame.tools.length) t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "assistant", ...frame }) }));
      const usage = usageOf(message);
      this.addUsage(t, usage);
      // request 级：每一次 assistant 响应报一次上下文占用（Kernel 的 ctx 尺子只认 scope=request + contextTokens>0）。
      // 键名对齐 claude 的 normalizeUsage（inputTokens 含缓存读写，单列 cacheRead/cacheCreate）
      if (usage.input || usage.output || usage.cacheRead || usage.cacheWrite) t.queue.push(this.event(c, "usage", { payload: JSON.stringify({ scope: "request", ...usagePayload(usage), ...(model ? { model } : {}) }) }, "best-effort"));
      return;
    }
    if (type === "agent_settled") {
      // pi 自己的收尾信号：`aborted` 为 true 时这一轮是被中断的
      this.flushDelta(t);
      if (t.finalText && !t.sawTurnEnd) { const text = t.finalText; t.sawTurnEnd = true; t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "assistant", thinking: [], text, tools: [] }) })); }
      return raw.aborted === true || t.interrupted ? this.terminal(t, "interrupted", "user_interrupt") : this.terminal(t, "completed");
    }
    this.metrics.droppedFrames++; this.logDrop(t, `unknown-type:${type}`);
  }

  private clearDeltaTimer(t: Turn): void { if (t.deltaTimer) { clearTimeout(t.deltaTimer); t.deltaTimer = undefined; } }
  /** 按 content block 隔离的正文聚合：pi 的 text_delta 是逐片推来的，原样转发会把 Runner 写放大几十倍 */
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
    t.usage.input += u.input; t.usage.cacheRead += u.cacheRead; t.usage.cacheWrite += u.cacheWrite;    t.usage.output += u.output; t.usage.reasoning += u.reasoning; t.usage.costUsd += u.costUsd; t.usage.turns++;
    t.usage.contextTokens = Math.max(t.usage.contextTokens, u.input + u.cacheRead + u.cacheWrite);
  }
  private notice(t: Turn, category: string, message: string): void { this.metrics.notices++; t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category, message }) }, "best-effort")); }
  private flushStderr(t: Turn): void {
    const tail = t.stderrTail.replace(BENIGN_STDERR, "");
    if (!tail.trim() || t.stderrEmitted || t.terminal) return;
    t.stderrEmitted = true; this.metrics.notices++;
    // 分类只影响提示的措辞与熔断判断，终态仍是 provider_exit：pi 自己报的错都在 stderr
    //（实测：型号不存在 → 一个字都不上 stdout，exit 1 + `Error: Model "x" not found.`）
    const category = /model .* not found|unknown model/i.test(tail) ? "provider_warning" : /auth|login|credential|token expired|api key/i.test(tail) ? "auth_expired" : /rate.?limit|429/i.test(tail) ? "rate_limited" : "stderr";
    t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category, source: "stderr", tail }) }, "best-effort"));
  }
  private terminal(t: Turn, type: "completed" | "failed" | "interrupted", reason?: RunnerReasonCode, detail?: Record<string, unknown>) {
    if (t.terminal) return;
    this.flushDelta(t);
    if (detail?.message) this.notice(t, "api_error", String(detail.message));
    // turn 级 usage：一条就是一轮（usage-stats 只把 scope=turn 算一轮，request 级的会被跳过）
    if (t.usage.turns) t.queue.push(this.event(t.command, "usage", { payload: JSON.stringify({ scope: "turn", ...usagePayload(t.usage), numTurns: t.usage.turns }) }, "best-effort"));
    t.terminal = true;
    // pi 吐第一行前就被打断（起进程那一两秒点停）：journal 不收 started 之前的 interrupted，会被 Runner 收成 unknown-outcome。
    // 进程已经起了、用户明确打断，结果是确定的：先补一条 started 再落 interrupted
    if (type === "interrupted" && !t.started) { t.started = true; const ref = this.sessions.get(t.command.sessionId)?.nativeRef; t.queue.push(this.event(t.command, "started", ref ? { nativeRef: ref } : {})); }
    t.queue.push(this.event(t.command, type, { ...(reason ? { reason } : {}), ...(typeof detail?.exitCode === "number" ? { exitCode: detail.exitCode } : {}) }));
    t.queue.end();
  }
  private exited(s: Session, t: Turn, code: number) {
    if (s.turn !== t || t.terminal) return;
    this.flushStderr(t);
    // 正常收尾由 agent_settled 落终态；走到这里说明 pi 没发 agent_settled 就退出了（被打断 / 崩 / 环境错）
    if (t.failure) return this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.failure.reason, { exitCode: code, message: t.failure.message });
    this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.timedOut ? "provider_no_progress" : "provider_exit", { exitCode: code });
  }
  private sameOptions(a: PiOptions, b: PiOptions): boolean { return JSON.stringify(a) === JSON.stringify(b); }
  private touch(t: Turn): void { t.lastActivityAt = Date.now(); }
  private signal(t: Turn, signal: NodeJS.Signals): boolean { const pid = t.proc?.pid; if (!pid) return false; try { process.kill(-pid, signal); return true; } catch { try { t.proc!.kill(signal); return true; } catch { return false; } } }
  private armWatchdog(t: Turn): void { if (this.options.idleTimeoutMs <= 0) return; const interval = Math.max(10, Math.min(60_000, Math.floor(this.options.idleTimeoutMs / 4))); t.watchdog = setInterval(() => { if (t.terminal || t.timedOut || Date.now() - t.lastActivityAt <= this.options.idleTimeoutMs) return; t.timedOut = true; this.signal(t, "SIGTERM"); setTimeout(() => { if (!t.terminal) this.signal(t, "SIGKILL"); }, this.options.interruptGraceMs); }, interval); }
  private logDrop(t: Turn, reason: string): void { emitCoreLog({ event: "pi-frame-dropped", moduleType: "provider", moduleId: this.id, operation: "decode-frame", runId: t.command.runId, sessionId: t.command.sessionId, eventId: t.command.commandId, errorClass: "PROVIDER_FRAME_DROPPED", msg: `reason=${reason} total=${this.metrics.droppedFrames}` }); }
}

/** pi 的会话文件：`<agentDir>/sessions/--<path-slug>--/<timestamp>_<id>.jsonl`，一行一个 entry。
 *  正文在 {type:"message"} 的 message.content 里；system 帧（84KB 的 prompt）永远不投影成历史消息。
 *  agentDir 默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent（`--session-dir` 我们没用，Kernel 也不传）。 */
export function readPiTranscript(nativeRef: string, providerHome: string | undefined, env: Record<string, string | undefined> = process.env): RunnerHistoryMessage[] {
  const agentDir = providerHome?.trim() || env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent");
  const root = join(agentDir, "sessions");
  let files: string[];
  try { files = [...new Bun.Glob(`**/*_${nativeRef}.jsonl`).scanSync({ cwd: root, absolute: true })]; }
  catch { files = []; }
  if (!files.length) throw Object.assign(new Error(`找不到 pi 会话 ${nativeRef}（${root}）`), { code: "PROVIDER_SESSION_NOT_FOUND" });
  // 同名 id 可能有多个文件（不同 project 目录）：取最新写的那个
  const file = files.map((f) => ({ f, mtime: safeMtime(f) })).sort((a, b) => b.mtime - a.mtime)[0]!.f;
  if (safeSize(file) > PI_HISTORY_MAX_BYTES) throw new Error(`pi 会话文件过大（>${PI_HISTORY_MAX_BYTES} bytes）`);
  const messages: RunnerHistoryMessage[] = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: unknown; try { entry = JSON.parse(line); } catch { continue; }
    if (!plain(entry) || entry.type !== "message" || !plain(entry.message)) continue;
    const message = entry.message, role = message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = assistantText(message).trim();
    if (!text) continue;
    messages.push({ role, text: text.slice(0, 64_000), ...(typeof entry.timestamp === "string" ? { ts: entry.timestamp } : {}) });
    if (messages.length >= 500) break;
  }
  return messages;
}
const PI_HISTORY_MAX_BYTES = 32 * 1024 * 1024;
const safeMtime = (file: string) => { try { return statSync(file).mtimeMs; } catch { return 0; } };
const safeSize = (file: string) => { try { return statSync(file).size; } catch { return 0; } };

/** 主助手（无 shell 模式）标记：daemon 写的 data/agent-tools/<sessionId>.json 里的 noShell。
 *  读不到就是普通任务（参数不变），不做任何推断。 */
function readPiNoShell(dataRoot: string | undefined, sessionId: string): boolean {
  if (!dataRoot) return false;
  try { const v = JSON.parse(readFileSync(agentToolsFile(dataRoot, sessionId), "utf8")) as { noShell?: unknown }; return v?.noShell === true; } catch { return false; }
}

/** pi 的 message.content 是内容块数组：text / thinking / toolCall。拼成 Kernel 认识的三件套 */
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
/** 只要正文（agent_end / message_end 兜底用）：system 帧的 content 是空串，这里天然拿不到 prompt */
function assistantText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  const blocks = Array.isArray(message.content) ? message.content : [];
  return blocks.filter((b): b is Record<string, unknown> => plain(b) && b.type === "text" && typeof b.text === "string").map((b) => String(b.text)).join("\n");
}
/** provider/model 拼回 --model 认的那个 id（pi 把两者分开报：provider=magpie、model=auto/gpt-5.6-sol） */
function piModelId(message: Record<string, unknown>): string | undefined {
  const provider = typeof message.provider === "string" ? message.provider : "", model = typeof message.model === "string" ? message.model : "";
  if (!model) return provider || undefined;
  return provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
}
/** pi 的 usage：{input, output, cacheRead, cacheWrite, reasoning, totalTokens, cost:{total}}（本机实测） */
function usageOf(message: Record<string, unknown>) {
  const u = plain(message.usage) ? message.usage : {};
  const cost = plain(u.cost) ? u.cost : {};
  return { input: token(u.input), cacheRead: token(u.cacheRead), cacheWrite: token(u.cacheWrite), output: token(u.output), reasoning: token(u.reasoning), costUsd: money(cost.total) ?? 0 };
}
/** 归一成 Ownward 的用量键（同 claude 的 normalizeUsage：inputTokens 含缓存读写，缓存单列）：
 *  usage-stats 读 inputTokens/cacheReadTokens/cacheCreateTokens/outputTokens/costUsd，Kernel 读 contextTokens。 */
function usagePayload(u: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; costUsd: number }) {
  const inputTokens = u.input + u.cacheRead + u.cacheWrite;
  return { inputTokens, directInputTokens: u.input, cacheReadTokens: u.cacheRead, cacheCreateTokens: u.cacheWrite, outputTokens: u.output, contextTokens: inputTokens, reasoningOutputTokens: u.reasoning, ...(u.costUsd ? { costUsd: u.costUsd } : {}) };
}
/** tool_execution_end 的 result.content → 一段文本（有界，超了截断并注明） */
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


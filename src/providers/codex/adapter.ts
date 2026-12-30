import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { readRunnerAttachment } from "../../runner/attachments.ts";
import { isCodexRateLimit, stripCodexModelRefreshTimeout, stripCodexStdinHint, stripCodexToolRouter } from "../../runner/codex-stderr.ts";
import { AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES, normalizeCodexContentImages } from "../../runner/agent-images.ts";
import type { RunnerCommandRecord, RunnerReasonCode } from "../../runner/journals.ts";
import type { ProviderEventInput, RunnerProvider } from "../../runner/server.ts";
import { readCodexTranscriptAsync } from "../transcript-history-async.ts";
import { CodexCatalogMismatch, buildCodexArgs, CODEX_PROVIDER_CAPABILITIES, CODEX_PROVIDER_ID, parseCodexAccess, parseCodexAddDir, parseCodexNewSession, parseCodexSendInput, parseCodexStartInput, type CodexImage, type CodexOptions, parseCodexSetOptions, withCodexOptions } from "./protocol.ts";
import { emitCoreLog } from "../../kernel/observability/contracts.ts";
import { codexEffortFlag } from "./effort.ts";
import { forkCodexRollout } from "./fork.ts";
import { readCodexAgentTools } from "../../agent-tools.ts";
import { signalProcessTree } from "../../process-tree.ts";
import { resolveSpawnCommand } from "../../spawn-command.ts";
import { compactThresholdFor, type CompactConf } from "../../compact-policy.ts";
import { codexHomeDir, probeCodexCatalog, codexServiceTier, type CodexServiceTier, BUILTIN_CODEX_CATALOG, codexCatalogFile, readCodexCatalog } from "../../codex-catalog.ts";

type Event = ProviderEventInput;
type Turn = { command: RunnerCommandRecord; proc?: Bun.Subprocess; queue: Queue; terminal: boolean; completion: Promise<void>; complete: () => void; interrupted: boolean; interrupting: boolean; timedOut: boolean; failure?: { reason: RunnerReasonCode; message: string }; temp?: string; started: boolean; outputDone?: Promise<void>; stderrDone?: Promise<void>; stderrTail: string; stderrEmitted: boolean; forkTierOverride?: boolean; lastActivityAt: number; watchdog?: ReturnType<typeof setInterval>; snapshots: Map<string, string>; pendingDeltaId?: string; pendingDelta: string; pendingDeltaBytes: number; deltaTimer?: ReturnType<typeof setTimeout> };
/** forkCopy：分叉复制出来、还没被 codex 认领（thread.started）的 rollout；这一轮没跑起来就删掉，下一轮重新分叉 */
type Session = { id: string; workflowAttemptId?: string; cwd: string; options: CodexOptions; nativeRef?: string; turn?: Turn; operation?: string; forkCopy?: string };
class ProviderError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const fail = (code: string, message: string) => new ProviderError(code, message);
class Queue { values: Event[] = []; waiters: Array<(v: IteratorResult<Event>) => void> = []; ended = false; push(v: Event) { if (this.ended) return; const w = this.waiters.shift(); w ? w({ value: v, done: false }) : this.values.push(v); } end() { if (this.ended) return; this.ended = true; for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true }); } async *iterate() { while (true) { if (this.values.length) { yield this.values.shift()!; continue; } if (this.ended) return; const n = await new Promise<IteratorResult<Event>>((r) => this.waiters.push(r)); if (n.done) return; yield n.value; } } }
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const token = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : 0;
const nativeRefPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const now = () => new Date().toISOString();

const PROJECT_DOC_BUDGET = 128 * 1024;

type CodexTomlRead = { ok: boolean; data: Record<string, unknown>; missing: boolean };

function readCodexConfigToml(codexHome: string): CodexTomlRead {
  try {
    const parsed = Bun.TOML.parse(readFileSync(join(codexHome, "config.toml"), "utf8"));
    return { ok: true, data: plain(parsed) ? parsed : {}, missing: false };
  } catch (error) {
    return { ok: false, data: {}, missing: (error as NodeJS.ErrnoException).code === "ENOENT" };
  }
}

function projectDocBudgetArgs(toml: CodexTomlRead): string[] {
  if (!toml.ok) {
    // 不可读或解析失败时交给 CLI 处理原配置，避免误盖更大的值。
    if (!toml.missing) return [];
    return ["--config", `project_doc_max_bytes=${PROJECT_DOC_BUDGET}`];
  }
  const budget = toml.data.project_doc_max_bytes;
  if (typeof budget === "number" && budget >= PROJECT_DOC_BUDGET) return [];
  return ["--config", `project_doc_max_bytes=${PROJECT_DOC_BUDGET}`];
}

function positiveInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function codexEffectiveTomlField(data: Record<string, unknown>, key: string): unknown {
  const profileName = typeof data.profile === "string" ? data.profile.trim() : "";
  if (profileName && plain(data.profiles) && plain(data.profiles[profileName]) && key in data.profiles[profileName]) {
    return data.profiles[profileName][key];
  }
  return data[key];
}

function lookupCodexContextWindow(codexHome: string, modelSlug: string | undefined, catalogJson: unknown): number {
  if (!modelSlug) return 0;
  const trimmed = modelSlug.trim();
  const bare = trimmed.startsWith("codex/") ? trimmed.slice("codex/".length) : trimmed;
  const hasCatalog = existsSync(codexCatalogFile(codexHome)) || (typeof catalogJson === "string" && !!catalogJson.trim());
  const models = hasCatalog ? readCodexCatalog({ home: codexHome }).models : BUILTIN_CODEX_CATALOG;
  const hit = models.find((m) => m.slug === trimmed) ?? models.find((m) => m.slug === bare);
  return positiveInt(hit?.contextWindow);
}

/** Codex 走无状态 exec，无法轮间发 /compact；改为启动时按 Ownward 压缩策略透传原生 `model_auto_compact_token_limit`。
 *  若用户已在 config.toml 配置了更严格的上限则尊重用户配置，绝不放宽。 */
function codexAutoCompactArgs(
  codexHome: string,
  toml: CodexTomlRead,
  optionModel: string | undefined,
  kind: string | undefined,
  conf: CompactConf | undefined,
): string[] {
  if (!conf || !conf.enabled) return [];
  if (!toml.ok && !toml.missing) return [];
  const data = toml.ok ? toml.data : {};
  const configuredLimit = positiveInt(codexEffectiveTomlField(data, "model_auto_compact_token_limit"));
  const configuredWindow = positiveInt(codexEffectiveTomlField(data, "model_context_window"));
  const configuredModel = codexEffectiveTomlField(data, "model");
  const effectiveModel = optionModel || (typeof configuredModel === "string" ? configuredModel : undefined);
  const ctxWindow = configuredWindow || lookupCodexContextWindow(codexHome, effectiveModel, codexEffectiveTomlField(data, "model_catalog_json"));
  const limit = compactThresholdFor({ providerId: "codex", kind, ctxWindow }, conf);
  if (limit <= 0) return [];
  if (configuredLimit > 0 && configuredLimit <= limit) return [];
  return ["--config", `model_auto_compact_token_limit=${limit}`];
}

export type CodexProviderOptions = { dataRoot?: string; compactConfig?: () => CompactConf; serviceTier?: () => unknown; maxInvalidLines?: number; maxStdoutBufferBytes?: number; stderrRingBytes?: number; processExitGraceMs?: number; idleTimeoutMs?: number; interruptGraceMs?: number; deltaFlushMs?: number; deltaMaxBytes?: number };
export class CodexRunnerProvider implements RunnerProvider {
  readonly id = CODEX_PROVIDER_ID; readonly version = "1.0.0"; readonly capabilities = CODEX_PROVIDER_CAPABILITIES;
  readonly metrics = { invalidLines: 0, droppedFrames: 0, notices: 0, aggregatedDeltas: 0 };
  private readonly checkingCatalog = new Set<string>();
  private sessions = new Map<string, Session>(); private sequences = new Map<string, number>(); private closing = false;
  private options: Required<Omit<CodexProviderOptions, "dataRoot" | "compactConfig" | "serviceTier">> & Pick<CodexProviderOptions, "dataRoot" | "compactConfig" | "serviceTier">;
  constructor(private command: readonly string[] = ["codex"], private env: Record<string, string | undefined> = process.env, options: CodexProviderOptions = {}) {
    if (!command.length || command.some((x) => !x)) throw new Error("Codex command 非法");
    this.options = { maxInvalidLines: options.maxInvalidLines ?? 3, maxStdoutBufferBytes: options.maxStdoutBufferBytes ?? AGENT_IMAGE_PROVIDER_LINE_MAX_BYTES, stderrRingBytes: options.stderrRingBytes ?? 16 * 1024, processExitGraceMs: options.processExitGraceMs ?? 5_000, idleTimeoutMs: options.idleTimeoutMs ?? 15 * 60_000, interruptGraceMs: options.interruptGraceMs ?? 5_000, deltaFlushMs: options.deltaFlushMs ?? 250, deltaMaxBytes: options.deltaMaxBytes ?? 512, dataRoot: options.dataRoot, compactConfig: options.compactConfig, serviceTier: options.serviceTier };
  }
  readHistory(input: { nativeRef: string; providerHome?: string }) { return readCodexTranscriptAsync(input.nativeRef, input.providerHome, this.env.HOME); }
  async close() { await this.shutdown(); }
  getMetrics() { return { ...this.metrics, activeSessions: [...this.sessions.values()].filter((s) => !!s.turn).length }; }
  async shutdown() { this.closing = true; const turns = [...this.sessions.values()].map((s) => s.turn).filter(Boolean) as Turn[]; for (const t of turns) { t.terminal = true; t.queue.end(); this.signal(t, "SIGKILL"); } await Promise.allSettled(turns.map((t) => t.proc?.exited)); for (const t of turns) this.cleanup(t); this.sessions.clear(); }
  async abort(command: RunnerCommandRecord) { this.checkingCatalog.delete(command.commandId); const s = this.sessions.get(command.sessionId), t = s?.turn; if (!t || t.command.commandId !== command.commandId) return; t.terminal = true; t.queue.end(); this.signal(t, "SIGKILL"); await t.proc?.exited.catch(() => -1); this.cleanup(t); }
  // daemon 的实时目录不会跨进程传到 Runner。不同版本 CLI 共用 models_cache.json，
  // 文件缺项时只重新解析参数，不能重放命令、分叉或投递用户输入。
  private async parseWithCatalog<T>(command: RunnerCommandRecord, parse: (defaultHome: string) => T): Promise<T> {
    const home = codexHomeDir({ HOME: this.env.HOME });
    try { return parse(home); }
    catch (error) {
      if (!(error instanceof CodexCatalogMismatch)) throw error;
      this.checkingCatalog.add(command.commandId);
      try {
        const catalog = await probeCodexCatalog(this.command, { home: error.home, env: this.env, onMismatch: true });
        if (this.closing || !this.checkingCatalog.has(command.commandId)) throw fail("PROVIDER_UNAVAILABLE", "Codex 目录核实已取消");
        if (!catalog.models.some(m => m.slug === error.model && m.efforts.includes(error.effort))) {
          const detail = catalog.source === "cli-models" ? "当前 Codex 目录不支持" : "暂时无法从 Codex 目录核实";
          throw fail("PROVIDER_INPUT_INVALID", `${detail} ${error.model} / ${error.effort}，请刷新模型列表后重试`);
        }
        return parse(home);
      } finally { this.checkingCatalog.delete(command.commandId); }
    }
  }
  async *execute(command: RunnerCommandRecord, input: string): AsyncIterable<Event> {
    try {
      if (this.closing) throw fail("PROVIDER_UNAVAILABLE", "Codex Provider 正在关闭");
      switch (command.kind) {
        case "start-run": yield* this.start(command, input); return;
        case "resume-run": yield* this.resume(command, input); return;
        case "send-input": yield* this.send(command, input); return;
        case "interrupt": yield* this.interrupt(command); return;
        // add-dir / set-access 同 set-options：Runner 重启后没有内存态就直接 completed——下一轮 resume-run 显式携带
        // Kernel 持久化的 extraDirs/access。否则设置热重载（重启 Runner）后解除沙箱必报 PROVIDER_SESSION_NOT_FOUND，
        // 还会把 codex 健康标成 degraded，下次 daemon 启动闸门随之降级（2026-09-14 28 号机实测）。
        case "add-dir": { const dir = parseCodexAddDir(input); if (!this.sessions.has(command.sessionId)) { yield this.event(command, "started"); yield this.event(command, "completed"); return; } yield* this.configure(command, "add-dir", (s) => { s.options.extraDirs = [...new Set([...s.options.extraDirs, dir])]; }); return; }
        case "set-access": { const access = parseCodexAccess(input); if (!this.sessions.has(command.sessionId)) { yield this.event(command, "started"); yield this.event(command, "completed"); return; } yield* this.configure(command, "set-access", (s) => { s.options = { ...s.options, access }; }); return; }
        case "set-options": {
          // 同 Provider 就地改模型/思考深度：codex exec 每轮独立进程，改内存 options 即可，下一轮 `-m … resume <thread>` 生效
          //（2026-09-05 实测 rollout 逐轮记录的 model 随之切换）。Runner 重启后没有内存态就直接 completed：
          // 没有旧参数可改，下一轮 resume-run 本来就显式携带 Kernel 持久化的 options。
          const patch = parseCodexSetOptions(input), existing = this.sessions.get(command.sessionId);
          if (!existing) { yield this.event(command, "started"); yield this.event(command, "completed"); return; }
          const previous = existing.options;
          const next = await this.parseWithCatalog(command, home => withCodexOptions(previous, patch, home));
          if (this.sessions.get(command.sessionId) !== existing || existing.options !== previous) throw fail("PROVIDER_SESSION_BUSY", "Codex session 设置已变化");
          yield* this.configure(command, "set-options", (s) => { s.options = next; }); return;
        }
        case "new-session": parseCodexNewSession(input);
          // 同 Claude：Runner 重启后没唤醒过的会话，丢上下文只需让 Kernel 清掉 nativeRef
          if (!this.sessions.get(command.sessionId)) { yield this.event(command, "started", {}); yield this.event(command, "session-updated", { payload: JSON.stringify({ nativeRef: null }) }); yield this.event(command, "completed", {}); return; }
          yield* this.configure(command, "new-session", (s) => { s.nativeRef = undefined; }); return;
        case "approval-response": throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", "Codex exec 不提供可验证的审批响应协议");
        default: throw fail("PROVIDER_CAPABILITY_UNSUPPORTED", `Codex Provider 不支持 ${(command as any).kind}`);
      }
    } catch (e) { if (e instanceof ProviderError || typeof (e as any)?.code === "string") throw e; throw fail("PROVIDER_INPUT_INVALID", e instanceof Error ? e.message : "Codex input 非法"); }
    finally { this.sequences.delete(command.commandId); }
  }
  private event(c: RunnerCommandRecord, type: Event["type"], extra: Partial<Event> = {}, durability?: Event["durability"]): Event { const sequence = (this.sequences.get(c.commandId) ?? 0) + 1; this.sequences.set(c.commandId, sequence); const h = new Bun.CryptoHasher("sha256").update(c.commandId).digest("hex").slice(0, 24); return { eventId: `codex:${h}:${sequence}`, type, at: now(), commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: c.providerId, ...extra, ...(durability ? { durability } : {}) } as Event; }
  private cwd(value: string) { try { const v = realpathSync(value); if (!statSync(v).isDirectory()) throw 0; return v; } catch { throw fail("PROVIDER_CWD_INVALID", "Codex cwd 不存在或不是目录"); } }
  private async *start(c: RunnerCommandRecord, input: string) { const p = await this.parseWithCatalog(c, home => parseCodexStartInput(input, home)); await this.awaitTerminalCleanup(this.sessions.get(c.sessionId)); const prior = this.sessions.get(c.sessionId); if (prior?.turn || prior?.operation) throw fail("PROVIDER_SESSION_BUSY", "Codex session 正在执行"); const s: Session = { id: c.sessionId, workflowAttemptId: p.workflowAttemptId, cwd: this.cwd(p.cwd), options: p.options };
    if (p.forkFrom) {
      // 原会话可能正在跑：fork.ts 只复制完整行、截到最后一个完整轮次，原文件只读
      try { const copy = forkCodexRollout(this.codexHome(p.options), p.forkFrom); s.nativeRef = copy.nativeRef; s.forkCopy = copy.path; }
      catch (e) { const message = `Codex 分叉失败：${e instanceof Error ? e.message : String(e)}`; this.metrics.notices++; yield this.event(c, "provider-notice", { payload: JSON.stringify({ category: "api_error", message }) }, "best-effort"); throw fail("PROVIDER_INPUT_INVALID", message); }
    }
    this.sessions.set(c.sessionId, s); yield* this.turn(s, c, p.text, p.images, p.forkServiceTier); }
  /** 与 turn() 给子进程的 CODEX_HOME 同一口径：path 显式给，default 就是 $HOME/.codex */
  private codexHome(options: CodexOptions): string { return options.home.kind === "path" ? options.home.path : codexHomeDir({ HOME: this.env.HOME }); }
  private async *resume(c: RunnerCommandRecord, input: string) { const p = await this.parseWithCatalog(c, home => parseCodexSendInput(input, home)); if (!p.cwd || !p.options || !p.nativeRef) throw fail("PROVIDER_INPUT_INVALID", "resume-run 必须显式携带 cwd/options/nativeRef"); await this.awaitTerminalCleanup(this.sessions.get(c.sessionId)); const cwd = this.cwd(p.cwd), prior = this.sessions.get(c.sessionId); if (prior?.turn || prior?.operation) throw fail("PROVIDER_SESSION_BUSY", "Codex session 正在执行"); if (prior && (prior.nativeRef !== p.nativeRef || prior.cwd !== cwd || !this.sameOptions(prior.options, p.options))) throw fail("PROVIDER_INPUT_INVALID", "resume-run 与已有 Session 身份冲突"); const s: Session = prior ?? { id: c.sessionId, cwd, options: p.options, nativeRef: p.nativeRef }; this.sessions.set(c.sessionId, s); yield* this.turn(s, c, p.text, p.images); }
  private async *send(c: RunnerCommandRecord, input: string) { const p = await this.parseWithCatalog(c, home => parseCodexSendInput(input, home)); let s = this.sessions.get(c.sessionId); if (!s && p.cwd && p.options && p.nativeRef) { s = { id: c.sessionId, cwd: this.cwd(p.cwd), options: p.options, nativeRef: p.nativeRef }; this.sessions.set(c.sessionId, s); } if (!s) throw fail("PROVIDER_SESSION_NOT_FOUND", "Codex session 不存在"); if (p.nativeRef) { const cwd = this.cwd(p.cwd!); if (p.nativeRef !== s.nativeRef || cwd !== s.cwd || !this.sameOptions(p.options!, s.options)) throw fail("PROVIDER_INPUT_INVALID", "恢复字段与 Session 冲突"); } yield* this.turn(s, c, p.text, p.images); }
  private async *configure(c: RunnerCommandRecord, op: string, mutate: (s: Session) => void): AsyncIterable<Event> { const s = this.sessions.get(c.sessionId); await this.awaitTerminalCleanup(s); if (!s) throw fail("PROVIDER_SESSION_NOT_FOUND", "Codex session 不存在"); if (s.turn || s.operation) throw fail("PROVIDER_SESSION_BUSY", "Codex session 正在执行"); s.operation = op; try { yield this.event(c, "started", s.nativeRef ? { nativeRef: s.nativeRef } : {}); mutate(s); if (op === "new-session") yield this.event(c, "session-updated", { payload: JSON.stringify({ nativeRef: null }) }); yield this.event(c, "completed"); } finally { s.operation = undefined; } }
  private async *interrupt(c: RunnerCommandRecord): AsyncIterable<Event> { const s = this.sessions.get(c.sessionId), t = s?.turn; if (!t || t.command.runId !== c.runId || t.terminal) throw fail("PROVIDER_RUN_NOT_ACTIVE", "目标 run 不在执行"); if (t.interrupting) throw fail("PROVIDER_SESSION_BUSY", "Codex interrupt 已在处理"); t.interrupting = true; yield this.event(c, "started", s!.nativeRef ? { nativeRef: s!.nativeRef } : {}); t.interrupted = true;
    // 首轮可能还在等 CLI 帮助，此时取消本轮即可，不能让探测结束后再启动任务。
    if (!t.proc) { this.terminal(t, "interrupted", "user_interrupt"); yield this.event(c, "completed"); return; }
    if (!this.signal(t, "SIGINT")) { t.interrupted = false; t.interrupting = false; throw fail("PROVIDER_UNAVAILABLE", "Codex interrupt 失败"); } const exited = await Promise.race([t.proc!.exited.then(() => true), Bun.sleep(this.options.interruptGraceMs).then(() => false)]); if (!exited) { this.signal(t, "SIGKILL"); await t.proc!.exited.catch(() => -1); } yield this.event(c, "completed"); }
  private materialize(images: CodexImage[]): { dir?: string; files: string[] } { if (!images.length) return { files: [] }; if (!this.options.dataRoot) throw fail("PROVIDER_INPUT_INVALID", "图片需要 Runner dataRoot"); const root = join(this.options.dataRoot, "runner", "tmp"); mkdirSync(root, { recursive: true, mode: 0o700 }); chmodSync(root, 0o700); const dir = mkdtempSync(join(root, "codex-")); chmodSync(dir, 0o700); const files = images.map((im, i) => { const ext = im.mediaType === "image/jpeg" ? "jpg" : im.mediaType.split("/")[1]!.replace(/[^A-Za-z0-9]/g, "") || "img"; const file = join(dir, `${i}.${ext}`); writeFileSync(file, Buffer.from(readRunnerAttachment(this.options.dataRoot!, im.blob), "base64"), { mode: 0o600 }); return file; }); return { dir, files }; }
  private async *turn(s: Session, c: RunnerCommandRecord, prompt: string, images: CodexImage[], forkServiceTier?: CodexServiceTier): AsyncIterable<Event> {
    if (s.turn || s.operation) throw fail("PROVIDER_SESSION_BUSY", "Codex session 正在执行"); const q = new Queue(); let complete!: () => void; const completion = new Promise<void>((resolve) => { complete = resolve; }); const t: Turn = { command: c, queue: q, terminal: false, completion, complete, interrupted: false, interrupting: false, timedOut: false, started: false, stderrTail: "", stderrEmitted: false, lastActivityAt: Date.now(), snapshots: new Map(), pendingDelta: "", pendingDeltaBytes: 0 }; s.turn = t;
    try {
      const material = this.materialize(images);
      t.temp = material.dir;
      const env = { ...this.env };
      if (s.options.home.kind === "path") env.CODEX_HOME = s.options.home.path;
      else delete env.CODEX_HOME;
      const effortFlag = s.options.effort ? await codexEffortFlag(this.command, env, s.cwd) : undefined;
      if (t.terminal) { yield* q.iterate(); return; }
      const agentTools = readCodexAgentTools(this.options.dataRoot, s.id, s.workflowAttemptId);
      if (agentTools) Object.assign(env, agentTools.env);
      const codexHome = this.codexHome(s.options);
      const toml = readCodexConfigToml(codexHome);
      const compactConf = this.options.compactConfig?.();
      // 分叉首轮用新 ID 执行 resume，CLI 在此路径拒绝 --service-tier，只接受配置覆盖。
      // 续聊（含 Runner 重启恢复）让 CLI 保留线程的设置，不能套用当前全局默认。
      const tier = !s.nativeRef || s.forkCopy ? forkServiceTier ?? codexServiceTier(this.options.serviceTier?.()) : undefined;
      t.forkTierOverride = !!tier && !!s.forkCopy;
      const configArgs = [
        ...(tier ? s.forkCopy ? ["--config", `service_tier=${JSON.stringify(tier)}`] : ["--service-tier", tier] : []),
        ...projectDocBudgetArgs(toml),
        ...codexAutoCompactArgs(codexHome, toml, s.options.model, agentTools?.kind, compactConf),
        ...(agentTools?.args ?? []),
      ];
      const args = resolveSpawnCommand(buildCodexArgs(this.command, s.options, prompt, material.files, s.nativeRef, configArgs, agentTools?.noShell, effortFlag), { env });
      let proc: Bun.Subprocess;
      try { proc = Bun.spawn(args, { cwd: s.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" }); }
      catch { throw fail("PROVIDER_UNAVAILABLE", "无法启动 Codex CLI"); }
      t.proc = proc; this.armWatchdog(t); t.outputDone = this.stdout(s, t); t.stderrDone = this.stderr(t); void proc.exited.then(async (code) => { await Promise.allSettled([t.outputDone, t.stderrDone]); this.exited(s, t, code); }); yield* q.iterate(); }
    finally { this.clearDeltaTimer(t); clearInterval(t.watchdog); if (t.proc) { const exited = await Promise.race([t.proc.exited.then(() => true), Bun.sleep(this.options.processExitGraceMs).then(() => false)]); if (!exited) { this.signal(t, "SIGKILL"); await t.proc.exited.catch(() => -1); } } if (s.turn === t) s.turn = undefined; this.cleanup(t);
      // 分叉件没被 codex 认领（resume 找不到/没起来）：删掉并退回未分叉态，下一轮 start-run 会重新复制
      if (s.forkCopy) { try { rmSync(s.forkCopy, { force: true }); } catch {} s.forkCopy = undefined; s.nativeRef = undefined; }
      t.complete(); }
  }
  /** 终态事件已经发出、但 turn 的 finally 还没跑完（回收进程 + 清 s.turn）的那一小段窗口里，
   *  下一轮撞进来就是 PROVIDER_SESSION_BUSY：run 立刻 failed 且一个字没产出，而消息已经进了
   *  command journal 照样上屏——用户看着自己发出去了，agent 从没收到。队列 flush 正卡在这个点上
   *  （实撞 2026-08-31：上一轮终态 11:20:10.317、下一条 .441 下来、.464 被拒）。
   *  claude adapter 早有这道等待，codex 这边补齐；等不到就照旧报忙，不假装成功。 */
  private async awaitTerminalCleanup(s: Session | undefined): Promise<void> {
    const finishing = s?.turn?.terminal ? s.turn.completion : undefined; if (!finishing) return;
    await Promise.race([finishing, Bun.sleep(this.options.processExitGraceMs + 1_000)]);
  }
  private cleanup(t: Turn) { if (t.temp) { try { rmSync(t.temp, { recursive: true, force: true }); } catch {} t.temp = undefined; } }
  private async stdout(s: Session, t: Turn) { const reader = (t.proc!.stdout as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder("utf-8", { fatal: true }); let buffer = "", bad = 0; try { while (true) { const n = await reader.read(); if (n.done) break; this.touch(t); buffer += decoder.decode(n.value, { stream: true }); if (Buffer.byteLength(buffer) > this.options.maxStdoutBufferBytes) throw fail("PROVIDER_PROTOCOL_ERROR", "Codex stdout 半行超过上限"); let at; while ((at = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); if (!line.trim()) continue; try { const pending = this.frame(s, t, JSON.parse(line)); if (pending) await pending; bad = 0; } catch (e) { if (e instanceof SyntaxError) { this.metrics.invalidLines++; if (++bad >= this.options.maxInvalidLines) throw fail("PROVIDER_PROTOCOL_ERROR", "Codex 连续输出非法 JSON"); } else throw e; } } } buffer += decoder.decode(); if (buffer.trim()) { try { const pending = this.frame(s, t, JSON.parse(buffer)); if (pending) await pending; } catch (e) { if (e instanceof SyntaxError) throw fail("PROVIDER_PROTOCOL_ERROR", "Codex EOF 留下非法半行"); throw e; } } } catch (e) { t.failure = { reason: t.interrupted ? "user_interrupt" : "provider_protocol_error", message: e instanceof Error ? e.message : "stream parse error" }; this.signal(t, "SIGKILL"); } }
  private async stderr(t: Turn) {
    const limit = this.options.stderrRingBytes;
    let skippingTool = false;
    const append = (chunk: string) => {
      if (skippingTool) {
        const newline = chunk.indexOf("\n");
        if (newline < 0) return;
        chunk = chunk.slice(newline + 1);
        skippingTool = false;
      }
      let text = t.stderrTail + chunk;
      if (text.length > limit) {
        // 超长命令不能只截掉 router 行头，留下的命令片段会被当作独立诊断。
        const lastLine = text.slice(text.lastIndexOf("\n") + 1);
        skippingTool = !!lastLine && !stripCodexToolRouter(lastLine);
        text = stripCodexToolRouter(text).slice(-limit);
      }
      t.stderrTail = text;
    };
    try {
      const reader = (t.proc!.stderr as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder();
      while (true) {
        const n = await reader.read();
        if (n.done) break;
        this.touch(t);
        append(decoder.decode(n.value, { stream: true }));
      }
      append(decoder.decode());
    } catch { this.metrics.droppedFrames++; this.logDrop(t, "stderr-read-error"); }
  }
  /** 终态 JSON 帧（stdout）与 stderr 是两条独立管道：高负载下 stdout 可能先于 stderr 读到，
   *  发 terminal 前给 stderr 一段有界排空窗口，既避免丢诊断也不阻塞终态后逗留进程（LINGER_AFTER_DONE）。 */
  private async drainStderr(t: Turn, maxWaitMs: number): Promise<void> {
    if (!t.stderrDone || maxWaitMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        t.stderrDone.catch(() => {}),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, maxWaitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private frame(s: Session, t: Turn, raw: unknown): Promise<void> | void { if (t.terminal || !plain(raw) || typeof raw.type !== "string") { this.metrics.droppedFrames++; this.logDrop(t, "invalid-frame"); return; } const c = t.command;
    if (!t.started) { t.started = true; t.queue.push(this.event(c, "started", s.nativeRef ? { nativeRef: s.nativeRef } : {})); }
    if (raw.type === "turn.started") return;
    if (raw.type === "thread.started") { const id = typeof raw.thread_id === "string" ? raw.thread_id : plain(raw.thread) && typeof raw.thread.id === "string" ? raw.thread.id : ""; if (!nativeRefPattern.test(id) || (s.nativeRef && s.nativeRef !== id)) { t.failure = { reason: "provider_protocol_error", message: !nativeRefPattern.test(id) ? "Codex thread.started nativeRef 非 UUID" : "Codex nativeRef 漂移" }; this.signal(t, "SIGKILL"); return; } s.nativeRef = id; s.forkCopy = undefined; t.queue.push(this.event(c, "session-updated", { nativeRef: id, payload: JSON.stringify({ nativeRef: id }) })); return; }
    if ((raw.type === "item.started" || raw.type === "item.updated" || raw.type === "item.completed") && plain(raw.item)) { this.item(t, raw.type, raw.item); return; }
    if (raw.type === "turn.completed") { this.flushDelta(t); const u = plain(raw.usage) ? raw.usage : plain(raw.turn) && plain(raw.turn.usage) ? raw.turn.usage : {}; return this.drainStderr(t, 120).then(() => { if (t.terminal) return; t.queue.push(this.event(c, "usage", { payload: JSON.stringify({ inputTokens: token(u.input_tokens), cachedInputTokens: token(u.cached_input_tokens ?? u.cache_read_input_tokens), outputTokens: token(u.output_tokens), reasoningOutputTokens: token(u.reasoning_output_tokens), contextTokens: token(u.input_tokens) }) }, "best-effort")); this.flushStderr(t, !t.interrupted && !t.timedOut); return t.interrupted ? this.terminal(t, "interrupted", "user_interrupt") : t.timedOut ? this.terminal(t, "failed", "provider_no_progress") : this.terminal(t, "completed"); }); }
    if (raw.type === "turn.failed") { this.flushDelta(t); const err = raw.error ?? null; return this.drainStderr(t, 500).then(() => { if (t.terminal) return; this.flushStderr(t, false); t.queue.push(this.event(c, "provider-notice", { payload: JSON.stringify({ category: "api_error", error: err }) }, "best-effort")); return t.interrupted ? this.terminal(t, "interrupted", "user_interrupt") : this.terminal(t, "failed", "provider_result_error"); }); }
    if (raw.type === "error") { t.queue.push(this.event(c, "provider-notice", { payload: JSON.stringify({ category: "api_error", message: typeof raw.message === "string" ? raw.message : "Codex error" }) }, "best-effort")); return; }
    this.metrics.droppedFrames++; this.logDrop(t, `unknown-type:${raw.type}`);
  }
  private clearDeltaTimer(t: Turn): void { if (t.deltaTimer) { clearTimeout(t.deltaTimer); t.deltaTimer = undefined; } }
  /** 按 item ID 隔离的正文 suffix 聚合，压低高频 item.updated 的 Runner 写放大 */
  private appendDelta(t: Turn, itemId: string, suffix: string): void {
    if (!suffix || t.terminal) return;
    if (t.pendingDelta && t.pendingDeltaId !== itemId) this.flushDelta(t);
    t.pendingDeltaId = itemId;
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
    if (!t.pendingDelta || t.terminal) { t.pendingDelta = ""; t.pendingDeltaId = undefined; return; }
    const text = t.pendingDelta; t.pendingDelta = ""; t.pendingDeltaId = undefined; this.metrics.aggregatedDeltas++;
    t.queue.push(this.event(t.command, "delta", { payload: JSON.stringify({ role: "assistant", text }) }, "best-effort"));
  }
  private item(t: Turn, frameType: string, item: Record<string, unknown>): void {
    const c = t.command, kind = String(item.type || ""), id = typeof item.id === "string" ? item.id : "";
    if (kind === "agent_message" && typeof item.text === "string") {
      if (frameType === "item.started") { if (id) t.snapshots.set(id, item.text); return; }
      if (frameType === "item.updated") { const prior = id ? t.snapshots.get(id) : undefined; if (prior !== undefined && item.text.startsWith(prior)) { const suffix = item.text.slice(prior.length); if (suffix) this.appendDelta(t, id, suffix); } else { this.metrics.droppedFrames++; this.logDrop(t, "non-prefix-agent-snapshot"); } if (id) t.snapshots.set(id, item.text); return; }
      this.flushDelta(t); if (id) t.snapshots.delete(id); t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role: "assistant", text: item.text }) })); return;
    }
    if (frameType !== "item.completed") return;
    this.flushDelta(t);
    if (kind === "error") { this.metrics.notices++; t.queue.push(this.event(c, "provider-notice", { payload: JSON.stringify({ category: "provider_warning", message: typeof item.message === "string" ? item.message : "Codex item error" }) }, "best-effort")); return; }
    const roles: Record<string, string> = { reasoning: "thinking", command_execution: "tool", file_change: "tool", mcp_tool_call: "tool", web_search: "tool", todo_list: "plan", plan: "plan", plan_update: "plan" };
    const role = roles[kind]; if (role) {
      const normalized = kind === "mcp_tool_call" ? normalizeCodexContentImages(this.options.dataRoot, c.sessionId, item) : item;
      t.queue.push(this.event(c, "message-completed", { payload: JSON.stringify({ role, type: kind, item: normalized }) })); return;
    }
    this.metrics.droppedFrames++; this.logDrop(t, `unknown-item:${kind}`);
  }
  private flushStderr(t: Turn, completed = false): void {
    if (t.stderrEmitted || t.terminal) return;
    const tail = stripCodexStdinHint(t.stderrTail);
    if (!tail.trim()) return;
    t.stderrEmitted = true;
    // stderr 在最终答复后才排空。先隔离工具日志，避免已恢复的拒单被当作上游错误。
    const stderr = stripCodexToolRouter(tail);
    const diagnostic = completed ? stripCodexModelRefreshTimeout(stderr) : stderr;
    // 锁冲突要排在最前：它的 stderr 里带 "thread/resume failed"，被裸 `resume` 一匹配就成了
    // resume_not_found，而两者的处置完全相反（找不到→新开会话；被占用→先释放持有者）。
    const category = /already has an active writer|thread-store conflict/i.test(diagnostic) ? "lock_conflict"
      : /auth|login|credential|token expired/i.test(diagnostic) ? "auth_expired"
      : isCodexRateLimit(diagnostic) ? "rate_limited"
      : /thread.*not found|rollout.*not found|resume.*not found/i.test(diagnostic) ? "resume_not_found" : "stderr";
    if (completed && category === "stderr") {
      // 目前 exec resume 不接受新版标志。仅略去本程序分叉覆盖触发的完整弃用提示，其他诊断照常显示。
      const warnings = t.forkTierOverride
        ? stderr.replace(/^Warning: -c\/--config for service_tier is deprecated\. Use --service-tier <TIER>\.\r?$/gm, "")
        : stderr;
      const remaining = warnings.trim();
      if (!remaining) return;
      this.metrics.notices++;
      t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category: "provider_warning", source: "stderr", message: remaining }) }, "best-effort"));
      return;
    }
    this.metrics.notices++;
    t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category, source: "stderr", tail, ...(diagnostic !== tail ? { message: diagnostic } : {}) }) }, "best-effort"));
  }
  private terminal(t: Turn, type: "completed" | "failed" | "interrupted", reason?: RunnerReasonCode, detail?: Record<string, unknown>) { if (t.terminal) return; this.flushDelta(t); if (detail?.message) { this.metrics.notices++; t.queue.push(this.event(t.command, "provider-notice", { payload: JSON.stringify({ category: "api_error", message: detail.message }) }, "best-effort")); } t.terminal = true;
    // codex 吐第一行前就被打断（起进程那一两秒点停）：journal 不收 started 之前的 interrupted，会被 Runner 收成 unknown-outcome。
    // 进程已经起了、用户明确打断，结果是确定的：先补一条 started 再落 interrupted
    if (type === "interrupted" && !t.started) { t.started = true; const ref = this.sessions.get(t.command.sessionId)?.nativeRef; t.queue.push(this.event(t.command, "started", ref ? { nativeRef: ref } : {})); }
    t.queue.push(this.event(t.command, type, { ...(reason ? { reason } : {}), ...(typeof detail?.exitCode === "number" ? { exitCode: detail.exitCode } : {}) })); t.queue.end(); }
  private exited(s: Session, t: Turn, code: number) { if (s.turn !== t || t.terminal) return; this.flushStderr(t); if (t.failure) return this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.failure.reason, { exitCode: code, message: t.failure.message }); this.terminal(t, t.interrupted ? "interrupted" : "failed", t.interrupted ? "user_interrupt" : t.timedOut ? "provider_no_progress" : "provider_exit", { exitCode: code }); }
  private sameOptions(a: CodexOptions, b: CodexOptions): boolean { return JSON.stringify(a) === JSON.stringify(b); }
  private touch(t: Turn): void { t.lastActivityAt = Date.now(); }
  private signal(t: Turn, signal: NodeJS.Signals): boolean { return signalProcessTree(t.proc, signal); }
  private armWatchdog(t: Turn): void { if (this.options.idleTimeoutMs <= 0) return; const interval = Math.max(10, Math.min(60_000, Math.floor(this.options.idleTimeoutMs / 4))); t.watchdog = setInterval(() => { if (t.terminal || t.timedOut || Date.now() - t.lastActivityAt <= this.options.idleTimeoutMs) return; t.timedOut = true; this.signal(t, "SIGTERM"); setTimeout(() => { if (!t.terminal) this.signal(t, "SIGKILL"); }, this.options.interruptGraceMs); }, interval); }
  private logDrop(t: Turn, reason: string): void { emitCoreLog({ event: "codex-frame-dropped", moduleType: "provider", moduleId: this.id, operation: "decode-frame", runId: t.command.runId, sessionId: t.command.sessionId, eventId: t.command.commandId, errorClass: "PROVIDER_FRAME_DROPPED", msg: `reason=${reason} total=${this.metrics.droppedFrames}` }); }
}

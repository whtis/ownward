import { randomUUID } from "crypto";
import { refreshGrantedToolAddress } from "../../agent-tool-address.ts";
import { realpathSync, statSync } from "fs";
import { isAbsolute, relative } from "path";
import { expandCodexHome } from "../../sessions/provider-home.ts";
import { codexServiceTier } from "../../codex-catalog.ts";
import { readInitialHistorySnapshot } from "./initial-history.ts";
import { RunnerClient, type RunnerWriteGuard } from "../../runner/client.ts";
import { stripCodexModelRefreshTimeout, stripCodexStdinHint, stripCodexToolRouter } from "../../runner/codex-stderr.ts";
import { cleanMessage } from "../observability/contracts.ts";
import { stageRunnerAttachment } from "../../runner/attachments.ts";
import { codexMcpOutputParts, contentImageUrls } from "../../runner/agent-images.ts";
import type { DevMsg, ToolOutcome, TurnEnd } from "./types.ts";
import { RunnerCommandJournal, RunnerEventJournal, readArchivedSessionEvents, type RunnerCommandRecord, type RunnerEventRecord } from "../../runner/journals.ts";
import { RunRepository, type RunEvent } from "../../runs/repository.ts";
import { SessionRepository, type SessionRecord, type SessionProviderId } from "../../sessions/repository.ts";
import type { KernelGrantedAccess, SessionCapability, SessionInput } from "./contracts.ts";
import { bridgeCommandDisposition, SessionRunnerBridgeStore, type BridgeCommand } from "./bridge-store.ts";
import { assertProviderOptions } from "../../session-options.ts";
import { isRiskyPattern, patternFor } from "../../approval.ts";
import { classifyVerifyCommand, verifyOutcome } from "../../verify-commands.ts";
import { formatAskToolBrief, isAgyAskFallbackText, normalizeAskCard, normalizeAskQuestions } from "../../ask-questions.ts";

export const PROVIDER_CAPABILITIES: Readonly<Record<SessionProviderId, ReadonlySet<SessionCapability>>> = {
  // fork：claude 走原生 --resume <ref> --fork-session；codex 没有可验证的原生分叉，adapter 复制 rollout 到新 thread id
  //（还要过 providers.codex.fork 开关，见 KernelSessionService.fork）
  claude: new Set(["stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "fork"]),
  codex: new Set(["stream", "resume", "interrupt", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "fork"]),
  // CodeBuddy 走 Claude Code 协议克隆：审批桥是 stream-json 上的 control_request/can_use_tool ↔ control_response，
  // 与 --permission-prompt-tool 旗标无关（那只是真 CC 的启动开关；克隆 CLI 不认，spawn 已按 probe 降级成只给 --permission-mode）。
  // 2026-09-16 实测 codebuddy 照发 can_use_tool，漏声明 approval 会让 respondApproval 抛 PROVIDER_CAPABILITY_UNSUPPORTED、
  // 审批卡永远答不了、turn 挂到 runner 重启才收敛成 unknown-outcome → 必须声明 approval；
  // transcript 是私有格式，无 history 能力（adapter readHistory 会拒）；--fork-session 未实测，不声明 fork
  codebuddy: new Set(["stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session"]),
  agy: new Set(["stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session"]),
  // pi 没有沙箱、审批、额外目录与图片入参协议，但支持会话内 set-options 与原生 fork；与 PI_PROVIDER_CAPABILITIES 逐字一致
  pi: new Set(["stream", "resume", "interrupt", "tools", "set-options", "new-session", "fork"]),
};
const PROVIDER_LABEL: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", codebuddy: "CodeBuddy", agy: "Antigravity", pi: "pi" };

export class KernelSessionPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "KernelSessionPolicyError"; this.code = code; }
}
export class KernelMutationError extends KernelSessionPolicyError {
  readonly commandId: string; readonly runId: string; readonly outcomeUnknown: boolean;
  constructor(code: string, message: string, receipt: RunnerCommandReceipt, outcomeUnknown: boolean) { super(code, message); this.name = "KernelMutationError"; this.commandId = receipt.commandId; this.runId = receipt.runId; this.outcomeUnknown = outcomeUnknown; }
}

function contains(root: string, candidate: string): boolean {
  const rel = relative(root, candidate); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
export function validateDirectoryGrant(dir: string, roots: readonly string[]): string {
  if (!isAbsolute(dir)) throw new KernelSessionPolicyError("SESSION_CWD_NOT_GRANTED", "目录必须是绝对路径");
  let actual: string; try { actual = realpathSync(dir); if (!statSync(actual).isDirectory()) throw new Error(); }
  catch { throw new KernelSessionPolicyError("SESSION_CWD_NOT_GRANTED", "目录不存在或不是目录"); }
  const allowed = roots.map((r) => { try { return realpathSync(r); } catch { return ""; } }).filter(Boolean);
  if (!allowed.some((root) => contains(root, actual))) throw new KernelSessionPolicyError("SESSION_CWD_NOT_GRANTED", "目录不在 Kernel 授权 roots 内");
  return actual;
}

export interface RunnerCommandReceipt { commandId: string; runId: string; }
type CommandIdentity = Pick<BridgeCommand, "commandId" | "runId" | "sessionId" | "providerId" | "kind">;
export function isTurnCommand(kind: string | undefined): boolean {
  return kind === "start-run" || kind === "resume-run" || kind === "send-input";
}
export function matchesRunnerIdentity(expected: Omit<CommandIdentity, "kind">, actual: Omit<CommandIdentity, "kind">): boolean {
  return expected.commandId === actual.commandId && expected.runId === actual.runId
    && expected.sessionId === actual.sessionId && expected.providerId === actual.providerId;
}
export function runnerCommandRecord(root: string, expected: CommandIdentity): RunnerCommandRecord | undefined {
  const record = new RunnerCommandJournal(root).find(expected.commandId);
  return record && matchesRunnerIdentity(expected, record) && expected.kind === record.kind ? record : undefined;
}
export function runnerCommandEvents(root: string, identity: Omit<CommandIdentity, "kind">): RunnerEventRecord[] {
  const hot = new RunnerEventJournal(root).readStrict().filter((event) => matchesRunnerIdentity(identity, event));
  return hot.length ? hot : readArchivedSessionEvents(root, identity.sessionId).filter((event) => matchesRunnerIdentity(identity, event)).sort((a, b) => a.sequence - b.sequence);
}
/** Runner acknowledges only after command and dispatching are durable. Started is equivalent legacy evidence. */
export function durableRunnerReceipt(root: string, expected: CommandIdentity): RunnerCommandRecord | undefined {
  const record = runnerCommandRecord(root, expected);
  return record && runnerCommandEvents(root, record).some((event) => event.type === "dispatching" || event.type === "started") ? record : undefined;
}
function recordTurnAcceptance(repo: RunRepository, taskId: string, command: RunnerCommandRecord): void {
  const { commandId, runId, sessionId, providerId, acceptedAt } = command;
  repo.append({ schemaVersion: 1, eventId: `runner:accepted:${commandId}`, type: "command-accepted", at: acceptedAt, commandId, runId, taskId, sessionId, providerId });
}

export class RunnerSessionConsumer {
  constructor(readonly dataRoot: string, private readonly clientFactory = () => new RunnerClient(dataRoot), private readonly uuid: () => string = randomUUID) {}
  private openClient(): RunnerClient { try { return this.clientFactory(); } catch (error) { throw new KernelSessionPolicyError("RUNNER_UNAVAILABLE", `Runner 不可用：${error instanceof Error ? error.message : String(error)}`); } }
  require(providerId: SessionProviderId, capability: SessionCapability): void {
    if (!PROVIDER_CAPABILITIES[providerId].has(capability)) throw new KernelSessionPolicyError("PROVIDER_CAPABILITY_UNSUPPORTED", `${providerId} 不支持 ${capability}`);
  }
  async readHistory(input: { providerId: SessionProviderId; nativeRef: string; providerHome?: string; cwd?: string }): Promise<DevMsg[]> { const client = this.openClient(); try { const response = await client.readHistory(input); const messages = response.body.messages; if (!Array.isArray(messages) || messages.some((m: any) => !m || !["user", "assistant", "tool", "system"].includes(m.role) || typeof m.text !== "string")) throw new KernelSessionPolicyError("RUNNER_HISTORY_INVALID", "Runner 历史响应非法"); const stamp = new Date().toISOString(); return messages.filter((m:any)=>!(m.role==="system"&&["history","diagnostic"].includes(String(m.name||"")))).map((m: any, idx: number) => { const askUser = m.askUser ? normalizeAskCard(m.askUser, `hist-ask-${idx}`) : null; return { role: m.role, text: m.text, ...(typeof m.name === "string" ? { name: m.name } : {}), ...(askUser ? { askUser } : {}), ts: typeof m.ts === "string" && Number.isFinite(Date.parse(m.ts)) ? new Date(m.ts).toISOString() : stamp }; }); } finally { client.close(); } }
  async releaseSession(session: Pick<SessionRecord, "id" | "providerId">): Promise<{ released: boolean; deferred: boolean }> {
    const client = this.openClient();
    try {
      const response = await client.releaseSession({ sessionId: session.id, providerId: session.providerId });
      return { released: response.body.released !== false, deferred: response.body.deferred === true };
    } finally { client.close(); }
  }
  async submit(taskId: string, session: SessionRecord, kind: "start-run" | "resume-run" | "send-input" | "add-dir" | "set-access" | "set-options" | "new-session", input: unknown, identity?: RunnerCommandReceipt, guard?: RunnerWriteGuard): Promise<RunnerCommandReceipt> {
    const receipt = { commandId: identity?.commandId ?? this.uuid(), runId: identity?.runId ?? this.uuid() };
    const expected = { ...receipt, kind, sessionId: session.id, providerId: session.providerId };
    const serialized = JSON.stringify(input);
    const turns = isTurnCommand(kind), runRepo = turns ? new RunRepository(this.dataRoot) : undefined;
    let recorded: RunEvent | undefined;
    if (runRepo) {
      try { recorded = runRepo.readStrict().find((event) => event.commandId === receipt.commandId && event.type === "command-accepted"); }
      catch { throw new KernelMutationError("RUNNER_KERNEL_JOURNAL_UNAVAILABLE", "Kernel Run journal 无法验证", receipt, false); }
      if (recorded && (!matchesRunnerIdentity(recorded, expected) || recorded.taskId !== taskId)) {
        throw new KernelMutationError("RUNNER_COMMAND_CONFLICT", "Kernel Run 身份冲突", receipt, false);
      }
    }
    const finishReceipt = (record?: RunnerCommandRecord): RunnerCommandReceipt => {
      if (runRepo && !record) throw new KernelMutationError("RUNNER_RECEIPT_UNVERIFIED", "无法核实 Runner 命令回执", receipt, true);
      if (runRepo && record && !recorded) recordTurnAcceptance(runRepo, taskId, record);
      return receipt;
    };
    let client: RunnerClient | undefined;
    try {
      const existing = runnerCommandRecord(this.dataRoot, expected);
      if (existing) {
        const originalHash = new Bun.CryptoHasher("sha256").update(serialized).digest("hex");
        if (existing.inputSha256 !== originalHash) throw new KernelMutationError("RUNNER_COMMAND_CONFLICT", "Runner 命令已存在，但输入不一致", receipt, true);
        // A lost response never calls submit again once Runner has recorded this identity.
        if (!durableRunnerReceipt(this.dataRoot, expected)) throw new KernelMutationError("RUNNER_REQUEST_OUTCOME_UNKNOWN", "Runner 已记录命令，执行结果未知", receipt, true);
      } else {
        try {
          client = this.openClient();
          if (turns) refreshGrantedToolAddress(this.dataRoot, session.id);
          const ack = await client.request("submit", { ...expected, input: serialized }, undefined, guard);
          if (ack.kind !== "accepted" || (isTurnCommand(kind) && ack.body?.commandId !== receipt.commandId)) {
            throw new KernelMutationError("RUNNER_REQUEST_OUTCOME_UNKNOWN", "Runner 命令回执不一致", receipt, true);
          }
        } catch (error: any) {
          let landed: RunnerCommandRecord | undefined;
          try {
            landed = runnerCommandRecord(this.dataRoot, expected);
            if (landed?.inputSha256 === new Bun.CryptoHasher("sha256").update(serialized).digest("hex")
                && durableRunnerReceipt(this.dataRoot, expected)) return finishReceipt(landed);
          } catch {
            throw new KernelMutationError("RUNNER_RECEIPT_UNVERIFIED", "无法核实 Runner 命令回执", receipt, true);
          }
          const uncertain = error?.outcomeUnknown === true || error?.code === "RUNNER_REQUEST_OUTCOME_UNKNOWN" || !!landed;
          throw new KernelMutationError(error?.code || "RUNNER_UNAVAILABLE", uncertain ? "Runner 命令结果未知" : "Runner 拒绝命令", receipt, uncertain);
        }
      }
      return finishReceipt(turns ? durableRunnerReceipt(this.dataRoot, expected) : undefined);
    } catch (error) {
      if (error instanceof KernelMutationError) throw error;
      throw new KernelMutationError("RUNNER_RECEIPT_UNVERIFIED", "无法核实 Runner 命令回执", receipt, true);
    } finally { client?.close(); }
  }

  async interrupt(session: SessionRecord, targetRunId: string, identity?: RunnerCommandReceipt): Promise<RunnerCommandReceipt> {
    this.require(session.providerId, "interrupt"); const receipt = identity ?? { commandId: this.uuid(), runId: targetRunId }; let client: RunnerClient; try { client = this.openClient(); } catch (error: any) { throw new KernelMutationError(error?.code || "RUNNER_UNAVAILABLE", "Runner 不可用", receipt, false); }
    try { try { await client.request("interrupt", { commandId: receipt.commandId, runId: targetRunId, sessionId: session.id, providerId: session.providerId }); } catch (error: any) { const uncertain = error?.code === "RUNNER_REQUEST_OUTCOME_UNKNOWN"; throw new KernelMutationError(error?.code || "RUNNER_UNAVAILABLE", uncertain ? "Runner 中断结果未知" : "Runner 拒绝中断", receipt, uncertain); } return receipt; }
    finally { client.close(); }
  }
  async approval(session: SessionRecord, targetRunId: string, requestId: string, response: { allow: boolean; message?: string; remember?: "session" | "global" | null }, identity?: RunnerCommandReceipt): Promise<RunnerCommandReceipt> {
    this.require(session.providerId, "approval"); const receipt = identity ?? { commandId: this.uuid(), runId: targetRunId }; let client: RunnerClient; try { client = this.openClient(); } catch (error: any) { throw new KernelMutationError(error?.code || "RUNNER_UNAVAILABLE", "Runner 不可用", receipt, false); }
    try { try { await client.request("approval-response", { commandId: receipt.commandId, runId: targetRunId, sessionId: session.id, providerId: session.providerId, approvalRequestId: requestId, input: JSON.stringify({ targetRunId, response: response.allow ? "allow" : "deny", ...(response.message ? { message: response.message } : {}), ...(response.remember !== undefined && response.remember !== null ? { remember: response.remember } : {}) }) }); } catch (error: any) { const uncertain = error?.code === "RUNNER_REQUEST_OUTCOME_UNKNOWN"; throw new KernelMutationError(error?.code || "RUNNER_UNAVAILABLE", uncertain ? "Runner 审批结果未知" : "Runner 拒绝审批", receipt, uncertain); } return receipt; }
    finally { client.close(); }
  }
  private async syncWithClient(client: RunnerClient, taskId: string, commandId: string, initialCursor = 0): Promise<RunnerEventRecord[]> {
    // projector 构造要整份读 runs.jsonl + Runner command journal：只在真有事件要投影时才建。
    // 以前每次轮询都建——3 条永不收敛的僵尸命令每 500ms 一轮，生产 daemon 主线程 7 成时间在反复解析 4MB 的 runs.jsonl，
    // 启动观察窗探活连续超时、部署回滚（2026-11-06 生产数据克隆画像：sync 占 74% 采样）
    const found: RunnerEventRecord[] = []; let afterSequence = initialCursor, projection: RunnerEventProjector | undefined;
    for (;;) {
      const response = await client.queryCommand(commandId, undefined, { afterSequence, limit: 500 });
      const events = Array.isArray(response.body.events) ? response.body.events as unknown as RunnerEventRecord[] : [];
      for (const event of events) { (projection ??= new RunnerEventProjector(this.dataRoot)).apply(taskId, event); found.push(event); afterSequence = Math.max(afterSequence, event.sequence); }
      if (!response.body.truncated || events.length === 0) break;
    }
    return found;
  }
  async syncCommand(taskId: string, commandId: string, afterSequence = 0): Promise<RunnerEventRecord[]> {
    const client = this.openClient();
    try {
      return await this.syncWithClient(client, taskId, commandId, afterSequence);
    } finally { client.close(); }
  }
  async waitTerminal(taskId: string, commandId: string, timeoutMs = 5_000, initialCursor = 0, receipt: RunnerCommandReceipt = { commandId, runId: commandId }): Promise<RunnerEventRecord[]> {
    const deadline = Date.now() + timeoutMs, client = this.openClient(); let cursor = initialCursor; const all: RunnerEventRecord[] = [];
    try { while (Date.now() < deadline) { const next = await this.syncWithClient(client, taskId, commandId, cursor); all.push(...next); for (const e of next) cursor = Math.max(cursor, e.sequence); const terminal = all.find((e) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(e.type)); if (terminal) { if (terminal.type !== "completed") throw new KernelSessionPolicyError("RUNNER_CONTROL_FAILED", `Runner control ${terminal.type}:${terminal.reason ?? "unknown"}`); return all; } await Bun.sleep(20); } }
    catch (error: any) { if (error instanceof KernelMutationError) throw error; if (error?.code === "RUNNER_REQUEST_OUTCOME_UNKNOWN" || /ENOENT|connect/i.test(String(error))) throw new KernelMutationError("RUNNER_UNAVAILABLE", "Runner 不可用；请按原 commandId 补查", receipt, true); if (error instanceof KernelSessionPolicyError) throw new KernelMutationError(error.code, error.message, receipt, error.code === "RUNNER_CONTROL_TIMEOUT" || /unknown-outcome/.test(error.message)); throw error; }
    finally { client.close(); }
    throw new KernelMutationError("RUNNER_CONTROL_TIMEOUT", "Runner control 结果未知；请按 commandId 查询", receipt, true);
  }
}

const terminalMap: Partial<Record<RunnerEventRecord["type"], RunEvent["type"]>> = {
  completed: "run-completed", failed: "run-failed", interrupted: "run-interrupted", "unknown-outcome": "run-unknown-outcome",
};
/** Runner journal -> Kernel repositories. Push 只是提示；调用方必须分页 query 后传入这里。 */
export function projectRunnerEvent(dataRoot: string, taskId: string, event: RunnerEventRecord): void {
  new RunnerEventProjector(dataRoot).apply(taskId, event);
}

class RunnerEventProjector {
  private readonly runRepo: RunRepository; private readonly accepted: Map<string, RunEvent>; private turnBridge?: Map<string, BridgeCommand>; private readonly commands: Map<string, RunnerCommandRecord>; private readonly commandJournal: RunnerCommandJournal;
  constructor(readonly dataRoot: string) { this.runRepo = new RunRepository(dataRoot); this.accepted = new Map(this.runRepo.readStrict().filter((e) => e.type === "command-accepted").map((e) => [e.commandId, e])); this.commandJournal = new RunnerCommandJournal(dataRoot); this.commands = new Map(this.commandJournal.readStrict().map((c) => [c.commandId, c])); }
  apply(taskId: string, event: RunnerEventRecord): void {
  const sessionRepo = new SessionRepository(this.dataRoot), session = sessionRepo.getById(event.sessionId);
  if (!session || session.providerId !== event.providerId || !session.taskIds.includes(taskId)) throw new KernelSessionPolicyError("SESSION_PROVIDER_DRIFT", "Runner event 与持久化 Session 身份不一致");
  const command = this.commands.get(event.commandId), kind = command?.kind;
  const previous = this.accepted.get(event.commandId);
  if ((command && !matchesRunnerIdentity(command, event)) || (previous && (!matchesRunnerIdentity(previous, event) || previous.taskId !== taskId))) {
    throw new KernelSessionPolicyError("RUNNER_COMMAND_IDENTITY_DRIFT", "Runner event 与持久化命令身份不一致");
  }
  if (command && isTurnCommand(kind) && !previous) {
    const bridge = (this.turnBridge ??= new Map(new SessionRunnerBridgeStore(this.dataRoot).list().map((entry) => [entry.commandId, entry]))).get(event.commandId);
    if (!bridge || bridge.taskId !== taskId || bridge.kind !== kind || !matchesRunnerIdentity(bridge, event) || bridgeCommandDisposition(bridge) === "rejected") {
      throw new KernelSessionPolicyError("RUN_BRIDGE_ACCEPTED_MISSING", "Runner turn event 缺少 Kernel accepted hard gate");
    }
    // A lone synthetic terminal for a Runner reservation that never reached dispatch cannot create a Run.
    if (event.type === "dispatching" || event.type === "started") {
      recordTurnAcceptance(this.runRepo, taskId, command);
      this.accepted.set(command.commandId, { schemaVersion: 1, eventId: `runner:accepted:${command.commandId}`, type: "command-accepted", at: command.acceptedAt, commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId, taskId });
    }
  }
  if (event.type === "session-updated") {
    const raw = new RunnerEventJournal(this.dataRoot).readPayload(event), body = raw ? JSON.parse(raw) : null;
    const bridge = new SessionRunnerBridgeStore(this.dataRoot); if (!bridge.isNewSessionEvent(session.id, event.at, event.eventId)) return;
    if (body?.nativeRef === null) { sessionRepo.clearNativeRef(session.id); bridge.markSessionEvent(session.id, event.at, event.eventId); return; }
    const nativeRef = typeof body?.nativeRef === "string" ? body.nativeRef : event.nativeRef;
    if (!nativeRef) throw new KernelSessionPolicyError("SESSION_NATIVE_REF_INVALID", "session-updated 缺少 nativeRef");
    sessionRepo.bind({ taskId, providerId: session.providerId, nativeRef, ...(session.providerHome ? { providerHome: session.providerHome } : {}), cwd: session.cwd, control: session.control }); bridge.markSessionEvent(session.id, event.at, event.eventId);
    return;
  }
  if (event.type === "completed" && command && (kind === "add-dir" || kind === "set-access" || kind === "set-options")) { const acceptance = new SessionRunnerBridgeStore(this.dataRoot).list(session.id).find((c) => c.commandId === command.commandId && c.runId === command.runId && c.kind === kind && c.providerId === session.providerId); if (!acceptance) throw new KernelSessionPolicyError("CONTROL_ACCEPTED_MISSING", "Control grant 缺少 Kernel acceptance"); const raw = this.commandJournal.readInput(command), body = raw ? JSON.parse(raw) : {}; if (kind === "add-dir") { if (typeof body.dir !== "string" || !acceptance.authorizedRoots) throw new KernelSessionPolicyError("CONTROL_GRANT_INVALID", "add-dir acceptance 非法"); const actual = validateDirectoryGrant(body.dir, acceptance.authorizedRoots); sessionRepo.updateGrants(session.id, { addDirectory: actual }); } if (kind === "set-access") { const granted = acceptance.authorizedAccess, expected = granted === "workspace" ? (session.providerId !== "codex" ? "standard" : "workspace-write") : session.providerId !== "codex" ? "bypass" : "full-access"; if (!granted || body.access !== expected) throw new KernelSessionPolicyError("CONTROL_GRANT_INVALID", "set-access acceptance 漂移"); sessionRepo.updateGrants(session.id, { access: granted }); } if (kind === "set-options") { const patch: { model?: string; effort?: string | null } = { ...(typeof body.model === "string" ? { model: body.model } : {}), ...(body.effort === null ? { effort: null } : typeof body.effort === "string" ? { effort: body.effort } : {}) }; if (!Object.keys(patch).length) throw new KernelSessionPolicyError("CONTROL_GRANT_INVALID", "set-options acceptance 非法"); const nextEffort = patch.effort === null ? undefined : (patch.effort ?? session.effort); try { assertProviderOptions(session.providerId, patch.model ?? session.model, nextEffort); } catch (error) { throw new KernelSessionPolicyError("CONTROL_GRANT_INVALID", `set-options 非法：${error instanceof Error ? error.message : String(error)}`); } sessionRepo.updateOptions(session.id, patch); } }
  if (!this.accepted.has(event.commandId)) return;
  const common = { schemaVersion: 1 as const, eventId: `runner:${event.eventId}`, at: event.at, commandId: event.commandId, runId: event.runId, taskId, sessionId: event.sessionId, providerId: event.providerId };
  let projected: RunEvent | null = event.type === "dispatching" ? { ...common, type: "run-dispatching" }
    : event.type === "started" ? { ...common, type: "run-started" }
    : terminalMap[event.type] ? { ...common, type: terminalMap[event.type]!, ...(event.reason ? { reason: event.reason } : {}) } as RunEvent : null;
  if (projected) this.runRepo.append(projected);
  }
}

/** 工具入参一行摘要（legacy toolBrief 语义）：给会话视图和审批投影共用。 */
export function toolBrief(input: any): string {
  if (!input || typeof input !== "object") return "";
  if (Array.isArray(input.questions)) {
    const qs = normalizeAskQuestions(input);
    if (qs) return formatAskToolBrief(qs, true);
  }
  const v = input.command || input.file_path || input.path || input.pattern || input.prompt || input.description || input.query || input.url || input.toolSummary || "";
  return String(v).replace(/\s+/g, " ").slice(0, 160);
}
/** tool_result 的 content 拍平成纯文本（string 或 [{type:"text",text}]，其余丢弃）。 */
function flatContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((i: any) => i && typeof i === "object" && i.type === "text" && typeof i.text === "string").map((i: any) => i.text).join("\n");
}

/** 审批卡投影：runner payload 是归一化的 {kind:"question"|"tool",...}，但 web/安卓的
 *  渲染都长在 legacy 形状上（toolName/brief/input.questions[0].options[].label）——
 *  两种形状都给，客户端零改动可用，新字段（kind/question/options）留给未来 UI。 */
function pendingView(requestId: string | undefined, body: any, at: string): Record<string, unknown> {
  const base = { requestId, at, ...(body && typeof body === "object" ? body : {}) };
  if (body?.kind === "question") {
    const question = typeof body.question === "string" ? body.question : "agent 有问题要问";
    const options = Array.isArray(body.options) ? body.options.filter((o: unknown): o is string => typeof o === "string") : [];
    return { ...base, toolName: "AskUserQuestion", brief: `${question.slice(0, 140)}${options.length ? `（选项: ${options.slice(0, 4).join(" / ")}）` : ""}`, input: { questions: [{ question, options: options.map((label) => ({ label })) }] } };
  }
  if (body?.kind === "tool") {
    const toolName = typeof body.toolName === "string" ? body.toolName : "unknown-tool";
    // remember = 点「总是」真正记住的那一类（Bash 按命令首词/高危键，其它按工具名）。卡片上不说清楚，「总是（全局）」读起来
    // 就像全局放行，实际只记了 `cd`，下一条 grep 照问（2026-10-17 实撞）
    const pattern = toolName === "unknown-tool" ? null : patternFor(toolName, body.input);
    const remember = pattern ? { ...pattern, risky: isRiskyPattern(pattern.kind, pattern.pattern) } : undefined;
    return { ...base, toolName, brief: `${toolName}: ${toolBrief(body.input)}`, ...(remember ? { remember } : {}) };
  }
  return base;  // legacy/未知形状原样透传
}

/** 兼容 Web AgentState 的纯投影；正文只能由 journal payload loader 显式提供。 */
/** usage payload 里进 kernel 会话状态 tokens 的键（claude 的 scope/input/output/context/contextWindow + codex 的缓存与推理输出）：其余新字段只进统计台账 */
const LEGACY_USAGE_KEYS = ["scope", "inputTokens", "outputTokens", "contextTokens", "contextWindow", "cachedInputTokens", "reasoningOutputTokens"] as const;
export const DEFAULT_MESSAGE_TEXT_LIMIT = 64_000;
function formatCodexToolWarning(raw: string): string {
  const rejected = safeNoticeDetail(raw.slice(0, 4000).match(/rejected:\s*([^"`\\]+)/i)?.[1]?.trim() ?? "");
  return rejected
    ? `⚠️ Codex 工具执行提示：部分命令被安全策略拒绝（${rejected}）`
    : "⚠️ Codex 工具执行提示：中途有命令被拒绝或执行失败。";
}

// Codex 会先发 error.message，再在 turn.failed 里用 error: { message } 重发。
// 只取约定的文本，不把请求头、堆栈或整个错误对象转成主助手回话。
function noticeDiagnostic(body: Record<string, unknown>): string {
  for (const field of [body.message, body.error, body.result, body.tail]) {
    const value = field && typeof field === "object" ? (field as Record<string, unknown>).message : field;
    if (typeof value !== "string" || !value.trim() || value.trim() === "[object Object]") continue;
    if (body.category === "api_error" && /model is not supported when using Codex with a ChatGPT account/i.test(value)) {
      return "Codex 提示当前 ChatGPT 账号不支持所选模型，请切换到可用模型后重试。";
    }
    return value;
  }
  return "";
}

function safeNoticeDetail(text: string): string {
  // 先脱敏再截断，避免在 URL、密钥或多行凭据中间截断导致漏过滤。
  if (text.length > 4096 || /^\s*(?:\{|\[\s*["{\[])|-----BEGIN .*PRIVATE KEY-----/i.test(text)) {
    return "服务返回了诊断数据，详情已隐藏。";
  }
  return cleanMessage(text
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w.-]+/gi, "[REDACTED]")
    .replace(/\b(?:authorization|cookie|password|passcode|api[_-]?key|[\w-]{0,48}token|secret)["']?\s*[:=][^\r\n]*/gi, "[REDACTED]"));
}

export class RunnerAgentStateProjector {
  private readonly messages: DevMsg[] = []; private readonly explained = new Set<string>(); private readonly warned = new Set<string>(); private readonly progressed = new Set<string>(); private readonly turnStderr = new Map<string, { msg: DevMsg; detail: string }[]>(); private readonly seenAskToolIds = new Set<string>(); private readonly compactOutcomes = new Map<string, "running" | "ok" | "failed">(); private lastNotice: { msg: DevMsg; commandId?: string } | null = null; private pendingAskEcho: { commandId: string; rawInput: unknown } | null = null; private partial = ""; private turn = "idle"; private turnStartedAt = 0; private turnCommandId: string | undefined; private pending: unknown[] = []; private tokens: Record<string, unknown> = {}; private lastActivityAt = 0; private awaitingBackground = false;
  private turnEnds: TurnEnd[] = []; private plan: unknown[] = []; private commands: string[] | undefined; private model: string | undefined; private lastNativeRef: string | undefined; private ctxTokens = 0; private ctxWindow = 0; private cumInput = 0; private cumOutput = 0;
  constructor(private readonly session: SessionRecord, private readonly payload: (event: RunnerEventRecord) => unknown, private readonly command: (commandId: string) => (Pick<RunnerCommandRecord, "kind" | "approvalRequestId"> & { autoCompact?: boolean }) | undefined = () => ({ kind: "start-run" }), initial: DevMsg[] = [], private readonly messageTextLimit = DEFAULT_MESSAGE_TEXT_LIMIT) {
    this.messages.push(...structuredClone(initial));
    for (const m of initial) if (m.askUser?.id) this.seenAskToolIds.add(m.askUser.id);
  }
  compactOutcome(commandId: string): "running" | "ok" | "failed" | undefined {
    return this.compactOutcomes.get(commandId);
  }
  private applySessionUpdated(body: any): void {
    if (Array.isArray(body.commands)) this.commands = body.commands.filter((c: unknown): c is string => typeof c === "string").slice(0, 300);
    if (typeof body.model === "string" && body.model) this.model = body.model;
    if (body.nativeRef === null) { this.lastNativeRef = undefined; this.ctxTokens = 0; }
    else if (typeof body.nativeRef === "string" && body.nativeRef) {
      if (this.lastNativeRef && this.lastNativeRef !== body.nativeRef) this.ctxTokens = 0;
      this.lastNativeRef = body.nativeRef;
    }
  }
  private applyUsage(body: any, updateCtxTokens: boolean): void {
    // ctx 占用只认 request 级正值（assistant / message_delta 单次；兼容网关流式首块常报 0，绝不能拿 0 把已观测上下文抹回 0；
    // turn 级是整轮聚合，拿它会算出 274%——SELF.md 血泪）
    if (updateCtxTokens && body.scope === "request" && Number.isFinite(body.contextTokens) && body.contextTokens > 0) this.ctxTokens = body.contextTokens;
    // 窗口大小只有 turn 级（result 帧的 modelUsage）才带：没它前端只能按模型名猜，1M 窗口的模型会被按 200k 算出 300%
    if (body.scope === "turn" && Number.isFinite(body.contextWindow) && body.contextWindow > 0) this.ctxWindow = body.contextWindow;
    // turn 级累计出 legacy 别名（input/output/total）：web 的 token pill 和安卓的信息面板
    // 都读旧键——runner 只给 inputTokens/outputTokens 时它们恒显 0
    if (body.scope === "turn") { this.cumInput += Number(body.inputTokens) || 0; this.cumOutput += Number(body.outputTokens) || 0; }
    // 只挑老键进 tokens：2026-11 起 usage payload 多了模型 / 缓存拆分 / 费用 / 按模型展开的 models 数组，那是给统计台账
    // （usage-stats.ts 直接读 journal）用的。spread 进来会让每个会话状态、/api/dev/messages 的 tokens 跟着长，还没人读
    const legacy: Record<string, unknown> = {};
    for (const key of LEGACY_USAGE_KEYS) if (key in body) legacy[key] = body[key];
    this.tokens = { ...this.tokens, ...legacy, input: this.cumInput, output: this.cumOutput, total: this.cumInput + this.cumOutput };
  }
  apply(event: RunnerEventRecord): void {
    if (event.sessionId !== this.session.id || event.providerId !== this.session.providerId) throw new KernelSessionPolicyError("SESSION_PROVIDER_DRIFT", "事件身份漂移");
    const command = this.command(event.commandId), isAutoCompact = !!command?.autoCompact;
    const isTurn = command?.kind === "start-run" || command?.kind === "resume-run" || command?.kind === "send-input";
    const body: any = event.payloadRef ? this.payload(event) : null;
    // 后台自动 /compact 维护轮（clientMutationId 以 compact: 开头）：
    // 不推进业务 lastActivityAt、不把 turn 闪成 running、不写 turnEnds / partial / 伪助手或报错气泡；
    // 仍同步 session-updated / 累计用量并在 compact_ok 时清零 ctxTokens，且记录压缩结果供系统分隔线展示。
    if (isAutoCompact) {
      if (event.type === "dispatching" || event.type === "started") {
        if (!this.compactOutcomes.has(event.commandId)) this.compactOutcomes.set(event.commandId, "running");
      } else if (event.type === "provider-notice" && body && typeof body === "object") {
        if (body.category === "compact_ok") { this.ctxTokens = 0; this.compactOutcomes.set(event.commandId, "ok"); }
        else if (["compact_failed", "rate_limited", "auth_expired", "api_error", "run_rejected", "lock_conflict", "resume_not_found"].includes(body.category)) {
          this.compactOutcomes.set(event.commandId, "failed");
        }
      } else if (event.type === "session-updated" && body && typeof body === "object") {
        this.applySessionUpdated(body);
      } else if (event.type === "usage" && body && typeof body === "object") {
        this.applyUsage(body, false);
      } else if (event.type === "completed") {
        if (this.compactOutcomes.get(event.commandId) !== "failed") this.compactOutcomes.set(event.commandId, "ok");
      } else if (["failed", "interrupted", "unknown-outcome"].includes(event.type)) {
        this.compactOutcomes.set(event.commandId, "failed");
      }
      return;
    }
    this.lastActivityAt = Math.max(this.lastActivityAt, Date.parse(event.at) || 0);
    // 挂着等后台子代理汇报（adapter 发过 background_waiting）：主线程这一轮已答完，没有新事件是正常的。
    // 看门狗据此不按 8 分钟判卡住；任何真正的进展（正文、新一轮、收尾）都把标记清掉，后台任务的 notice / usage 不算
    if (!["provider-notice", "usage", "session-updated"].includes(event.type)) this.awaitingBackground = false;
    if ((event.type === "dispatching" || event.type === "started") && isTurn) {
      this.turn = "running";
      const atMs = Date.parse(event.at) || 0;
      if (this.turnCommandId !== event.commandId || !this.turnStartedAt) {
        this.turnCommandId = event.commandId;
        this.turnStartedAt = atMs;
      } else if (event.type === "started" && atMs > 0) {
        this.turnStartedAt = atMs;
      }
    }
    else if (event.type === "delta") {
      const chunk = typeof body === "string" ? body : String(body?.text ?? "");
      if (!(this.session.providerId === "agy" && this.pendingAskEcho?.commandId === event.commandId)) this.partial += chunk;
      if (isTurn) this.progressed.add(event.commandId);
    }
    else if (event.type === "message-completed") { this.applyMessage(body, event.at, event.commandId); if (isTurn) this.progressed.add(event.commandId); }
    else if (event.type === "provider-notice") {
      if (body?.category === "background_waiting") this.awaitingBackground = true;
      // 压缩成功后清空旧的上下文占用观测，直到下一轮真实请求报出新占用，避免旧值滞留触发误压或界面停在 98%
      if (body?.category === "compact_ok") this.ctxTokens = 0;
      this.applyNotice(body, event.at, event.commandId);
    }
    else if (event.type === "session-updated" && body && typeof body === "object") {
      this.applySessionUpdated(body);
    }
    else if (event.type === "approval-requested") this.pending.push(pendingView(event.approvalRequestId, body, event.at));
    else if (event.type === "usage" && body && typeof body === "object") {
      this.applyUsage(body, true);
    }
    else if (["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type) && isTurn) {
      this.turn = "idle"; this.turnStartedAt = 0; this.turnCommandId = undefined; this.pending = []; this.partial = ""; this.pendingAskEcho = null;
      // 这一轮怎么结束的：带稳定 commandId 与原因，让前端/移动端无需靠「没有正文+有错误」猜终态（规则 9）
      this.turnEnds.push({ type: event.type, at: event.at, ...(event.commandId ? { commandId: event.commandId } : {}), ...(typeof event.reason === "string" && event.reason ? { reason: event.reason } : {}) }); if (this.turnEnds.length > 200) this.turnEnds.shift();
      // 失败必须看得见（规则 9）。以前这里只把 turn 拨回 idle：一条 failed 的 run 在界面上等于什么都
      // 没发生——用户那条消息（来自 command journal 的投影）孤零零挂着，没有回复也没有解释。
      // 已经有 provider-notice 讲过原因的不重复说；interrupted 是用户自己按的，不用解释。
      if ((event.type === "failed" || event.type === "unknown-outcome") && !this.explained.has(event.commandId)) {
        const reason = typeof event.reason === "string" ? event.reason : "", exit = Number.isSafeInteger(event.exitCode) ? `（exit ${event.exitCode}）` : "";
        // 跑了半天才死的（已经出过消息）不能说「没跑起来」：用户会去查启动参数，而真相是进程中途被杀（exit 143 = SIGTERM）
        const text = reason === "provider_busy" ? "⚠️ 这条没送到 agent：上一轮还没释放会话（消息已放回队列重发）"
          : event.type === "unknown-outcome" ? `⚠️ 这一轮结局未知${reason ? `：${reason}` : ""}——按原 commandId 查证后再决定重发`
          : reason === "provider_result_error" ? `⚠️ ${PROVIDER_LABEL[this.session.providerId]} 执行失败，未返回可显示的原因。请检查账号和模型设置后重试。`
          : `⚠️ ${this.progressed.has(event.commandId) ? "这一轮中途退出" : "这一轮没跑起来"}${reason ? `：${reason}` : ""}${exit}`;
        this.messages.push({ role: "system", name: "error", text, ts: event.at });
      }
      if (event.type === "completed") {
        const stderrs = this.turnStderr.get(event.commandId);
        if (stderrs) {
          for (const entry of stderrs) {
            entry.msg.name = "warning";
            entry.msg.text = entry.detail;
          }
        }
      }
      this.turnStderr.delete(event.commandId);
      this.progressed.delete(event.commandId);
    }
    else if (["completed", "failed"].includes(event.type) && command?.kind === "approval-response") this.pending = this.pending.filter((p: any) => p.requestId !== command.approvalRequestId);
  }
  /** message-completed 完整展开成 legacy 形状的多条消息。原实现只取 body.text，
   *  thinking/工具行/工具报错/codex 的命令执行全被丢——「控制台比终端少内容」的根源。 */
  private applyMessage(body: any, at: string, commandId = ""): void {
    if (!body || typeof body !== "object") {
      const text = typeof body === "string" ? body : "";
      if (this.pendingAskEcho && this.pendingAskEcho.commandId === commandId && isAgyAskFallbackText(text, this.pendingAskEcho.rawInput)) {
        this.pendingAskEcho = null; this.partial = ""; return;
      }
      this.pendingAskEcho = null;
      if (text) this.messages.push({ role: "assistant", text: text.slice(0, this.messageTextLimit), ts: at });
      this.partial = ""; return;
    }
    if (this.pendingAskEcho) {
      const textOnly = (!Array.isArray(body.tools) || !body.tools.length)
        && (!Array.isArray(body.thinking) || !body.thinking.length)
        && body.role !== "tool" && body.role !== "tool-result" && body.role !== "verification" && typeof body.type !== "string";
      if (textOnly && this.pendingAskEcho.commandId === commandId && isAgyAskFallbackText(typeof body.text === "string" ? body.text : "", this.pendingAskEcho.rawInput)) {
        this.pendingAskEcho = null; this.partial = ""; return;
      }
      this.pendingAskEcho = null;
    }
    // 工具报错（adapter 既有 payload：{role:"tool",error:true,content[],callId?,toolName?,outcome?,exitCode?,editedPaths?}）
    if (body.role === "tool" && body.error) {
      const txt = (Array.isArray(body.content) ? body.content.map(flatContent).join("\n") : flatContent(body.content)).trim();
      const images = contentImageUrls(body.content).filter((url) => /^\/api\/agent-image\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/[a-f0-9]{16}\.(?:png|jpg|webp|gif)$/.test(url)).slice(0, 8);
      const toolName = typeof body.toolName === "string" && body.toolName.trim() ? body.toolName.trim().slice(0, 40) : "";
      const callId = typeof body.callId === "string" && body.callId.trim() ? body.callId.trim().slice(0, 128) : "";
      const rawOutcome = typeof body.outcome === "string" ? body.outcome : "";
      const outcome: ToolOutcome = rawOutcome === "denied" || rawOutcome === "partial" || rawOutcome === "unknown" ? rawOutcome : "error";
      const exitCode = typeof body.exitCode === "number" && Number.isInteger(body.exitCode) ? body.exitCode : undefined;
      const editedPaths: string[] = Array.isArray(body.editedPaths)
        ? [...new Set<string>(body.editedPaths.filter((p: unknown): p is string => typeof p === "string" && !!p.trim()).map((p: string) => p.trim().slice(0, 300)))].slice(0, 40)
        : [];
      const prefix = outcome === "denied" ? "⛔" : "⚠️";
      const name = toolName ? `${prefix} ${toolName}` : outcome === "denied" ? "⛔ 已拒绝" : "⚠️ 出错";
      // 显式带身份/状态或内容为空的错误绝不静默丢弃（规则 9）；仅纯老格式空 payload 保持不造噪音
      const hasStructuredMeta = Boolean(toolName || callId || rawOutcome || exitCode !== undefined || editedPaths.length);
      if (txt || images.length || hasStructuredMeta) {
        this.messages.push({
          role: "tool",
          name,
          ...(toolName ? { toolName } : {}),
          ...(callId ? { callId } : {}),
          outcome,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(editedPaths.length ? { editedPaths } : {}),
          text: txt ? txt.slice(0, 500) : images.length ? `🖼 图片 ×${images.length}` : "工具失败，未返回详情",
          ...(images.length ? { images } : {}),
          ts: at,
        });
      }
      return;
    }
    // 成功工具结果（payload：{role:"tool-result",results:[{callId?,name,content,outcome?,exitCode?,editedPaths?,images?}]}）
    if (body.role === "tool-result" && Array.isArray(body.results)) {
      for (const r of body.results.slice(0, 20)) {
        const txt = String(r?.content ?? "").trim();
        // 图片 URL 只放行我们自己的仓路径——payload 虽来自可信 adapter，磁盘一律当外部输入
        const images = Array.isArray(r?.images) ? r.images.filter((u: unknown): u is string => typeof u === "string" && u.startsWith("/api/agent-image/")).slice(0, 8) : [];
        const editedPaths: string[] = Array.isArray(r?.editedPaths)
          ? [...new Set<string>(r.editedPaths.filter((p: unknown): p is string => typeof p === "string" && !!p.trim()).map((p: string) => p.trim().slice(0, 300)))].slice(0, 40)
          : [];
        if (!txt && !images.length && !editedPaths.length) continue;
        const callId = typeof r?.callId === "string" && r.callId.trim() ? r.callId.trim().slice(0, 128) : "";
        const toolName = typeof r?.name === "string" && r.name.trim() ? r.name.trim().slice(0, 40) : "";
        const exitCode = typeof r?.exitCode === "number" && Number.isInteger(r.exitCode) ? r.exitCode : undefined;
        const outcome: ToolOutcome | undefined = r?.outcome === "ok" || r?.outcome === "unknown" ? r.outcome : undefined;
        this.messages.push({
          role: "tool",
          name: txt || editedPaths.length ? `↳ ${toolName || "结果"}` : "image",
          ...(toolName ? { toolName } : {}),
          ...(callId ? { callId } : {}),
          ...(outcome ? { outcome } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(editedPaths.length ? { editedPaths } : {}),
          text: txt ? txt.slice(0, 2000) : editedPaths.length ? editedPaths.join("\n").slice(0, 2000) : `🖼 图片 ×${images.length}`,
          ts: at,
          ...(images.length ? { images } : {}),
        });
      }
      return;
    }
    // 验证结论（按 tool_use_id / callId 配好的：哪条测试命令、退出码可不可信、通过没有）
    if (body.role === "verification" && Array.isArray(body.results)) {
      for (const v of body.results.slice(0, 20)) {
        if (!v || typeof v.label !== "string") continue;
        const ok = v.ok === true ? true : v.ok === false ? false : null;
        const scope = typeof v.scope === "string" && v.scope ? v.scope.slice(0, 80) : v.label.slice(0, 40);
        const callId = typeof v.callId === "string" && v.callId.trim() ? v.callId.trim().slice(0, 128) : "";
        this.messages.push({ role: "tool", name: "验证", ...(callId ? { callId } : {}), text: String(v.command || v.label).slice(0, 200), ts: at, verify: { label: v.label.slice(0, 40), scope, ok, trust: String(v.trust || "") } });
      }
      return;
    }
    // codex 泛型 item（{role,type,item}）：命令执行/文件改动/搜索/思考/计划
    if (typeof body.type === "string" && body.item && typeof body.item === "object") { this.applyCodexItem(body.role, body.type, body.item, at); return; }
    // claude / agy assistant 帧：thinking[] + text + tools[]（截断与 legacy push 一致）
    for (const think of Array.isArray(body.thinking) ? body.thinking : []) if (typeof think === "string" && think.trim()) this.messages.push({ role: "thinking", text: think.slice(0, 2000), ts: at });
    const text = typeof body.text === "string" ? body.text : String(body.text ?? this.partial);
    const rawTools = (Array.isArray(body.tools) ? body.tools : []).filter((tool: any) => tool && typeof tool.name === "string");
    const askTools: any[] = [], otherTools: any[] = [];
    for (const tool of rawTools) {
      if (tool.name === "AskUserQuestion" || tool.name === "ask_question") {
        const toolId = typeof tool.id === "string" && tool.id.trim() ? tool.id.trim() : "";
        // agy acp 在用户下一轮作答时会补发上一轮 ask_question 的 tool_call_update(completed)，按稳定 toolId 去重
        if (toolId && this.seenAskToolIds.has(toolId)) continue;
        if (toolId) {
          if (this.seenAskToolIds.size >= 2000) this.seenAskToolIds.clear();
          this.seenAskToolIds.add(toolId);
        }
        askTools.push(tool);
      } else {
        otherTools.push(tool);
      }
    }
    const pushToolCall = (tool: any) => {
      const callId = typeof tool.id === "string" && tool.id.trim() ? tool.id.trim().slice(0, 128) : "";
      this.messages.push({
        role: "tool",
        name: tool.name,
        toolName: tool.name,
        ...(callId ? { callId } : {}),
        text: toolBrief(tool.input),
        ts: at,
      });
    };
    if (askTools.length) {
      // 同帧既有后台小工具（如 TodoWrite）又有提问时，后台工具先入过程，正文紧贴提问卡留在主对话
      for (const tool of otherTools) pushToolCall(tool);
      if (text.trim()) this.messages.push({ role: "assistant", text: text.slice(0, this.messageTextLimit), ts: at });
      for (const tool of askTools) {
        const questions = normalizeAskQuestions(tool.input);
        const toolId = typeof tool.id === "string" && tool.id.trim() ? tool.id.trim().slice(0, 128) : `ask-${this.messages.length}-${at}`;
        this.messages.push({
          role: "tool",
          name: "AskUserQuestion",
          text: questions ? formatAskToolBrief(questions) : toolBrief(tool.input),
          ...(questions ? { askUser: { id: toolId, questions } } : {}),
          ts: at,
        });
        this.pendingAskEcho = { commandId, rawInput: tool.input };
      }
    } else {
      if (text.trim()) this.messages.push({ role: "assistant", text: text.slice(0, this.messageTextLimit), ts: at });
      for (const tool of otherTools) pushToolCall(tool);
    }
    this.partial = "";
  }
  private applyCodexItem(role: unknown, kind: string, item: any, at: string): void {
    if (role === "plan") {
      const raw = item.items ?? item.plan ?? item.todos;
      // 归一化成 legacy {text,status}：todo_list 给 {text,completed}、plan_update 给 {step,status}，
      // web 的 plan-box 和安卓的 PlanStrip 都只认 text/status（原样透传会进度恒 0、文本全空）
      if (Array.isArray(raw)) this.plan = raw.filter((p: any) => p && typeof p === "object").map((p: any) => ({
        text: String(p.text ?? p.step ?? "").slice(0, 200),
        status: typeof p.status === "string" ? p.status : p.completed === true ? "completed" : "pending",
      }));
      return;
    }
    if (role === "thinking") { const t = String(item.text ?? "").trim(); if (t) this.messages.push({ role: "thinking", text: t.slice(0, 2000), ts: at }); return; }
    if (role !== "tool") return;
    const callId = typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 128) : "";
    if (kind === "command_execution") {
      const cmd = String(item.command ?? "").replace(/\s+/g, " ").slice(0, 200), out = String(item.aggregated_output ?? "").trim().slice(0, 1600);
      const hasExit = Number.isFinite(item.exit_code);
      const failed = hasExit && item.exit_code !== 0;
      const exit = failed ? `\n(exit ${item.exit_code})` : "";
      const outcome: ToolOutcome = !hasExit ? "unknown" : failed ? "error" : "ok";
      if (cmd || out || failed) {
        this.messages.push({
          role: "tool",
          name: failed ? "⚠️ $" : "$",
          toolName: "$",
          ...(callId ? { callId } : {}),
          outcome,
          ...(hasExit ? { exitCode: item.exit_code } : {}),
          text: `${cmd}${out ? `\n${out}` : ""}${exit}` || `exit ${item.exit_code}`,
          ts: at,
        });
      }
      // 验证类命令：codex 直接给 exit_code，同一套可信度规则（管道 / || true 吞掉的不下结论）
      const v = hasExit ? classifyVerifyCommand(item.command) : null;
      if (v) this.messages.push({ role: "tool", name: "验证", ...(callId ? { callId } : {}), text: cmd, ts: at, verify: { label: v.label, scope: v.scope, ok: verifyOutcome(v.trust, item.exit_code === 0), trust: v.trust } });
      return;
    }
    if (kind === "file_change") {
      const changeList = Array.isArray(item.changes) ? item.changes : [];
      const changes = changeList.map((c: any) => `${c?.kind ?? ""} ${c?.path ?? ""}`.trim()).filter(Boolean).join("\n");
      const editedPaths: string[] = [...new Set<string>(changeList.map((c: any) => (typeof c?.path === "string" ? c.path.trim() : "")).filter((p: string) => !!p).map((p: string) => p.slice(0, 300)))].slice(0, 40);
      this.messages.push({
        role: "tool",
        name: "✎ 文件",
        toolName: "✎ 文件",
        ...(callId ? { callId } : {}),
        outcome: "ok",
        ...(editedPaths.length ? { editedPaths } : {}),
        text: (changes || JSON.stringify(item).slice(0, 500)),
        ts: at,
      });
      return;
    }
    if (kind === "web_search") {
      this.messages.push({ role: "tool", name: "🔎 搜索", toolName: "🔎 搜索", ...(callId ? { callId } : {}), outcome: "ok", text: String(item.query ?? "").slice(0, 200), ts: at });
      return;
    }
    if (kind === "mcp_tool_call") {
      const invocation = item.invocation && typeof item.invocation === "object" ? item.invocation : item;
      const server = String(invocation.server ?? item.server ?? "").slice(0, 60), tool = String(invocation.tool ?? item.tool ?? item.name ?? "MCP").slice(0, 80);
      const name = [server, tool].filter(Boolean).join("/") || "MCP";
      const isErr = item.status === "failed" || Boolean(item.error);
      if (isErr) {
        let errDetail = typeof item.error === "string" ? item.error
          : item.error && typeof item.error === "object" && typeof item.error.message === "string" ? item.error.message
          : typeof item.error === "object" && item.error ? JSON.stringify(item.error) : "";
        // MCP 的业务拒绝可能只有 status=failed，原因在 result.content 里，error 为 null。
        if (!errDetail.trim()) {
          const part = codexMcpOutputParts(item.result).find((p) => p.type === "text" && p.text.trim());
          if (part?.type === "text") errDetail = part.text;
        }
        this.messages.push({
          role: "tool",
          name: `⚠️ ${name}`,
          toolName: name,
          ...(callId ? { callId } : {}),
          outcome: "error",
          text: (errDetail.trim() || "工具失败，未返回详情").slice(0, 500),
          ts: at,
        });
        return;
      }
      const parts = codexMcpOutputParts(item);
      let projected = false;
      for (const part of parts) {
        if (part.type === "image") { this.messages.push({ role: "tool", name: "image", ...(callId ? { callId } : {}), text: "🖼 图片 ×1", images: [part.url], ts: at }); projected = true; }
        else if (part.text.trim()) { this.messages.push({ role: "tool", name: `↳ ${name}`, toolName: name, ...(callId ? { callId } : {}), outcome: "ok", text: part.text.slice(0, 2000), ts: at }); projected = true; }
      }
      if (projected) return;
    }
    this.messages.push({ role: "tool", name: kind, toolName: kind, ...(callId ? { callId } : {}), text: JSON.stringify(item).slice(0, 500), ts: at });  // mcp_tool_call 等：有界兜底展示
  }
  /** provider-notice 透出为 system 消息——限流/登录过期/压缩中/压缩失败/stderr。
   *  「用户对着死寂的会话不知道撞了限流」是 SELF.md 点名的血泪，投影层不许再吞。 */
  private applyNotice(body: any, at: string, commandId?: string): void {
    if (!body || typeof body !== "object" || typeof body.category !== "string") return;
    // 旧 Runner 已把启动提示写进 journal。按原始行处理，避免截断或合并空白后误删真正的诊断。
    let diagnostic = noticeDiagnostic(body);
    if (this.session.providerId === "codex" && body.source === "stderr") {
      // 失败轮保留原始工具日志供排查，旧 Runner 也可能给它打了限流标签。纯工具日志不能解释退出原因。
      const withoutTools = stripCodexToolRouter(diagnostic);
      if (withoutTools !== diagnostic && !withoutTools.trim()) {
        this.messages.push({ role: "system", name: "warning", text: formatCodexToolWarning(diagnostic), ts: at });
        return;
      }
      // Codex 仅在 turn.completed 后把普通 stderr 标为 provider_warning。失败轮和结构化错误照实显示。
      const stderr = stripCodexStdinHint(withoutTools);
      const remaining = body.category === "provider_warning" ? stripCodexModelRefreshTimeout(stderr) : stderr;
      if (remaining !== diagnostic && !remaining.trim()) return;
      diagnostic = remaining;
    }
    const detail = safeNoticeDetail(diagnostic).replace(/\s+/g, " ").trim();
    // 空详情的 api_error 是旧 adapter 把未知 status 帧误标出来的（历史 journal 里还躺着一批）——
    // 没有任何可给用户看的内容，渲染出来只会让人以为坏了。真错误（限流/掉登录/带信息的
    // api_error）都有 detail，照常透出
    if (body.category === "api_error" && !detail) return;
    // Provider 自己的非致命警告（codex 的 item.type=error：config.toml 里有不认识的键、WebSocket 退回 HTTPS…）：
    // 本轮照常往下跑。它不能算「这一轮为什么失败」的解释——以前算，本轮真挂了时「这一轮没跑起来」那行被它顶掉，
    // 用户只看得见一条配置警告，以为就是它把任务弄坏了（2026-10-17 实撞：exit 143 被一条配置警告盖住）。
    // codex exec 每轮一个新进程、每轮重报一遍（还连报两遍）：同一会话同一条只显示一次，和 CLI 自己的界面一致。
    const bg = body.category === "background_task", bgCurrent = bg && /^后台任务 \S+ → /.test(detail);
    const warning = body.category === "provider_warning" || (bg && !bgCurrent);
    if (body.category === "provider_warning") { if (this.warned.has(detail)) return; this.warned.add(detail); }
    const pendingQuestionTextOnlyMsg = "⚠️ 当前有未回答的提问卡，Antigravity 暂不支持带图片回答；请先在上方卡片选择或用纯文字回复，再发送图片";
    const isPendingQuestionImgErr = /images\s+can['’]t\s+answer\s+the\s+agent['’]s\s+pending\s+question/i.test(detail);
    const map: Record<string, string> = {
      compacting: "⏳ 正在压缩上下文（/compact）…",
      compact_ok: "✅ 上下文已压缩",
      compact_failed: `⚠️ 压缩失败${detail ? `：${detail}` : ""}`,
      rate_limited: `⚠️ 撞到限流${detail ? `：${detail}` : ""}`,
      auth_expired: `⚠️ 登录过期${detail ? `：${detail}` : ""}`,
      pending_question_text_only: pendingQuestionTextOnlyMsg,
      api_error: isPendingQuestionImgErr ? pendingQuestionTextOnlyMsg : `⚠️ ${detail}`,
      stderr: `⚠️ stderr: ${detail}`,
      provider_warning: `⚠️ ${PROVIDER_LABEL[this.session.providerId] ?? this.session.providerId} 警告（本轮照常继续）：${detail || "provider 警告"}`,
      lock_conflict: `⚠️ 会话被另一个进程占用，本轮没跑起来${detail ? `：${detail}` : ""}\n多半是终端里还开着同一个会话（codex resume / claude --resume），先退出它再续聊`,
      resume_not_found: `⚠️ 找不到可恢复的会话${detail ? `：${detail}` : ""}`,
      // 后台任务（agent 自己起的后台 shell / 子代理）的状态变化：本轮跑着的那些，agent 自己收得到通知、自己接着处理——
      // 测试跑挂了（→ failed）是它的活，不是这一轮挂了。以前一律标 error：前端画成失败红条带「重试」，
      // 点了就把人那条消息原样再发一遍（2026-11-06 实撞：会话还在跑，重试白跑一轮）。现在：本轮的标 name=background、不带 ⚠️，
      // 三端切段把它放进过程，但仍当分界（汇报前 agent 那句「已在后台跑」留在主对话）；
      // 上一轮遗留的、以及 adapter 判的「一直不汇报 / 结束了没汇报」要让人看见（agent 承诺的事可能落空了），标 warning——都不解释本轮失败
      background_task: bgCurrent ? (detail || "后台任务状态变更") : `⚠️ ${detail || "后台任务状态变更"}`,
      background_waiting: `⏳ ${detail || "后台子代理在跑，跑完会自动汇报"}`,
      fork_waiting: `⏳ ${detail || "原会话本轮还在进行，等它这一轮结束再分叉（原会话不受影响）"}`,
      run_rejected: `⚠️ 这一轮没跑起来${body.reason ? `（${body.reason}）` : ""}${detail ? `：${detail}` : ""}`,
    };
    // 查不到就兜底原样透出：分类表永远追不上 provider 新增的错误，而「有错误却什么都不显示」
    // 正是这个函数存在的理由。2026-08-24 实撞：lock_conflict 不在表里，用户只看到「失败 1」。
    const text = map[body.category] ?? (detail ? `⚠️ ${body.category}：${detail}` : "");
    if (!text) return;
    const informational = ["compacting", "compact_ok", "background_waiting", "fork_waiting"].includes(body.category);
    if (commandId && !informational && !warning && !bgCurrent) this.explained.add(commandId);
    const last = this.messages[this.messages.length - 1];
    // 仅在同一轮（同一 commandId）内对连续重复/包含的系统提示去重：
    // 用户消息是在投影完事件后才按时间戳合并进 messages 的，若跨 commandId 去重，后续轮次再次撞上同一错误
    // （如 worktree 已清理的 cwd 报错、重复限流）会被静默吞掉，用户消息下面一片空白（2026-12-14 实撞）。
    const sameCommand = !!this.lastNotice && this.lastNotice.msg === last && this.lastNotice.commandId === commandId;
    const name = informational ? undefined : bgCurrent ? "background" : warning ? "warning" : "error";
    if (last && last.role === "system" && sameCommand && last.name === name) {
      const cleanPrev = last.text.replace(/^[⚠️⏳✅]\s*/, "");
      const cleanCur = text.replace(/^[⚠️⏳✅]\s*/, "");
      if (cleanPrev === cleanCur || (detail && (cleanPrev.includes(detail) || detail.includes(cleanPrev)))) {
        return;
      }
    }
    const msg: DevMsg = { role: "system", ...(name ? { name } : {}), text, ts: at };
    this.messages.push(msg);
    this.lastNotice = { msg, commandId };
    if (body.category === "stderr" && commandId) {
      const list = this.turnStderr.get(commandId) ?? [];
      list.push({ msg, detail: /codex_core::tools::router:/i.test(diagnostic) ? formatCodexToolWarning(diagnostic) : `⚠️ stderr 诊断（本轮已完成）：${detail}` });
      this.turnStderr.set(commandId, list);
    }
  }
  state() { return { messages: structuredClone(this.messages), turnEnds: structuredClone(this.turnEnds), turn: this.turn, alive: this.turn === "running", partial: this.partial, pending: structuredClone(this.pending), resume: null, backend: this.session.providerId, providerId: this.session.providerId, control: this.session.control, queued: [], plan: structuredClone(this.plan), tokens: structuredClone(this.tokens), lastActivityAt: this.lastActivityAt, ...(this.turn === "running" && this.turnStartedAt ? { turnStartedAt: this.turnStartedAt } : {}), ...(this.awaitingBackground ? { awaitingBackground: true } : {}), ...(this.commands ? { commands: [...this.commands] } : {}), ...(this.model ? { model: this.model } : {}), ...(this.ctxTokens ? { ctxTokens: this.ctxTokens } : {}), ...(this.ctxWindow ? { ctxWindow: this.ctxWindow } : {}) }; }
}

export { expandCodexHome } from "../../sessions/provider-home.ts";
export function inputForRunner(dataRoot: string, session: SessionRecord, input: SessionInput, access: KernelGrantedAccess = session.access ?? "workspace", extraDirs: string[] = session.extraDirs ?? []) {
  const options = session.providerId !== "codex" ? { access: access === "bypass" || access === "full-access" ? "bypass" : "standard", extraDirs, ...(session.model ? { model: session.model } : {}), ...(session.effort ? { effort: session.effort } : {}) }
    : { access: access === "full-access" || access === "bypass" ? "full-access" : "workspace-write", extraDirs, home: session.providerHome ? { kind: "path", path: expandCodexHome(session.providerHome) } : { kind: "default" }, ...(session.model ? { model: session.model } : {}), ...(session.effort ? { effort: session.effort } : {}) };
  const images = (input.images ?? []).map((image) => ({ mediaType: image.media_type, blob: stageRunnerAttachment(dataRoot, image.data) }));
  // 分叉还没兑现（没有自己的 nativeRef）：首轮 start-run 带上原会话 ref，由 adapter 分叉出新的原生会话
  const forkFrom = !session.nativeRef && session.fork?.pending ? session.fork.originNativeRef : undefined;
  const initial = forkFrom && session.providerId === "codex" ? readInitialHistorySnapshot(dataRoot, session.id) : null;
  const forkServiceTier = initial && initial.nativeRef === forkFrom && initial.sessionId === session.id && initial.providerId === "codex"
    ? codexServiceTier(initial.forkServiceTier) : undefined;
  return { text: input.text, images, cwd: session.cwd, options, ...(session.workflowAttemptId ? { workflowAttemptId: session.workflowAttemptId } : {}), ...(session.nativeRef ? { nativeRef: session.nativeRef } : {}), ...(forkFrom ? { forkFrom } : {}), ...(forkServiceTier ? { forkServiceTier } : {}) };
}

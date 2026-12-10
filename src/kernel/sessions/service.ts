import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { SessionRepository, SessionRepositoryError, type SessionProviderId, type SessionRecord } from "../../sessions/repository.ts";
import { readRunJournalStrict, reduceRuns } from "../../runs/repository.ts";
import { parseSessionMigrationMode, type KernelGrantedAccess, type KernelSessionDto, type KernelSessionGrants, type KernelSessionState, type SessionInput, type SessionMutationResult, type SessionService } from "./contracts.ts";
import { expandCodexHome,inputForRunner, durableRunnerReceipt, matchesRunnerIdentity, runnerCommandEvents, runnerCommandRecord, KernelMutationError, KernelSessionPolicyError, projectRunnerEvent, PROVIDER_CAPABILITIES, RunnerAgentStateProjector, RunnerSessionConsumer, validateDirectoryGrant, type RunnerCommandReceipt } from "./runner-consumer.ts";
import { createBreaker } from "../../heartbeat-breaker.ts";
import { archivedSessionEventsSignature, grewInPlace, readArchivedSessionEvents, RunnerCommandJournal, RunnerEventJournal, type RunnerCommandRecord, type RunnerEventRecord } from "../../runner/journals.ts";
import { bridgeCommandDisposition, SessionRunnerBridgeStore, type BridgeCommand } from "./bridge-store.ts";
import { mergeQueued, parseQueued, SessionInputQueueStore, type QueuedView } from "./input-queue.ts";
import { cfg,log } from "../../util.ts";
import { clearInitialHistory, initialHistorySignature, readInitialHistory, readInitialHistorySnapshot, writeInitialHistory } from "./initial-history.ts";
import { buildCodexResumeCommand } from "../../sessions/provider-home.ts";
import { commandSessionImages } from "./session-images.ts";
import { ROLE_CONTEXT_TAG, roleContextNotice, splitEnvelopes, splitRoleContext, stripRoleContext } from "../../role-context.ts";
import { hasShareContextEnvelope, wrapShareContext } from "../../share-envelope.ts";
import { decisionsNotice } from "../approval/notice-envelope.ts";
import { takeTurnNotices } from "./turn-notices.ts";
import { preSnapshot, recordTurnSnapshot } from "../../turn-snapshots.ts";
import { validateImageInputs } from "../../image-input.ts";
import { assertProviderOptions, defaultCodexModel } from "../../session-options.ts";
import type { RememberChoice } from "../../approval.ts";
import { approveAllGranted } from "./approval-sweep.ts";
import { approvalModeOf } from "../approval/decision.ts";
import { releaseIdleAgyPresence, type AgyLockReleaseOptions } from "../../agy-sessions.ts";
// 会话投影的 pending[] 从 Decision 来：按数据根单例，和审批入口共享同一份 DecisionStore（投影路径是同步的，所以静态引入）
import { approvalService as approvalOverlay } from "../approval/service.ts";

/** 识别纯上下文维护轮（自动 /compact 或无图手打 /compact [指令]）：不改写任务终态/endedAt，不吞掉业务通知或打快照。 */
export function isCompactMaintenanceTurn(text: string, images?: readonly unknown[], clientMutationId?: string): boolean {
  if (clientMutationId?.startsWith("compact:")) return true;
  return !(images && images.length > 0) && /^\/compact(?:\s|$)/.test(text.trim());
}

/** 挂起等后台任务汇报的 run（commandId）。只在内存：daemon 重启后不认识就当忙，退回排队，不会更糟 */
const HELD_COMMANDS = new Set<string>();
function heldNotice(dataRoot: string, event: RunnerEventRecord): boolean {
  try { const raw = new RunnerEventJournal(dataRoot).readPayload(event); return !!raw && JSON.parse(raw)?.category === "background_waiting"; } catch { return false; }
}

export type SessionMigrationMode = "off" | "runner";
/** 分叉时拷进新会话界面的历史上限：只影响显示，原生上下文由 Provider 完整分叉 */
const FORK_HISTORY_LIMIT = 2_000;
export interface SessionServiceOptions { mode?: SessionMigrationMode; roots?: string[]; taskIds?: string[]; agyLockRelease?: AgyLockReleaseOptions; }
const ACTIVE_SESSION_CONSUMERS = new Map<string, Promise<void>>();
const ACTIVE_TURN_SUBMISSIONS = new Map<string, Promise<SessionMutationResult>>();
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
/** 每会话同一时刻只跑一个 flush：漏掉的触发会被下一次轮询/下一轮收尾再叫起来 */
const ACTIVE_QUEUE_DRAINS = new Map<string, Promise<void>>();
/** 会话状态缓存条数。以前 32——生产 100+ 个会话，侧栏一次 states(all) 就把它整个抖掉，"热"调用和冷调用一样慢。 */
export const SESSION_STATE_CACHE_LIMIT=256;
/** 常驻投影器条数（每个持有该会话全部消息，大会话几 MB）；输入 blob 缓存上限（命令文本，很小）。 */
const PROJECTION_CACHE_LIMIT=64,INPUT_CACHE_LIMIT=5000;
/** 磁盘投影快照：中大会话（>=100 事件）空闲/终态时持久化投影结果，冷读/重启后 signature 一致直接命中，避免同步重放上万个 payload blob。 */
export const DISK_PROJECTION_MIN_EVENTS = 100;
const DISK_PROJECTION_VERSION = 2;
function diskProjectionFile(dataRoot: string, sessionId: string): string {
  const key = new Bun.CryptoHasher("sha256").update(sessionId).digest("hex");
  return join(dataRoot, "runner", "projection-cache", `${key}.json`);
}
function readDiskProjection(dataRoot: string, sessionId: string, signature: string): KernelSessionState | null {
  const file = diskProjectionFile(dataRoot, sessionId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { v?: number; signature?: string; state?: KernelSessionState };
    if (parsed?.v !== DISK_PROJECTION_VERSION || parsed.signature !== signature || !parsed.state || !Array.isArray(parsed.state.messages)) return null;
    return parsed.state;
  } catch {
    return null;
  }
}
function writeDiskProjection(dataRoot: string, sessionId: string, signature: string, state: KernelSessionState): void {
  try {
    const file = diskProjectionFile(dataRoot, sessionId);
    const dir = join(dataRoot, "runner", "projection-cache");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: DISK_PROJECTION_VERSION, signature, state }), { mode: 0o600 });
    try { renameSync(tmp, file); } catch { try { unlinkSync(tmp); } catch {} }
  } catch { /* 派生缓存写失败不影响主路径 */ }
}
function runnerJournalSignature(dataRoot:string):string{return["events.jsonl","commands.jsonl"].map(name=>{try{const st=statSync(join(dataRoot,"runner",name));return`${st.size}:${st.mtimeMs}`;}catch{return"0:0";}}).join("|");}
export type RunnerSnapshot={journal:RunnerEventJournal;events:RunnerEventRecord[];commands:Map<string,RunnerCommandRecord>;commandsBySession?:Map<string,RunnerCommandRecord[]>;approvalsBySession?:Map<string,{requestId:string;at:string}[]>;signature:string;bySession:Map<string,RunnerEventRecord[]>};
function bucketBySession(events:readonly RunnerEventRecord[]):{bySession:Map<string,RunnerEventRecord[]>;approvalsBySession:Map<string,{requestId:string;at:string}[]>}{const bySession=new Map<string,RunnerEventRecord[]>(),approvalsBySession=new Map<string,{requestId:string;at:string}[]>();for(const event of events){const list=bySession.get(event.sessionId);if(list)list.push(event);else bySession.set(event.sessionId,[event]);if(event.type==="approval-requested"&&typeof event.approvalRequestId==="string"){const reqs=approvalsBySession.get(event.sessionId);const item={requestId:event.approvalRequestId,at:String(event.at??"")};if(reqs)reqs.push(item);else approvalsBySession.set(event.sessionId,[item]);}}return{bySession,approvalsBySession};}
function bucketCommandsBySession(commands:Iterable<RunnerCommandRecord>):Map<string,RunnerCommandRecord[]>{const map=new Map<string,RunnerCommandRecord[]>();for(const command of commands){const list=map.get(command.sessionId);if(list)list.push(command);else map.set(command.sessionId,[command]);}return map;}
type CachedStableSnapshot = {
  fileSig: string;
  eventsToken: string;
  commandsToken: string;
  eventCount: number;
  commandCount: number;
  lastEventId: string;
  lastCommandId: string;
  snapshot: RunnerSnapshot;
};
const stableSnapshotCache = new Map<string, CachedStableSnapshot>();
export function clearStableRunnerSnapshotCache(dataRoot?: string): void {
  if (dataRoot === undefined) stableSnapshotCache.clear();
  else stableSnapshotCache.delete(dataRoot);
}
function extendSessionBuckets(
  prev: RunnerSnapshot,
  events: readonly RunnerEventRecord[],
  fromIndex: number,
): { bySession: Map<string, RunnerEventRecord[]>; approvalsBySession: Map<string, { requestId: string; at: string }[]> } {
  if (fromIndex >= events.length) {
    return { bySession: prev.bySession, approvalsBySession: prev.approvalsBySession ?? new Map() };
  }
  // Copy-on-write 增量分桶：只对本次有新事件的 1~2 个 session 浅拷贝小数组，其余数百个未变 session 复用原数组引用，
  // 绝不重扫全量历史事件，避免高内存压力下触发大面积换页。
  const bySession = new Map(prev.bySession);
  const approvalsBySession = new Map(prev.approvalsBySession ?? []);
  const touchedSessions = new Set<string>(), touchedApprovals = new Set<string>();
  for (let i = fromIndex; i < events.length; i++) {
    const event = events[i]!;
    let list = bySession.get(event.sessionId);
    if (!touchedSessions.has(event.sessionId)) {
      list = list ? [...list] : [];
      bySession.set(event.sessionId, list);
      touchedSessions.add(event.sessionId);
    }
    list!.push(event);
    if (event.type === "approval-requested" && typeof event.approvalRequestId === "string") {
      let reqs = approvalsBySession.get(event.sessionId);
      if (!touchedApprovals.has(event.sessionId)) {
        reqs = reqs ? [...reqs] : [];
        approvalsBySession.set(event.sessionId, reqs);
        touchedApprovals.add(event.sessionId);
      }
      reqs!.push({ requestId: event.approvalRequestId, at: String(event.at ?? "") });
    }
  }
  return { bySession, approvalsBySession };
}
function extendCommandBuckets(
  prev: RunnerSnapshot,
  cmdList: readonly RunnerCommandRecord[],
  fromIndex: number,
): { commands: Map<string, RunnerCommandRecord>; commandsBySession: Map<string, RunnerCommandRecord[]> } {
  if (fromIndex >= cmdList.length) {
    return { commands: prev.commands, commandsBySession: prev.commandsBySession ?? bucketCommandsBySession(prev.commands.values()) };
  }
  const commands = new Map(prev.commands);
  const commandsBySession = new Map(prev.commandsBySession ?? bucketCommandsBySession(prev.commands.values()));
  const touched = new Set<string>();
  for (let i = fromIndex; i < cmdList.length; i++) {
    const command = cmdList[i]!;
    commands.set(command.commandId, command);
    let list = commandsBySession.get(command.sessionId);
    if (!touched.has(command.sessionId)) {
      list = list ? [...list] : [];
      commandsBySession.set(command.sessionId, list);
      touched.add(command.sessionId);
    }
    list!.push(command);
  }
  return { commands, commandsBySession };
}
/** 一次读稳整个 runner journal（读前后指纹一致才算稳），顺手按会话分桶——批量投影/索引扫描每个会话时不必各自重扫全部事件与命令。
 *  events.jsonl / commands.jsonl 文件指纹未变时直接复用上次稳定快照；同 inode 只追加时按增量尾事件原地续算分桶，
 *  避免每次追加 1 条事件就遍历数万条冻结对象。 */
export function readStableRunnerSnapshot(dataRoot:string,afterRead?:()=>void):RunnerSnapshot{
  const cached = !afterRead ? stableSnapshotCache.get(dataRoot) : undefined;
  if (cached) {
    const sig = runnerJournalSignature(dataRoot);
    if (cached.fileSig === sig) return cached.snapshot;
  }
  let last: RunnerSnapshot | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = runnerJournalSignature(dataRoot);
    const journal = new RunnerEventJournal(dataRoot);
    const commandJournal = new RunnerCommandJournal(dataRoot);
    const events = journal.readStrict();
    const cmdList = commandJournal.readStrict();
    const eventsToken = journal.cacheToken();
    const commandsToken = commandJournal.cacheToken();
    afterRead?.();
    const after = runnerJournalSignature(dataRoot);
    const canExtendEvents = !!cached
      && grewInPlace(cached.eventsToken, eventsToken)
      && events.length >= cached.eventCount
      && (cached.eventCount === 0 || events[cached.eventCount - 1]?.eventId === cached.lastEventId);
    const canExtendCommands = !!cached
      && grewInPlace(cached.commandsToken, commandsToken)
      && cmdList.length >= cached.commandCount
      && (cached.commandCount === 0 || cmdList[cached.commandCount - 1]?.commandId === cached.lastCommandId);
    const { bySession, approvalsBySession } = canExtendEvents
      ? extendSessionBuckets(cached.snapshot, events, cached.eventCount)
      : bucketBySession(events);
    const { commands, commandsBySession } = canExtendCommands
      ? extendCommandBuckets(cached.snapshot, cmdList, cached.commandCount)
      : (() => {
        const map = new Map(cmdList.map((command) => [command.commandId, command]));
        return { commands: map, commandsBySession: bucketCommandsBySession(map.values()) };
      })();
    last = {
      journal,
      events,
      commands,
      commandsBySession,
      approvalsBySession,
      signature: `${after}|seq:${events.at(-1)?.sequence ?? 0}|events:${events.length}|commands:${commands.size}`,
      bySession,
    };
    if (before === after) {
      if (!afterRead) {
        stableSnapshotCache.set(dataRoot, {
          fileSig: after,
          eventsToken,
          commandsToken,
          eventCount: events.length,
          commandCount: cmdList.length,
          lastEventId: events.at(-1)?.eventId ?? "",
          lastCommandId: cmdList.at(-1)?.commandId ?? "",
          snapshot: last,
        });
      }
      return last;
    }
  }
  return { ...last!, signature: `unstable:${crypto.randomUUID()}:${last!.signature}` };
}
class StateLru<K,V> extends Map<K,V>{constructor(private readonly limit:number=SESSION_STATE_CACHE_LIMIT){super();}override get(key:K){const value=super.get(key);if(value!==undefined){super.delete(key);super.set(key,value);}return value;}override set(key:K,value:V){super.delete(key);super.set(key,value);while(this.size>this.limit)super.delete(this.keys().next().value!);return this;}}
type LiveProjection={projector:RunnerAgentStateProjector;holder:{commands:ReadonlyMap<string,RunnerCommandRecord>;autoCompactIds:ReadonlySet<string>};applied:number;lastEventId:string;historyKey:string;archiveKey:string;resetCommandId?:string};
export function shellQuote(value: string): string { return `'${value.replaceAll("'", `'\"'\"'`)}'`; }
/** 某个原生会话在终端里接着聊的命令：三家 CLI 各自的 resume 语法，cwd 与 CODEX_HOME 一并带上（唯一拼装处，runnerState 与谱系共用） */
export function resumeFor(s: Pick<SessionRecord, "providerId" | "cwd" | "providerHome">, nativeRef: string): { id: string; tool: string; cmd: string } {
  const cmd = s.providerId === "claude" ? `cd ${shellQuote(s.cwd)} && claude --resume ${shellQuote(nativeRef)}`
    : s.providerId === "codebuddy" ? `cd ${shellQuote(s.cwd)} && codebuddy --resume ${shellQuote(nativeRef)}`
    : s.providerId === "agy" ? `cd ${shellQuote(s.cwd)} && agy --conversation ${shellQuote(nativeRef)}`
    : s.providerId === "pi" ? `cd ${shellQuote(s.cwd)} && pi --session ${shellQuote(nativeRef)}`
    : buildCodexResumeCommand(s.cwd, nativeRef, s.providerHome || "codex");
  return { id: nativeRef, tool: s.providerId, cmd };
}

const EXTERNAL_SYNC_NAME = "external-sync";
function externalSyncKey(m: Pick<import("./types.ts").DevMsg, "role" | "text">): string {
  if (m.role !== "user" && m.role !== "assistant") return "";
  const body = stripRoleContext(m.text).replace(/\s+/g, " ").trim().slice(0, 200);
  return body ? `${m.role}\0${body}` : "";
}
/** 增量合并外部终端期间产生的新消息：按当前已投影消息做多重集合扣重，只追加 Ownward 尚没有的条目，
 *  避免原生全量 transcript 与 Runner journal 重叠产生重复气泡。无新增时返回 null。 */
export function mergeExternalHistory(
  existingProjected: readonly import("./types.ts").DevMsg[],
  existingInitial: readonly import("./types.ts").DevMsg[],
  nativeHistory: readonly import("./types.ts").DevMsg[],
): import("./types.ts").DevMsg[] | null {
  const counts = new Map<string, number>();
  for (const m of existingProjected) {
    const key = externalSyncKey(m);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const added: import("./types.ts").DevMsg[] = [];
  for (const m of nativeHistory) {
    const key = externalSyncKey(m);
    if (!key) continue;
    const left = counts.get(key) ?? 0;
    if (left > 0) { counts.set(key, left - 1); continue; }
    added.push({ ...m, name: EXTERNAL_SYNC_NAME });
  }
  if (!added.length) return null;
  return [...existingInitial, ...added];
}

export class KernelSessionService implements SessionService {
  private readonly repo: SessionRepository; private readonly runner: RunnerSessionConsumer; private readonly bridge: SessionRunnerBridgeStore; private readonly queue: SessionInputQueueStore;
  private readonly stateCache = new StateLru<string, { signature: string; state: KernelSessionState }>();
  private readonly inflightStates = new Map<string, Promise<KernelSessionState>>();
  private readonly projections = new StateLru<string, LiveProjection>(PROJECTION_CACHE_LIMIT);
  private readonly archiveMemo = new StateLru<string, { archiveKey: string; events: RunnerEventRecord[] }>(PROJECTION_CACHE_LIMIT);
  private readonly inputCache = new Map<string, string | undefined>();
  private rebuilds = 0;
  private readonly historyMarkers = new Map<string, import("./types.ts").DevMsg>();
  private readonly agyLockRelease?: AgyLockReleaseOptions;
  readonly mode: SessionMigrationMode; readonly roots: string[]; readonly taskIds: string[];
  constructor(readonly dataRoot: string, options: SessionServiceOptions = {}, runner?: RunnerSessionConsumer) {
    this.repo = new SessionRepository(dataRoot); this.runner = runner ?? new RunnerSessionConsumer(dataRoot); this.bridge = new SessionRunnerBridgeStore(dataRoot); this.queue = new SessionInputQueueStore(dataRoot);
    this.mode = parseSessionMigrationMode(options.mode); this.roots = options.roots ?? []; this.taskIds = options.taskIds ?? []; this.agyLockRelease = options.agyLockRelease;
  }
  dispose():void { this.stateCache.clear(); this.projections.clear(); this.archiveMemo.clear(); this.inputCache.clear(); this.historyMarkers.clear(); }
  cacheSizeForTest():number{return this.stateCache.size;}
  projectionStatsForTest():{rebuilds:number;live:number}{return{rebuilds:this.rebuilds,live:this.projections.size};}
  private session(id: string): SessionRecord {
    const s = this.repo.getByTaskId(id) ?? this.repo.getById(id); if (!s) throw new KernelSessionPolicyError("SESSION_NOT_FOUND", `Session 不存在: ${id}`);
    if (this.mode === "runner" && this.taskIds.length && ![s.id, ...s.taskIds].some((taskId) => this.taskIds.includes(taskId))) throw new KernelSessionPolicyError("SESSION_CANARY_NOT_GRANTED", "Session 未进入 Runner 灰度范围");
    return s;
  }
  private assertOperable(s: SessionRecord): void {if(s.isolated)throw new KernelSessionPolicyError("SESSION_RECORD_UNOPERABLE","历史 Codex Session 身份非法，仅供读取本地历史"); if (s.archive) throw new KernelSessionPolicyError("SESSION_ARCHIVED_READ_ONLY", "归档 Session 仅供审计和读取历史，禁止运行态操作"); }
  private pendingLegacyRunner(sessionId?: string, taskId?: string): boolean { const terminalEvents = new RunnerEventJournal(this.dataRoot).readStrict().filter((e) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(e.type)), terminals = new Map(terminalEvents.map((e) => [e.commandId, e])); for (const command of this.bridge.list(sessionId)) { const terminal = terminals.get(command.commandId); if (!command.terminal && terminal) this.bridge.advance(command.commandId, terminal.sequence, true); } const pendingBridge = this.bridge.list(sessionId).some((c) => !c.terminal && (!taskId || c.taskId === taskId)), pendingRunner = new RunnerCommandJournal(this.dataRoot).readStrict().some((c) => (!sessionId || c.sessionId === sessionId) && !terminals.has(c.commandId)); return pendingBridge || pendingRunner; }
  private legacyGuard(id: string): void { let s: SessionRecord | null = null; try { s = this.repo.getById(id) ?? this.repo.getByTaskId(id); } catch { try { if (this.pendingLegacyRunner(undefined, id)) throw new KernelSessionPolicyError("SESSION_RUNNER_DRAIN_REQUIRED", "Session 身份损坏且仍有未收敛的 Runner 命令，拒绝 legacy 写入"); } catch (error) { if (error instanceof KernelSessionPolicyError) throw error; throw new KernelSessionPolicyError("SESSION_RUNNER_JOURNAL_INVALID", "Runner journal 无法验证，拒绝 legacy 写入"); } return; } if (!s) return; this.assertOperable(s); try { if (this.pendingLegacyRunner(s.id)) throw new KernelSessionPolicyError("SESSION_RUNNER_DRAIN_REQUIRED", "Session 仍有未收敛的 Runner 命令，拒绝切回旧链写入"); } catch (error) { if (error instanceof KernelSessionPolicyError) throw error; throw new KernelSessionPolicyError("SESSION_RUNNER_JOURNAL_INVALID", "Runner journal 无法验证，拒绝 legacy 写入"); } }
  /** 调用方可能传 taskId 也可能传 Session id。接力后的 Session id（task:handoff:uuid）不在 taskIds 里：以前退回 session.id，
   *  投影层 taskIds.includes 校验必抛 SESSION_PROVIDER_DRIFT——审批投影按 Session id 自动放行因此次次「失败」又弹审批（2026-09-15 实测）。 */
  private taskId(session: SessionRecord, requestedId: string): string { return session.taskIds.includes(requestedId) ? requestedId : (session.taskIds[0] ?? session.id); }
  private dto(s: SessionRecord): KernelSessionDto { return { id: s.id, providerId: s.providerId, nativeRef: s.nativeRef, cwd: s.cwd, control: s.control, recoverable: s.recoverable, taskIds: [...s.taskIds], ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), operability: s.archive||s.isolated||s.source==="legacy" ? "read-only" : "active", ...(s.archive ? { archiveState: s.archive.state } : {}) }; }
  private legacyRemoved(): never { throw new KernelSessionPolicyError("LEGACY_BACKEND_REMOVED", "旧 Agent 引擎已移除；会话一律走 Runner"); }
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
  private async ensureInitialHistory(s: SessionRecord,force=false): Promise<void> {
    const prior=readInitialHistorySnapshot(this.dataRoot,s.id);if(!s.nativeRef||(prior?.status==="ok"&&prior.nativeRef===s.nativeRef)||s.source==="native")return;if(!force&&prior?.nextRetryAt&&prior.nativeRef===s.nativeRef&&Date.now()<Date.parse(prior.nextRetryAt)){this.historyMarkers.set(s.id,{role:"system",text:"历史会话暂时无法读取；稍后自动重试。",ts:new Date().toISOString()});return;}
    let messages: import("./types.ts").DevMsg[] = [];
    try { messages = await this.runner.readHistory({ providerId: s.providerId, nativeRef: s.nativeRef, ...(s.providerHome ? { providerHome: s.providerHome } : {}), cwd: s.cwd }); }
    catch {
      if (!messages.length) this.historyMarkers.set(s.id, { role: "system", text: "历史会话暂时无法读取；原始 Provider transcript 已保留。", ts: new Date().toISOString() });
    }
    if (!messages.length) { this.historyMarkers.set(s.id, this.historyMarkers.get(s.id) ?? { role: "system", text: "Provider 历史暂时为空；后续读取会继续刷新。", ts: new Date().toISOString() });const attempts=(prior?.attempts??0)+1,delay=Math.min(300_000,1_000*2**Math.min(attempts-1,8)); writeInitialHistory(this.dataRoot, { status: "unavailable", sessionId: s.id, providerId: s.providerId, nativeRef: s.nativeRef, messages: [],attempts,nextRetryAt:new Date(Date.now()+delay).toISOString() }); return; }
    writeInitialHistory(this.dataRoot, { status: "ok", sessionId: s.id, providerId: s.providerId, nativeRef: s.nativeRef, messages }); this.historyMarkers.delete(s.id);
  }
  private archivedState(s: SessionRecord): KernelSessionState {
    const snapshot = readInitialHistorySnapshot(this.dataRoot, s.id);
    const messages = snapshot?.status === "ok" ? snapshot.messages : [{
      role: "system" as const, name: "history", text: "归档会话的本地初始历史不可用。", ts: snapshot?.copiedAt ?? s.updatedAt,
    }];
    return { messages: structuredClone(messages), turn: "idle", alive: false, partial: "", pending: [],
      backend: s.providerId, providerId: s.providerId, control: s.control, resume: null,
      ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}),
      fullAccess: s.access === "full-access" || s.access === "bypass", stale: snapshot?.status !== "ok",
      ...(snapshot?.status === "ok" ? {} : { errorCode: "SESSION_ARCHIVED_HISTORY_UNAVAILABLE" }),
      operability: "read-only", archiveState: s.archive!.state };
  }
  private isolatedState(s:SessionRecord):KernelSessionState{const snapshot=readInitialHistorySnapshot(this.dataRoot,s.id);return{messages:snapshot?.messages??[],turn:"idle",alive:false,partial:"",pending:[],backend:s.providerId,providerId:s.providerId,control:s.control,resume:null,...(s.model?{model:s.model}:{}),...(s.effort?{effort:s.effort}:{}),stale:true,errorCode:"SESSION_RECORD_UNOPERABLE",operability:"read-only"};}
  async create(input: { taskId: string; providerId: SessionProviderId; cwd: string; control?: "ownward" | "observing" | "external"; providerHome?: string; extraDirs?: string[]; model?: string; effort?: string }, grants: KernelSessionGrants): Promise<KernelSessionDto> {
    if (this.mode !== "runner") throw new KernelSessionPolicyError("SESSION_RUNNER_DISABLED", "新会话必须由 Runner 创建；当前 effective mode 已关闭");
    this.validateAccessGrant(grants.access);const options=this.effectiveOptions(input.providerId,input.model,input.effort),cwd = validateDirectoryGrant(input.cwd, grants.roots), extraDirs = (input.extraDirs ?? []).map((dir) => validateDirectoryGrant(dir, grants.roots)),providerHome=this.providerHome(input.providerId,input.providerHome,grants.roots);
    const created = this.repo.reserve({ ...input, ...options, ...(providerHome?{providerHome}:{}), cwd, extraDirs, access: grants.access }); return this.dto(this.session(created.id));
  }
  async adopt(input: { taskId: string; providerId: SessionProviderId; nativeRef: string; providerHome?: string; cwd: string; control?: "ownward" | "observing" | "external" }, grants: KernelSessionGrants): Promise<KernelSessionDto> {
    if (this.mode !== "runner") throw new KernelSessionPolicyError("SESSION_RUNNER_DISABLED", "会话接管必须由 Runner 完成；当前 effective mode 已关闭"); this.validateAccessGrant(grants.access); const cwd = validateDirectoryGrant(input.cwd, grants.roots),providerHome=this.providerHome(input.providerId,input.providerHome,grants.roots);input={...input,...(providerHome?{providerHome}:{})};
    // SessionStart 的确定性身份是主链；Provider history 只是可重试的 copy-forward。
    const adopted = this.repo.bind({ ...input, cwd, source: "adopted" }); this.repo.updateGrants(adopted.id, { access: grants.access });
    try { await this.ensureInitialHistory(adopted, true); } catch { /* identity is durable; later state/refresh retries history */ }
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
      try { await this.markTaskAccepted(command.taskId, command, true); } catch { /* Task projection can be retried from the durable journals. */ }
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
  private async markTaskAccepted(taskId: string, command: BridgeCommand, recover = false): Promise<void> {
    const { markTaskRunAccepted } = await import("../task-status.ts");
    markTaskRunAccepted(this.dataRoot, taskId, command, recover);
  }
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
      this.historyMarkers.delete(s.id);
      this.stateCache.delete(s.id);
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
    })().finally(() => { ACTIVE_SESSION_CONSUMERS.delete(key); if (!this.queue.empty()) void this.drainQueue(command.sessionId); });
    ACTIVE_SESSION_CONSUMERS.set(key, work); return work;
  }
  // 兜底 flush：命令早就终态、consume 那一发已经错过时（daemon 重启、轮询先到），
  // 靠这里把还排着的消息叫出去——队列空时只是一次 existsSync，不进热路径
  private submissionKey(commandId: string): string { return `${this.dataRoot}\0${commandId}`; }
  private hasTurnSubmission(sessionId: string): boolean {
    return ACTIVE_TURN_SUBMISSIONS.size > 0 && this.bridge.list(sessionId).some((entry) => !entry.terminal && ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(entry.commandId)));
  }
  private pendingCommands(sessionId?: string): BridgeCommand[] {
    // 先过滤再 await：正在提交的一轮由 postTurn 在接收后启动消费，提前消费会一直轮询被拒收的命令。
    return this.bridge.list(sessionId).filter((c) => !c.terminal && !ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(c.commandId)));
  }
  private async reconcile(session: SessionRecord): Promise<void> {
    if (session.archive) return;
    for (const command of this.pendingCommands(session.id)) {
      if (!(await this.sync(command))) void this.consume(command).catch(() => {});
    }
    if (!this.queue.empty() && (this.queue.pendingBatch(session.id) || this.queue.list(session.id).length)) void this.drainQueue(session.id);
  }
  async resumePending(): Promise<void> {
    const pending = this.pendingCommands().filter((c) => {
      if (!this.taskIds.length) return true;
      try {
        const s = this.repo.getById(c.sessionId) ?? this.repo.getByTaskId(c.taskId);
        return !!s && [s.id, ...s.taskIds].some((id) => this.taskIds.includes(id));
      } catch { return false; }
    });
    for (const command of pending) {
      if (!(await this.sync(command))) void this.consume(command).catch(() => {});
    }
    this.resumeQueued();
  }
  /** Wake queued inputs on recovery or backoff expiry without polling unresolved Runner commands. */
  resumeQueued(): void {
    for (const sessionId of this.queue.sessions()) void this.drainQueue(sessionId);
  }
  async drainUnknown(input: { sessionId: string; commandId: string; confirm: string }): Promise<{ commandId: string; runId: string; outcome: string }> {
    if (input.confirm !== "MARK_UNKNOWN_OUTCOME") throw new KernelSessionPolicyError("SESSION_DRAIN_CONFIRM_REQUIRED", "必须明确确认 unknown-outcome");
    const pending = () => this.bridge.list(input.sessionId).find((c) => c.commandId === input.commandId && !c.terminal);
    const command = pending();
    if (!command) throw new KernelSessionPolicyError("SESSION_DRAIN_NOT_PENDING", "指定 command 不是 pending");
    const s = this.session(input.sessionId);
    this.assertOperable(s);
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
      if (ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(command.commandId))) throw new KernelSessionPolicyError("SESSION_DRAIN_ACTIVE", "Kernel 仍在提交该命令，拒绝 drain");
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
      if (!latest.terminal && ((!record && latest.record) || latest.events.length !== events.length || ACTIVE_TURN_SUBMISSIONS.has(this.submissionKey(command.commandId)))) {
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
  /** 某会话在热 journal 里的事件（按 historyReset 截到重置之后）。snapshot 已按会话分桶时直接取桶，不再每次重扫全部事件。 */
  private sessionEvents(s: SessionRecord, allEvents: readonly RunnerEventRecord[], snapshot?: RunnerSnapshot): RunnerEventRecord[] {
    // 有分桶就只认分桶：桶里没有 = 这个会话在热 journal 里没有事件（多半已归档）。以前 `?? filter` 把「没桶」当成「没分桶」，
    // 几百个老会话每轮索引扫描各全量过滤一遍 10 万条事件（2026-11-06 生产数据画像）
    const mine = snapshot?.bySession ? (snapshot.bySession.get(s.id) ?? []) : allEvents.filter((event) => event.sessionId === s.id);
    if (!s.historyResetCommandId) return mine;
    const resetIndex = mine.findIndex((event) => event.commandId === s.historyResetCommandId && event.type === "completed");
    if (resetIndex >= 0) return mine.slice(resetIndex + 1);
    // 重置点不在热 journal：多半已被每日归档挪走——那热 journal 里剩下的全是重置之后的；两边都没有才是"什么都不可见"
    return this.archivedEvents(s).some((event) => event.commandId === s.historyResetCommandId && event.type === "completed") ? mine : [];
  }
  /** 会话的归档事件（按归档文件指纹记忆；一天最多变一次）。 */
  private archivedEvents(s: SessionRecord): RunnerEventRecord[] {
    const archiveKey = archivedSessionEventsSignature(this.dataRoot, s.id), memo = this.archiveMemo.get(s.id);
    if (memo?.archiveKey === archiveKey) return memo.events;
    const events = archiveKey === "none" ? [] : readArchivedSessionEvents(this.dataRoot, s.id);
    this.archiveMemo.set(s.id, { archiveKey, events });
    return events;
  }
  /** 重建投影时要回放的归档事件：/new 之后的历史重置同样截断归档——以前归档部分不截，重置前的旧对话会从归档里"复活"。 */
  private archivedForRebuild(s: SessionRecord): RunnerEventRecord[] {
    const all = this.archivedEvents(s);
    if (!s.historyResetCommandId) return all;
    const resetIndex = all.findIndex((event) => event.commandId === s.historyResetCommandId && event.type === "completed");
    return resetIndex >= 0 ? all.slice(resetIndex + 1) : [];
  }
  /** 会话状态指纹：只含**这个会话**的事件/命令尾巴 + 记录 updatedAt + 初始历史/归档文件指纹。
   *  以前用 events.jsonl 的 size:mtime——任何会话追加一条事件，全部会话的缓存一起作废，网页 2.5s 轮询
   *  和侧栏 60s 刷新就变成对整个 journal 的反复重放（2026-09-13 实测 31k blob 逐个读+校验 3.8s，
   *  daemon 每两分钟整段卡死 4-6s）。 */
  private sessionSignature(s: SessionRecord, events: readonly RunnerEventRecord[], commands: ReadonlyMap<string, RunnerCommandRecord>, snapshot?: RunnerSnapshot): string {
    let count = 0, last = "";
    if (snapshot?.commandsBySession) {
      const mine = snapshot.commandsBySession.get(s.id);
      if (mine?.length) { count = mine.length; last = mine[mine.length - 1].commandId; }
    } else {
      for (const command of commands.values()) if (command.sessionId === s.id) { count++; last = command.commandId; }
    }
    return `${events.length}:${events.at(-1)?.eventId ?? ""}|${count}:${last}|${s.updatedAt}|${s.historyResetCommandId ?? ""}|${this.historyKey(s)}|${archivedSessionEventsSignature(this.dataRoot, s.id)}|d:${approvalOverlay(this.dataRoot).revision(s.id)}|g:${this.overdueUnjudged(s, events, snapshot)}`;
  }
  /** 已过宽限、还没判的审批请求数（见 ApprovalService.overdueUnjudged）：跨过 90s 那一刻指纹变、索引重写，待批准才露得出来 */
  private overdueUnjudged(s: SessionRecord, events: readonly RunnerEventRecord[], snapshot?: RunnerSnapshot): number {
    if (snapshot?.approvalsBySession && !s.historyResetCommandId) {
      const reqs = snapshot.approvalsBySession.get(s.id);
      return reqs?.length ? approvalOverlay(this.dataRoot).overdueUnjudged(s.id, reqs) : 0;
    }
    const reqs: { requestId: string; at: string }[] = [];
    for (const e of events as readonly any[]) if (e?.type === "approval-requested" && typeof e.approvalRequestId === "string") reqs.push({ requestId: e.approvalRequestId, at: String(e.at ?? "") });
    return reqs.length ? approvalOverlay(this.dataRoot).overdueUnjudged(s.id, reqs) : 0;
  }
  private historyKey(s: SessionRecord): string { return `${initialHistorySignature(this.dataRoot, s.id)}|${this.historyMarkers.get(s.id)?.text ?? ""}`; }
  /** 接力时把首条消息里的角色记忆（role-context.ts 的信封）原样带给新 Provider：投影出来的历史已经拆掉了它，
   *  不带过去的话，换个引擎角色就失忆了。信封放在接力 prompt 中间而不是开头——接力命令在会话里本来就隐藏，
   *  放开头会被投影器拆成一行可见的「已带上角色记忆」。所以这里在首条 start-run 里按标签找，不要求在开头：
   *  链式接力时上一跳的接力 prompt 带着它，再接力照样找得到。读不出来只记日志：记忆是锦上添花，不能挡住接力。 */
  private roleEnvelopeOf(s: SessionRecord): string {
    try {
      const journal = new RunnerCommandJournal(this.dataRoot);
      const first = journal.readStrict().find((c) => c.sessionId === s.id && c.kind === "start-run");
      const raw = first ? this.readInputCached(journal, first) : undefined;
      const text = raw ? String(JSON.parse(raw)?.text ?? "") : "";
      const at = text.indexOf(`<${ROLE_CONTEXT_TAG}>`);
      const split = at >= 0 ? splitRoleContext(text.slice(at)) : null;
      return split ? text.slice(at, text.length - split.rest.length).trim() : "";
    } catch (error) {
      log(`handoff: 读不出首条消息里的角色记忆，新 Provider 这次不带：${error instanceof Error ? error.message : error}`);
      return "";
    }
  }
  private readInputCached(journal: RunnerCommandJournal, command: RunnerCommandRecord): string | undefined {
    if (this.inputCache.has(command.commandId)) return this.inputCache.get(command.commandId);
    const raw = journal.readInput(command);
    if (this.inputCache.size >= INPUT_CACHE_LIMIT) this.inputCache.clear();
    this.inputCache.set(command.commandId, raw);
    return raw;
  }
  /** 只算指纹不投影：索引扫描先拿它和上次入库的比，没变就连投影都省了。调用方已有 SessionRecord 时直接传入，省去 repo.getById 线性扫描。 */
  indexSignature(id: string, snapshot?: RunnerSnapshot, record?: SessionRecord): string | null {
    const s = record ?? this.repo.getById(id) ?? this.repo.getByTaskId(id); if (!s) return null;
    if (s.archive) return `archive|${this.historyKey(s)}|${s.updatedAt}`;
    if (s.isolated) return `isolated|${this.historyKey(s)}|${s.updatedAt}`;
    const journal = snapshot?.journal ?? new RunnerEventJournal(this.dataRoot);
    const commands = snapshot?.commands ?? new Map(new RunnerCommandJournal(this.dataRoot).readStrict().map((c) => [c.commandId, c]));
    return this.sessionSignature(s, this.sessionEvents(s, snapshot?.events ?? journal.readStrict(), snapshot), commands, snapshot);
  }
  /** 索引/侧栏用：不过 canary 门、不问 runner、不截断消息——纯本地投影。签名没变就不必重写索引。 */
  projectForIndex(id: string, snapshot?: RunnerSnapshot, record?: SessionRecord): { signature: string; state: KernelSessionState } | null {
    const s = record ?? this.repo.getById(id) ?? this.repo.getByTaskId(id); if (!s) return null;
    if (s.archive) return { signature: `archive|${this.historyKey(s)}|${s.updatedAt}`, state: this.archivedState(s) };
    if (s.isolated) return { signature: `isolated|${this.historyKey(s)}|${s.updatedAt}`, state: this.isolatedState(s) };
    // 签名里带着这个会话的 Decision 修订号（sessionSignature）：判成问人 / 答掉了，侧栏索引这一行才会重写
    const projected = this.projectSession(s, snapshot);
    return { signature: projected.signature, state: this.withDecisions(s, projected.state) };
  }
  private runnerState(s: SessionRecord, snapshot?: RunnerSnapshot): KernelSessionState { return this.withDecisions(s, this.withQueue(s, this.projectSession(s, snapshot).state)); }
  private projectSession(s: SessionRecord, snapshot?: RunnerSnapshot): { signature: string; state: KernelSessionState } {
    const journal = snapshot?.journal ?? new RunnerEventJournal(this.dataRoot);
    const commands = snapshot?.commands ?? new Map(new RunnerCommandJournal(this.dataRoot).readStrict().map((c) => [c.commandId, c]));
    const events = this.sessionEvents(s, snapshot?.events ?? journal.readStrict(), snapshot);
    const signature = this.sessionSignature(s, events, commands, snapshot);
    const cached = this.stateCache.get(s.id);
    if (cached?.signature === signature) return { signature, state: this.withRecordLease(s, structuredClone(cached.state)) };
    const diskSig = `${signature}|m:${s.model ?? ""}|e:${s.effort ?? ""}|a:${s.access ?? ""}|p:${s.providerId}|r:${s.nativeRef ?? ""}|c:${s.cwd}`;
    if (events.length >= DISK_PROJECTION_MIN_EVENTS) {
      const fromDisk = readDiskProjection(this.dataRoot, s.id, diskSig);
      if (fromDisk) {
        this.withRecordLease(s, fromDisk);
        this.stateCache.set(s.id, { signature, state: structuredClone(fromDisk) });
        return { signature, state: fromDisk };
      }
    }
    // 增量投影：同一会话的投影器常驻，只 apply 新到的事件；初始历史 / 归档文件 / 重置点变了才整个重建。
    // 以前每次缓存失效都新建投影器从头重放全部事件（每条 payload blob 读盘 + sha256），活跃会话被网页
    // 2.5s 轮询一次就重放一次。
    const historyKey = this.historyKey(s), archiveKey = archivedSessionEventsSignature(this.dataRoot, s.id);
    const autoCompactIds = new Set(this.bridge.list(s.id).filter((c) => c.clientMutationId?.startsWith("compact:")).map((c) => c.commandId));
    let live = this.projections.get(s.id);
    const reusable = !!live && live.historyKey === historyKey && live.archiveKey === archiveKey && live.resetCommandId === s.historyResetCommandId && live.applied <= events.length && (live.applied === 0 || events[live.applied - 1].eventId === live.lastEventId);
    if (!reusable) {
      const holder = { commands, autoCompactIds }, history = readInitialHistory(this.dataRoot, s.id);
      const projector = new RunnerAgentStateProjector(
        s,
        (event) => { const raw = journal.readPayload(event); return raw ? JSON.parse(raw) : null; },
        (id) => {
          const cmd = holder.commands.get(id);
          if (!cmd) return holder.autoCompactIds.has(id) ? { kind: "resume-run", autoCompact: true } : undefined;
          return holder.autoCompactIds.has(id) ? { ...cmd, autoCompact: true } : cmd;
        },
        history.length ? history : (this.historyMarkers.has(s.id) ? [this.historyMarkers.get(s.id)!] : []),
      );
      live = { projector, holder, applied: 0, lastEventId: "", historyKey, archiveKey, resetCommandId: s.historyResetCommandId };
      this.rebuilds++;
      try { for (const event of this.archivedForRebuild(s)) projector.apply(event); } catch (error) { this.projections.delete(s.id); throw error; }
    }
    live!.holder.commands = commands;
    live!.holder.autoCompactIds = autoCompactIds;
    try { for (let i = live!.applied; i < events.length; i++) live!.projector.apply(events[i]); }
    catch (error) { this.projections.delete(s.id); throw error; }   // 半截 apply 的投影器不能留：下次从头重建
    live!.applied = events.length; live!.lastEventId = events.at(-1)?.eventId ?? "";
    this.projections.set(s.id, live!);
    const state = { ...live!.projector.state(), ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}), ...(s.archive ? { alive: false, turn: "idle", partial: "", pending: [], operability: "read-only" as const, archiveState: s.archive.state } : { operability: "active" as const }) } as KernelSessionState;
    const commandJournal=new RunnerCommandJournal(this.dataRoot),orderedCommands=snapshot?.commandsBySession?(snapshot.commandsBySession.get(s.id)??[]):[...commands.values()].filter((command)=>command.sessionId===s.id),resetCommandIndex=s.historyResetCommandId?orderedCommands.findIndex((command)=>command.commandId===s.historyResetCommandId):-1,snapshotHistory=readInitialHistorySnapshot(this.dataRoot,s.id),copiedAt=Date.parse(snapshotHistory?.copiedAt||"")||0,createdAt=Date.parse(s.createdAt)||0,overlap=new Map<string,number>(); if(s.source==="adopted")for(const message of snapshotHistory?.messages??[])if(message.role==="user"&&message.name!==EXTERNAL_SYNC_NAME&&(Date.parse(message.ts||"")||0)>=createdAt)overlap.set(message.text,(overlap.get(message.text)??0)+1);const inputs: import("./types.ts").DevMsg[]=[];for(const [index,command] of orderedCommands.entries()){if(index<=resetCommandIndex||!["start-run","resume-run","send-input"].includes(command.kind))continue;if(autoCompactIds.has(command.commandId)){const status=live!.projector.compactOutcome(command.commandId);const label=status==="running"?"系统正在自动压缩上下文…":status==="failed"?"系统自动压缩上下文未完成":status==="ok"?"系统已自动压缩上下文":"系统自动压缩上下文";inputs.push({role:"system",name:"compact",text:label,ts:command.acceptedAt});continue;}const raw=this.readInputCached(commandJournal,command);if(raw===undefined)continue;let text="";try{text=JSON.parse(raw)?.text;}catch{}const images=commandSessionImages(command.sessionId,raw);if((typeof text!=="string"||!text.trim())&&!images.length)continue;const normalized=typeof text==="string"?text:"",count=overlap.get(normalized)??0;if(s.source==="adopted"&&Date.parse(command.acceptedAt)<=copiedAt&&count>0){overlap.set(normalized,count-1);continue;}
// 信封（role-context.ts 角色记忆 / notice-envelope.ts 用户的决定）：只给 Provider 看，会话里各换成一行 system 提示——用户说的话保持原样
const envelope=splitEnvelopes(normalized),said=envelope.rest;if(!said.trim()&&!images.length)continue;if(envelope.decisions?.length)inputs.push({role:"system",name:"decision",text:decisionsNotice(envelope.decisions),ts:command.acceptedAt});if(envelope.role)inputs.push({role:"system",name:"role",text:roleContextNotice(envelope.role),ts:command.acceptedAt});
const shown=said;
inputs.push({role:"user",name:`command:${command.commandId}`,text:images.length?`📎×${images.length}${shown?` ${shown}`:""}`:shown,ts:command.acceptedAt,...(images.length?{images}:{})});}state.messages=[...state.messages,...inputs].sort((a,b)=>(Date.parse(a.ts||"")||0)-(Date.parse(b.ts||"")||0));const resume=!s.archive&&s.nativeRef?resumeFor(s,s.nativeRef):null;Object.assign(state,{resume,fullAccess:s.access==="full-access"||s.access==="bypass"});
    this.withRecordLease(s, state);
    this.stateCache.set(s.id, { signature, state: structuredClone(state) });
    if (events.length >= DISK_PROJECTION_MIN_EVENTS && state.turn !== "running") {
      writeDiskProjection(this.dataRoot, s.id, diskSig, state);
    }
    return { signature, state };
  }
  /** 输入权租约与 Provider 身份不是事件推导出来的，是 Session 记录的即时投影。投影器捕获的是
   *  「构建那一刻」的记录，而增量投影让它常驻复用（581518b），于是释放/接管输入权之后 state 一直
   *  吐旧值：网页看到的还是「已接管」，「接管输入」按钮不回来，写路径却按记录判租约直接拒——
   *  两边对不上就再也接管不回来了。所以每次投影都从当前记录覆盖这几项。 */
  private withRecordLease(s: SessionRecord, state: KernelSessionState): KernelSessionState {
    return Object.assign(state, { control: s.control, providerId: s.providerId, backend: s.providerId });
  }
  /** 排队消息挂在 state 上返回。必须在 stateCache 之外贴：队列变化不进 signature，
   *  写进缓存的话撤回一条要等下一次 runner journal 变动才看得见。 */
  /** 审批投影与档位：pending[] 从 Decision 来（kernel/approval）——判过要问人的才露、带 decisionId / policy，
   *  已收敛的不再闪；档位是会话记录的即时投影。和队列一样贴在 stateCache 之外：Decision 变了 journal 不一定变。 */
  private withDecisions(s:SessionRecord,state:KernelSessionState):KernelSessionState{const svc=approvalOverlay(this.dataRoot);const pending=Array.isArray(state.pending)&&state.pending.length?svc.overlayPending(s.id,state.pending):state.pending;return{...state,pending,approvalMode:approvalModeOf(s)};}
  private withQueue(s:SessionRecord,state:KernelSessionState):KernelSessionState{const queued=this.queue.view(s.id);return queued.length?{...state,queued}:state;}
  private projectHandoffChain(s:SessionRecord,current:KernelSessionState,snapshot?:RunnerSnapshot):KernelSessionState{
    const chain:{session:SessionRecord;state:KernelSessionState}[]=[{session:s,state:current}],seen=new Set([s.id]);let cursor=s,predecessorOmitted=false;
    for(;;){const id=cursor.handoff?.predecessorId;if(!id)break;if(seen.has(id)||chain.length>=1_000){predecessorOmitted=true;break;}const predecessor=this.repo.getById(id);if(!predecessor){predecessorOmitted=true;break;}seen.add(id);chain.unshift({session:predecessor,state:this.runnerState(predecessor,snapshot)});cursor=predecessor;}
    const messages:import("./types.ts").DevMsg[]=[];for(let index=0;index<chain.length;index++){const item=chain[index],internalIds=new Set(this.bridge.list(item.session.id).filter(c=>c.clientMutationId?.startsWith("handoff:")).map(c=>c.commandId));if(index){const previous=chain[index-1].session;messages.push({role:"system",name:"handoff",text:`已从 ${previous.providerId} 接力到 ${item.session.providerId}${previous.handoff?.reason?`：${previous.handoff.reason}`:""}`,ts:item.session.handoff?.at??item.session.createdAt});}for(const message of item.state.messages){const commandId=message.name?.startsWith("command:")?message.name.slice(8):undefined;if(commandId&&internalIds.has(commandId))continue;messages.push(commandId?(({name:_name,...visible})=>visible)(message):message);}}
    const projected=messages;
    if(predecessorOmitted)projected.unshift({role:"system",name:"history",text:"⚠️ 部分接力前序不可用，历史可能不完整",ts:s.updatedAt});
    // 会话谱系：链上每个 Session 一条（含当前），带原生 ID 与恢复命令；被 /new 换掉的旧 ref 也列出——历史"保留"了却查不到入口等于没保留
    const lineage:import("./contracts.ts").SessionLineageEntry[]=chain.map((item,index)=>{const record=item.session,successor=chain[index+1]?.session;return{sessionId:record.id,providerId:record.providerId,...(record.model?{model:record.model}:{}),...(record.effort?{effort:record.effort}:{}),cwd:record.cwd,nativeRef:record.nativeRef,resume:record.nativeRef?resumeFor(record,record.nativeRef):null,createdAt:record.createdAt,...(successor?{handedOffAt:record.handoff?.successorId?record.handoff.at:successor.createdAt,...(record.handoff?.reason?{reason:record.handoff.reason}:{})}:{}),current:index===chain.length-1,...(record.previousRefs?.length?{previousRefs:record.previousRefs.map((ref)=>({nativeRef:ref,resume:resumeFor(record,ref)}))}:{})};});
    return{...current,messages:projected,lineage,...(s.handoff?.predecessorId?{handoff:{predecessorId:s.handoff.predecessorId,at:s.handoff.at,...(s.handoff.reason?{reason:s.handoff.reason}:{}),currentProviderId:s.providerId}}:{})};
  }
  async states(ids: readonly string[]): Promise<Map<string,KernelSessionState>>{const out=new Map<string,KernelSessionState>();if(this.mode!=="runner") this.legacyRemoved();const sessions=[] as SessionRecord[];for(const id of ids)try{const s=this.session(id);if(s.archive){out.set(id,this.archivedState(s));continue;}if(s.isolated){out.set(id,this.isolatedState(s));continue;}await this.ensureInitialHistory(s);await this.reconcile(s);sessions.push(s);}catch{}const snapshot=readStableRunnerSnapshot(this.dataRoot);for(const s of sessions)out.set(this.taskId(s,s.taskIds.find(id=>ids.includes(id))??s.id),this.projectHandoffChain(s,this.runnerState(s,snapshot),snapshot));return out;}
  async state(id:string):Promise<KernelSessionState>{
    const existing = this.inflightStates.get(id);
    if (existing) return structuredClone(await existing);
    const pending = this.loadState(id).finally(() => {
      if (this.inflightStates.get(id) === pending) this.inflightStates.delete(id);
    });
    this.inflightStates.set(id, pending);
    return await pending;
  }
  private async loadState(id:string):Promise<KernelSessionState>{const persisted=this.repo.getById(id)??this.repo.getByTaskId(id);if(persisted?.archive)return this.archivedState(persisted);if(persisted?.isolated)return this.isolatedState(persisted);if(this.mode!=="runner") return this.legacyRemoved();let s=this.recoverHistoryReset(this.session(id));try{await this.ensureInitialHistory(s);await this.reconcile(s);s=this.recoverHistoryReset(this.session(id));return this.projectHandoffChain(s,this.runnerState(s));}catch(error:any){const code=String(error?.code||"");if(!code.startsWith("RUNNER_")&&!/ENOENT|ECONNREFUSED|connect/i.test(String(error)))throw error;s=this.session(id);return{...this.projectHandoffChain(s,this.runnerState(s)),stale:true,errorCode:code||"RUNNER_UNAVAILABLE"};}}
  private async syncExternalHistory(s: SessionRecord): Promise<boolean> {
    if (!s.nativeRef) return false;
    const nativeMessages = await this.runner.readHistory({
      providerId: s.providerId,
      nativeRef: s.nativeRef,
      ...(s.providerHome ? { providerHome: s.providerHome } : {}),
      cwd: s.cwd,
    });
    if (!nativeMessages.length) return false;
    const existingProjected = this.projectSession(s).state.messages;
    const existingInitial = readInitialHistory(this.dataRoot, s.id);
    const merged = mergeExternalHistory(existingProjected, existingInitial, nativeMessages);
    if (!merged) return false;
    writeInitialHistory(this.dataRoot, {
      status: "ok",
      sessionId: s.id,
      providerId: s.providerId,
      nativeRef: s.nativeRef,
      messages: merged,
    }, { overwrite: true });
    this.historyMarkers.delete(s.id);
    this.stateCache.delete(s.id);
    this.projections.delete(s.id);
    return true;
  }
  async refreshHistory(id:string):Promise<KernelSessionState>{let s=this.session(id);if(s.archive)throw new KernelSessionPolicyError("SESSION_ARCHIVED_READ_ONLY","归档 Session 不得调用 Provider 刷新历史");await this.ensureInitialHistory(s,true);if(s.providerId==="agy"&&s.nativeRef){try{await this.syncExternalHistory(s);}catch(error){log(`session [${s.id}] syncExternalHistory failed: ${error instanceof Error?error.message:String(error)}`);}}this.stateCache.delete(s.id);s=this.session(id);return this.projectHandoffChain(s,this.runnerState(s));}
  /** 入站图片与对话附件同一套判据（image-input.ts：类型白名单 + 魔数嗅探 + 规范 base64 + 大小/张数）。
   *  必须拦在这里：再往下 stageRunnerAttachment 只认 base64 与 blob 上限，声明成 image/png 的
   *  HTML、超限的原图都会一路写进 journal，要到 provider 才炸，而那时错误已经不是人话了。 */
  private assertImages(input: SessionInput): void {
    const checked = validateImageInputs(input.images);
    if (checked.ok !== true) throw new KernelSessionPolicyError("SESSION_IMAGE_INVALID", checked.msg);
  }
  async send(id: string, input: SessionInput): Promise<SessionMutationResult> {
    this.assertImages(input);
    if (this.mode !== "runner") return this.legacyRemoved();
    const s = this.writableSession(id); this.assertOperable(s); const taskId = this.taskId(s, id);
    if (s.control !== "ownward") throw new KernelSessionPolicyError("SESSION_CONTROL_REQUIRED", "未持有输入权，请先接管");
    if (input.clientMutationId !== undefined && (!/^[A-Za-z0-9._:-]{1,128}$/.test(input.clientMutationId))) throw new KernelSessionPolicyError("SESSION_MUTATION_ID_INVALID", "clientMutationId 非法");
    // 客户端重试（同 clientMutationId + 同内容）走原路复用 identity，不能当新消息排队——
    // 排了就等于把同一句话说两遍。判断口径与 bridge.reserve 的复用条件逐字一致。
    const retry = () => input.clientMutationId && this.bridge.find({ taskId, sessionId: s.id, providerId: s.providerId, kind: s.nativeRef ? "resume-run" : "start-run", serializedInput: JSON.stringify({ text: input.text, images: input.images ?? [] }), clientMutationId: input.clientMutationId });
    // Recheck identity after busy() yields. A parallel retry may have just reserved the same turn.
    if (!retry() && (this.queue.pendingBatch(s.id) || this.queue.list(s.id).length || await this.busy(s, input.solo === true)
      || this.hasTurnSubmission(s.id)) && !retry()) {
      this.queue.push(s.id, parseQueued(input.text, input.images ?? [], input.clientMutationId, input.solo));
      return { queued: true };
    }
    return this.submitTurn(s, taskId, input);
  }
  async handoff(id:string,input:{providerId:SessionProviderId;model?:string;effort?:string;reason?:string;confirmUnknownOutcome?:boolean}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;inPlace?:true}>{
    if(this.mode!=="runner")throw new KernelSessionPolicyError("SESSION_RUNNER_DISABLED","会话配置接力只支持 Runner Session");
    const old=this.writableSession(id);this.assertOperable(old);const taskId=this.taskId(old,id),options=this.effectiveOptions(input.providerId,input.model,input.effort,old);
    if(old.control!=="ownward")throw new KernelSessionPolicyError("SESSION_CONTROL_REQUIRED","未持有输入权，不能接力");
    if(old.providerId===input.providerId&&(input.model===undefined||old.model===input.model)&&(input.effort===undefined||old.effort===input.effort))throw new KernelSessionPolicyError("SESSION_HANDOFF_SAME_PROVIDER","Provider、模型和思考深度均未变化");
    // 同 Provider 只是换模型/深度：就地改，不接力。接力会新建 Session 并只带 40 条截断快照——原生上下文全丢，
    // 而两家 CLI 本来就支持带新参数续聊。老客户端（安卓/iOS）仍打 handoff 接口，在这里统一改道。
    if(old.providerId===input.providerId){const r=await this.reconfigure(id,{...(input.model!==undefined?{model:input.model}:{}),...(input.effort!==undefined?{effort:input.effort}:{})});return{queued:r.queued,...(r.commandId?{commandId:r.commandId}:{}),...(r.runId?{runId:r.runId}:{}),...(r.outcomeUnknown!==undefined?{outcomeUnknown:r.outcomeUnknown}:{}),sessionId:r.sessionId,providerId:r.providerId,inPlace:true as const};}
    this.runner.require(input.providerId,"stream");await this.reconcile(old);
    if(await this.busy(old))throw new KernelSessionPolicyError("SESSION_HANDOFF_RUNNING","当前轮仍在运行，不能接力");
    if(this.queue.list(old.id).length)throw new KernelSessionPolicyError("SESSION_HANDOFF_QUEUED","存在待发送消息，不能接力");
    const oldState=this.projectHandoffChain(old,this.runnerState(old));if(oldState.pending.length)throw new KernelSessionPolicyError("SESSION_HANDOFF_PENDING","存在待处理审批，不能接力");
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
    const envelope=this.roleEnvelopeOf(old),prompt=["你正在接手另一个 Provider 未完成的任务。请先检查工作区实际状态，再继续执行；不要重放任何旧工具调用或命令。",`接力原因：${reason}`,...(envelope?[envelope]:[]),"以下是有界历史快照：",transcript||"（无可用历史）"].join("\n\n");
    let moved:ReturnType<SessionRepository["handoff"]>;try{moved=this.repo.handoff({taskId,expectedSessionId:old.id,providerId:input.providerId,...options,reason});}catch(error){if(error instanceof SessionRepositoryError&&error.message==="SESSION_HANDOFF_STALE")throw new KernelSessionPolicyError("SESSION_HANDOFF_STALE","会话已被另一个接力请求更新，请刷新后重试");throw error;}
    try{const receipt=await this.submitTurn(moved.current,taskId,{text:prompt,clientMutationId:`handoff:${moved.previous.id}:${input.providerId}`});this.stateCache.delete(moved.previous.id);this.stateCache.delete(moved.current.id);return{...receipt,sessionId:moved.current.id,providerId:input.providerId};}
    catch(error:any){if(error?.outcomeUnknown!==true){if(typeof error?.commandId==="string")this.bridge.abandon(error.commandId,String(error?.code||"RUNNER_SUBMIT_REJECTED"));this.repo.rollbackHandoff(moved.current.id);}throw error;}
  }
  /** 分叉：新开一条独立 Session，带着原会话的完整上下文与配置（Provider/模型/深度/权限/目录）继续。
   *  原会话**只读不写**——不判忙、不 reconcile、不抢输入权、不动它的队列和审批：用户要的就是两边各干各的。
   *  原生上下文的分叉推迟到新会话首轮（inputForRunner 带 forkFrom）：claude 用 --resume <ref> --fork-session，
   *  原会话本轮在跑时 adapter 先等它这一轮结束，免得把半截工具调用分叉过去；codex 复制 rollout 截到最后一个完整轮次。
   *  界面历史这里当场拷一份（初始历史快照），新会话打开就能看到分叉前聊过什么。 */
  async fork(id:string,input:{taskId:string},grants:KernelSessionGrants):Promise<KernelSessionDto>{
    if(this.mode!=="runner")throw new KernelSessionPolicyError("SESSION_RUNNER_DISABLED","会话分叉只支持 Runner Session");
    const origin=this.recoverHistoryReset(this.session(id));this.assertOperable(origin);
    if(origin.pendingHistoryReset)throw new KernelSessionPolicyError("SESSION_HISTORY_RESET_PENDING","原会话正在切换新会话，稍后再分叉");
    if(!origin.nativeRef)throw new KernelSessionPolicyError("SESSION_FORK_NATIVE_REF_REQUIRED","原会话还没有可分叉的原生会话（至少要跑完一轮）");
    this.runner.require(origin.providerId,"fork");
    // codex 没有原生分叉：复制 rollout 依赖 `codex exec resume` 仍按文件找线程，未在真 CLI 上验证前默认关
    if(origin.providerId==="codex"&&cfg.providers?.codex?.fork!==true)throw new KernelSessionPolicyError("SESSION_FORK_UNSUPPORTED","Codex 会话分叉尚未启用（config.json 设 providers.codex.fork=true 开启）");
    const access=origin.access??"workspace";this.validateAccessGrant(access);
    // 新会话同样过目录授权：原会话的目录可能已经不在允许范围里了
    validateDirectoryGrant(origin.cwd,grants.roots);for(const dir of origin.extraDirs??[])validateDirectoryGrant(dir,grants.roots);
    if(origin.providerHome)this.providerHome(origin.providerId,origin.providerHome,grants.roots);
    const history=this.projectHandoffChain(origin,this.runnerState(origin)).messages,kept=history.slice(-FORK_HISTORY_LIMIT),at=new Date().toISOString();
    let created:SessionRecord;
    try{created=this.repo.fork({taskId:input.taskId,originId:origin.id});}
    catch(error){if(error instanceof SessionRepositoryError&&/^SESSION_FORK_/.test(error.message))throw new KernelSessionPolicyError(error.message,error.message==="SESSION_FORK_TASK_EXISTS"?"分叉目标任务已存在":"原会话还没有可分叉的原生会话");throw error;}
    writeInitialHistory(this.dataRoot,{sessionId:created.id,providerId:created.providerId,nativeRef:origin.nativeRef,messages:[
      ...(history.length>kept.length?[{role:"system" as const,name:"history",text:`（更早的 ${history.length-kept.length} 条历史未拷贝显示，分叉后的上下文仍是完整的）`,ts:kept[0]?.ts??at}]:[]),
      ...kept,{role:"system",name:"fork",text:"已从原会话分叉：以上是分叉时的历史，之后的对话与原会话互不影响",ts:at}]});
    return this.dto(this.session(created.id));
  }
  /** 同 Provider 就地改模型/思考深度。两家 CLI 原生都支持带着新参数续聊（claude --resume 加 --model/--effort；
   *  codex exec -m … resume <thread>，2026-09-05 实测 rollout 里逐轮记录的 model 随之切换），所以不走跨 Provider 的
   *  「新建 Session + 重放有界历史」——那条路会丢掉原生上下文（只剩 40 条截断快照）还多花一轮 token。
   *  排队消息不挡：它们是对同一个会话说的，换个模型照样该发；待处理审批要挡：claude 侧要重启 CLI，审批会随进程一起没。 */
  async reconfigure(id:string,input:{model?:string;effort?:string}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;model?:string;effort?:string}>{
    if(this.mode!=="runner")throw new KernelSessionPolicyError("SESSION_RUNNER_DISABLED","会话就地改配置只支持 Runner Session");
    const s=this.writableSession(id);this.assertOperable(s);const taskId=this.taskId(s,id),options=this.effectiveOptions(s.providerId,input.model,input.effort,s);
    if(s.control!=="ownward")throw new KernelSessionPolicyError("SESSION_CONTROL_REQUIRED","未持有输入权，不能改配置");
    const effortCleared=s.effort!==undefined&&options.effort===undefined;
    const patch:{model?:string;effort?:string|null}={...(options.model!==undefined&&options.model!==s.model?{model:options.model}:{}),...(effortCleared?{effort:null}:options.effort!==undefined&&options.effort!==s.effort?{effort:options.effort}:{})};
    if(!Object.keys(patch).length)throw new KernelSessionPolicyError("SESSION_RECONFIGURE_NOOP","模型和思考深度均未变化");
    this.runner.require(s.providerId,"set-options");await this.reconcile(s);
    if(await this.busy(s))throw new KernelSessionPolicyError("SESSION_RECONFIGURE_RUNNING","当前轮仍在运行，等结束或中断后再改");
    if(this.projectHandoffChain(s,this.runnerState(s)).pending.length)throw new KernelSessionPolicyError("SESSION_RECONFIGURE_PENDING","存在待处理审批，先处理完再改");
    const command=this.reserveControl(s,taskId,"set-options",patch);let receipt:RunnerCommandReceipt;
    // 确定性失败（Runner 明确拒绝/失败）要把 bridge 上这条控制命令作废，否则它会一直算「进行中」把会话卡成 busy；
    // 结果未知（超时/断线）则留着，按 commandId 补查——与 handoff 同一套处置
    try{receipt=await this.runner.submit(taskId,s,"set-options",patch,command);await this.finishControl(taskId,command);}
    catch(error:any){if(error?.outcomeUnknown!==true)this.bridge.abandon(command.commandId,String(error?.code||"RUNNER_CONTROL_FAILED"));throw error;}
    this.repo.updateOptions(s.id,patch);this.stateCache.delete(s.id);
    return{queued:false,...receipt,sessionId:s.id,providerId:s.providerId,...(options.model?{model:options.model}:{}),...(options.effort?{effort:options.effort}:{})};
  }
  /** 真正下发一轮（不再判忙）：send 的直发路径和队列 flush 共用，两边的 identity/幂等语义必须一致。 */
  private async submitTurn(s: SessionRecord, taskId: string, input: SessionInput, identity?: RunnerCommandReceipt): Promise<SessionMutationResult> {
    this.runner.require(s.providerId, input.images?.length ? "images" : "stream");
    const kind = s.nativeRef ? "resume-run" : "start-run";
    const serialized = JSON.stringify({ text: input.text, images: input.images ?? [] });
    const normalized = inputForRunner(this.dataRoot, s, input);
    const reserved = this.bridge.reserve({ taskId, sessionId: s.id, providerId: s.providerId, kind, serializedInput: serialized, identity, ...(input.clientMutationId ? { clientMutationId: input.clientMutationId } : {}) });
    const key = this.submissionKey(reserved.command.commandId);
    // 同一条客户端重试共享提交，避免一次拒绝作废 bridge 后另一份 IPC 才被接收。
    const inFlight = ACTIVE_TURN_SUBMISSIONS.get(key);
    if (inFlight) return inFlight;
    const submit = Promise.resolve().then(() => this.postTurn(s, taskId, input, normalized, reserved)).finally(() => ACTIVE_TURN_SUBMISSIONS.delete(key));
    ACTIVE_TURN_SUBMISSIONS.set(key, submit);
    return submit;
  }
  private async postTurn(s: SessionRecord, taskId: string, input: SessionInput, normalized: ReturnType<typeof inputForRunner>, reserved: { command: BridgeCommand; reused: boolean }): Promise<SessionMutationResult> {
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
    let providerInput: unknown = normalized;
    // Decisions are reserved only for a fresh identity. A repeated mutation above only reads its original receipt.
    // /compact 维护轮不消费业务通知，避免把决策提示塞进 /compact 破坏指令语义。
    const notices = compactMaintenance ? null : takeTurnNotices(this.dataRoot, { sessionId: s.id, taskIds: s.taskIds }, input.text, { commandId: reserved.command.commandId, runId: reserved.command.runId });
    if (notices) providerInput = { ...normalized, text: notices.text };
    // 续聊普通任务时自动附带本任务已发布过的 HTML 分享摘要信封，方便模型默认传 share_id 原地更新；
    // org-main 共享按日会话，改由 orgMainOutgoing 按 threadId 注入，避免跨对话卡片串味。
    if (!initialDispatch && !compactMaintenance && !s.taskIds.some((tid) => tid.startsWith("org-main"))) {
      const curText = typeof (providerInput as { text?: unknown }).text === "string" ? (providerInput as { text: string }).text : "";
      if (curText && !/^\/\S/.test(curText.trim()) && !hasShareContextEnvelope(curText)) {
        try {
          const { listSharesForContext } = await import("../../share.ts");
          const taskShares = listSharesForContext({ taskIds: s.taskIds });
          if (taskShares.length) {
            providerInput = { ...(providerInput as Record<string, unknown>), text: wrapShareContext(taskShares) + curText };
          }
        } catch { /* 分享索引读取失败不阻塞正常消息发送 */ }
      }
    }
    // 学习证据需要 Runner 动手前完成的基线。其余快照保持异步，提交成功才落 start。
    const skillBaseline = initialDispatch ? preSnapshot(this.dataRoot, taskId, undefined, { roleSkillSourceOnly: true }) : null;
    if (skillBaseline) await skillBaseline;
    const preShot = compactMaintenance ? null : (skillBaseline ?? preSnapshot(this.dataRoot, taskId));
    try { await this.runner.submit(taskId, s, reserved.command.kind as "start-run" | "resume-run" | "send-input", providerInput, reserved.command); if (preShot) void recordTurnSnapshot(this.dataRoot, taskId, { commandId: reserved.command.commandId, runId: reserved.command.runId, phase: "start" }, { pre: preShot }); }
    catch (error: any) {
      const rejected = error instanceof KernelMutationError && !error.outcomeUnknown;
      if (rejected) {
        try { notices?.release(error.code); }
        catch { log(`decision notice release deferred [${reserved.command.commandId}]`); }
        try { this.bridge.abandon(reserved.command.commandId, error.code); }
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
    if (this.mode !== "runner") return this.legacyRemoved();
    const s = this.session(id); this.assertOperable(s);
    return { removed: this.queue.remove(s.id, queueId), queued: this.queue.view(s.id) };
  }
  /** 本轮收尾：把忙时队列合并成一条发出。一次只发一段（斜杠命令独占一帧），剩下的下一轮接着发。 */
  private drainQueue(sessionId: string): Promise<void> {
    const key = `${this.dataRoot}\0${sessionId}`, existing = ACTIVE_QUEUE_DRAINS.get(key); if (existing) return existing;
    const work = this.flushQueue(sessionId).catch((error: any) => log(`session queue [${sessionId}] flush 异常: ${String(error?.code || error?.message || error)}`)).finally(() => ACTIVE_QUEUE_DRAINS.delete(key));
    ACTIVE_QUEUE_DRAINS.set(key, work); return work;
  }
  private batchOwnerAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; }
    catch (error: any) { return error?.code !== "ESRCH"; }
  }
  private async flushQueue(sessionId: string): Promise<void> {
    if (this.mode !== "runner") return;
    let s: SessionRecord | null = null; try { s = this.repo.getById(sessionId); } catch { return; }
    if (!s || s.archive || s.isolated) return;
    s = this.recoverHistoryReset(s);
    if (s.pendingHistoryReset) return;
    const previous = this.queue.pendingBatch(s.id);
    if (previous) {
      const command = this.bridge.list(s.id).find((entry) => entry.commandId === previous.commandId);
      if (command && durableRunnerReceipt(this.dataRoot, command)) this.queue.settleBatch(s.id, previous.commandId, false);
      else if (!command ? !this.batchOwnerAlive(previous.ownerPid) : bridgeCommandDisposition(command) === "rejected") this.queue.settleBatch(s.id, previous.commandId, true);
      else if (command?.terminal) this.queue.settleBatch(s.id, previous.commandId, false);
      else return; // Possibly reached Runner. Do not put these inputs back in the send queue.
    }
    if (s.control !== "ownward" || createBreaker(join(this.dataRoot, "heartbeat")).gate("runner") !== "go") return;
    if (!this.queue.list(s.id).length) return;
    try { if (await this.busy(s, this.queue.list(s.id)[0]?.solo === true)) return; } catch { return; }
    // busy() yielded. Reload lease and reset state before claiming input and reserving its command.
    s = this.repo.getById(sessionId);
    if (!s || s.control !== "ownward" || s.pendingHistoryReset || this.hasTurnSubmission(s.id)) return;
    const taskId = this.taskId(s, s.taskIds[0] ?? s.id);
    for (;;) {
      const identity = { commandId: crypto.randomUUID(), runId: crypto.randomUUID() };
      const batch = this.queue.beginBatch(s.id, identity.commandId);
      if (!batch.length) return;
      const { text, images } = mergeQueued(batch);
      if (!text.trim() && !images.length) { this.queue.settleBatch(s.id, identity.commandId, false); continue; }
      const solo = batch.length === 1 && batch[0].solo ? batch[0].clientMutationId : undefined;
      try {
        await this.submitTurn(s, taskId, { text, images, ...(solo ? { clientMutationId: solo } : {}) }, identity);
        this.queue.settleBatch(s.id, identity.commandId, false);
      } catch (error: any) {
        const command = this.bridge.list(s.id).find((entry) => entry.commandId === identity.commandId);
        if (!command || bridgeCommandDisposition(command) === "rejected") this.queue.settleBatch(s.id, identity.commandId, true);
        log(`session queue [${taskId}] flush failed: ${String(error?.code || error?.message || error)}`);
      }
      return;
    }
  }
  async resume(id: string, input: SessionInput) { if (this.mode !== "runner") return this.legacyRemoved(); const s = this.session(id);this.assertOperable(s);this.runner.require(s.providerId,"resume");if(!s.nativeRef)throw new KernelSessionPolicyError("SESSION_NATIVE_REF_REQUIRED","Session 缺少 Provider ref");return this.send(id,input); }
  async interrupt(id: string, expectedActiveId?: string): Promise<SessionMutationResult | void> {
    if (this.mode === "off") this.legacyRemoved();
    const s = this.session(id);
    this.assertOperable(s);
    const taskId = this.taskId(s, id);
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
  async respondApproval(id:string,requestId:string,response:{allow:boolean;message?:string;remember?:RememberChoice|null}):Promise<SessionMutationResult|void>{if(this.mode!=="runner") this.legacyRemoved();const s=this.session(id);this.assertOperable(s);const taskId=this.taskId(s,id);this.runner.require(s.providerId,"approval");await this.reconcile(s);const runId=this.activeRun(s);const requested=this.pendingApproval(s,requestId,runId);const toRunner={...response,remember:response.remember==="window"?null:response.remember},command=this.reserveControl(s,taskId,"approval-response",{requestId,response:toRunner},{targetRunId:runId}),receipt=await this.runner.approval(s,runId,requestId,toRunner,command);await this.finishControl(taskId,command);void requested;/* 「记住」的规则由 ApprovalService.decide 写（唯一入口）。remember 透传给 Runner 协议只作记录：Claude adapter 的 control_response 不带 updatedPermissions、Codex 没有审批协议，CLI 侧不会记「总是允许」（protocol.ts claudeApprovalResponse，评审第 12 条） */return{queued:false,...receipt};}
  async addDirectory(id:string,dir:string):Promise<SessionMutationResult|void>{if(this.mode==="off") this.legacyRemoved();const s=this.session(id);this.assertOperable(s);const taskId=this.taskId(s,id);this.runner.require(s.providerId,"add-dir");const actual=validateDirectoryGrant(dir,this.roots),command=this.reserveControl(s,taskId,"add-dir",{dir:actual},{authorizedRoots:this.roots}),receipt=await this.runner.submit(taskId,s,"add-dir",{dir:actual},command);await this.finishControl(taskId,command);this.repo.updateGrants(s.id,{addDirectory:actual});this.stateCache.delete(s.id);return{queued:false,...receipt};}
  async acquireControl(id:string,owner:"ownward"|"observing"):Promise<{sessionId:string;control:"ownward"|"observing"|"external";released?:boolean;deferred?:boolean}>{
    if(this.mode==="off") this.legacyRemoved();
    const s=this.session(id);this.assertOperable(s);
    if(owner==="ownward"){
      if(reduceRuns(readRunJournalStrict(this.dataRoot)).some(run=>run.sessionId===s.id&&run.status==="running"))throw new KernelSessionPolicyError("SESSION_CONTROL_BUSY","Run 执行中不能接管输入权");
      if(s.control!=="ownward"&&s.providerId==="agy"&&s.nativeRef){
        try{
          await releaseIdleAgyPresence(s.nativeRef,undefined,this.agyLockRelease);
        }catch(error:any){
          throw new KernelSessionPolicyError("SESSION_EXTERNAL_ACTIVE",error instanceof Error?error.message:"该 Antigravity 会话仍在其他终端运行，请先退出终端会话后再接管");
        }
      }
      const saved=this.repo.setControl(s.id,"ownward");
      if(s.control!=="ownward"&&s.providerId==="agy"&&s.nativeRef){
        try{await this.syncExternalHistory(saved);}catch(error){log(`session [${saved.id}] external history sync skipped: ${error instanceof Error?error.message:String(error)}`);}
      }
      // 接管回来 = 队列重新有资格发（释放输入权期间 flush 会一直拒绝，见 flushQueue 的租约校验）
      if(!this.queue.empty())void this.drainQueue(saved.id);
      return{sessionId:saved.id,control:saved.control};
    }
    const prevControl=s.control;
    const saved=this.repo.setControl(s.id,"observing");
    let releaseInfo:{released?:boolean;deferred?:boolean}={};
    if(typeof this.runner.releaseSession==="function"){
      try{
        const r=await this.runner.releaseSession(s);
        releaseInfo={released:r.released,deferred:r.deferred};
      }catch(error:any){
        const code=String(error?.code||""),msg=String(error?.message||error);
        const runnerAbsent=code==="RUNNER_UNAVAILABLE"||code==="RUNNER_PROVIDER_UNAVAILABLE"||/ENOENT|ECONNREFUSED|connect|未注册/i.test(msg);
        if(!runnerAbsent){
          try{this.repo.setControl(s.id,prevControl);}catch{/* 回滚失败留给调用方处理 */}
          throw error;
        }
      }
    }
    return{sessionId:saved.id,control:saved.control,...releaseInfo};
  }
  /** 切会话权限。codex 是沙箱（写盘范围），claude/codebuddy 是审批：放开 = 全部放行，派发时没选 bypass 也能在会话里放开。
   *  轮次里切（人多半正对着一张审批卡）：adapter 不打断这一轮、只改下一轮的启动参数；本轮已经挂着的工具审批这里当场放行，
   *  之后本轮再冒出来的由审批投影按会话授权收掉（approval-sweep.approveAllGranted）。提问（AskUserQuestion）永远等人答。 */
  async setAccess(id:string,access:KernelGrantedAccess):Promise<(SessionMutationResult&{providerId:SessionProviderId;running:boolean;approved?:number})|void>{if(this.mode==="off") this.legacyRemoved();const s=this.session(id);this.assertOperable(s);const taskId=this.taskId(s,id);this.runner.require(s.providerId,"set-access");if(s.access!=="full-access"&&s.access!=="bypass")this.validateAccessGrant(access);const providerAccess=s.providerId!=="codex"?(access==="workspace"?"standard":"bypass"):(access==="workspace"?"workspace-write":"full-access")/* codebuddy 与 claude 同 access 语义(见 runner-consumer 投影与 inputForRunner)，不能归到 codex 侧，否则 set-access acceptance 校验必抛 CONTROL_GRANT_INVALID */,command=this.reserveControl(s,taskId,"set-access",{access:providerAccess},{authorizedAccess:access});let receipt:RunnerCommandReceipt;
    // 确定性失败（Runner 拒收/明确失败）把 bridge 上这条控制命令作废，否则它一直算「进行中」把会话卡成 busy（同 reconfigure）
    try{receipt=await this.runner.submit(taskId,s,"set-access",{access:providerAccess},command);await this.finishControl(taskId,command);}
    catch(error:any){if(error?.outcomeUnknown!==true)this.bridge.abandon(command.commandId,String(error?.code||"RUNNER_CONTROL_FAILED"));throw error;}
    this.repo.updateGrants(s.id,{access});this.stateCache.delete(s.id);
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
    if (this.mode === "off") this.legacyRemoved();
    const s = this.writableSession(id);
    this.assertOperable(s);
    const taskId = this.taskId(s, id);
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

// 会话历史与投影。这里只读取 Provider 和本地日志，缓存与重建不允许触发命令提交。
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { SessionRepository, SessionRecord } from "../../sessions/repository.ts";
import type { KernelSessionState } from "./contracts.ts";
import type { SessionRunnerBridgeStore } from "./bridge-store.ts";
import type { SessionInputQueueStore } from "./input-queue.ts";
import { RunnerAgentStateProjector, type RunnerSessionConsumer } from "./runner-consumer.ts";
import type { RunnerSnapshot } from "./runner-snapshot.ts";
import { archivedSessionEventsSignature, readArchivedSessionEvents, RunnerCommandJournal, RunnerEventJournal, type RunnerCommandRecord, type RunnerEventRecord } from "../../runner/journals.ts";
import { log } from "../../util.ts";
import { initialHistorySignature, readInitialHistory, readInitialHistorySnapshot, writeInitialHistory } from "./initial-history.ts";
import { buildCodexResumeCommand } from "../../sessions/provider-home.ts";
import { commandSessionImages } from "./session-images.ts";
import { ROLE_CONTEXT_TAG, roleContextNotice, splitEnvelopes, splitRoleContext, stripRoleContext } from "../../role-context.ts";
import { decisionsNotice } from "../approval/notice-envelope.ts";
import { approvalModeOf } from "../approval/decision.ts";
// 会话投影的 pending[] 从 Decision 来：按数据根单例，和审批入口共享同一份 DecisionStore（投影路径是同步的，所以静态引入）
import { approvalService as approvalOverlay } from "../approval/service.ts";

/** 会话状态缓存条数。以前 32——生产 100+ 个会话，侧栏一次 states(all) 就把它整个抖掉，"热"调用和冷调用一样慢。 */
export const SESSION_STATE_CACHE_LIMIT=256;
/** 常驻投影器条数（每个持有该会话全部消息，大会话几 MB）；输入 blob 缓存上限（命令文本，很小）。 */
const PROJECTION_CACHE_LIMIT=64,INPUT_CACHE_LIMIT=5000;
/** 磁盘投影快照：中大会话（>=100 事件）空闲/终态时持久化投影结果，冷读/重启后 signature 一致直接命中，避免同步重放上万个 payload blob。 */
export const DISK_PROJECTION_MIN_EVENTS = 100;
const DISK_PROJECTION_VERSION = 5; // 重放旧 provider-notice，避免沿用未脱敏或 [object Object] 的投影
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

export class SessionHistory {
  constructor(
    private readonly repo: SessionRepository,
    private readonly runner: RunnerSessionConsumer,
    private readonly bridge: SessionRunnerBridgeStore,
    private readonly queue: SessionInputQueueStore,
  ) {}

  private get dataRoot(): string { return this.repo.dataRoot; }
  private readonly stateCache = new StateLru<string, { signature: string; state: KernelSessionState }>();
  private readonly projections = new StateLru<string, LiveProjection>(PROJECTION_CACHE_LIMIT);
  private readonly archiveMemo = new StateLru<string, { archiveKey: string; events: RunnerEventRecord[] }>(PROJECTION_CACHE_LIMIT);
  private readonly inputCache = new Map<string, string | undefined>();
  private rebuilds = 0;
  private readonly historyMarkers = new Map<string, import("./types.ts").DevMsg>();

  dispose():void { this.stateCache.clear(); this.projections.clear(); this.archiveMemo.clear(); this.inputCache.clear(); this.historyMarkers.clear(); }
  cacheSizeForTest():number{return this.stateCache.size;}
  projectionStatsForTest():{rebuilds:number;live:number}{return{rebuilds:this.rebuilds,live:this.projections.size};}

  invalidate(id: string): void { this.stateCache.delete(id); }
  reset(id: string): void {
    this.historyMarkers.delete(id);
    this.stateCache.delete(id);
    this.projections.delete(id);
  }
  conversation(s: SessionRecord, snapshot?: RunnerSnapshot): KernelSessionState {
    return this.projectHandoffChain(s, this.runnerState(s, snapshot), snapshot);
  }
  private readLegacySidecarMessages(s: SessionRecord): import("./types.ts").DevMsg[] {
    if (s.source !== "legacy" || s.archive) return [];
    const candidates = [...new Set([...(s.legacy?.metaFiles ?? []), ...s.taskIds.map((tid) => `${tid}.session.json`)])]
      .filter((name) => /^[A-Za-z0-9._-]+\.session\.json$/.test(name));
    for (const name of candidates) {
      const file = join(this.dataRoot, "tasks", name);
      if (!existsSync(file)) continue;
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(parsed?.messages)) continue;
        const normalized: import("./types.ts").DevMsg[] = parsed.messages.flatMap((m: any) => {
          if (!m || typeof m.text !== "string") return [];
          const role = ["user", "assistant", "tool", "system"].includes(m.role) ? m.role : m.role === "thinking" ? "assistant" : null;
          if (!role) return [];
          return [{
            role,
            text: m.text,
            ...(typeof m.name === "string" ? { name: m.name } : {}),
            ts: Number.isFinite(Date.parse(m.ts)) ? m.ts : s.updatedAt,
          } as import("./types.ts").DevMsg];
        });
        if (normalized.some((m) => m.role !== "system" || !["history", "diagnostic"].includes(String(m.name || "")))) {
          return normalized;
        }
      } catch { /* sidecar 损坏时保持向后回退 */ }
    }
    return [];
  }
  async ensureInitialHistory(s: SessionRecord,force=false): Promise<void> {
    const prior=readInitialHistorySnapshot(this.dataRoot,s.id);if(!s.nativeRef||(prior?.status==="ok"&&prior.nativeRef===s.nativeRef)||s.source==="native")return;
    const markerOnly=(list:readonly import("./types.ts").DevMsg[])=>list.length>0&&list.every((m)=>m.role==="system"&&["history","diagnostic"].includes(String(m.name||"")));
    if(!force&&prior?.nextRetryAt&&prior.nativeRef===s.nativeRef&&Date.now()<Date.parse(prior.nextRetryAt)){
      const sidecar=this.readLegacySidecarMessages(s);
      if(sidecar.length){writeInitialHistory(this.dataRoot,{status:"ok",sessionId:s.id,providerId:s.providerId,nativeRef:s.nativeRef,messages:sidecar},{overwrite:true});this.historyMarkers.delete(s.id);return;}
      this.historyMarkers.set(s.id,{role:"system",text:"历史会话暂时无法读取；稍后自动重试。",ts:new Date().toISOString()});return;
    }
    let messages: import("./types.ts").DevMsg[] = [];
    try { messages = await this.runner.readHistory({ providerId: s.providerId, nativeRef: s.nativeRef, ...(s.providerHome ? { providerHome: s.providerHome } : {}), cwd: s.cwd }); }
    catch {
      if (!messages.length) this.historyMarkers.set(s.id, { role: "system", text: "历史会话暂时无法读取；原始 Provider transcript 已保留。", ts: new Date().toISOString() });
    }
    if (!messages.length || markerOnly(messages)) {
      const sidecar = this.readLegacySidecarMessages(s);
      if (sidecar.length) {
        writeInitialHistory(this.dataRoot, { status: "ok", sessionId: s.id, providerId: s.providerId, nativeRef: s.nativeRef, messages: sidecar }, { overwrite: true });
        this.historyMarkers.delete(s.id);
        return;
      }
      const marker = markerOnly(messages) ? messages[0]! : (this.historyMarkers.get(s.id) ?? { role: "system", text: "Provider 历史暂时为空；后续读取会继续刷新。", ts: new Date().toISOString() });
      this.historyMarkers.set(s.id, marker);
      const attempts=(prior?.attempts??0)+1,delay=Math.min(300_000,1_000*2**Math.min(attempts-1,8));
      writeInitialHistory(this.dataRoot, { status: "unavailable", sessionId: s.id, providerId: s.providerId, nativeRef: s.nativeRef, messages: [],attempts,nextRetryAt:new Date(Date.now()+delay).toISOString() }, { overwrite: true });
      return;
    }
    writeInitialHistory(this.dataRoot, { status: "ok", sessionId: s.id, providerId: s.providerId, nativeRef: s.nativeRef, messages }, { overwrite: true }); this.historyMarkers.delete(s.id);
  }
  archivedState(s: SessionRecord): KernelSessionState {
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
  isolatedState(s:SessionRecord):KernelSessionState{const snapshot=readInitialHistorySnapshot(this.dataRoot,s.id);return{messages:snapshot?.messages??[],turn:"idle",alive:false,partial:"",pending:[],backend:s.providerId,providerId:s.providerId,control:s.control,resume:null,...(s.model?{model:s.model}:{}),...(s.effort?{effort:s.effort}:{}),stale:true,errorCode:"SESSION_RECORD_UNOPERABLE",operability:"read-only"};}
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
  roleEnvelopeOf(s: SessionRecord): string {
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
      const holder = { commands, autoCompactIds }, persistedHistory = readInitialHistory(this.dataRoot, s.id), history = persistedHistory.length ? persistedHistory : this.readLegacySidecarMessages(s);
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
inputs.push({role:"user",name:`command:${command.commandId}`,...(envelope.quote?{quote:envelope.quote}:{}),text:images.length?`📎×${images.length}${shown?` ${shown}`:""}`:shown,ts:command.acceptedAt,...(images.length?{images}:{})});}state.messages=[...state.messages,...inputs].sort((a,b)=>(Date.parse(a.ts||"")||0)-(Date.parse(b.ts||"")||0));const resume=!s.archive&&s.nativeRef?resumeFor(s,s.nativeRef):null;Object.assign(state,{resume,fullAccess:s.access==="full-access"||s.access==="bypass"});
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
  async syncExternalHistory(s: SessionRecord): Promise<boolean> {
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
    this.reset(s.id);
    return true;
  }
}

import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from "fs";
import { fsyncSync } from "../fs-durable.ts";
import { basename, dirname, join } from "path";
import { DurableJsonlJournal, stableJson, withRunnerFileLock, type JournalDiagnostic, type JournalRead, type JournalTailRepair } from "./durable-journal.ts";
import { RUNNER_MAX_BLOB_BYTES } from "./protocol.ts";

export const RUNNER_JOURNAL_SCHEMA_VERSION = 1 as const;
export type RunnerCommandKind = "start-run" | "resume-run" | "send-input" | "interrupt" | "approval-response" | "add-dir" | "set-access" | "set-options" | "new-session";
export interface RunnerCommandRecord {
  schemaVersion: 1; commandId: string; kind: RunnerCommandKind; acceptedAt: string;
  runId: string; sessionId: string; providerId: string;
  inputRef?: string; inputSha256?: string; inputBytes?: number;
  approvalRequestId?: string;
}
export type RunnerEventType = "dispatching" | "started" | "delta" | "message-completed" | "usage" | "provider-notice" | "session-updated" | "approval-requested" | "completed" | "failed" | "interrupted" | "unknown-outcome";
export type RunnerReasonCode = "provider_exit" | "provider_protocol_error" | "provider_result_error" | "provider_unavailable" | "provider_busy" | "provider_input_invalid" | "approval_stale" | "run_not_active" | "provider_no_ack" | "provider_no_progress" | "unsupported_command" | "approval_denied" | "user_interrupt" | "runner_lost_ownership" | "test_fixture";
export interface RunnerEventRecord {
  schemaVersion: 1; eventId: string; sequence: number; type: RunnerEventType; at: string;
  commandId: string; runId: string; sessionId: string; providerId: string;
  nativeRef?: string; approvalRequestId?: string; reason?: RunnerReasonCode; exitCode?: number;
  payloadRef?: string; payloadSha256?: string; payloadBytes?: number;
}

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const strictIso = (s: string) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(s) && new Date(s).toISOString() === s;
const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
function requiredId(v: unknown, key: string): asserts v is string { if (typeof v !== "string" || !idPattern.test(v)) throw new Error(`${key} 非法`); }
function optionalString(v: unknown, key: string): asserts v is string | undefined { if (v !== undefined && (typeof v !== "string" || !v || v.length > 512)) throw new Error(`${key} 非法`); }
function strictObject(raw: unknown, allowed: Set<string>): Record<string, unknown> {
  if (!plain(raw)) throw new Error("journal record 不是对象");
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw new Error("journal record 含未知字段");
  if (raw.schemaVersion !== 1) throw Object.assign(new Error(`不支持 schemaVersion=${String(raw.schemaVersion)}`), { code: "unsupported-schema" });
  return raw;
}
const commandKeys = new Set(["schemaVersion", "commandId", "kind", "acceptedAt", "runId", "sessionId", "providerId", "inputRef", "inputSha256", "inputBytes", "approvalRequestId"]);
const eventKeys = new Set(["schemaVersion", "eventId", "sequence", "type", "at", "commandId", "runId", "sessionId", "providerId", "nativeRef", "approvalRequestId", "reason", "exitCode", "payloadRef", "payloadSha256", "payloadBytes"]);
const commandKinds = new Set<RunnerCommandKind>(["start-run", "resume-run", "send-input", "interrupt", "approval-response", "add-dir", "set-access", "set-options", "new-session"]);
const eventTypes = new Set<RunnerEventType>(["dispatching", "started", "delta", "message-completed", "usage", "provider-notice", "session-updated", "approval-requested", "completed", "failed", "interrupted", "unknown-outcome"]);
const reasonCodes = new Set<RunnerReasonCode>(["provider_exit", "provider_protocol_error", "provider_result_error", "provider_unavailable", "provider_busy", "provider_input_invalid", "approval_stale", "run_not_active", "provider_no_ack", "provider_no_progress", "unsupported_command", "approval_denied", "user_interrupt", "runner_lost_ownership", "test_fixture"]);

function parseCommand(raw: unknown): RunnerCommandRecord {
  const r = strictObject(raw, commandKeys) as any;
  requiredId(r.commandId, "commandId"); requiredId(r.runId, "runId"); requiredId(r.sessionId, "sessionId"); requiredId(r.providerId, "providerId");
  if (!commandKinds.has(r.kind)) throw new Error("command kind 非法");
  if (typeof r.acceptedAt !== "string" || !strictIso(r.acceptedAt)) throw new Error("acceptedAt 非法");
  optionalString(r.inputRef, "inputRef"); optionalString(r.approvalRequestId, "approvalRequestId");
  if ((r.inputRef === undefined) !== (r.inputSha256 === undefined) || (r.inputRef === undefined) !== (r.inputBytes === undefined)) throw new Error("input ref/hash/bytes 必须一起出现");
  if (r.inputRef !== undefined && (!/^inputs\/[a-f0-9]{64}\.blob$/.test(r.inputRef) || !/^[a-f0-9]{64}$/.test(r.inputSha256) || !Number.isSafeInteger(r.inputBytes) || r.inputBytes < 0)) throw new Error("input blob 元数据非法");
  if ((r.kind !== "interrupt") !== (r.inputRef !== undefined)) throw new Error(`${r.kind} 输入契约非法`);
  if ((r.kind === "approval-response") !== (r.approvalRequestId !== undefined)) throw new Error("approval request 绑定非法");
  // 所有字段均为扁平原始值：浅拷贝隔离外部引用即可，避免热路径 6 万+ 行全量 structuredClone 带来的双倍内存与 CPU 抖动
  return { ...r };
}
function parseEvent(raw: unknown): RunnerEventRecord {
  const r = strictObject(raw, eventKeys) as any;
  for (const k of ["eventId", "commandId", "runId", "sessionId", "providerId"]) requiredId(r[k], k);
  if (!eventTypes.has(r.type)) throw new Error("event type 非法");
  if (!Number.isSafeInteger(r.sequence) || r.sequence < 1) throw new Error("event sequence 非法");
  if (typeof r.at !== "string" || !strictIso(r.at)) throw new Error("event at 非法");
  for (const k of ["nativeRef", "approvalRequestId", "reason", "payloadRef"]) optionalString(r[k], k);
  if (r.exitCode !== undefined && !Number.isInteger(r.exitCode)) throw new Error("exitCode 非法");
  if (r.reason !== undefined && !reasonCodes.has(r.reason)) throw new Error("reason 必须是分类码；provider 详情请先写 provider-notice");
  if ((r.payloadRef === undefined) !== (r.payloadSha256 === undefined) || (r.payloadRef === undefined) !== (r.payloadBytes === undefined)) throw new Error("payload ref/hash/bytes 必须一起出现");
  if (r.payloadRef !== undefined && (!/^payloads\/[a-f0-9]{64}\.blob$/.test(r.payloadRef) || !/^[a-f0-9]{64}$/.test(r.payloadSha256) || !Number.isSafeInteger(r.payloadBytes) || r.payloadBytes < 0)) throw new Error("payload blob 元数据非法");
  if (["delta", "message-completed", "usage", "provider-notice", "session-updated"].includes(r.type) && r.payloadRef === undefined) throw new Error(`${r.type} 必须外置 payload`);
  if (["failed", "unknown-outcome"].includes(r.type) && r.payloadRef !== undefined) throw new Error(`${r.type} 不得携带 payload；详情应先发 provider-notice`);
  if (r.type === "approval-requested" && (!r.approvalRequestId || r.payloadRef === undefined)) throw new Error("approval-requested 缺 request id/payload");
  return { ...r };
}

function without<T extends Record<string, unknown>>(record: T, keys: string[]): string { const copy = { ...record }; keys.forEach((k) => delete copy[k]); return stableJson(copy); }

/** payloads 采用 2 位十六进制前缀分片（256 个子目录），避免单目录堆积十万级小文件导致目录元数据 fsync / readdir 卡顿；
 *  inputs 与 attachments 体积小，保持平铺路径不变。逻辑 ref 契约仍统一为 `<family>/<sha256>.blob`。 */
export function runnerBlobPath(root: string, family: "inputs" | "payloads" | "attachments", sha256: string): string {
  if (family === "payloads") return join(root, "runner", "payloads", sha256.slice(0, 2), `${sha256}.blob`);
  return join(root, "runner", family, `${sha256}.blob`);
}

/** 读/查重路径解析：payloads 优先查 2-hex 分片路径，不存在时无缝回退旧平铺路径，保持历史数据零迁移可用。 */
export function resolveRunnerBlobPath(root: string, family: "inputs" | "payloads" | "attachments", sha256: string): string {
  const preferred = runnerBlobPath(root, family, sha256);
  if (family !== "payloads" || existsSync(preferred)) return preferred;
  const legacyFlat = join(root, "runner", "payloads", `${sha256}.blob`);
  return existsSync(legacyFlat) ? legacyFlat : preferred;
}

/** 返回某个 blob ref 在磁盘上实际存在的所有物理路径（含分片与旧平铺并存时的双路径），供隔离/清理使用。 */
export function existingRunnerBlobPaths(root: string, ref: string): string[] {
  const m = /^(inputs|payloads|attachments)\/([a-f0-9]{64})\.blob$/.exec(ref);
  if (!m) return [];
  const family = m[1] as "inputs" | "payloads" | "attachments", sha256 = m[2]!;
  const candidates = family === "payloads"
    ? [runnerBlobPath(root, "payloads", sha256), join(root, "runner", "payloads", `${sha256}.blob`)]
    : [runnerBlobPath(root, family, sha256)];
  return candidates.filter((p) => existsSync(p));
}

function durableBlob(root: string, family: "inputs" | "payloads", content: string): { ref: string; sha256: string; bytes: number } {
  const sha256 = hash(content), bytes = Buffer.byteLength(content), runner = join(root, "runner"), familyDir = join(runner, family);
  mkdirSync(runner, { recursive: true, mode: 0o700 }); chmodSync(runner, 0o700);
  mkdirSync(familyDir, { recursive: true, mode: 0o700 }); chmodSync(familyDir, 0o700);
  if (bytes > RUNNER_MAX_BLOB_BYTES) throw new Error("Runner blob 超过大小上限");
  const existing = resolveRunnerBlobPath(root, family, sha256);
  if (existsSync(existing)) {
    const found = readFileSync(existing, "utf8");
    if (hash(found) !== sha256) throw new Error("Runner blob hash 冲突或文件损坏");
    chmodSync(existing, 0o600);
    return { ref: `${family}/${sha256}.blob`, sha256, bytes };
  }
  const file = runnerBlobPath(root, family, sha256), dir = dirname(file);
  if (dir !== familyDir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
  const tmp = join(dir, `.${basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`), data = Buffer.from(content);
  const fd = openSync(tmp, "wx", 0o600);
  try { let offset = 0; while (offset < data.length) { const n = writeSync(fd, data, offset, data.length - offset); if (n <= 0) throw new Error("Runner blob 短写入"); offset += n; } fsyncSync(fd); }
  finally { closeSync(fd); }
  try { linkSync(tmp, file); } catch (e: any) { if (e?.code !== "EEXIST") throw e; }
  finally { unlinkSync(tmp); }
  chmodSync(file, 0o600);
  const dfd = openSync(dir, "r"); try { fsyncSync(dfd); } finally { closeSync(dfd); }
  if (hash(readFileSync(file, "utf8")) !== sha256) throw new Error("Runner blob 落盘校验失败");
  return { ref: `${family}/${sha256}.blob`, sha256, bytes };
}

function readBlob(root: string, family: "inputs" | "payloads", ref: string, sha256: string, bytes: number): string {
  const match = new RegExp(`^${family}/([a-f0-9]{64})\\.blob$`).exec(ref);
  if (!match || match[1] !== sha256 || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Runner blob 引用非法");
  const target = resolveRunnerBlobPath(root, family, sha256);
  let content: string;
  try {
    content = readFileSync(target, "utf8");
  } catch (e: any) {
    // 兼容并发平铺→分片硬链接迁移刚好 unlink(flat) 的极小窗口：重查分片路径一次
    if (family === "payloads" && e?.code === "ENOENT") content = readFileSync(runnerBlobPath(root, "payloads", sha256), "utf8");
    else throw e;
  }
  if (hash(content) !== sha256 || Buffer.byteLength(content) !== bytes) throw new Error("Runner blob hash/bytes 校验失败");
  return content;
}

export class RunnerCommandJournal {
  private readonly journal: DurableJsonlJournal<RunnerCommandRecord>;
  constructor(readonly dataRoot: string, private readonly testHooks: { afterBlobWritten?: () => void } = {}) {
    this.journal = new DurableJsonlJournal(join(dataRoot, "runner", "commands.jsonl"), parseCommand, (r) => r.commandId, (r) => without(r as any, ["acceptedAt"]));
  }
  read(): JournalRead<RunnerCommandRecord> { return this.journal.read(); }
  readStrict(): RunnerCommandRecord[] { return this.journal.readStrict(); }
  cacheToken(): string { return this.journal.cacheToken(); }
  repairTruncatedTail(): JournalTailRepair { return this.journal.repairTruncatedTail(); }
  accept(command: Omit<RunnerCommandRecord, "schemaVersion" | "acceptedAt" | "inputRef" | "inputSha256" | "inputBytes"> & { input?: string }, now = new Date().toISOString()) {
    const { input, ...base } = command;
    if (input === undefined) return this.journal.append({ schemaVersion: 1, acceptedAt: now, ...base } as RunnerCommandRecord);
    return withRunnerBlobMaintenanceLock(this.dataRoot, () => {
      const blob = durableBlob(this.dataRoot, "inputs", input); this.testHooks.afterBlobWritten?.();
      return this.journal.append({ schemaVersion: 1, acceptedAt: now, ...base, inputRef: blob.ref, inputSha256: blob.sha256, inputBytes: blob.bytes } as RunnerCommandRecord);
    });
  }
  // accepted 只证明 durable 收到；无论 Runner 重启前是否处理，都不从 journal 自动 replay。
  find(commandId: string): RunnerCommandRecord | undefined { requiredId(commandId, "commandId"); return this.journal.get(commandId); }
  readInput(record: RunnerCommandRecord): string | undefined {
    const parsed = parseCommand(record);
    return parsed.inputRef ? readBlob(this.dataRoot, "inputs", parsed.inputRef, parsed.inputSha256!, parsed.inputBytes!) : undefined;
  }
}

export class RunnerEventJournal {
  private readonly journal: DurableJsonlJournal<RunnerEventRecord>;
  private readonly commands: RunnerCommandJournal;
  constructor(readonly dataRoot: string, private readonly testHooks: { afterBlobWritten?: () => void } = {}) {
    this.commands = new RunnerCommandJournal(dataRoot);
    this.journal = new DurableJsonlJournal(join(dataRoot, "runner", "events.jsonl"), parseEvent, (r) => r.eventId, (r) => without(r as any, ["at"]), undefined,
      (records, next) => {
        const command = this.commands.find(next.commandId);
        if (!command) throw new Error("event 对应 command 尚未 durable accepted");
        for (const key of ["runId", "sessionId", "providerId"] as const) if (command[key] !== next[key]) throw new Error(`event ${key} 与 command 冲突`);
        const state = eventState(records, next.commandId, next.runId), expected = state.count + 1;
        if (next.sequence !== expected) throw new Error(`event sequence 非连续，期望 ${expected}`);
        if (state.terminal) throw new Error("terminal 后拒绝追加 event");
        if (next.type === "dispatching" && state.count > 0) throw new Error("dispatching 必须是首个 event");
        if (next.type === "started" && state.started) throw new Error("started 只能出现一次");
        if (!state.started && next.type !== "dispatching" && next.type !== "started" && next.type !== "provider-notice" && !terminalBeforeStarted(next.type)) throw new Error("started 前拒绝该 event");
      }, (records, next) => updateEventState(records, next));
  }
  private crossValidate(result: JournalRead<RunnerEventRecord>): JournalRead<RunnerEventRecord> {
    if (result.diagnostics.length) return result;
    let commands: RunnerCommandRecord[];
    try { commands = this.commands.readStrict(); }
    catch (e) { return { records: result.records, diagnostics: [crossDiagnostic(0, "command-journal", e)] }; }
    // 指纹必须在两次 read 之后取，代表的正是刚拿到的这份内容
    const key = join(this.dataRoot, "runner", "events.jsonl"), events = this.journal.cacheToken(), commandsToken = this.commands.cacheToken();
    const memo = crossMemos.get(key);
    const resumable = !!memo && !memo.diagnostics.length && memo.processed <= result.records.length
      && grewInPlace(memo.events, events) && grewInPlace(memo.commands, commandsToken);
    if (resumable && memo!.processed === result.records.length) {
      // 无新增事件且 commands 已通过严格读校验：无需重建 command Map 或重跑 fold（50ms 热轮询零拷贝快路径）
      if (events && commandsToken) { memo!.events = events; memo!.commands = commandsToken; }
      return { records: result.records, diagnostics: [] };
    }
    const states = resumable ? memo!.states : new Map<string, EventState>(), diagnostics: JournalDiagnostic[] = [];
    const eventsByCommand = resumable ? memo!.eventsByCommand : new Map<string, RunnerEventRecord[]>();
    const byCommand = resumable && memo!.byCommandToken === commandsToken
      ? memo!.byCommand
      : new Map(commands.map((c) => [c.commandId, c]));
    foldEventHistory(result.records, byCommand, states, diagnostics, resumable ? memo!.processed : 0, eventsByCommand);
    if (events && commandsToken) crossMemos.set(key, { events, commands: commandsToken, byCommandToken: commandsToken, processed: result.records.length, states, diagnostics, byCommand, eventsByCommand });
    else crossMemos.delete(key);
    return { records: result.records, diagnostics };
  }
  read(): JournalRead<RunnerEventRecord> { return this.crossValidate(this.journal.read()); }
  /** 热路径（daemon 50ms 轮询 + 大量 API handler）：走 readShared 拿共享冻结记录。
   *  原来这里经 read() 走底层 structuredClone，14k 条记录实测单次 13.8ms、随 journal 线性增长，
   *  是 daemon 主线程周期性卡顿的主因；共享路径同一份数据只要 0.02ms。
   *  调用方全是 filter/find/投影等只读用法；记录进缓存时已深冻结，写入会当场 TypeError。
   *  要可变副本的用 read()。 */
  readStrict(): RunnerEventRecord[] {
    const result = this.crossValidate(this.journal.readShared());
    if (result.diagnostics.length) throw new Error(`events.jsonl 有 ${result.diagnostics.length} 条跨 journal 或 lifecycle 损坏记录（${describeDiagnostics(result.diagnostics)}）`);
    return result.records;
  }
  cacheToken(): string { return this.journal.cacheToken(); }
  /** 按 commandId 增量查已校验的热事件（Runner query-command 50-500ms 高频热路径）：
   *  先走同口径 crossValidate 保证损坏/换 inode fail-closed，再 O(1) 定位该命令分桶；
   *  无新事件时直接 O(1) 返回空数组，不再对全量 6 万+ 热事件做 readStrict().filter(...)。 */
  eventsForCommand(commandId: string, afterSequence = 0): RunnerEventRecord[] {
    const result = this.crossValidate(this.journal.readShared());
    if (result.diagnostics.length) throw new Error(`events.jsonl 有 ${result.diagnostics.length} 条跨 journal 或 lifecycle 损坏记录（${describeDiagnostics(result.diagnostics)}）`);
    if (!result.records.length) return [];
    const memo = crossMemos.get(join(this.dataRoot, "runner", "events.jsonl"));
    const bucket = memo && !memo.diagnostics.length && memo.processed === result.records.length
      ? memo.eventsByCommand.get(commandId)
      : undefined;
    if (!bucket) {
      if (memo && !memo.diagnostics.length && memo.processed === result.records.length) return [];
      return result.records.filter((event) => event.commandId === commandId && event.sequence > afterSequence);
    }
    if (!bucket.length) return [];
    if (afterSequence > 0 && bucket[bucket.length - 1].sequence <= afterSequence) return [];
    if (afterSequence <= 0) return [...bucket];
    return bucket.filter((event) => event.sequence > afterSequence);
  }
  /** 只给归档压缩用：整体重写热 journal。调用方必须保证 records 仍满足全部不变量。 */
  rewriteRetained(base: readonly RunnerEventRecord[], records: readonly RunnerEventRecord[], keepTail?: (record: RunnerEventRecord) => boolean): void { this.journal.rewrite(base, records, keepTail); }
  repairTruncatedTail(): JournalTailRepair { return this.journal.repairTruncatedTail(); }
  append(event: Omit<RunnerEventRecord, "schemaVersion" | "sequence" | "payloadRef" | "payloadSha256" | "payloadBytes"> & { sequence?: number; payload?: string }) {
    const { payload, ...base } = event;
    const append = (blob?: { ref: string; sha256: string; bytes: number }) => this.journal.appendWith((records, lookup) => ({ schemaVersion: 1, ...base, sequence: event.sequence ?? lookup(event.eventId)?.sequence ?? eventState(records, event.commandId, event.runId).count + 1, ...(blob ? { payloadRef: blob.ref, payloadSha256: blob.sha256, payloadBytes: blob.bytes } : {}) }));
    if (payload === undefined) return append();
    return withRunnerBlobMaintenanceLock(this.dataRoot, () => { const blob = durableBlob(this.dataRoot, "payloads", payload); this.testHooks.afterBlobWritten?.(); return append(blob); });
  }
  readPayload(record: RunnerEventRecord): string | undefined {
    const parsed = parseEvent(record);
    return parsed.payloadRef ? readBlob(this.dataRoot, "payloads", parsed.payloadRef, parsed.payloadSha256!, parsed.payloadBytes!) : undefined;
  }
}

const terminalEvent = (type: RunnerEventType) => type === "completed" || type === "failed" || type === "interrupted" || type === "unknown-outcome";
// Provider 可能在发出 started 前明确失败；Runner 重启也必须能把已接管但结果不可证的
// command 收敛为 unknown-outcome。其余事件仍需 started 作为严格前置条件。
const terminalBeforeStarted = (type: RunnerEventType) => type === "failed" || type === "unknown-outcome";
type EventState = { count: number; started: boolean; terminal: boolean };
const eventIndexes = new WeakMap<readonly RunnerEventRecord[], Map<string, EventState>>();
const eventKey = (commandId: string, runId: string) => `${commandId}\0${runId}`;
function eventIndex(records: readonly RunnerEventRecord[]): Map<string, EventState> {
  let index = eventIndexes.get(records); if (index) return index;
  index = new Map();
  for (const event of records) {
    const key = eventKey(event.commandId, event.runId), state = index.get(key) ?? { count: 0, started: false, terminal: false };
    state.count++; state.started ||= event.type === "started"; state.terminal ||= terminalEvent(event.type); index.set(key, state);
  }
  eventIndexes.set(records, index); return index;
}
function eventState(records: readonly RunnerEventRecord[], commandId: string, runId: string): EventState {
  return eventIndex(records).get(eventKey(commandId, runId)) ?? { count: 0, started: false, terminal: false };
}
function updateEventState(records: readonly RunnerEventRecord[], next: RunnerEventRecord): void {
  const index = eventIndex(records), key = eventKey(next.commandId, next.runId), prior = index.get(key) ?? { count: 0, started: false, terminal: false };
  // onAppended 收到的 records 已含 next；若 index 刚由该数组构建，状态已经包含本事件，不再重复加。
  if (prior.count >= next.sequence) return;
  index.set(key, { count: prior.count + 1, started: prior.started || next.type === "started", terminal: prior.terminal || terminalEvent(next.type) });
}

export interface RunnerBlobAudit { referenced: string[]; orphans: string[]; temporary: string[]; backups: string[]; }
export function auditRunnerBlobs(dataRoot: string): RunnerBlobAudit {
  const commandRepo = new RunnerCommandJournal(dataRoot), commands = commandRepo.readStrict(), events = new RunnerEventJournal(dataRoot).readStrict();
  const referenced = new Set([...commands.flatMap((r) => r.inputRef ? [r.inputRef] : []), ...events.flatMap((r) => r.payloadRef ? [r.payloadRef] : [])]);
  // 归档过的事件仍然引用着自己的 payload——archiveRunnerEvents 把记录搬进
  // runner/archive/sessions/ 时明确不动 blob，会话历史照样要靠它们渲染。审计只认热 journal 的话，
  // 归档一发生（保留期 30 天，所以装机头一个月看不出来）那批 blob 就会集体被判成 orphan；
  // 谁再把 quarantineRunnerOrphans 接上去，搬走的就是还在用的历史。
  // 用正则直接扫原文而不是逐行 JSON.parse：坏行被跳过会**少算**引用，而少算的后果是误删。
  // 同理，某份归档读不出来就整个审计作废（readStrict 遇损坏也是这么抛的）——「证明不了是孤儿」
  // 必须表现为报错，不能表现为「它是孤儿」。
  const archiveDir = join(dataRoot, "runner", "archive", "sessions");
  if (existsSync(archiveDir)) for (const name of readdirSync(archiveDir)) {
    if (!name.endsWith(".jsonl")) continue;
    let raw: string;
    try { raw = readFileSync(join(archiveDir, name), "utf8"); }
    catch (error) { throw new Error(`归档 ${name} 读取失败，无法判定 blob 引用：${error instanceof Error ? error.message : String(error)}`); }
    for (const [, ref] of raw.matchAll(/"payloadRef"\s*:\s*"(payloads\/[a-f0-9]{64}\.blob)"/g)) referenced.add(ref);
  }
  const collectAttachments = (value: unknown): void => { if (Array.isArray(value)) return value.forEach(collectAttachments); if (!plain(value)) return; if (plain(value.blob) && typeof value.blob.ref === "string" && /^attachments\/[a-f0-9]{64}\.blob$/.test(value.blob.ref)) referenced.add(value.blob.ref); Object.values(value).forEach(collectAttachments); };
  for (const command of commands) { try { const input = commandRepo.readInput(command); if (input) collectAttachments(JSON.parse(input)); } catch { /* strict command journal remains authoritative; non-JSON inputs simply have no attachment refs */ } }
  const runner = join(dataRoot, "runner"), blobSet = new Set<string>(), tempFiles: string[] = [];
  for (const family of ["inputs", "payloads", "attachments"] as const) {
    const dir = join(runner, family); if (!existsSync(dir)) continue;
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) {
      if (family === "payloads" && /^[a-f0-9]{2}$/.test(name)) {
        const sub = join(dir, name);
        let isDir = false;
        try { isDir = statSync(sub).isDirectory(); } catch { continue; }
        if (!isDir) continue;
        chmodSync(sub, 0o700);
        for (const child of readdirSync(sub)) {
          if (child.includes(".tmp")) { tempFiles.push(`payloads/${name}/${child}`); continue; }
          if (/^[a-f0-9]{64}\.blob$/.test(child) && child.startsWith(name)) blobSet.add(`payloads/${child}`);
        }
        continue;
      }
      if (name.includes(".tmp")) { tempFiles.push(`${family}/${name}`); continue; }
      if (/^[a-f0-9]{64}\.blob$/.test(name)) blobSet.add(`${family}/${name}`);
    }
  }
  const blobs = [...blobSet];
  const otherRunnerFiles = existsSync(runner) ? readdirSync(runner) : [];
  const materialized = join(runner, "tmp"), crashMaterialized = existsSync(materialized) ? (readdirSync(materialized, { recursive: true }) as string[]).map((f) => `tmp/${f}`) : [];
  return { referenced: [...referenced].sort(), orphans: blobs.filter((f) => !referenced.has(f)).sort(), temporary: [...tempFiles, ...otherRunnerFiles.filter((f) => f.includes(".tmp")), ...crashMaterialized].sort(), backups: otherRunnerFiles.filter((f) => f.includes(".backup.")).sort() };
}

const runnerBlobLockFile = (dataRoot: string) => join(dataRoot, "runner", ".blob-maintenance");
/** 锁序只能是 blob-maintenance → command/event journal；journal 持锁期间禁止反向获取 blob 锁。 */
export function withRunnerBlobMaintenanceLock<T>(dataRoot: string, fn: () => T): T {
  return withRunnerFileLock(runnerBlobLockFile(dataRoot), () => fn());
}

/** 显式隔离审计确认的 orphan；从不自动删除，且拒绝调用方提供未在最新审计中的路径。 */
export function quarantineRunnerOrphans(dataRoot: string, refs: readonly string[], testHooks: { afterAudit?: () => void } = {}): string[] {
  return withRunnerBlobMaintenanceLock(dataRoot, () => {
    // 调用方看到的旧 audit 不能作为依据；必须在维护锁内重新证明仍是 orphan。
    const audit = auditRunnerBlobs(dataRoot), allowed = new Set(audit.orphans), runner = join(dataRoot, "runner"); testHooks.afterAudit?.();
    if (refs.some((r) => !allowed.has(r))) throw new Error("只能隔离锁内最新审计确认的 orphan blob");
    if (!refs.length) return [];
    const quarantine = join(runner, "quarantine", new Date().toISOString().replaceAll(":", "-")); mkdirSync(quarantine, { recursive: true, mode: 0o700 }); chmodSync(quarantine, 0o700);
    const sourceDirs = new Set<string>(), moved: string[] = [];
    try {
      for (const ref of refs) {
        const sources = existingRunnerBlobPaths(dataRoot, ref);
        sources.forEach((source, idx) => {
          const sourceDir = dirname(source);
          const target = join(quarantine, `${ref.replace("/", "--")}${idx > 0 ? `.dup${idx}` : ""}`);
          sourceDirs.add(sourceDir); renameSync(source, target); moved.push(target);
        });
      }
    } finally {
      for (const dir of [...sourceDirs, quarantine]) { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } }
    }
    return moved;
  });
}

/** 报错里带上前两条是哪一行、什么原因：以前只有条数，生产出事时看不出是哪条记录（2026-11-08） */
function describeDiagnostics(diagnostics: readonly JournalDiagnostic[]): string {
  return diagnostics.slice(0, 2).map((d) => `第 ${d.line} 条：${d.reason}`).join("；") + (diagnostics.length > 2 ? "；…" : "");
}
function crossDiagnostic(line: number, identity: string, error: unknown): JournalDiagnostic {
  return { line, code: "invalid-shape", reason: `${identity}：${error instanceof Error ? error.message : String(error)}`, fingerprint: hash(identity).slice(0, 16), unterminated: false };
}
/** 从 `from` 开始把事件折进 `states`，诊断追加进 `diagnostics`。events 前缀不变时可续算——
 *  这是热路径增量校验的基础（见 RunnerEventJournal.crossValidate）。 */
function foldEventHistory(events: readonly RunnerEventRecord[], byCommand: Map<string, RunnerCommandRecord>, states: Map<string, EventState>, diagnostics: JournalDiagnostic[], from: number, eventsByCommand?: Map<string, RunnerEventRecord[]>): void {
  for (let index = from; index < events.length; index++) {
    const event = events[index];
    try {
      const command = byCommand.get(event.commandId); if (!command) throw new Error("event 对应 command 不存在");
      for (const key of ["runId", "sessionId", "providerId"] as const) if (command[key] !== event[key]) throw new Error(`event ${key} 与 command 冲突`);
      const key = eventKey(event.commandId, event.runId), state = states.get(key) ?? { count: 0, started: false, terminal: false };
      if (event.sequence !== state.count + 1) throw new Error(`event sequence 非连续，期望 ${state.count + 1}`);
      if (state.terminal) throw new Error("terminal 后存在 event");
      if (event.type === "started" && state.started) throw new Error("started 重复");
      if (event.type === "dispatching" && state.count > 0) throw new Error("dispatching 不是首个 event");
      if (!state.started && event.type !== "dispatching" && event.type !== "started" && event.type !== "provider-notice" && !terminalBeforeStarted(event.type)) throw new Error("started 前存在非法 event");
      states.set(key, { count: state.count + 1, started: state.started || event.type === "started", terminal: state.terminal || terminalEvent(event.type) });
      if (eventsByCommand) {
        const list = eventsByCommand.get(event.commandId);
        if (list) list.push(event); else eventsByCommand.set(event.commandId, [event]);
      }
    } catch (e) { diagnostics.push(crossDiagnostic(index + 1, event.eventId, e)); }
  }
}
function validateEventHistory(events: readonly RunnerEventRecord[], commands: readonly RunnerCommandRecord[]): JournalDiagnostic[] {
  const diagnostics: JournalDiagnostic[] = [];
  foldEventHistory(events, new Map(commands.map((c) => [c.commandId, c])), new Map<string, EventState>(), diagnostics, 0);
  return diagnostics;
}
/** 增量交叉校验的备忘：只在「两个 journal 都同 inode 且只增长、且上次没有任何诊断」时复用。
 *  上次无诊断意味着已处理前缀里每条 event 都成功查到了 command；command 记录不可变、只追加，
 *  所以新增 command 不可能让已通过的前缀反过来失败。一旦出现诊断就退回全量，fail closed。 */
type CrossMemo = { events: string; commands: string; byCommandToken: string; processed: number; states: Map<string, EventState>; diagnostics: JournalDiagnostic[]; byCommand: Map<string, RunnerCommandRecord>; eventsByCommand: Map<string, RunnerEventRecord[]> };
const crossMemos = new Map<string, CrossMemo>();
export function grewInPlace(before: string, after: string): boolean {
  if (!before || !after) return false;
  const a = before.split(":"), b = after.split(":");
  return a[0] === b[0] && a[1] === b[1] && BigInt(b[2]) >= BigInt(a[2]);
}

/** 事件归档：热 journal 只留最近 RETENTION_DAYS 天，更早的**整条命令**移进
 *  `runner/archive/sessions/<sessionId>.jsonl`。一条都不删——旧会话打开时按需回读。
 *
 *  为什么必须整条命令一起搬：validateEventHistory 要求每个 (commandId, runId) 的 sequence
 *  从 1 连续，只搬走一半会让留下的部分立刻判为损坏。
 *  为什么只搬已终结的命令：还在跑的命令随时会追加新事件，搬走就等于把活跃会话搞坏。
 *  为什么归档时可跳过冗余 delta：对已终结且已有 message-completed 的命令，delta 只是流式打字机分片，
 *  完整回复已由 message-completed 承载，终结时 partial 也会清空；跳过它们可减少归档体积并释放大量 delta payload blob。
 *  commands.jsonl 和被引用的 payload blob 都不动——归档事件的 payload 仍要能渲染。 */
// 30 → 7（2026-11-06）→ 3（2026-12-04）：重度使用时 7 天热 journal 仍累积 6.4 万行 / 30MB / ~200MB 常驻内存，
// 内存吃紧时易放大换页抖动；缩到 3 天将热 journal 压回 ~1.5 万行 / ~7MB，旧会话仍可按需从归档完整回读。
export const RUNNER_EVENT_RETENTION_DAYS = 3;
export type RunnerArchiveResult = { archived: number; kept: number; sessions: string[]; skipped: number; droppedDeltas: number };

/** 归档过滤：已终结且含 message-completed 的命令中，delta 仅是临时流式分片，可安全裁剪。 */
export function filterRedundantArchivedDeltas(events: readonly RunnerEventRecord[]): { kept: RunnerEventRecord[]; droppedDeltas: number } {
  const commandFlags = new Map<string, { terminal: boolean; hasMessageCompleted: boolean }>();
  for (const e of events) {
    const f = commandFlags.get(e.commandId) ?? { terminal: false, hasMessageCompleted: false };
    if (terminalEvent(e.type)) f.terminal = true;
    if (e.type === "message-completed") f.hasMessageCompleted = true;
    commandFlags.set(e.commandId, f);
  }
  const kept: RunnerEventRecord[] = [];
  let droppedDeltas = 0;
  for (const e of events) {
    if (e.type === "delta") {
      const f = commandFlags.get(e.commandId);
      if (f?.terminal && f.hasMessageCompleted) { droppedDeltas++; continue; }
    }
    kept.push(e);
  }
  return { kept, droppedDeltas };
}

export function archiveRunnerEvents(dataRoot: string, opts: { retentionDays?: number; now?: Date; pruneDeltas?: boolean; dryRun?: boolean } = {}): RunnerArchiveResult {
  const retention = opts.retentionDays ?? RUNNER_EVENT_RETENTION_DAYS, now = opts.now ?? new Date();
  const pruneDeltas = opts.pruneDeltas !== false;
  const cutoff = now.getTime() - retention * 86_400_000;
  const journal = new RunnerEventJournal(dataRoot), events = journal.readStrict();
  const byCommand = new Map<string, RunnerEventRecord[]>();
  for (const event of events) { const list = byCommand.get(event.commandId); list ? list.push(event) : byCommand.set(event.commandId, [event]); }

  const archivable = new Set<string>(); let skipped = 0;
  for (const [commandId, list] of byCommand) {
    const terminal = list.some((e) => terminalEvent(e.type));
    const newest = Math.max(...list.map((e) => Date.parse(e.at) || 0));
    if (!terminal) { skipped++; continue; }                       // 还在跑，不动
    if (!newest || newest >= cutoff) continue;                    // 太新，留在热 journal
    archivable.add(commandId);
  }
  if (!archivable.size) return { archived: 0, kept: events.length, sessions: [], skipped, droppedDeltas: 0 };

  const moving = events.filter((e) => archivable.has(e.commandId)), keeping = events.filter((e) => !archivable.has(e.commandId));
  const { kept: archiveRows, droppedDeltas } = pruneDeltas ? filterRedundantArchivedDeltas(moving) : { kept: moving, droppedDeltas: 0 };
  if (opts.dryRun) {
    const sessions = [...new Set(archiveRows.map((e) => e.sessionId))];
    return { archived: moving.length, kept: keeping.length, sessions, skipped, droppedDeltas };
  }
  const dir = join(dataRoot, "runner", "archive", "sessions");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bySession = new Map<string, RunnerEventRecord[]>();
  for (const event of archiveRows) { const list = bySession.get(event.sessionId); list ? list.push(event) : bySession.set(event.sessionId, [event]); }

  // 先把归档写durable，再重写热 journal：中途崩溃最坏是归档里多一份重复（回读按 eventId 去重），
  // 绝不会两边都没有。顺序反过来才会丢数据。
  for (const [sessionId, list] of bySession) {
    const file = join(dir, `${sessionId.replaceAll("/", "_")}.jsonl`);
    const fd = openSync(file, "a", 0o600);
    try { writeSync(fd, list.map((e) => JSON.stringify(e) + "\n").join("")); fsyncSync(fd); } finally { closeSync(fd); }
    chmodSync(file, 0o600);
  }
  // base = events：归档读完之后 Runner 追加的事件在锁内补到 keeping 后面（归档的都是已终结命令，不会再有新事件，过滤只是保险）
  journal.rewriteRetained(events, keeping, (e) => !archivable.has(e.commandId));
  return { archived: moving.length, kept: keeping.length, sessions: [...bySession.keys()], skipped, droppedDeltas };
}

const archivedSessionEventsPath = (dataRoot: string, sessionId: string) => join(dataRoot, "runner", "archive", "sessions", `${sessionId.replaceAll("/", "_")}.jsonl`);
/** 归档文件的廉价指纹（size:mtime）：一天最多变一次，投影缓存靠它决定要不要重建，不必每次回读整份归档。 */
export function archivedSessionEventsSignature(dataRoot: string, sessionId: string): string { try { const st = statSync(archivedSessionEventsPath(dataRoot, sessionId)); return `${st.size}:${st.mtimeMs}`; } catch { return "none"; } }
/** 回读某个会话的归档事件（按 eventId 去重，按 at 排序）。没有归档就返回空数组。 */
export function readArchivedSessionEvents(dataRoot: string, sessionId: string): RunnerEventRecord[] {
  const file = archivedSessionEventsPath(dataRoot, sessionId);
  if (!existsSync(file)) return [];
  const seen = new Set<string>(), out: RunnerEventRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try { const record = parseEvent(JSON.parse(line)); if (!seen.has(record.eventId)) { seen.add(record.eventId); out.push(record); } } catch { /* 坏行跳过：归档是只读展示用，不作判定依据 */ }
  }
  return out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
}

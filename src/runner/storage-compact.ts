/**
 * Runner 存储治理与安全压缩：
 * 1. 归档热 events.jsonl（默认 3 天保留，跳过已终结且含 message-completed 命令的冗余 delta）；
 * 2. 裁剪历史 archive/sessions/*.jsonl 中的冗余 delta（单文件原子 tmp+fsync+rename，不丢任何正文）；
 * 3. 将旧平铺 payloads/<sha256>.blob 通过硬链接+fsync+unlink 无竞态分片迁入 payloads/<ab>/<sha256>.blob；
 * 4. 两阶段短锁清理孤儿 payload blob（每批仅短持 .blob-maintenance 锁并增量复核新追加事件，绝不阻塞 Runner 50ms 写锁）；
 * 5. 当 V4 sessions-v4.sqlite 就绪时，安全移除已废弃的 V3 sessions.sqlite。
 */
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from "fs";
import { dirname, join } from "path";
import { fsyncSync } from "../fs-durable.ts";
import {
  archiveRunnerEvents,
  existingRunnerBlobPaths,
  filterRedundantArchivedDeltas,
  grewInPlace,
  RUNNER_EVENT_RETENTION_DAYS,
  runnerBlobPath,
  RunnerEventJournal,
  withRunnerBlobMaintenanceLock,
  type RunnerArchiveResult,
  type RunnerEventRecord,
} from "./journals.ts";

const sha256Of = (content: string) => new Bun.CryptoHasher("sha256").update(content).digest("hex");
const FLAT_BLOB_RE = /^([a-f0-9]{64})\.blob$/;
const SHARD_DIR_RE = /^[a-f0-9]{2}$/;
const PAYLOAD_REF_RE = /"payloadRef"\s*:\s*"(payloads\/[a-f0-9]{64}\.blob)"/g;

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export interface PruneArchivedDeltasResult {
  filesScanned: number;
  filesRewritten: number;
  droppedDeltas: number;
}

/** 扫描 archive/sessions/*.jsonl，裁掉「已终结且含 message-completed」命令中的冗余 delta 事件。
 *  无 message-completed 的命令、或非标准损坏行均原样保留；单文件原子重写，崩溃安全。 */
export function pruneArchivedSessionDeltas(dataRoot: string, opts: { dryRun?: boolean } = {}): PruneArchivedDeltasResult {
  const dryRun = !!opts.dryRun;
  const dir = join(dataRoot, "runner", "archive", "sessions");
  if (!existsSync(dir)) return { filesScanned: 0, filesRewritten: 0, droppedDeltas: 0 };

  let filesScanned = 0, filesRewritten = 0, droppedDeltas = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    filesScanned++;
    const file = join(dir, name);
    const raw = readFileSync(file, "utf8");
    const rawLines = raw.split("\n");
    const entries: { rawLine: string; parsed?: RunnerEventRecord }[] = [];
    const parsedEvents: RunnerEventRecord[] = [];
    for (const line of rawLines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as RunnerEventRecord;
        if (obj && typeof obj.eventId === "string" && typeof obj.commandId === "string" && typeof obj.type === "string") {
          entries.push({ rawLine: line, parsed: obj });
          parsedEvents.push(obj);
          continue;
        }
      } catch { /* 保留无法解析的原始行，不静默丢弃 */ }
      entries.push({ rawLine: line });
    }

    const { kept, droppedDeltas: fileDropped } = filterRedundantArchivedDeltas(parsedEvents);
    if (!fileDropped) continue;

    droppedDeltas += fileDropped;
    filesRewritten++;
    if (dryRun) continue;

    const keptSet = new Set<RunnerEventRecord>(kept);
    const outLines: string[] = [];
    for (const entry of entries) {
      if (entry.parsed && !keptSet.has(entry.parsed)) continue;
      outLines.push(entry.rawLine);
    }
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const body = outLines.length ? `${outLines.join("\n")}\n` : "";
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        const buf = Buffer.from(body);
        let offset = 0;
        while (offset < buf.length) {
          const n = writeSync(fd, buf, offset, buf.length - offset);
          if (n <= 0) throw new Error("归档重写短写入");
          offset += n;
        }
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(tmp, file);
      chmodSync(file, 0o600);
    } finally {
      try { rmSync(tmp, { force: true }); } catch {}
    }
  }
  if (!dryRun && filesRewritten > 0) fsyncDir(dir);
  return { filesScanned, filesRewritten, droppedDeltas };
}

export interface ShardPayloadsResult {
  flatFound: number;
  migrated: number;
  deduplicated: number;
  errors: number;
}

/** 将 payloads/ 根目录下旧平铺的 <sha256>.blob 原子迁入 payloads/<ab>/<sha256>.blob：
 *  采用 linkSync(flat, sharded) → fsync(shardDir) → unlinkSync(flat) 顺序，与 readBlob 的 ENOENT 回退重查配合，
 *  全程零拷贝、无并发读 ENOENT、且不长占 .blob-maintenance 锁。 */
export async function shardFlatPayloadBlobs(
  dataRoot: string,
  opts: { dryRun?: boolean; batchSize?: number; pauseMs?: number } = {},
): Promise<ShardPayloadsResult> {
  const dryRun = !!opts.dryRun;
  const batchSize = Math.max(10, Math.floor(opts.batchSize ?? 500));
  const pauseMs = Math.max(0, Math.floor(opts.pauseMs ?? 2));
  const payloadsDir = join(dataRoot, "runner", "payloads");
  if (!existsSync(payloadsDir)) return { flatFound: 0, migrated: 0, deduplicated: 0, errors: 0 };

  const flatNames: { name: string; sha256: string }[] = [];
  for (const name of readdirSync(payloadsDir)) {
    const m = FLAT_BLOB_RE.exec(name);
    if (m) flatNames.push({ name, sha256: m[1]! });
  }
  if (!flatNames.length || dryRun) {
    return { flatFound: flatNames.length, migrated: dryRun ? flatNames.length : 0, deduplicated: 0, errors: 0 };
  }

  let migrated = 0, deduplicated = 0, errors = 0;
  const ensuredShards = new Set<string>();

  for (let i = 0; i < flatNames.length; i += batchSize) {
    const slice = flatNames.slice(i, i + batchSize);
    const touchedShardDirs = new Set<string>();
    const linkedToUnlink: { flat: string; sharded: string; wasDedup: boolean }[] = [];

    for (const item of slice) {
      const flat = join(payloadsDir, item.name);
      const sharded = runnerBlobPath(dataRoot, "payloads", item.sha256);
      const shardDir = dirname(sharded);
      try {
        if (!ensuredShards.has(shardDir)) {
          mkdirSync(shardDir, { recursive: true, mode: 0o700 });
          chmodSync(shardDir, 0o700);
          ensuredShards.add(shardDir);
        }
        let wasDedup = false;
        if (existsSync(sharded)) {
          // 目标分片已存在：确认内容校验无误后才移除重复平铺副本
          if (sha256Of(readFileSync(sharded, "utf8")) !== item.sha256) {
            errors++;
            continue;
          }
          wasDedup = true;
        } else {
          try {
            linkSync(flat, sharded);
          } catch (e: any) {
            if (e?.code === "EEXIST") wasDedup = true;
            else if (e?.code === "ENOENT") continue;
            else throw e;
          }
          touchedShardDirs.add(shardDir);
        }
        linkedToUnlink.push({ flat, sharded, wasDedup });
      } catch {
        errors++;
      }
    }

    for (const d of touchedShardDirs) {
      try { fsyncDir(d); } catch {}
    }

    for (const item of linkedToUnlink) {
      try {
        if (!existsSync(item.sharded)) continue;
        unlinkSync(item.flat);
        if (item.wasDedup) deduplicated++;
        else migrated++;
      } catch (e: any) {
        if (e?.code !== "ENOENT") errors++;
      }
    }

    if (pauseMs > 0 && i + batchSize < flatNames.length) await Bun.sleep(pauseMs);
  }

  try { fsyncDir(payloadsDir); } catch {}
  return { flatFound: flatNames.length, migrated, deduplicated, errors };
}

export interface PurgeOrphanBlobsResult {
  candidates: number;
  removed: number;
  quarantined: number;
  skippedReReferenced: number;
  bytesFreed: number;
}

function collectReferencedPayloads(dataRoot: string): { referenced: Set<string>; eventsToken: string; eventCount: number; lastEventId: string; archiveFingerprints: Map<string, string> } {
  const journal = new RunnerEventJournal(dataRoot);
  const events = journal.readStrict();
  const eventsToken = journal.cacheToken();
  const referenced = new Set<string>();
  const archiveFingerprints = new Map<string, string>();
  for (const e of events) if (e.payloadRef) referenced.add(e.payloadRef);

  const archiveDir = join(dataRoot, "runner", "archive", "sessions");
  if (existsSync(archiveDir)) {
    for (const name of readdirSync(archiveDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const full = join(archiveDir, name);
      let raw: string;
      try {
        const st = statSync(full);
        archiveFingerprints.set(name, `${st.size}:${st.mtimeMs}`);
        raw = readFileSync(full, "utf8");
      } catch (error) { throw new Error(`归档 ${name} 读取失败，无法安全判定孤儿 payload：${error instanceof Error ? error.message : String(error)}`); }
      for (const [, ref] of raw.matchAll(PAYLOAD_REF_RE)) referenced.add(ref);
    }
  }
  return { referenced, eventsToken, eventCount: events.length, lastEventId: events.at(-1)?.eventId ?? "", archiveFingerprints };
}

function listAllPayloadRefs(dataRoot: string): string[] {
  const payloadsDir = join(dataRoot, "runner", "payloads");
  if (!existsSync(payloadsDir)) return [];
  const refs = new Set<string>();
  for (const name of readdirSync(payloadsDir)) {
    if (FLAT_BLOB_RE.test(name)) { refs.add(`payloads/${name}`); continue; }
    if (!SHARD_DIR_RE.test(name)) continue;
    const sub = join(payloadsDir, name);
    try { if (!statSync(sub).isDirectory()) continue; } catch { continue; }
    for (const child of readdirSync(sub)) {
      if (FLAT_BLOB_RE.test(child) && child.startsWith(name)) refs.add(`payloads/${child}`);
    }
  }
  return [...refs].sort();
}

/** 两阶段分批短锁清理未被引用的孤儿 payload blob：
 *  1) 锁外先扫热 journal + 全部归档，算出候选孤儿；
 *  2) 按小批进入 .blob-maintenance 锁，利用 DurableJsonlJournal 增量尾读（<1ms）复核锁外期间是否有新事件重新引用该 sha256
 *     （防御 content-addressed dedupe 竞态），确认仍无引用后隔离或删除并立即释锁，绝不阻塞并发 Runner。 */
export async function purgeOrphanPayloadBlobs(
  dataRoot: string,
  opts: { dryRun?: boolean; deleteOrphans?: boolean; batchSize?: number; pauseMs?: number; lockRetryMax?: number; afterScan?: () => void } = {},
): Promise<PurgeOrphanBlobsResult> {
  const dryRun = !!opts.dryRun;
  const deleteOrphans = !!opts.deleteOrphans;
  const batchSize = Math.max(10, Math.floor(opts.batchSize ?? 100));
  const pauseMs = Math.max(0, Math.floor(opts.pauseMs ?? 5));
  const lockRetryMax = Math.max(1, Math.floor(opts.lockRetryMax ?? 40));

  const { referenced, eventsToken: baseToken, eventCount: baseCount, lastEventId: baseLastId, archiveFingerprints } = collectReferencedPayloads(dataRoot);
  const allRefs = listAllPayloadRefs(dataRoot);
  const candidates = allRefs.filter((ref) => !referenced.has(ref));
  opts.afterScan?.();

  if (!candidates.length) {
    return { candidates: 0, removed: 0, quarantined: 0, skippedReReferenced: 0, bytesFreed: 0 };
  }

  if (dryRun) {
    let bytesFreed = 0;
    for (const ref of candidates) {
      for (const p of existingRunnerBlobPaths(dataRoot, ref)) {
        try { bytesFreed += statSync(p).size; } catch {}
      }
    }
    return { candidates: candidates.length, removed: 0, quarantined: 0, skippedReReferenced: 0, bytesFreed };
  }

  let removed = 0, quarantined = 0, skippedReReferenced = 0, bytesFreed = 0;
  let curToken = baseToken, curCount = baseCount, curLastId = baseLastId;
  const newlyReferenced = new Set<string>();
  const quarantineDir = !deleteOrphans
    ? join(dataRoot, "runner", "quarantine", new Date().toISOString().replaceAll(":", "-"))
    : "";
  let quarantineCreated = false;

  const eventJournal = new RunnerEventJournal(dataRoot);
  const archiveDir = join(dataRoot, "runner", "archive", "sessions");

  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    let done = false;
    for (let attempt = 0; attempt < lockRetryMax && !done; attempt++) {
      try {
        withRunnerBlobMaintenanceLock(dataRoot, () => {
          const events = eventJournal.readStrict();
          const nowToken = eventJournal.cacheToken();
          if (grewInPlace(curToken, nowToken) && events.length >= curCount && (curCount === 0 || events[curCount - 1]?.eventId === curLastId)) {
            for (let j = curCount; j < events.length; j++) {
              const ref = events[j]?.payloadRef;
              if (ref) newlyReferenced.add(ref);
            }
          } else {
            // events.jsonl 被归档重写换 inode：把当前全部热引用与期间变动的归档文件都纳入保护集合
            for (const e of events) if (e.payloadRef) newlyReferenced.add(e.payloadRef);
            if (existsSync(archiveDir)) {
              for (const name of readdirSync(archiveDir)) {
                if (!name.endsWith(".jsonl")) continue;
                const full = join(archiveDir, name);
                const st = statSync(full);
                const fp = `${st.size}:${st.mtimeMs}`;
                if (archiveFingerprints.get(name) === fp) continue;
                archiveFingerprints.set(name, fp);
                const raw = readFileSync(full, "utf8");
                for (const [, ref] of raw.matchAll(PAYLOAD_REF_RE)) newlyReferenced.add(ref);
              }
            }
          }
          curToken = nowToken;
          curCount = events.length;
          curLastId = events.at(-1)?.eventId ?? "";

          const touchedDirs = new Set<string>();
          for (const ref of batch) {
            if (newlyReferenced.has(ref)) { skippedReReferenced++; continue; }
            const paths = existingRunnerBlobPaths(dataRoot, ref);
            if (!paths.length) continue;
            if (deleteOrphans) {
              for (const p of paths) {
                try {
                  bytesFreed += statSync(p).size;
                  unlinkSync(p);
                  touchedDirs.add(dirname(p));
                } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
              }
              removed++;
            } else {
              if (!quarantineCreated) {
                mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
                chmodSync(quarantineDir, 0o700);
                quarantineCreated = true;
              }
              paths.forEach((p, idx) => {
                try {
                  bytesFreed += statSync(p).size;
                  const target = join(quarantineDir, `${ref.replace("/", "--")}${idx > 0 ? `.dup${idx}` : ""}`);
                  renameSync(p, target);
                  touchedDirs.add(dirname(p));
                } catch (e: any) { if (e?.code !== "ENOENT") throw e; }
              });
              touchedDirs.add(quarantineDir);
              quarantined++;
            }
          }
          for (const d of touchedDirs) {
            try { fsyncDir(d); } catch {}
          }
        });
        done = true;
      } catch (e: any) {
        if (e?.code === "RUNNER_JOURNAL_BUSY" && attempt + 1 < lockRetryMax) {
          await Bun.sleep(25);
          continue;
        }
        throw e;
      }
    }
    if (pauseMs > 0 && i + batchSize < candidates.length) await Bun.sleep(pauseMs);
  }

  return { candidates: candidates.length, removed, quarantined, skippedReReferenced, bytesFreed };
}

export interface LegacyIndexCleanupResult {
  found: boolean;
  removed: boolean;
  bytesFreed: number;
}

/** 仅当 V4 索引 sessions-v4.sqlite 已存在时，才清理已废弃的 V3 sessions.sqlite{,-wal,-shm}。 */
export function removeLegacyV3SessionIndex(dataRoot: string, opts: { dryRun?: boolean } = {}): LegacyIndexCleanupResult {
  const v4 = join(dataRoot, "index", "sessions-v4.sqlite");
  const v3 = join(dataRoot, "index", "sessions.sqlite");
  if (!existsSync(v4) || !existsSync(v3)) return { found: existsSync(v3), removed: false, bytesFreed: 0 };
  let bytesFreed = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const f = v3 + suffix;
    if (!existsSync(f)) continue;
    try { bytesFreed += statSync(f).size; } catch {}
    if (!opts.dryRun) rmSync(f, { force: true });
  }
  return { found: true, removed: !opts.dryRun, bytesFreed };
}

export interface CompactRunnerStorageOpts {
  dryRun?: boolean;
  retentionDays?: number;
  now?: Date;
  shardPayloads?: boolean;
  deleteOrphans?: boolean;
  cleanLegacyIndex?: boolean;
}

export interface CompactRunnerStorageReport {
  dryRun: boolean;
  archive: RunnerArchiveResult;
  archiveDeltas: PruneArchivedDeltasResult;
  sharding: ShardPayloadsResult;
  orphans: PurgeOrphanBlobsResult;
  legacyIndex: LegacyIndexCleanupResult;
}

export async function compactRunnerStorage(dataRoot: string, opts: CompactRunnerStorageOpts = {}): Promise<CompactRunnerStorageReport> {
  const dryRun = !!opts.dryRun;
  const retentionDays = opts.retentionDays ?? RUNNER_EVENT_RETENTION_DAYS;
  const archive: RunnerArchiveResult = archiveRunnerEvents(dataRoot, { retentionDays, now: opts.now, dryRun });
  const archiveDeltas = pruneArchivedSessionDeltas(dataRoot, { dryRun });
  const sharding = opts.shardPayloads === false
    ? { flatFound: 0, migrated: 0, deduplicated: 0, errors: 0 }
    : await shardFlatPayloadBlobs(dataRoot, { dryRun });
  const orphans = await purgeOrphanPayloadBlobs(dataRoot, { dryRun, deleteOrphans: !!opts.deleteOrphans });
  const legacyIndex = opts.cleanLegacyIndex === false
    ? { found: false, removed: false, bytesFreed: 0 }
    : removeLegacyV3SessionIndex(dataRoot, { dryRun });
  return { dryRun, archive, archiveDeltas, sharding, orphans, legacyIndex };
}

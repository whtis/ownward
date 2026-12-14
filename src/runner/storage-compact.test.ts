import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  archiveRunnerEvents,
  readArchivedSessionEvents,
  runnerBlobPath,
  RunnerCommandJournal,
  RunnerEventJournal,
} from "./journals.ts";
import {
  compactRunnerStorage,
  pruneArchivedSessionDeltas,
  purgeOrphanPayloadBlobs,
  removeLegacyV3SessionIndex,
  shardFlatPayloadBlobs,
} from "./storage-compact.ts";

const roots: string[] = [];
const fresh = () => { const r = mkdtempSync(join(tmpdir(), "ownward-storage-compact-")); roots.push(r); return r; };
const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const cmd = (id: string, sessionId = `sess-${id}`) => ({
  commandId: id,
  kind: "start-run" as const,
  runId: `run-${id}`,
  sessionId,
  providerId: "fake",
  input: JSON.stringify({ text: `prompt-${id}` }),
});

afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })));

describe("Runner 存储治理与安全压缩", () => {
  test("pruneArchivedSessionDeltas 裁剪已终结且含 message-completed 的冗余 delta，保留缺 message-completed 命令与坏行", () => {
    const r = fresh(), commands = new RunnerCommandJournal(r), events = new RunnerEventJournal(r);
    const oldAt = "2026-01-01T00:00:00.000Z", now = new Date("2026-06-01T00:00:00.000Z");

    const c1 = cmd("c-mc", "sess-a"); commands.accept(c1);
    events.append({ eventId: "a1", type: "started", at: oldAt, commandId: c1.commandId, runId: c1.runId, sessionId: c1.sessionId, providerId: "fake" });
    events.append({ eventId: "a2", type: "delta", at: oldAt, commandId: c1.commandId, runId: c1.runId, sessionId: c1.sessionId, providerId: "fake", payload: JSON.stringify({ text: "he" }) });
    events.append({ eventId: "a3", type: "delta", at: oldAt, commandId: c1.commandId, runId: c1.runId, sessionId: c1.sessionId, providerId: "fake", payload: JSON.stringify({ text: "llo" }) });
    events.append({ eventId: "a4", type: "message-completed", at: oldAt, commandId: c1.commandId, runId: c1.runId, sessionId: c1.sessionId, providerId: "fake", payload: JSON.stringify({ role: "assistant", text: "hello" }) });
    events.append({ eventId: "a5", type: "completed", at: oldAt, commandId: c1.commandId, runId: c1.runId, sessionId: c1.sessionId, providerId: "fake" });

    const c2 = cmd("c-no-mc", "sess-a"); commands.accept(c2);
    events.append({ eventId: "b1", type: "started", at: oldAt, commandId: c2.commandId, runId: c2.runId, sessionId: c2.sessionId, providerId: "fake" });
    events.append({ eventId: "b2", type: "delta", at: oldAt, commandId: c2.commandId, runId: c2.runId, sessionId: c2.sessionId, providerId: "fake", payload: JSON.stringify({ text: "partial" }) });
    events.append({ eventId: "b3", type: "failed", at: oldAt, commandId: c2.commandId, runId: c2.runId, sessionId: c2.sessionId, providerId: "fake", reason: "provider_exit" });

    // 先以 pruneDeltas: false 模拟历史未裁剪归档
    archiveRunnerEvents(r, { retentionDays: 3, now, pruneDeltas: false });
    const arcFile = join(r, "runner", "archive", "sessions", "sess-a.jsonl");
    writeFileSync(arcFile, readFileSync(arcFile, "utf8") + "{not-json-legacy-line\n");

    const dry = pruneArchivedSessionDeltas(r, { dryRun: true });
    expect(dry).toEqual({ filesScanned: 1, filesRewritten: 1, droppedDeltas: 2 });
    expect(readArchivedSessionEvents(r, "sess-a")).toHaveLength(8);

    const actual = pruneArchivedSessionDeltas(r);
    expect(actual).toEqual({ filesScanned: 1, filesRewritten: 1, droppedDeltas: 2 });
    expect(readArchivedSessionEvents(r, "sess-a").map((e) => e.eventId)).toEqual(["a1", "a4", "a5", "b1", "b2", "b3"]);
    expect(readFileSync(arcFile, "utf8")).toContain("{not-json-legacy-line");

    // 幂等：再跑一次不重写
    expect(pruneArchivedSessionDeltas(r)).toEqual({ filesScanned: 1, filesRewritten: 0, droppedDeltas: 0 });
  });

  test("shardFlatPayloadBlobs 无竞态迁移平铺 blob 到 2-hex 子目录，已有分片自动去重", async () => {
    const r = fresh(), commands = new RunnerCommandJournal(r), events = new RunnerEventJournal(r);
    const c = cmd("c-shard", "sess-s"); commands.accept(c);
    events.append({ eventId: "s1", type: "started", at: "2026-06-01T00:00:00.000Z", commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "fake" });
    const e1 = events.append({ eventId: "s2", type: "message-completed", at: "2026-06-01T00:00:01.000Z", commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "fake", payload: JSON.stringify({ text: "migrate-me" }) }).record;
    const e2 = events.append({ eventId: "s3", type: "message-completed", at: "2026-06-01T00:00:02.000Z", commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "fake", payload: JSON.stringify({ text: "dedup-me" }) }).record;

    // 把 e1 移回平铺，e2 同时留一份平铺副本与一份已分片副本
    const p1Shard = runnerBlobPath(r, "payloads", e1.payloadSha256!);
    const p1Flat = join(r, "runner", e1.payloadRef!);
    renameSync(p1Shard, p1Flat);
    const p2Flat = join(r, "runner", e2.payloadRef!);
    writeFileSync(p2Flat, JSON.stringify({ text: "dedup-me" }), { mode: 0o600 });

    const dry = await shardFlatPayloadBlobs(r, { dryRun: true });
    expect(dry).toEqual({ flatFound: 2, migrated: 2, deduplicated: 0, errors: 0 });
    expect(existsSync(p1Flat)).toBe(true);

    const res = await shardFlatPayloadBlobs(r, { batchSize: 10, pauseMs: 0 });
    expect(res).toEqual({ flatFound: 2, migrated: 1, deduplicated: 1, errors: 0 });
    expect(existsSync(p1Flat)).toBe(false);
    expect(existsSync(p2Flat)).toBe(false);
    expect(existsSync(p1Shard)).toBe(true);
    expect(JSON.parse(events.readPayload(e1)!).text).toBe("migrate-me");
    expect(JSON.parse(events.readPayload(e2)!).text).toBe("dedup-me");
  });

  test("purgeOrphanPayloadBlobs 支持隔离/删除模式，且防御两阶段之间新引用同一 sha256 的竞态", async () => {
    const r = fresh(), commands = new RunnerCommandJournal(r), events = new RunnerEventJournal(r);
    const c = cmd("c-purge", "sess-p"); commands.accept(c);
    events.append({ eventId: "p1", type: "started", at: "2026-06-01T00:00:00.000Z", commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "fake" });
    const live = events.append({ eventId: "p2", type: "message-completed", at: "2026-06-01T00:00:01.000Z", commandId: c.commandId, runId: c.runId, sessionId: c.sessionId, providerId: "fake", payload: JSON.stringify({ text: "keep-live" }) }).record;

    // 造三个孤儿：1 个将在扫描后被并发新事件重新引用（竞态测试）、1 个隔离、1 个删除
    const racePayload = JSON.stringify({ text: "re-referenced-during-purge" });
    const raceSha = sha256(racePayload);
    const racePath = runnerBlobPath(r, "payloads", raceSha);
    mkdirSync(join(r, "runner", "payloads", raceSha.slice(0, 2)), { recursive: true, mode: 0o700 });
    writeFileSync(racePath, racePayload, { mode: 0o600 });

    const orphan1Sha = sha256("orphan-one");
    const orphan1Path = runnerBlobPath(r, "payloads", orphan1Sha);
    mkdirSync(join(r, "runner", "payloads", orphan1Sha.slice(0, 2)), { recursive: true, mode: 0o700 });
    writeFileSync(orphan1Path, "orphan-one", { mode: 0o600 });

    // 阶段 1 扫完后、阶段 2 进锁前：并发写入引用 raceSha 的事件
    let raceEventRec: ReturnType<RunnerEventJournal["append"]>["record"] | undefined;
    const quarantineRes = await purgeOrphanPayloadBlobs(r, {
      batchSize: 10,
      pauseMs: 0,
      afterScan: () => {
        raceEventRec = events.append({
          eventId: "p3-race",
          type: "message-completed",
          at: "2026-06-01T00:00:02.000Z",
          commandId: c.commandId,
          runId: c.runId,
          sessionId: c.sessionId,
          providerId: "fake",
          payload: racePayload,
        }).record;
      },
    });
    expect(quarantineRes.candidates).toBe(2);
    expect(quarantineRes.quarantined).toBe(1);
    expect(quarantineRes.skippedReReferenced).toBe(1);
    expect(existsSync(orphan1Path)).toBe(false);
    expect(existsSync(racePath)).toBe(true);
    expect(events.readPayload(raceEventRec!)).toBe(racePayload);
    expect(events.readPayload(live)).toBe(JSON.stringify({ text: "keep-live" }));

    // 再放一个分片孤儿，测试 deleteOrphans: true 直接释放
    const orphan2Sha = sha256("orphan-two");
    const orphan2Path = runnerBlobPath(r, "payloads", orphan2Sha);
    mkdirSync(join(r, "runner", "payloads", orphan2Sha.slice(0, 2)), { recursive: true, mode: 0o700 });
    writeFileSync(orphan2Path, "orphan-two", { mode: 0o600 });
    const delRes = await purgeOrphanPayloadBlobs(r, { deleteOrphans: true, batchSize: 10, pauseMs: 0 });
    expect(delRes).toMatchObject({ candidates: 1, removed: 1, quarantined: 0, skippedReReferenced: 0 });
    expect(delRes.bytesFreed).toBe("orphan-two".length);
    expect(existsSync(orphan2Path)).toBe(false);
  });

  test("removeLegacyV3SessionIndex 仅在 sessions-v4.sqlite 存在时清理旧 V3 库", () => {
    const r = fresh(), idx = join(r, "index");
    mkdirSync(idx, { recursive: true });
    writeFileSync(join(idx, "sessions.sqlite"), "legacy-v3-bytes");
    writeFileSync(join(idx, "sessions.sqlite-wal"), "wal");
    // 缺 sessions-v4.sqlite：绝不动 V3
    expect(removeLegacyV3SessionIndex(r)).toEqual({ found: true, removed: false, bytesFreed: 0 });
    expect(existsSync(join(idx, "sessions.sqlite"))).toBe(true);

    writeFileSync(join(idx, "sessions-v4.sqlite"), "v4-ready");
    expect(removeLegacyV3SessionIndex(r, { dryRun: true })).toEqual({ found: true, removed: false, bytesFreed: 18 });
    expect(existsSync(join(idx, "sessions.sqlite"))).toBe(true);

    expect(removeLegacyV3SessionIndex(r)).toEqual({ found: true, removed: true, bytesFreed: 18 });
    expect(existsSync(join(idx, "sessions.sqlite"))).toBe(false);
    expect(existsSync(join(idx, "sessions.sqlite-wal"))).toBe(false);
    expect(existsSync(join(idx, "sessions-v4.sqlite"))).toBe(true);
  });

  test("compactRunnerStorage 端到端串联归档、去 delta、分片、清孤儿与 V3 清理", async () => {
    const r = fresh(), commands = new RunnerCommandJournal(r), events = new RunnerEventJournal(r);
    const oldAt = "2026-01-01T00:00:00.000Z", recentAt = "2026-06-01T00:00:00.000Z", now = new Date("2026-06-02T00:00:00.000Z");
    const cOld = cmd("c-old", "sess-old"); commands.accept(cOld);
    events.append({ eventId: "o1", type: "started", at: oldAt, commandId: cOld.commandId, runId: cOld.runId, sessionId: cOld.sessionId, providerId: "fake" });
    const oldDelta = events.append({ eventId: "o2", type: "delta", at: oldAt, commandId: cOld.commandId, runId: cOld.runId, sessionId: cOld.sessionId, providerId: "fake", payload: JSON.stringify({ text: "delta-trash" }) }).record;
    const oldMc = events.append({ eventId: "o3", type: "message-completed", at: oldAt, commandId: cOld.commandId, runId: cOld.runId, sessionId: cOld.sessionId, providerId: "fake", payload: JSON.stringify({ role: "assistant", text: "final-answer" }) }).record;
    events.append({ eventId: "o4", type: "completed", at: oldAt, commandId: cOld.commandId, runId: cOld.runId, sessionId: cOld.sessionId, providerId: "fake" });

    const cNew = cmd("c-new", "sess-new"); commands.accept(cNew);
    events.append({ eventId: "n1", type: "started", at: recentAt, commandId: cNew.commandId, runId: cNew.runId, sessionId: cNew.sessionId, providerId: "fake" });
    const newMc = events.append({ eventId: "n2", type: "message-completed", at: recentAt, commandId: cNew.commandId, runId: cNew.runId, sessionId: cNew.sessionId, providerId: "fake", payload: JSON.stringify({ role: "assistant", text: "recent-answer" }) }).record;
    events.append({ eventId: "n3", type: "completed", at: recentAt, commandId: cNew.commandId, runId: cNew.runId, sessionId: cNew.sessionId, providerId: "fake" });

    // 把旧正文 blob 挪到平铺路径模拟历史文件，并准备 V3/V4 索引文件
    renameSync(runnerBlobPath(r, "payloads", oldMc.payloadSha256!), join(r, "runner", oldMc.payloadRef!));
    mkdirSync(join(r, "index"), { recursive: true });
    writeFileSync(join(r, "index", "sessions.sqlite"), "old-v3");
    writeFileSync(join(r, "index", "sessions-v4.sqlite"), "new-v4");

    const dry = await compactRunnerStorage(r, { dryRun: true, deleteOrphans: true, now });
    expect(dry.archive).toMatchObject({ archived: 4, kept: 3, droppedDeltas: 1 });
    expect(dry.sharding.flatFound).toBe(1);
    expect(dry.legacyIndex).toEqual({ found: true, removed: false, bytesFreed: 6 });

    const actual = await compactRunnerStorage(r, { deleteOrphans: true, now });
    expect(actual.archive).toMatchObject({ archived: 4, kept: 3, droppedDeltas: 1 });
    expect(actual.sharding).toEqual({ flatFound: 1, migrated: 1, deduplicated: 0, errors: 0 });
    // oldDelta 归档被裁掉后，其独享 payload 成为孤儿并被删除
    expect(actual.orphans).toMatchObject({ candidates: 1, removed: 1, quarantined: 0, skippedReReferenced: 0 });
    expect(existsSync(runnerBlobPath(r, "payloads", oldDelta.payloadSha256!))).toBe(false);
    expect(actual.legacyIndex).toEqual({ found: true, removed: true, bytesFreed: 6 });
    // 归档正文与热正文均完好可读
    expect(JSON.parse(events.readPayload(oldMc)!).text).toBe("final-answer");
    expect(JSON.parse(events.readPayload(newMc)!).text).toBe("recent-answer");
    expect(readArchivedSessionEvents(r, "sess-old").map((e) => e.eventId)).toEqual(["o1", "o3", "o4"]);
  });
});

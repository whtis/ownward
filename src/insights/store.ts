// 运行洞察派生索引库（SQLite：data/index/insights.sqlite）。
// 与 usage.sqlite / sessions-v4.sqlite 同样遵循「完全可重建投影」原则：
// schema 版本变更、时区切换或文件损坏时删库重建，不写迁移脚本，且绝不存储任何敏感对话正文或完整命令。
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync } from "fs";
import { dirname, join } from "path";
import { DATA, TZ } from "../util.ts";

export const INSIGHTS_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
create table meta(key text primary key, value text not null);

create table decisions_hist(
  id text primary key,
  requestedAt text not null,
  day text not null,
  settledAt text,
  waitMs integer,
  taskId text not null,
  kind text not null,
  gate text not null,
  toolName text not null,
  pattern text not null,
  state text not null,
  byWho text not null,
  choice text not null,
  via text not null,
  risky integer not null
);
create index decisions_hist_day on decisions_hist(day);

create table shift_runs(
  jobId text not null,
  runAt text not null,
  day text not null,
  scheduledFor text not null,
  endedAt text,
  manual integer not null,
  taskId text not null,
  status text not null,
  primary key(jobId, runAt)
);
create index shift_runs_day on shift_runs(day);

create table task_friction(
  taskId text primary key,
  sessionKey text not null,
  signature text not null,
  userAskCount integer not null,
  manualCompactCount integer not null,
  lastAt integer not null
);

create table compactions(
  eventId text primary key,
  at text not null,
  day text not null,
  sessionId text not null,
  taskId text not null,
  providerId text not null,
  source text not null,
  ctxTokens integer
);
create index compactions_day on compactions(day);

create table session_context(
  sessionId text primary key,
  peakContextTokens integer not null,
  lastContextTokens integer not null,
  contextWindow integer not null,
  lastAt text not null
);

create table run_outcomes(
  commandId text primary key,
  at text not null,
  day text not null,
  taskId text not null,
  sessionId text not null,
  providerId text not null,
  outcome text not null
);
create index run_outcomes_day on run_outcomes(day);

create table mcp_calls(
  id text primary key,
  at text not null,
  day text not null,
  tool text not null,
  callerKind text not null,
  taskId text not null,
  roleId text not null,
  ok integer not null,
  durationMs integer not null
);
create index mcp_calls_day on mcp_calls(day);

create table seen_events(
  eventId text primary key,
  at text not null
);

create table kv_cache(
  key text primary key,
  value text not null,
  updatedAt integer not null
);
`;

export interface DecisionHistRow {
  id: string;
  requestedAt: string;
  day: string;
  settledAt: string | null;
  waitMs: number | null;
  taskId: string;
  kind: string;
  gate: string;
  toolName: string;
  pattern: string;
  state: string;
  byWho: string;
  choice: string;
  via: string;
  risky: number;
}

export interface ShiftRunRow {
  jobId: string;
  runAt: string;
  day: string;
  scheduledFor: string;
  endedAt: string | null;
  manual: number;
  taskId: string;
  status: string;
}

export interface TaskFrictionRow {
  taskId: string;
  sessionKey: string;
  signature: string;
  userAskCount: number;
  manualCompactCount: number;
  lastAt: number;
}

export interface CompactionRow {
  eventId: string;
  at: string;
  day: string;
  sessionId: string;
  taskId: string;
  providerId: string;
  source: string;
  ctxTokens: number | null;
}

export interface SessionContextRow {
  sessionId: string;
  peakContextTokens: number;
  lastContextTokens: number;
  contextWindow: number;
  lastAt: string;
}

export interface RunOutcomeRow {
  commandId: string;
  at: string;
  day: string;
  taskId: string;
  sessionId: string;
  providerId: string;
  outcome: string;
}

export interface McpCallRow {
  id: string;
  at: string;
  day: string;
  tool: string;
  callerKind: string;
  taskId: string;
  roleId: string;
  ok: number;
  durationMs: number;
}

export class InsightsStore {
  private db!: Database;

  constructor(readonly file: string, readonly tz: string = TZ) {
    mkdirSync(dirname(file), { recursive: true });
    let ok = false;
    if (existsSync(file)) {
      try {
        this.db = InsightsStore.open(file);
        ok = this.schemaCurrent() && this.readMetaOnce("tz") === tz;
        if (!ok) this.db.close(false);
      } catch {
        try { this.db?.close(false); } catch {}
        ok = false;
      }
    }
    if (!ok) this.create();
  }

  private static open(file: string): Database {
    const db = new Database(file, { create: true });
    try {
      db.run("pragma journal_mode = wal");
      db.run("pragma synchronous = normal");
      db.run("pragma busy_timeout = 2000");
      return db;
    } catch (error) {
      try { db.close(false); } catch {}
      throw error;
    }
  }

  private readMetaOnce(key: string): string | undefined {
    const stmt = this.db.prepare<{ value: string }, [string]>("select value from meta where key = ?");
    try { return stmt.get(key)?.value; } finally { stmt.finalize(); }
  }

  private schemaCurrent(): boolean {
    try {
      const check = this.db.prepare("select name from sqlite_master where type = 'table' and name = 'meta'");
      try { if (!check.get()) return false; } finally { check.finalize(); }
      return this.readMetaOnce("schema") === String(INSIGHTS_SCHEMA_VERSION);
    } catch {
      return false;
    }
  }

  private create(): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        for (const suffix of ["", "-wal", "-shm"]) rmSync(this.file + suffix, { force: true });
        break;
      } catch (e: any) {
        if (process.platform === "win32" && (e?.code === "EBUSY" || e?.code === "EPERM") && attempt < 4) {
          Bun.gc(true);
          Bun.sleepSync(20 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    this.db = InsightsStore.open(this.file);
    this.db.exec(SCHEMA_SQL);
    this.setMeta("schema", String(INSIGHTS_SCHEMA_VERSION));
    this.setMeta("tz", this.tz);
  }

  reset(): void {
    try { this.close(); } catch { /* already closed */ }
    this.create();
  }

  close(): void {
    this.db.close(false);
    if (process.platform === "win32") Bun.gc(true);
  }

  getMeta(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>("select value from meta where key = ?").get(key)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.run("insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value", [key, value]);
  }

  hasSeenEvent(eventId: string): boolean {
    return !!this.db.query("select 1 from seen_events where eventId = ?").get(eventId);
  }

  pruneSeenEvents(beforeIso: string): number {
    return this.db.run("delete from seen_events where at < ?", [beforeIso]).changes;
  }

  upsertDecisions(rows: readonly DecisionHistRow[], meta: Record<string, string> = {}): number {
    if (!rows.length && !Object.keys(meta).length) return 0;
    const stmt = this.db.prepare(`
      insert into decisions_hist(id, requestedAt, day, settledAt, waitMs, taskId, kind, gate, toolName, pattern, state, byWho, choice, via, risky)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        settledAt = coalesce(excluded.settledAt, decisions_hist.settledAt),
        waitMs = coalesce(excluded.waitMs, decisions_hist.waitMs),
        state = case when decisions_hist.state = 'pending' or excluded.state != 'pending' then excluded.state else decisions_hist.state end,
        byWho = case when excluded.byWho != '' then excluded.byWho else decisions_hist.byWho end,
        choice = case when excluded.choice != '' then excluded.choice else decisions_hist.choice end,
        via = case when excluded.via != '' then excluded.via else decisions_hist.via end,
        risky = excluded.risky
    `);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run(r.id, r.requestedAt, r.day, r.settledAt, r.waitMs, r.taskId, r.kind, r.gate, r.toolName, r.pattern, r.state, r.byWho, r.choice, r.via, r.risky);
        count++;
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
    return count;
  }

  insertFallbackDecisions(rows: readonly DecisionHistRow[], meta: Record<string, string> = {}): number {
    if (!rows.length && !Object.keys(meta).length) return 0;
    const stmt = this.db.prepare(`
      insert or ignore into decisions_hist(id, requestedAt, day, settledAt, waitMs, taskId, kind, gate, toolName, pattern, state, byWho, choice, via, risky)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        count += stmt.run(r.id, r.requestedAt, r.day, r.settledAt, r.waitMs, r.taskId, r.kind, r.gate, r.toolName, r.pattern, r.state, r.byWho, r.choice, r.via, r.risky).changes;
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
    return count;
  }

  upsertShiftRuns(rows: readonly ShiftRunRow[]): number {
    if (!rows.length) return 0;
    const stmt = this.db.prepare(`
      insert into shift_runs(jobId, runAt, day, scheduledFor, endedAt, manual, taskId, status)
      values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(jobId, runAt) do update set
        endedAt = coalesce(excluded.endedAt, shift_runs.endedAt),
        taskId = case when excluded.taskId != '' then excluded.taskId else shift_runs.taskId end,
        status = excluded.status
    `);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run(r.jobId, r.runAt, r.day, r.scheduledFor, r.endedAt, r.manual, r.taskId, r.status);
        count++;
      }
    })();
    return count;
  }

  listTaskFrictionSignatures(): Map<string, string> {
    const rows = this.db.query<{ taskId: string; signature: string }, []>("select taskId, signature from task_friction").all();
    return new Map(rows.map((r) => [r.taskId, r.signature]));
  }

  upsertTaskFriction(rows: readonly TaskFrictionRow[]): number {
    if (!rows.length) return 0;
    const stmt = this.db.prepare(`
      insert into task_friction(taskId, sessionKey, signature, userAskCount, manualCompactCount, lastAt)
      values (?, ?, ?, ?, ?, ?)
      on conflict(taskId) do update set
        sessionKey = excluded.sessionKey,
        signature = excluded.signature,
        userAskCount = max(task_friction.userAskCount, excluded.userAskCount),
        manualCompactCount = max(task_friction.manualCompactCount, excluded.manualCompactCount),
        lastAt = max(task_friction.lastAt, excluded.lastAt)
    `);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run(r.taskId, r.sessionKey, r.signature, r.userAskCount, r.manualCompactCount, r.lastAt);
        count++;
      }
    })();
    return count;
  }

  ingestJournalBatch(
    compactions: readonly CompactionRow[],
    contexts: readonly SessionContextRow[],
    seen: readonly { eventId: string; at: string }[],
    meta: Record<string, string> = {},
  ): void {
    const cmpStmt = this.db.prepare(`
      insert or ignore into compactions(eventId, at, day, sessionId, taskId, providerId, source, ctxTokens)
      values (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const ctxStmt = this.db.prepare(`
      insert into session_context(sessionId, peakContextTokens, lastContextTokens, contextWindow, lastAt)
      values (?, ?, ?, ?, ?)
      on conflict(sessionId) do update set
        peakContextTokens = max(session_context.peakContextTokens, excluded.peakContextTokens),
        lastContextTokens = case when excluded.lastAt >= session_context.lastAt and excluded.lastContextTokens > 0 then excluded.lastContextTokens else session_context.lastContextTokens end,
        contextWindow = case when excluded.contextWindow > 0 then max(session_context.contextWindow, excluded.contextWindow) else session_context.contextWindow end,
        lastAt = case when excluded.lastAt > session_context.lastAt then excluded.lastAt else session_context.lastAt end
    `);
    const seenStmt = this.db.prepare("insert or ignore into seen_events(eventId, at) values (?, ?)");
    this.db.transaction(() => {
      for (const c of compactions) {
        cmpStmt.run(c.eventId, c.at, c.day, c.sessionId, c.taskId, c.providerId, c.source, c.ctxTokens);
      }
      for (const s of contexts) {
        ctxStmt.run(s.sessionId, s.peakContextTokens, s.lastContextTokens, s.contextWindow, s.lastAt);
      }
      for (const e of seen) {
        seenStmt.run(e.eventId, e.at);
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
  }

  upsertCompactions(rows: readonly CompactionRow[], meta: Record<string, string> = {}): number {
    if (!rows.length && !Object.keys(meta).length) return 0;
    const stmt = this.db.prepare(`
      insert or ignore into compactions(eventId, at, day, sessionId, taskId, providerId, source, ctxTokens)
      values (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let added = 0;
    this.db.transaction(() => {
      for (const c of rows) {
        added += stmt.run(c.eventId, c.at, c.day, c.sessionId, c.taskId, c.providerId, c.source, c.ctxTokens).changes;
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
    return added;
  }

  upsertRunOutcomes(rows: readonly RunOutcomeRow[], meta: Record<string, string> = {}): number {
    if (!rows.length && !Object.keys(meta).length) return 0;
    const stmt = this.db.prepare(`
      insert into run_outcomes(commandId, at, day, taskId, sessionId, providerId, outcome)
      values (?, ?, ?, ?, ?, ?, ?)
      on conflict(commandId) do update set
        at = excluded.at,
        day = excluded.day,
        outcome = excluded.outcome
    `);
    let count = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run(r.commandId, r.at, r.day, r.taskId, r.sessionId, r.providerId, r.outcome);
        count++;
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
    return count;
  }

  upsertMcpCalls(rows: readonly McpCallRow[], meta: Record<string, string> = {}): number {
    if (!rows.length && !Object.keys(meta).length) return 0;
    const stmt = this.db.prepare(`
      insert or ignore into mcp_calls(id, at, day, tool, callerKind, taskId, roleId, ok, durationMs)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    let added = 0;
    this.db.transaction(() => {
      for (const r of rows) {
        added += stmt.run(r.id, r.at, r.day, r.tool, r.callerKind, r.taskId, r.roleId, r.ok, r.durationMs).changes;
      }
      for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
    })();
    return added;
  }

  getCache<T>(key: string): { value: T; updatedAt: number } | null {
    const row = this.db.query<{ value: string; updatedAt: number }, [string]>(
      "select value, updatedAt from kv_cache where key = ?",
    ).get(key);
    if (!row) return null;
    try {
      return { value: JSON.parse(row.value) as T, updatedAt: row.updatedAt };
    } catch {
      return null;
    }
  }

  setCache(key: string, value: unknown, updatedAt = Date.now()): void {
    this.db.run(
      "insert into kv_cache(key, value, updatedAt) values (?, ?, ?) on conflict(key) do update set value = excluded.value, updatedAt = excluded.updatedAt",
      [key, JSON.stringify(value), updatedAt],
    );
  }

  // ---- 查询方法（按本地日闭区间 [from, to]） ----
  decisionsInWindow(from: string, to: string): DecisionHistRow[] {
    return this.db.query<DecisionHistRow, [string, string]>(
      "select * from decisions_hist where day >= ? and day <= ?",
    ).all(from, to);
  }

  shiftRunsInWindow(from: string, to: string): ShiftRunRow[] {
    return this.db.query<ShiftRunRow, [string, string]>(
      "select * from shift_runs where day >= ? and day <= ?",
    ).all(from, to);
  }

  allTaskFriction(): TaskFrictionRow[] {
    return this.db.query<TaskFrictionRow, []>("select * from task_friction").all();
  }

  compactionsInWindow(from: string, to: string): CompactionRow[] {
    return this.db.query<CompactionRow, [string, string]>(
      "select * from compactions where day >= ? and day <= ?",
    ).all(from, to);
  }

  allSessionContext(): SessionContextRow[] {
    return this.db.query<SessionContextRow, []>("select * from session_context").all();
  }

  runOutcomesInWindow(from: string, to: string): RunOutcomeRow[] {
    return this.db.query<RunOutcomeRow, [string, string]>(
      "select * from run_outcomes where day >= ? and day <= ?",
    ).all(from, to);
  }

  mcpCallsInWindow(from: string, to: string): McpCallRow[] {
    return this.db.query<McpCallRow, [string, string]>(
      "select * from mcp_calls where day >= ? and day <= ?",
    ).all(from, to);
  }

  hasAnyMcpCalls(): boolean {
    return !!this.db.query("select 1 from mcp_calls limit 1").get();
  }
}

const stores = new Map<string, InsightsStore>();

export const insightsStoreFile = (root = DATA) => join(root, "index", "insights.sqlite");

export function insightsStore(root = DATA): InsightsStore {
  let s = stores.get(root);
  if (!s) {
    try {
      s = new InsightsStore(insightsStoreFile(root));
    } catch {
      for (const suffix of ["", "-wal", "-shm"]) rmSync(insightsStoreFile(root) + suffix, { force: true });
      s = new InsightsStore(insightsStoreFile(root));
    }
    stores.set(root, s);
  }
  return s;
}

export function resetInsightsStoreForTest(root = DATA): void {
  try { stores.get(root)?.close(); } catch { /* ignore */ }
  stores.delete(root);
}

/**
 * 用量台账（SQLite）：每轮的 token / 费用落成可查询的表，设置页「用量」读 GET /api/stats。
 *
 * 真相仍是 runner journal（data/runner/events.jsonl + 归档 runner/archive/sessions/）里的 usage 事件；台账只是它的可重建投影，
 * 照 session-index.ts 的做法：独立库文件 data/index/usage.sqlite，schema 版本不对 / 库坏了就删库重建，不迁移。
 *
 * 只收 turn 级 usage（result 帧：一轮一条）。request 级是每个 assistant 帧一条，一轮里每次工具往返都把整段缓存读取重报一遍，
 * 加起来会把一轮算成几十轮。codex 的 usage 没有 scope，一条就是一轮（turn.completed）。
 *
 * 增量：meta 里记 events.jsonl 读到的字节偏移 + 最后一条的 eventId。没事发生时一次 sweep 只是一次 stat；
 * 偏移处那条对不上（归档把热 journal 重写了）就从 0 全量重扫——eventId 是主键，重扫幂等。
 * 归档出去的事件早在它还在热 journal 时就摄取过了，所以 archive/ 只在建库那一次扫。
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "fs";
import { dirname, join } from "path";
import { readRunnerPayloadJson } from "./runner/journals.ts";
import { DATA, fmt, log, TZ } from "./util.ts";

export const USAGE_STATS_SCHEMA = 2;   // 2：加 seen 表 + meta.tz
export const STATS_DAYS_DEFAULT = 7, STATS_DAYS_MAX = 90;
/** /api/stats 被请求时，距上次 sweep 超过这么久就先补扫一次 */
export const STATS_SWEEP_MAX_AGE_MS = 30_000;

// ---- 接口形状（GET /api/stats；前端设置页「用量」一节按它写，字段名改不得）----
export interface UsageTotals { turns: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null }
export type UsageKind = "task" | "role-main" | "org-main" | "chat" | "other";
export interface UsageStats {
  days: number; from: string; to: string;       // from/to 都是本地日 YYYY-MM-DD，含两端；to = 今天
  generatedAt: string;                           // ISO
  totals: UsageTotals & { sessions: number; tasks: number; consults: number; dispatches: number };
  byDay: Array<{ day: string } & UsageTotals & { tasks: number; sessions: number }>;
  byRole: Array<{ roleId: string; roleName: string } & UsageTotals & { tasks: number }>;
  byModel: Array<{ model: string } & UsageTotals>;
  byKind: Array<{ kind: UsageKind } & UsageTotals & { sessions: number }>;
  topSessions: Array<{ sessionId: string; taskId: string; title: string; roleName: string; kind: string; lastAt: string } & UsageTotals>;
  /** coverage 只看 Claude 的轮次（providerId = "claude"）：codex 的 usage 本来就不带模型和费用，算进来会被当成「升级前的老记录」。
   *  firstDetailedAt 看整本台账（不只窗口）里第一条有模型或费用的 Claude 轮次 */
  coverage: { turns: number; turnsWithModel: number; turnsWithCost: number; firstDetailedAt: string | null };
}

const SCHEMA_SQL = `
create table meta(key text primary key, value text not null);
create table turns(
  eventId text primary key, at text not null, day text not null, sessionId text not null, commandId text not null, providerId text not null,
  model text not null, inputTokens integer not null, cacheReadTokens integer not null, cacheCreateTokens integer not null, outputTokens integer not null,
  costUsd real, durationMs integer);
create index turns_day on turns(day);
create table turn_models(
  eventId text not null, model text not null, inputTokens integer not null, cacheReadTokens integer not null, cacheCreateTokens integer not null,
  outputTokens integer not null, costUsd real, primary key(eventId, model));
create table seen(eventId text primary key, at text not null);
`;
// seen：看过但不收的 usage 事件（request 级，一轮几十条）。全量重扫（每天归档后一次）和建库扫 archive 时凭它跳过，不再逐个读 blob + 算 sha256；
// 只对还在热 journal 里的事件有用，超过 SEEN_KEEP_DAYS 的随全量重扫删掉，不随 journal 无限长
// turns.inputTokens 含缓存读写（和 kernel 的 inputTokens 同口径），cache* 是其中的拆分；turn_models.inputTokens 同样含缓存
// （payload 里 models[].inputTokens 是直接输入，入库时加回缓存），这样按模型和按天的 inputTokens 是一个意思

export type UsageTurn = { eventId: string; at: string; day: string; sessionId: string; commandId: string; providerId: string; model: string; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null; durationMs: number | null };
export type UsageTurnModel = { model: string; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null };

export class UsageStore {
  private db!: Database;
  /** tz：day 列是入库时按当时的时区切好的，换了时区旧行的 day 全不对——记进 meta，对不上就删库重建 */
  constructor(readonly file: string, readonly tz: string = TZ) {
    mkdirSync(dirname(file), { recursive: true });
    let ok = false;
    if (existsSync(file)) {
      try { this.db = UsageStore.open(file); ok = this.schemaCurrent() && this.readMetaOnce("tz") === tz; if (!ok) this.db.close(false); } catch { try { this.db?.close(false); } catch {} ok = false; }
    }
    if (!ok) this.create();
  }
  private static open(file: string): Database {
    const db = new Database(file, { create: true });
    try { db.run("pragma journal_mode = wal"); db.run("pragma synchronous = normal"); db.run("pragma busy_timeout = 2000"); return db; }
    catch (error) { try { db.close(false); } catch {} throw error; }
  }
  private readMetaOnce(key: string): string | undefined {
    const stmt = this.db.prepare<{ value: string }, [string]>("select value from meta where key = ?");
    try { return stmt.get(key)?.value; } finally { stmt.finalize(); }
  }
  private schemaCurrent(): boolean {
    try {
      const check = this.db.prepare("select name from sqlite_master where type = 'table' and name = 'meta'");
      try { if (!check.get()) return false; } finally { check.finalize(); }
      return this.readMetaOnce("schema") === String(USAGE_STATS_SCHEMA);
    } catch { return false; }
  }
  static wipeFiles(file: string): void {
    for (let attempt = 0; attempt < 5; attempt++) {
      try { for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true }); return; }
      catch (e: any) { if (process.platform === "win32" && (e?.code === "EBUSY" || e?.code === "EPERM") && attempt < 4) { Bun.gc(true); Bun.sleepSync(20 * (attempt + 1)); continue; } throw e; }
    }
  }
  private create(): void {
    UsageStore.wipeFiles(this.file);
    this.db = UsageStore.open(this.file); this.db.exec(SCHEMA_SQL); this.setMeta("schema", String(USAGE_STATS_SCHEMA)); this.setMeta("tz", this.tz);
  }
  /** 删库重来：库坏了 / schema 升级。它只是派生物，重扫一遍就回来了 */
  reset(): void { try { this.close(); } catch { /* 已经坏了 */ } this.create(); }
  close(): void { this.db.close(false); if (process.platform === "win32") Bun.gc(true); }
  getMeta(key: string): string | undefined { const s = this.db.prepare<{ value: string }, [string]>("select value from meta where key = ?"); try { return s.get(key)?.value; } finally { s.finalize(); } }
  setMeta(key: string, value: string): void { this.db.run("insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value", [key, value]); }
  /** 已入库或已看过（不收）的事件：重扫时直接跳过，不读 payload */
  has(eventId: string): boolean { const s = this.db.prepare("select 1 from turns where eventId = ?1 union all select 1 from seen where eventId = ?1"); try { return !!s.get(eventId); } finally { s.finalize(); } }
  pruneSeen(before: string): number { return this.db.run("delete from seen where at < ?", [before]).changes; }
  /** 一批轮次一个事务；已有的 eventId 原样跳过（重扫幂等）。返回新插入的条数 */
  insert(batch: readonly { turn: UsageTurn; models: UsageTurnModel[] }[], meta: Record<string, string> = {}, seen: readonly { eventId: string; at: string }[] = []): number {
    const turn = this.db.prepare("insert or ignore into turns(eventId, at, day, sessionId, commandId, providerId, model, inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens, costUsd, durationMs) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const model = this.db.prepare("insert or ignore into turn_models(eventId, model, inputTokens, cacheReadTokens, cacheCreateTokens, outputTokens, costUsd) values (?, ?, ?, ?, ?, ?, ?)");
    const skip = this.db.prepare("insert or ignore into seen(eventId, at) values (?, ?)");
    let added = 0;
    try {
      this.db.transaction(() => {
        for (const e of seen) skip.run(e.eventId, e.at);
        for (const { turn: t, models } of batch) {
          if (turn.run(t.eventId, t.at, t.day, t.sessionId, t.commandId, t.providerId, t.model, t.inputTokens, t.cacheReadTokens, t.cacheCreateTokens, t.outputTokens, t.costUsd, t.durationMs).changes !== 1) continue;
          added++;
          for (const m of models) model.run(t.eventId, m.model, m.inputTokens, m.cacheReadTokens, m.cacheCreateTokens, m.outputTokens, m.costUsd);
        }
        for (const [k, v] of Object.entries(meta)) this.setMeta(k, v);
      })();
    } finally {
      turn.finalize();
      model.finalize();
      skip.finalize();
    }
    return added;
  }
  count(): number { const s = this.db.prepare<{ n: number }, []>("select count(*) as n from turns"); try { return s.get()?.n ?? 0; } finally { s.finalize(); } }
  private all<R>(sql: string, ...params: any[]): R[] { const s = this.db.prepare<R, any[]>(sql); try { return s.all(...params); } finally { s.finalize(); } }
  private one<R>(sql: string, ...params: any[]): R | null { const s = this.db.prepare<R, any[]>(sql); try { return s.get(...params); } finally { s.finalize(); } }

  // ---- 读：窗口内按 (天, 会话) 聚合；按模型；覆盖率 ----
  // 只比较首轮。不能把选中后追问、返工的用量记到两次试跑里。
  byCommands(ids: string[]) {
    if (!ids.length) return [];
    return this.all<{ commandId: string; tokens: number; costUsd: number | null }>(
      `select commandId, sum(inputTokens + outputTokens) as tokens,
       case when count(costUsd) = count(*) then sum(costUsd) end as costUsd
       from turns where commandId in (${ids.map(() => "?").join(",")}) group by commandId`, ...ids);
  }
  bySessionDay(from: string, to: string): SessionDayRow[] {
    return this.all<SessionDayRow>(`select day, sessionId, count(*) as turns, sum(inputTokens) as inputTokens, sum(cacheReadTokens) as cacheReadTokens,
      sum(cacheCreateTokens) as cacheCreateTokens, sum(outputTokens) as outputTokens, sum(costUsd) as costUsd, max(at) as lastAt
      from turns where day >= ? and day <= ? group by day, sessionId`, from, to);
  }
  byModel(from: string, to: string): ModelRow[] {
    // 带 models 展开的轮次按展开算（子代理的模型各占一桶）；老记录 / codex 没展开的按 turns.model（老记录是空串）
    return this.all<ModelRow>(`
      select m.model as model, count(distinct m.eventId) as turns, sum(m.inputTokens) as inputTokens, sum(m.cacheReadTokens) as cacheReadTokens, sum(m.cacheCreateTokens) as cacheCreateTokens,
        sum(m.outputTokens) as outputTokens, sum(m.costUsd) as costUsd
        from turn_models m join turns t on t.eventId = m.eventId where t.day >= ? and t.day <= ? group by m.model
      union all
      select t.model as model, count(*) as turns, sum(t.inputTokens), sum(t.cacheReadTokens), sum(t.cacheCreateTokens), sum(t.outputTokens), sum(t.costUsd)
        from turns t where t.day >= ? and t.day <= ? and not exists (select 1 from turn_models m where m.eventId = t.eventId) group by t.model`, from, to, from, to);
  }
  coverage(from: string, to: string): UsageStats["coverage"] {
    const w = this.one<{ turns: number; withModel: number | null; withCost: number | null }>(
      "select count(*) as turns, sum(model != '') as withModel, sum(costUsd is not null) as withCost from turns where day >= ? and day <= ? and providerId = 'claude'", from, to);
    // 「从什么时候起有明细」看整本台账，不只窗口：前端拿它说「这之前的记录没有模型 / 费用」
    const first = this.one<{ at: string | null }>("select min(at) as at from turns where providerId = 'claude' and (model != '' or costUsd is not null)");
    return { turns: w?.turns ?? 0, turnsWithModel: w?.withModel ?? 0, turnsWithCost: w?.withCost ?? 0, firstDetailedAt: first?.at ?? null };
  }
  bySessionDuration(from: string, to: string): SessionDurationRow[] {
    return this.all<SessionDurationRow>(`
      select sessionId, count(*) as turns,
        sum(case when durationMs is not null and durationMs > 0 then durationMs else 0 end) as totalDurationMs,
        sum(case when durationMs is not null and durationMs > 0 then 1 else 0 end) as durationCount,
        max(at) as lastAt
      from turns where day >= ? and day <= ? group by sessionId`, from, to);
  }
  byProvider(from: string, to: string): ProviderRow[] {
    return this.all<ProviderRow>(`
      select providerId, count(*) as turns, count(distinct sessionId) as sessions,
        sum(case when durationMs is not null and durationMs > 0 then durationMs else 0 end) as totalDurationMs,
        sum(case when durationMs is not null and durationMs > 0 then 1 else 0 end) as durationCount
      from turns where day >= ? and day <= ? group by providerId`, from, to);
  }
  byModelDuration(from: string, to: string): ModelDurationRow[] {
    return this.all<ModelDurationRow>(`
      select model, providerId, count(*) as turns,
        sum(case when durationMs is not null and durationMs > 0 then durationMs else 0 end) as totalDurationMs,
        sum(case when durationMs is not null and durationMs > 0 then 1 else 0 end) as durationCount
      from turns where day >= ? and day <= ? group by model, providerId`, from, to);
  }
  byDayTurns(from: string, to: string): DayTurnsRow[] {
    return this.all<DayTurnsRow>(
      "select day, count(*) as turns, count(distinct sessionId) as sessions from turns where day >= ? and day <= ? group by day",
      from, to,
    );
  }
}
type SessionDayRow = { day: string; sessionId: string; turns: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null; lastAt: string };
type ModelRow = { model: string; turns: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null };
export type SessionDurationRow = { sessionId: string; turns: number; totalDurationMs: number; durationCount: number; lastAt: string };
export type ProviderRow = { providerId: string; turns: number; sessions: number; totalDurationMs: number; durationCount: number };
export type ModelDurationRow = { model: string; providerId: string; turns: number; totalDurationMs: number; durationCount: number };
export type DayTurnsRow = { day: string; turns: number; sessions: number };

// ---- usage 事件 → 台账行 ----
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const tok = (v: unknown): number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
const money = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const ms = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
const isoAt = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}T/.test(s) && Number.isFinite(Date.parse(s));
const idOk = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 256;
const PAYLOAD_REF = /^payloads\/([a-f0-9]{64})\.blob$/;

/** 一条 runner 事件记录（events.jsonl / 归档的一行）里摄取要用的部分；不是 usage 或身份不全返回 null */
function usageEvent(raw: unknown): { eventId: string; at: string; sessionId: string; commandId: string; providerId: string; payloadRef: string; payloadSha256: string } | null {
  if (!plain(raw) || raw.type !== "usage") return null;
  const { eventId, at, sessionId, commandId, providerId, payloadRef, payloadSha256 } = raw;
  if (!idOk(eventId) || !isoAt(at) || !idOk(sessionId) || !idOk(commandId) || !idOk(providerId) || typeof payloadRef !== "string" || typeof payloadSha256 !== "string") return null;
  const m = PAYLOAD_REF.exec(payloadRef); if (!m || m[1] !== payloadSha256) return null;
  return { eventId, at, sessionId, commandId, providerId, payloadRef, payloadSha256 };
}
function readPayload(root: string, ref: string, sha256: string): unknown {
  return readRunnerPayloadJson(root, ref, sha256, { verifySha256: true });
}
/** usage payload → 一轮。request 级（以及不认识的 scope）返回 null；codex 没 scope 的当一轮 */
export function turnFromUsage(ev: { eventId: string; at: string; sessionId: string; commandId: string; providerId: string }, body: unknown): { turn: UsageTurn; models: UsageTurnModel[] } | null {
  if (!plain(body)) return null;
  if (body.scope !== undefined && body.scope !== "turn") return null;
  const turn: UsageTurn = {
    eventId: ev.eventId, at: ev.at, day: fmt(new Date(ev.at), "date"), sessionId: ev.sessionId, commandId: ev.commandId, providerId: ev.providerId,
    model: typeof body.model === "string" ? body.model.slice(0, 128) : "",
    inputTokens: tok(body.inputTokens),
    // codex：input_tokens 本来就含 cached_input_tokens（OpenAI 口径），cachedInputTokens 就是缓存读取；没有缓存写入这一项
    cacheReadTokens: tok(body.cacheReadTokens ?? body.cachedInputTokens), cacheCreateTokens: tok(body.cacheCreateTokens),
    outputTokens: tok(body.outputTokens), costUsd: money(body.costUsd), durationMs: ms(body.durationMs),
  };
  const byModel = new Map<string, UsageTurnModel>();
  if (Array.isArray(body.models)) for (const m of body.models) {
    if (!plain(m) || typeof m.model !== "string" || !m.model) continue;
    const read = tok(m.cacheReadTokens), create = tok(m.cacheCreateTokens), cost = money(m.costUsd), name = m.model.slice(0, 128);
    const prev = byModel.get(name) ?? { model: name, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null };
    prev.inputTokens += tok(m.inputTokens) + read + create; prev.cacheReadTokens += read; prev.cacheCreateTokens += create; prev.outputTokens += tok(m.outputTokens);
    if (cost !== null) prev.costUsd = (prev.costUsd ?? 0) + cost;
    byModel.set(name, prev);
  }
  return { turn, models: [...byModel.values()] };
}

// ---- 摄取 ----
export type UsageSweepReport = { at: number; ms: number; added: number; scanned: number; full: boolean; archive: boolean; skipped: number; error?: string };
const stores = new Map<string, UsageStore>();
const sweeps = new Map<string, { last?: UsageSweepReport; inflight?: Promise<UsageSweepReport> }>();
const storeFile = (root: string) => join(root, "index", "usage.sqlite");
export function usageStore(root = DATA): UsageStore {
  let store = stores.get(root);
  if (!store) {
    try { store = new UsageStore(storeFile(root)); }
    catch (error) { log(`usage stats: 打不开台账，删库重建（${error instanceof Error ? error.message : error}）`); UsageStore.wipeFiles(storeFile(root)); store = new UsageStore(storeFile(root)); }
    stores.set(root, store);
  }
  return store;
}
export function resetUsageStatsForTest(root = DATA): void { try { stores.get(root)?.close(); } catch { /* 已关 */ } stores.delete(root); sweeps.delete(root); }
const yieldLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const BATCH = 500;
/** seen 只需盖住热 journal 的保留期（RUNNER_EVENT_RETENTION_DAYS = 3）再留点余量；还在跑的老命令不归档，掉出去也只是重读一次 */
const SEEN_KEEP_DAYS = 10;

/** 扫一遍 journal 把新的 turn 级 usage 入库。maxAgeMs 内扫过就复用上次结果；并发调用合并成一次。
 *  摄取出错（库坏了）：删库重建再扫一次，还不行就记一行日志放弃——统计挂了不许拖累 daemon 别的功能 */
export async function sweepUsage(opts: { root?: string; maxAgeMs?: number } = {}): Promise<UsageSweepReport> {
  const root = opts.root ?? DATA, slot = sweeps.get(root) ?? {}; sweeps.set(root, slot);
  if (slot.last && Date.now() - slot.last.at < (opts.maxAgeMs ?? 0)) return slot.last;
  if (slot.inflight) return slot.inflight;
  slot.inflight = (async () => {
    try { return await runSweep(root); }
    catch (error) {
      log(`usage stats: 摄取失败，删库重建（${error instanceof Error ? error.message : error}）`);
      try { usageStore(root).reset(); return await runSweep(root); }
      catch (again) { const msg = again instanceof Error ? again.message : String(again); log(`usage stats: 重建后仍失败，本轮放弃（${msg}）`); return { at: Date.now(), ms: 0, added: 0, scanned: 0, full: false, archive: false, skipped: 0, error: msg }; }
    }
  })().then((r) => { slot.last = r; return r; }).finally(() => { slot.inflight = undefined; });
  return slot.inflight;
}

async function runSweep(root: string): Promise<UsageSweepReport> {
  const started = Date.now(), store = usageStore(root);
  const report: UsageSweepReport = { at: started, ms: 0, added: 0, scanned: 0, full: false, archive: false, skipped: 0 };
  let pending: { turn: UsageTurn; models: UsageTurnModel[] }[] = [], skipped: { eventId: string; at: string }[] = [];
  const flush = (meta: Record<string, string> = {}) => { report.added += store.insert(pending, meta, skipped); pending = []; skipped = []; };
  const take = async (raw: unknown) => {
    const ev = usageEvent(raw); if (!ev) return;
    report.scanned++;
    if (store.has(ev.eventId)) return;
    let body: unknown;
    try { body = readPayload(root, ev.payloadRef, ev.payloadSha256); } catch { report.skipped++; return; }   // blob 缺了 / 坏了：这一条跳过，不抛
    const row = turnFromUsage(ev, body);
    if (row) pending.push(row); else skipped.push({ eventId: ev.eventId, at: ev.at });
    if (pending.length + skipped.length >= BATCH) { flush(); await yieldLoop(); }
  };
  const parseLine = (line: string): unknown => { try { return JSON.parse(line); } catch { report.skipped++; return null; } };

  // 1) 建库那一次：归档里的会话事件（7 天前的都在那）
  if (store.getMeta("archive") !== "1") {
    report.archive = true;
    const dir = join(root, "runner", "archive", "sessions");
    if (existsSync(dir)) for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
      let raw = ""; try { raw = readFileSync(join(dir, name), "utf8"); } catch { continue; }
      for (const line of raw.split("\n")) if (line.trim()) await take(parseLine(line));
    }
    flush({ archive: "1" });
  }

  // 2) 热 journal：从上次的偏移接着读
  const file = join(root, "runner", "events.jsonl");
  let fd: number;
  try { fd = openSync(file, "r"); } catch { report.ms = Date.now() - started; return report; }   // 还没有 journal（新装 / 非 runner 模式）
  try {
    const st = fstatSync(fd), ident = `${st.dev}:${st.ino}`;
    let offset = Number(store.getMeta("offset") ?? 0) || 0;
    const lastStart = Number(store.getMeta("lastStart") ?? 0) || 0, lastEnd = Number(store.getMeta("lastEnd") ?? offset) || offset, lastEventId = store.getMeta("lastEventId") ?? "";
    if (offset === st.size && store.getMeta("ident") === ident && store.getMeta("mtime") === String(st.mtimeMs) && (offset === 0 || (lastEnd <= offset && lineEventId(fd, lastStart, lastEnd) === lastEventId))) { report.ms = Date.now() - started; return report; }
    if (offset > 0 && !(offset <= st.size && store.getMeta("ident") === ident && lastEnd <= offset && lineEventId(fd, lastStart, lastEnd) === lastEventId)) { offset = 0; report.full = true; store.pruneSeen(new Date(Date.now() - SEEN_KEEP_DAYS * 86_400_000).toISOString()); }
    const length = st.size - offset, buf = Buffer.alloc(Math.max(0, length));
    let got = 0; while (got < length) { const n = readSync(fd, buf, got, length - got, offset + got); if (n <= 0) break; got += n; }
    let cursor = 0, endOffset = offset, lastLineStart = offset === 0 ? 0 : lastStart, lastLineEnd = offset === 0 ? 0 : lastEnd, lastId = offset === 0 ? "" : lastEventId;
    for (;;) {
      const nl = buf.indexOf(0x0a, cursor);
      if (nl < 0 || nl >= got) break;   // 末尾半行（正在写）：不动偏移，下次再读
      const line = buf.toString("utf8", cursor, nl);
      if (line.trim()) {
        const raw = parseLine(line);
        if (plain(raw) && typeof raw.eventId === "string") { lastLineStart = offset + cursor; lastLineEnd = offset + nl; lastId = raw.eventId; }
        await take(raw);
      }
      cursor = nl + 1; endOffset = offset + cursor;
    }
    flush({ offset: String(endOffset), lastStart: String(lastLineStart), lastEnd: String(lastLineEnd), lastEventId: lastId, ident, mtime: endOffset === st.size ? String(st.mtimeMs) : "" });
  } finally { closeSync(fd); }
  report.ms = Date.now() - started;
  if (report.added || report.full || report.archive) log(`usage stats: 新增 ${report.added} 轮（看了 ${report.scanned} 条 usage${report.full ? "，journal 被重写过，全量重扫" : ""}${report.archive ? "，含归档" : ""}${report.skipped ? `，跳过 ${report.skipped} 条坏行 / 坏 payload` : ""}）${report.ms}ms`);
  return report;
}
/** 读 [start, end) 那一行的 eventId：校验偏移还指着上次读到的那条（end 是那一行自己的结尾，不是偏移——中间夹着没有 eventId 的行也不会读成多行） */
function lineEventId(fd: number, start: number, end: number): string | null {
  if (end <= start || end - start > 1_048_576) return null;
  const buf = Buffer.alloc(end - start); let got = 0;
  while (got < buf.length) { const n = readSync(fd, buf, got, buf.length - got, start + got); if (n <= 0) return null; got += n; }
  try { const raw = JSON.parse(buf.toString("utf8").trim()); return plain(raw) && typeof raw.eventId === "string" ? raw.eventId : null; } catch { return null; }
}

// ---- 统计 ----
/** days 取整，1..90，缺省 / 非法（含越界）当 7 */
export function parseStatsDays(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "") return STATS_DAYS_DEFAULT;
  const n = Number(raw); if (!Number.isFinite(n)) return STATS_DAYS_DEFAULT;
  const d = Math.trunc(n); return d >= 1 && d <= STATS_DAYS_MAX ? d : STATS_DAYS_DEFAULT;
}
/** 本地日 YYYY-MM-DD 往前挪 n 天：纯日历运算（按 UTC 解析再格式化），不受时区 / 夏令时影响 */
export function shiftDay(day: string, delta: number): string { const t = Date.parse(`${day}T00:00:00.000Z`) + delta * 86_400_000; return new Date(t).toISOString().slice(0, 10); }
const localDay = (iso: string | undefined): string => { const t = Date.parse(iso || ""); return Number.isFinite(t) ? fmt(new Date(t), "date") : ""; };

type Acc = UsageTotals;
const zero = (): Acc => ({ turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null });
function add(acc: Acc, r: { turns: number; inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number; outputTokens: number; costUsd: number | null }): void {
  acc.turns += r.turns || 0; acc.inputTokens += r.inputTokens || 0; acc.cacheReadTokens += r.cacheReadTokens || 0; acc.cacheCreateTokens += r.cacheCreateTokens || 0; acc.outputTokens += r.outputTokens || 0;
  if (r.costUsd !== null && r.costUsd !== undefined) acc.costUsd = (acc.costUsd ?? 0) + r.costUsd;
}
/** 浮点累加的尾巴（0.30000000000000004）抹到 1e-6 美元 */
const totals = (a: Acc): UsageTotals => ({ turns: a.turns, inputTokens: a.inputTokens, cacheReadTokens: a.cacheReadTokens, cacheCreateTokens: a.cacheCreateTokens, outputTokens: a.outputTokens,
  costUsd: a.costUsd === null ? null : Math.round(a.costUsd * 1e6) / 1e6 });
const weight = (a: UsageTotals) => a.inputTokens + a.outputTokens;

type TaskLite = { id: string; kind?: string; roleId?: string; roleName?: string; title?: string; task?: string; startedAt?: string };
type Sources = { tasks: TaskLite[]; sessionTask: Map<string, string>; consults: { startedAt: string }[]; dispatches: { at: string }[] };

async function loadSources(root: string): Promise<Sources> {
  let tasks: TaskLite[] = [];
  if (root === DATA) tasks = (await import("./dispatch.ts")).loadTasks();
  else { try { const t = JSON.parse(readFileSync(join(root, "tasks.json"), "utf8")); if (Array.isArray(t)) tasks = t; } catch { /* 没有任务表 */ } }
  const sessionTask = new Map<string, string>();
  try {
    const { SessionRepository } = await import("./sessions/repository.ts");
    for (const s of new SessionRepository(root).list()) { const taskId = s.taskIds.at(-1); if (taskId) sessionTask.set(s.id, taskId); }
  } catch (error) { log(`usage stats: 读不到会话仓库，会话按 id 直接对任务（${error instanceof Error ? error.message : error}）`); }
  const { readLedger } = await import("./agent-mcp.ts");
  let consults: { startedAt: string }[] = [], dispatches: { at: string }[] = [];
  try { dispatches = readLedger(root); } catch { /* 台账坏了：按 0 算 */ }
  return { tasks, sessionTask, consults, dispatches };
}

const isWorkKind = (kind: string | undefined) => kind !== "role-main" && kind !== "org-main";   // = role-main.ts isWorkTask（那边要拉一整串依赖，这里只要判定）
function kindOf(task: TaskLite | undefined): UsageKind {
  if (!task) return "other";   // /api/chat 的聊天不走 Runner（chat.ts 自己起 claude / codex 进程），台账里不会出现；仓库里也没任务的会话一律 other
  return task.kind === "role-main" || task.kind === "org-main" ? task.kind : "task";
}

/** 窗口统计。调用前由调用方决定要不要先 sweepUsage（/api/stats 会） */
export async function usageStats(opts: { root?: string; days?: number; now?: Date } = {}): Promise<UsageStats> {
  const root = opts.root ?? DATA, days = opts.days ?? STATS_DAYS_DEFAULT, now = opts.now ?? new Date();
  const to = fmt(now, "date"), from = shiftDay(to, -(days - 1)), store = usageStore(root), src = await loadSources(root);
  const inWindow = (day: string) => !!day && day >= from && day <= to;
  const taskById = new Map(src.tasks.map((t) => [t.id, t]));
  // 会话仓库里登记过任务、但 tasks.json 里那条已经删了：仍是派发出来的任务会话，按 "task" 算（角色 / 标题拿不到就空着）。
  // 只有仓库里也没有任务的会话才是 other
  const taskOfSession = (sessionId: string): TaskLite | undefined => {
    const taskId = src.sessionTask.get(sessionId);
    return taskById.get(taskId ?? sessionId) ?? (taskId ? { id: taskId } : undefined);
  };

  const dayAcc = new Map<string, Acc & { sessions: Set<string>; tasks: number }>();
  for (let d = from; d <= to; d = shiftDay(d, 1)) dayAcc.set(d, { ...zero(), sessions: new Set(), tasks: 0 });
  const total = zero(), allSessions = new Set<string>();
  const roleAcc = new Map<string, Acc & { roleName: string; tasks: number }>();
  const kindAcc = new Map<UsageKind, Acc & { sessions: Set<string> }>();
  const sessAcc = new Map<string, Acc & { lastAt: string }>();
  const role = (roleId: string, roleName: string) => { let r = roleAcc.get(roleId); if (!r) roleAcc.set(roleId, r = { ...zero(), roleName, tasks: 0 }); if (!r.roleName && roleName) r.roleName = roleName; return r; };

  for (const row of store.bySessionDay(from, to)) {
    const task = taskOfSession(row.sessionId), kind = kindOf(task);
    add(total, row); allSessions.add(row.sessionId);
    const d = dayAcc.get(row.day); if (d) { add(d, row); d.sessions.add(row.sessionId); }
    add(role(task?.roleId ?? "", task?.roleId ? task.roleName ?? "" : ""), row);
    let k = kindAcc.get(kind); if (!k) kindAcc.set(kind, k = { ...zero(), sessions: new Set() }); add(k, row); k.sessions.add(row.sessionId);
    let s = sessAcc.get(row.sessionId); if (!s) sessAcc.set(row.sessionId, s = { ...zero(), lastAt: "" }); add(s, row); if (row.lastAt > s.lastAt) s.lastAt = row.lastAt;
  }
  let taskCount = 0;
  for (const t of src.tasks) {
    if (!isWorkKind(t.kind)) continue;
    const day = localDay(t.startedAt); if (!inWindow(day)) continue;
    taskCount++; dayAcc.get(day)!.tasks++; role(t.roleId ?? "", t.roleId ? t.roleName ?? "" : "").tasks++;
  }
  const modelAcc = new Map<string, Acc>();
  for (const r of store.byModel(from, to)) { let m = modelAcc.get(r.model); if (!m) modelAcc.set(r.model, m = zero()); add(m, r); }

  const desc = <T extends UsageTotals>(key: (x: T) => string) => (a: T, b: T) => weight(b) - weight(a) || key(a).localeCompare(key(b));
  return {
    days, from, to, generatedAt: now.toISOString(),
    totals: { ...totals(total), sessions: allSessions.size, tasks: taskCount,
      consults: src.consults.filter((c) => inWindow(localDay(c.startedAt))).length,
      dispatches: src.dispatches.filter((r) => inWindow(localDay(r.at))).length },
    byDay: [...dayAcc].map(([day, a]) => ({ day, ...totals(a), tasks: a.tasks, sessions: a.sessions.size })),
    byRole: [...roleAcc].map(([roleId, a]) => ({ roleId, roleName: a.roleName, ...totals(a), tasks: a.tasks })).sort((a, b) => weight(b) - weight(a) || b.tasks - a.tasks || a.roleId.localeCompare(b.roleId)),
    byModel: [...modelAcc].map(([model, a]) => ({ model, ...totals(a) })).sort(desc((x) => x.model)),
    byKind: [...kindAcc].map(([kind, a]) => ({ kind, ...totals(a), sessions: a.sessions.size })).sort(desc((x) => x.kind)),
    topSessions: [...sessAcc].map(([sessionId, a]) => {
      const task = taskOfSession(sessionId);
      return { sessionId, taskId: task?.id ?? "", title: task ? (task.title || String(task.task ?? "").slice(0, 80)) : "", roleName: task?.roleId ? task.roleName ?? "" : "", kind: kindOf(task), lastAt: a.lastAt, ...totals(a) };
    }).sort(desc((x) => x.sessionId)).slice(0, 10),
    coverage: store.coverage(from, to),
  };
}

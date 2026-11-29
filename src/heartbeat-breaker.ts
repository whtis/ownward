// 上游熔断：确定性错误首次即断，可恢复错误沿用 3 次 × 5 分钟。
// 参考 Cindy usage-limit-auto-continue：认证 / 配置类错误「不等待、也不定时试探，只报错交给用户」；
// 等待期间不新拉 provider 会话、不占执行名额，状态落盘、重启可恢复，恢复只走人工入口。
// 这是宿主侧的硬上限，不写进任何角色文件——换工人时这条仍然成立。
import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { join } from "path";
import { fsyncSync } from "./fs-durable.ts";
import { withRunnerFileLock } from "./runner/durable-journal.ts";
import { DATA, log } from "./util.ts";

export type BreakerClass = "deterministic" | "transient";
export type BreakerGate = "go" | "wait" | "paused";

export interface BreakerRecord {
  source: string;
  class: BreakerClass;
  reason: string;
  rawError: string;
  attempts: number;
  firstAt: string;
  lastAt: string;
  /** 非空 = 已熔断，gate 恒为 paused，等人工 reset */
  pausedAt: string;
  /** transient 未熔断时的下次可试时刻 */
  resumeAfter: string;
  recovery: "manual";
  incidentId?: string;
  sessionId?: string;
  commandId?: string;
  noticeClaimed?: true;
}

export interface BreakerIncident {
  status: "wait" | "paused";
  incidentId: string;
  reason: string;
  retryAt: string | null;
  sessionId?: string;
  commandId?: string;
}

export type BreakerReset = { cleared: number; incidentIds: string[] } | null;
type PausedNotice = BreakerIncident & { scope: "global" | "runner" | "heartbeat" | "routine"; noticeClaimed: boolean };
export const validBreakerIncidentId = (value: unknown): value is string =>
  typeof value === "string" && /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|legacy-[a-f0-9]{32})$/.test(value);
const incidentIdOf = (r: BreakerRecord) => validBreakerIncidentId(r.incidentId) ? r.incidentId
  : `legacy-${createHash("sha256").update(JSON.stringify([r.source, r.firstAt, r.pausedAt || r.lastAt])).digest("hex").slice(0, 32)}`;
const safeId = (value?: string): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
function projectIncident(r: BreakerRecord, status: BreakerIncident["status"]): BreakerIncident {
  return {
    status, incidentId: incidentIdOf(r), reason: breakerReason(r.rawError, r.class),
    retryAt: status === "wait" ? new Date(r.resumeAfter).toISOString() : null,
    ...(safeId(r.sessionId) ? { sessionId: r.sessionId } : {}),
    ...(safeId(r.commandId) ? { commandId: r.commandId } : {}),
  };
}

/** 与 routines.ts 的草稿重试保持同一组数：瞬时错误最多 3 次、隔 5 分钟。 */
export const BREAKER_MAX_ATTEMPTS = 3;
export const BREAKER_RETRY_MS = 5 * 60_000;

/** 确定性 = 重试多少次都不会自己好（组织停用、认证失效、配置缺失、命令不在）。 */
const AUTH_FAILURE = /\b(?:authentication|unauthorized|not logged in|login required|auth expired)\b|\b(?:token|credentials?) (?:has |have )?(?:expired|(?:been )?revoked|(?:is |are )?invalid)\b/i;
const DETERMINISTIC: RegExp[] = [
  /organization has been disabled/i,
  /organization (?:has been )?(?:disabled|suspended)/i,
  /\b(?:401|403)\b/,
  AUTH_FAILURE,
  /api[_ -]?key.*(?:invalid|revoked|disabled|expired)/i,
  /account.*(?:disabled|suspended|can't receive|banned)/i,
  /(?:config|configuration).*(?:missing|invalid)/i,
  /command not found/i,
];

export function classifyProviderError(raw: string): BreakerClass {
  const s = String(raw || "");
  return DETERMINISTIC.some((p) => p.test(s)) ? "deterministic" : "transient";
}

export function isProviderRateLimit(raw: string): boolean {
  return /\b429\b|\btoo many requests\b|\brate[ _-]?limit(?:ed|ing|[ _-]exceeded)?\b/i.test(raw);
}

export function breakerReason(raw: string, cls: BreakerClass): string {
  const s = String(raw || "");
  if (/organization has been disabled/i.test(s)) return "组织级停用（需管理员申诉）";
  if (/\b401\b/.test(s) || AUTH_FAILURE.test(s)) return "登录认证失效";
  if (/\b403\b/.test(s)) return "权限被拒绝";
  if (/api[_ -]?key/i.test(s)) return "API key 失效";
  if (/command not found/i.test(s)) return "命令不可用";
  if (cls === "deterministic") return "配置或账号错误（重试无效）";
  if (isProviderRateLimit(s)) return "请求频率受限";
  if (/quota|usage limit|hit (?:your|the).*limit/i.test(s)) return "额度已耗尽";
  if (/timed? out|timeout/i.test(s)) return "请求超时";
  return "服务暂不可用";
}

export interface Breaker {
  gate(source: string, now?: number): BreakerGate;
  noteFailure(source: string, raw: string, now?: number, correlation?: Pick<BreakerIncident, "sessionId" | "commandId"> & { acceptedAt?: string }): BreakerRecord;
  noteSuccess(source: string, startedAt?: number): void;
  reset(source?: string): number;
  /** 带 ID 时只清那次暂停，ID 检查和写入共用 Runner/daemon 的写锁。 */
  resetPaused(incidentId?: string): BreakerReset;
  incident(source: string, now?: number): BreakerIncident | null;
  pausedIncidents(): PausedNotice[];
  claimPausedNotice(incidentId: string): boolean;
  legacyHeartbeatIncident(actionUpdatedAt: string): string | undefined;
  paused(): BreakerRecord[];
  /** 账号级熔断（任一来源撞到确定性错误）。宿主侧拒绝派发时用它给用户一句人话。 */
  globalPause(): BreakerRecord | null;
  state(): Record<string, BreakerRecord>;
}

/** root 是 breaker.json 所在目录（生产 = DATA/heartbeat）。
 *  工厂形式让测试用临时目录，不必起子进程改 OWNWARD_DATA_ROOT，也不碰生产日志。 */
export function createBreaker(root: string, opts: { log?: (msg: string) => void } = {}): Breaker {
  const file = join(root, "breaker.json");
  const say = opts.log ?? (() => {});
  const load = (): Record<string, BreakerRecord> => {
    try {
      const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, BreakerRecord>;
      return Object.fromEntries(Object.entries(state ?? {}).filter(([source, r]) => r?.source === source
        && (r.class === "deterministic" || r.class === "transient")));
    } catch (error) {
      // 兼容旧行为：缺文件或破损 JSON 不会把后台任务永久挡住。其他 I/O 错误不能按空记录覆盖。
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT" || error instanceof SyntaxError) return {};
      throw error;
    }
  };
  const update = <T>(fn: (all: Record<string, BreakerRecord>, save: () => void) => T): T =>
    withRunnerFileLock(file, (recheck) => {
      const all = load();
      return fn(all, () => {
        const tmp = `${file}.${process.pid}.tmp`;
        const fd = openSync(tmp, "w", 0o600);
        try { writeFileSync(fd, JSON.stringify(all, null, 2)); fsyncSync(fd); }
        finally { closeSync(fd); }
        recheck();
        renameSync(tmp, file);
        const dir = openSync(root, "r");
        try { fsyncSync(dir); }
        finally { closeSync(dir); }
      });
    });
  const globalOf = (all: Record<string, BreakerRecord>): BreakerRecord | null =>
    Object.values(all).find((r) => !!r.pausedAt && r.class === "deterministic") ?? null;
  const incident = (source: string, now = Date.now()): BreakerIncident | null => {
    const all = load(), r = globalOf(all) ?? all[source];
    if (!r) return null;
    if (r.pausedAt) return projectIncident(r, "paused");
    if (now < Date.parse(r.resumeAfter)) return projectIncident(r, "wait");
    return null;
  };
  const clear = (all: Record<string, BreakerRecord>, keys: string[], save: () => void) => {
    const incidentIds = keys.filter((key) => !!all[key]?.pausedAt).map((key) => incidentIdOf(all[key]!));
    for (const key of keys) delete all[key];
    if (keys.length) save();
    say(`breaker reset: ${keys.length} 条`);
    return { cleared: keys.length, incidentIds };
  };
  return {
    gate: (source, now) => incident(source, now)?.status ?? "go",
    incident,
    noteFailure(source, raw, now = Date.now(), correlation) {
      return update((all, save) => {
        const cls = classifyProviderError(raw);
        const global = globalOf(all), prev = all[source];
        // 已经 in flight 的请求仍可能报错。保留本次暂停的原因、身份和通知标记。
        if (global) return global;
        if (cls === "transient" && prev?.class === "transient") {
          // 同一退避窗口内已接收的 Runner 命令不算新的试探，即使它在窗口结束后才报错。
          if (prev.pausedAt || (correlation?.acceptedAt && Date.parse(correlation.acceptedAt) < Date.parse(prev.resumeAfter))) return prev;
        }
        const attempts = cls === "deterministic" ? 1 : (prev?.class === "transient" ? prev.attempts + 1 : 1);
        const paused = cls === "deterministic" || attempts >= BREAKER_MAX_ATTEMPTS;
        const iso = new Date(now).toISOString();
        const rec: BreakerRecord = {
          source, class: cls, reason: breakerReason(raw, cls), rawError: String(raw || "").slice(0, 500),
          attempts, firstAt: prev?.firstAt || iso, lastAt: iso, pausedAt: paused ? iso : "",
          resumeAfter: paused ? "" : new Date(now + BREAKER_RETRY_MS).toISOString(), recovery: "manual",
          incidentId: randomUUID(),
          ...(safeId(correlation?.sessionId) ? { sessionId: correlation?.sessionId } : {}),
          ...(safeId(correlation?.commandId) ? { commandId: correlation?.commandId } : {}),
        };
        all[source] = rec;
        save();
        say(`breaker [${source}] ${cls} ${attempts}/${BREAKER_MAX_ATTEMPTS} ${paused ? "PAUSED" : "wait"}: ${rec.reason}`);
        return rec;
      });
    },
    noteSuccess(source, startedAt) {
      update((all, save) => {
        const record = all[source];
        if (!record || record.pausedAt || (startedAt !== undefined && startedAt < Date.parse(record.resumeAfter))) return;
        delete all[source];
        save();
        say(`breaker [${source}] recovered`);
      });
    },
    reset(source) {
      return update((all, save) => clear(all, source ? Object.keys(all).filter((k) => k === source) : Object.keys(all), save).cleared);
    },
    resetPaused(incidentId) {
      return update((all, save) => {
        const keys = incidentId === undefined ? Object.keys(all)
          : Object.keys(all).filter((key) => all[key]?.pausedAt && incidentIdOf(all[key]) === incidentId);
        if (incidentId !== undefined && !keys.length) return null;
        return clear(all, keys, save);
      });
    },
    pausedIncidents() {
      return Object.values(load()).filter((r) => !!r.pausedAt).map((r) => ({
        ...projectIncident(r, "paused"), noticeClaimed: r.noticeClaimed === true,
        scope: r.class === "deterministic" ? "global" : r.source === "heartbeat" ? "heartbeat" : r.source === "runner" ? "runner" : "routine",
      }));
    },
    claimPausedNotice(incidentId) {
      return update((all, save) => {
        const record = Object.values(all).find((r) => r.pausedAt && incidentIdOf(r) === incidentId);
        if (!record || record.noticeClaimed) return false;
        record.noticeClaimed = true;
        save();
        return true;
      });
    },
    legacyHeartbeatIncident(actionUpdatedAt) {
      const r = load().heartbeat;
      // 老版只有固定卡 ID。仅对应升级前已落盘、且开卡时已经暂停的 Heartbeat 记录。
      if (r?.pausedAt && !r.incidentId && Date.parse(r.pausedAt) <= Date.parse(actionUpdatedAt)) return incidentIdOf(r);
      return undefined;
    },
    paused() { return Object.values(load()).filter((r) => !!r.pausedAt); },
    globalPause() { return globalOf(load()); },
    state() { return load(); },
  };
}

/** 生产单例。CLI：bun src/heartbeat-breaker.ts --status | --reset [source] */
export const breaker = createBreaker(join(DATA, "heartbeat"), { log: (m) => log(m) });

/** 只读 Runner 当前闸口；调用方需要用会话自己的证据决定是否展示。 */
export function getBreakerIncident(dataRoot = DATA): BreakerIncident | null {
  return (dataRoot === DATA ? breaker : createBreaker(join(dataRoot, "heartbeat"))).incident("runner");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--reset") {
    const n = breaker.reset(args[1]);
    console.log(`已恢复 ${n} 条熔断记录`);
  } else {
    const rows = breaker.paused();
    console.log(rows.length ? JSON.stringify(rows, null, 2) : "无熔断记录");
  }
}

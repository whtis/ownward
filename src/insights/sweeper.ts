// 运行洞察增量摄取器：
// 按字节偏移 / 文件签名增量摄取各路台账到 data/index/insights.sqlite：
// 1. data/kernel/decisions.jsonl（压实前持久保存，突破 7 天压实窗口）+ data/approval-audit.jsonl 历史兜底；
// 2. data/shifts.json recentRuns（突破 30 条滚动上限）；
// 3. data/index/sessions-v4.sqlite（按签名增量统计人机追问轮次 askText 与手动 /compact，突破 30 天消息裁剪）；
// 4. data/runner/events.jsonl + 首次归档 runner/archive/sessions/*.jsonl（提取 compact_ok 与 request 级上下文峰值）；
// 5. data/runs.jsonl（提取终态 run-completed / run-failed / run-interrupted / run-unknown-outcome）；
// 6. data/insights/mcp-calls.jsonl 与 data/insights/compacts.jsonl + tasks.json lastCompactAt 兜底。
import { Database } from "bun:sqlite";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "fs";
import { join } from "path";
import { isRiskyPattern, patternFor, type DecisionAudit } from "../approval.ts";
import type { Decision } from "../kernel/approval/decision.ts";
import { splitEnvelopes } from "../role-context.ts";
import { resolveRunnerBlobPath, runnerBlobPath } from "../runner/journals.ts";
import { loadShifts } from "../shift/store.ts";
import { DATA, fmt, log } from "../util.ts";
import { askText } from "../work-items.ts";
import { compactsFile, mcpCallsFile } from "./mcp-log.ts";
import {
  insightsStore,
  type CompactionRow,
  type DecisionHistRow,
  type InsightsStore,
  type McpCallRow,
  type RunOutcomeRow,
  type SessionContextRow,
  type ShiftRunRow,
  type TaskFrictionRow,
} from "./store.ts";

export const INSIGHTS_SWEEP_MAX_AGE_MS = 30_000;
const SEEN_KEEP_DAYS = 10;
const BATCH = 500;
const PAYLOAD_REF = /^payloads\/([a-f0-9]{64})\.blob$/;
const yieldLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface InsightsSweepReport {
  at: number;
  ms: number;
  decisions: number;
  shiftRuns: number;
  friction: number;
  compactions: number;
  runOutcomes: number;
  mcpCalls: number;
  error?: string;
}

const sweeps = new Map<string, { last?: InsightsSweepReport; inflight?: Promise<InsightsSweepReport> }>();

export function resetInsightsSweepsForTest(root = DATA): void {
  sweeps.delete(root);
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isoOk = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));
const localDay = (iso: string): string => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? fmt(new Date(ms), "date") : "";
};

function readJsonlIncremental(
  file: string,
  prefix: string,
  store: InsightsStore,
): { lines: string[]; meta: Record<string, string>; reset: boolean } | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    const ident = `${st.dev}:${st.ino}`;
    let offset = Number(store.getMeta(`${prefix}:offset`) ?? 0) || 0;
    const savedIdent = store.getMeta(`${prefix}:ident`) ?? "";
    const savedMtime = store.getMeta(`${prefix}:mtime`) ?? "";
    if (offset === st.size && savedIdent === ident && savedMtime === String(st.mtimeMs)) {
      return null;
    }
    let reset = false;
    if (offset > st.size || (offset > 0 && savedIdent !== ident)) {
      offset = 0;
      reset = true;
    }
    const len = st.size - offset;
    if (len <= 0) return null;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, offset + got);
      if (n <= 0) break;
      got += n;
    }
    const lines: string[] = [];
    let cursor = 0;
    let endOffset = offset;
    for (;;) {
      const nl = buf.indexOf(0x0a, cursor);
      if (nl < 0 || nl >= got) break;
      const line = buf.toString("utf8", cursor, nl).trim();
      if (line) lines.push(line);
      cursor = nl + 1;
      endOffset = offset + cursor;
    }
    return {
      lines,
      reset,
      meta: {
        [`${prefix}:offset`]: String(endOffset),
        [`${prefix}:ident`]: ident,
        [`${prefix}:mtime`]: endOffset === st.size ? String(st.mtimeMs) : "",
      },
    };
  } finally {
    closeSync(fd);
  }
}

function decisionPattern(d: Decision): string {
  if (d.kind === "question") return "AskUserQuestion";
  if (d.kind === "signoff") return d.gate || "other";
  const toolName = String(d.subject?.toolName || "tool");
  if (d.kind === "bash" || toolName === "Bash") {
    const p = patternFor("Bash", { command: d.subject?.command ?? "" });
    return p?.pattern || "bash";
  }
  const p = patternFor(toolName, {});
  return p?.pattern || toolName;
}

function sweepDecisions(root: string, store: InsightsStore): number {
  let count = 0;
  const decFile = join(root, "kernel", "decisions.jsonl");
  const inc = readJsonlIncremental(decFile, "decisions", store);
  if (inc) {
    const byId = new Map<string, DecisionHistRow>();
    for (const line of inc.lines) {
      try {
        const d = JSON.parse(line) as Decision;
        if (!d || typeof d.id !== "string" || !d.id || !isoOk(d.requestedAt)) continue;
        const day = localDay(d.requestedAt);
        if (!day) continue;
        const settledAt = d.outcome?.at && isoOk(d.outcome.at) ? d.outcome.at : null;
        const reqMs = Date.parse(d.requestedAt);
        const setMs = settledAt ? Date.parse(settledAt) : NaN;
        const waitMs = Number.isFinite(reqMs) && Number.isFinite(setMs) && setMs >= reqMs ? Math.round(setMs - reqMs) : null;
        byId.set(d.id, {
          id: d.id,
          requestedAt: d.requestedAt,
          day,
          settledAt,
          waitMs,
          taskId: String(d.taskId || ""),
          kind: String(d.kind || "tool"),
          gate: String(d.gate || ""),
          toolName: String(d.subject?.toolName || (d.kind === "signoff" ? "signoff" : "tool")).slice(0, 80),
          pattern: decisionPattern(d).slice(0, 120),
          state: String(d.state || "pending"),
          byWho: String(d.outcome?.by || ""),
          choice: String(d.outcome?.choice || ""),
          via: String(d.outcome?.via || ""),
          risky: d.risky ? 1 : 0,
        });
      } catch { /* skip bad line */ }
    }
    count += store.upsertDecisions([...byId.values()], inc.meta);
  }

  // 历史兜底：approval-audit.jsonl（仅补齐 decisions.jsonl 压实前已丢弃的历史记录，不覆盖已有精确记录）
  const auditFile = join(root, "approval-audit.jsonl");
  const incAudit = readJsonlIncremental(auditFile, "audit", store);
  if (incAudit) {
    const rows: DecisionHistRow[] = [];
    for (const line of incAudit.lines) {
      try {
        const e = JSON.parse(line) as DecisionAudit;
        if (!e || e.decision === "revoke" || !isoOk(e.at)) continue;
        const day = localDay(e.at);
        if (!day) continue;
        const id = e.decisionId || (e.taskId && e.requestId ? `${e.taskId}:${e.requestId}` : `audit:${e.at}:${e.taskId}:${e.toolName}:${e.pattern}`);
        const byWho = e.by === "user" ? "human" : e.by === "system" ? "timeout" : e.by;
        const choice = e.decision === "auto-allow" ? "allow" : e.decision === "timeout" ? "deny" : e.decision;
        const kind = e.toolName === "AskUserQuestion" ? "question" : e.kind === "bash" ? "bash" : "tool";
        const risky = isRiskyPattern(e.kind === "bash" ? "bash" : "tool", String(e.pattern || "")) ? 1 : 0;
        rows.push({
          id,
          requestedAt: e.at,
          day,
          settledAt: e.at,
          waitMs: null,
          taskId: String(e.taskId || ""),
          kind,
          gate: "",
          toolName: String(e.toolName || "tool").slice(0, 80),
          pattern: String(e.pattern || e.toolName || "tool").slice(0, 120),
          state: e.decision === "timeout" ? "expired" : "decided",
          byWho,
          choice,
          via: String(e.via || ""),
          risky,
        });
      } catch { /* skip bad line */ }
    }
    count += store.insertFallbackDecisions(rows, incAudit.meta);
  }
  return count;
}

function sweepShiftRuns(root: string, store: InsightsStore): number {
  const jobs = loadShifts(root);
  if (!jobs.length) return 0;
  const rows: ShiftRunRow[] = [];
  for (const job of jobs) {
    for (const run of job.recentRuns || []) {
      if (!isoOk(run.runAt)) continue;
      const day = localDay(run.runAt);
      if (!day) continue;
      rows.push({
        jobId: job.id,
        runAt: run.runAt,
        day,
        scheduledFor: run.scheduledFor || run.runAt,
        endedAt: run.endedAt && isoOk(run.endedAt) ? run.endedAt : null,
        manual: run.manual ? 1 : 0,
        taskId: String(run.taskId || ""),
        status: String(run.status || "ok"),
      });
    }
  }
  return store.upsertShiftRuns(rows);
}

function sweepSessionFriction(root: string, store: InsightsStore): number {
  const sessionDbPath = join(root, "index", "sessions-v4.sqlite");
  if (!existsSync(sessionDbPath)) return 0;
  let sdb: Database | null = null;
  try {
    sdb = new Database(sessionDbPath, { readonly: true });
    sdb.run("pragma busy_timeout = 1000");
    const sessions = sdb.query<
      { key: string; task_id: string; signature: string; user_msgs: number; last_at: number },
      []
    >("select key, task_id, signature, user_msgs, last_at from sessions where task_id != ''").all();
    if (!sessions.length) return 0;
    const known = store.listTaskFrictionSignatures();
    const updates: TaskFrictionRow[] = [];
    const msgQuery = sdb.prepare<{ text: string }, [string]>("select text from messages where key = ? and role = 'user' order by ord asc");
    for (const s of sessions) {
      if (!s.task_id || known.get(s.task_id) === s.signature) continue;
      const msgs = msgQuery.all(s.key);
      let userAskCount = 0;
      let manualCompactCount = 0;
      if (msgs.length > 0) {
        for (const m of msgs) {
          const env = splitEnvelopes(String(m.text || ""));
          const rest = env.rest.trim();
          if (/^\/compact(?:\s|$)/i.test(rest)) {
            manualCompactCount++;
            continue;
          }
          if (askText(m.text) !== null) userAskCount++;
        }
      } else if (s.user_msgs > 0) {
        // messages 已被 pruneOldMessages(30) 裁剪时的安全保底
        userAskCount = s.user_msgs;
      }
      updates.push({
        taskId: s.task_id,
        sessionKey: s.key,
        signature: s.signature,
        userAskCount,
        manualCompactCount,
        lastAt: Number(s.last_at) || 0,
      });
    }
    return store.upsertTaskFriction(updates);
  } catch {
    return 0;
  } finally {
    try { sdb?.close(); } catch { /* ignore */ }
  }
}

function readRunnerPayload(root: string, ref: string, sha256: string): unknown {
  const m = PAYLOAD_REF.exec(ref);
  if (!m || m[1] !== sha256) return null;
  const target = resolveRunnerBlobPath(root, "payloads", sha256);
  let content: string;
  try {
    content = readFileSync(target, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      try { content = readFileSync(runnerBlobPath(root, "payloads", sha256), "utf8"); }
      catch { return null; }
    } else return null;
  }
  try { return JSON.parse(content); } catch { return null; }
}

async function sweepRunnerJournal(root: string, store: InsightsStore): Promise<number> {
  let compactionsAdded = 0;
  let pendingCompactions: CompactionRow[] = [];
  const pendingContexts = new Map<string, SessionContextRow>();
  let pendingSeen: { eventId: string; at: string }[] = [];

  const flush = (meta: Record<string, string> = {}) => {
    if (!pendingCompactions.length && !pendingContexts.size && !pendingSeen.length && !Object.keys(meta).length) return;
    compactionsAdded += pendingCompactions.length;
    store.ingestJournalBatch(pendingCompactions, [...pendingContexts.values()], pendingSeen, meta);
    pendingCompactions = [];
    pendingContexts.clear();
    pendingSeen = [];
  };

  const handleEvent = async (raw: unknown) => {
    if (!plain(raw)) return;
    const type = raw.type;
    if (type !== "provider-notice" && type !== "usage") return;
    const eventId = raw.eventId;
    const at = raw.at;
    const sessionId = raw.sessionId;
    const providerId = raw.providerId;
    const payloadRef = raw.payloadRef;
    const payloadSha256 = raw.payloadSha256;
    if (typeof eventId !== "string" || !eventId || !isoOk(at) || typeof sessionId !== "string" || !sessionId) return;
    if (typeof payloadRef !== "string" || typeof payloadSha256 !== "string") return;
    if (store.hasSeenEvent(eventId)) return;

    const body = readRunnerPayload(root, payloadRef, payloadSha256);
    pendingSeen.push({ eventId, at });
    if (plain(body)) {
      if (type === "provider-notice" && body.category === "compact_ok") {
        const day = localDay(at);
        if (day) {
          pendingCompactions.push({
            eventId,
            at,
            day,
            sessionId,
            taskId: "",
            providerId: typeof providerId === "string" ? providerId : "",
            source: "provider-notice",
            ctxTokens: null,
          });
        }
      } else if (type === "usage") {
        const scope = body.scope;
        const ctxTokens = typeof body.contextTokens === "number" && Number.isFinite(body.contextTokens) && body.contextTokens > 0
          ? Math.round(body.contextTokens) : 0;
        const ctxWindow = typeof body.contextWindow === "number" && Number.isFinite(body.contextWindow) && body.contextWindow > 0
          ? Math.round(body.contextWindow) : 0;
        const recordCtx = (scope === "request" && ctxTokens > 0) || (scope === "turn" && ctxWindow > 0) || (scope === undefined && ctxTokens > 0);
        if (recordCtx) {
          const prev = pendingContexts.get(sessionId);
          const nextPeak = Math.max(prev?.peakContextTokens ?? 0, scope === "turn" ? 0 : ctxTokens);
          const nextLast = scope !== "turn" && ctxTokens > 0 && (!prev || at >= prev.lastAt)
            ? ctxTokens
            : (prev?.lastContextTokens ?? 0);
          const nextWindow = Math.max(prev?.contextWindow ?? 0, ctxWindow);
          const nextAt = !prev || at > prev.lastAt ? at : prev.lastAt;
          pendingContexts.set(sessionId, {
            sessionId,
            peakContextTokens: nextPeak,
            lastContextTokens: nextLast,
            contextWindow: nextWindow,
            lastAt: nextAt,
          });
        }
      }
    }

    if (pendingSeen.length >= BATCH) {
      flush();
      await yieldLoop();
    }
  };

  // 1) 首次建库扫一遍归档（archive/sessions/*.jsonl）
  if (store.getMeta("journal:archive") !== "1") {
    const dir = join(root, "runner", "archive", "sessions");
    if (existsSync(dir)) {
      for (const name of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
        let raw = "";
        try { raw = readFileSync(join(dir, name), "utf8"); } catch { continue; }
        for (const line of raw.split("\n")) {
          if (!line.trim()) continue;
          try { await handleEvent(JSON.parse(line)); } catch { /* skip bad line */ }
        }
      }
    }
    flush({ "journal:archive": "1" });
  }

  // 2) 热 events.jsonl 增量扫描
  const file = join(root, "runner", "events.jsonl");
  const inc = readJsonlIncremental(file, "journal", store);
  if (inc) {
    if (inc.reset) {
      store.pruneSeenEvents(new Date(Date.now() - SEEN_KEEP_DAYS * 86_400_000).toISOString());
    }
    for (const line of inc.lines) {
      try { await handleEvent(JSON.parse(line)); } catch { /* skip bad line */ }
    }
    flush(inc.meta);
  }

  return compactionsAdded;
}

function sweepRunOutcomes(root: string, store: InsightsStore): number {
  const file = join(root, "runs.jsonl");
  const inc = readJsonlIncremental(file, "runs", store);
  if (!inc) return 0;
  const rows: RunOutcomeRow[] = [];
  for (const line of inc.lines) {
    try {
      const e = JSON.parse(line);
      if (!plain(e)) continue;
      const type = String(e.type || "");
      if (type !== "run-completed" && type !== "run-failed" && type !== "run-interrupted" && type !== "run-unknown-outcome") continue;
      if (typeof e.commandId !== "string" || !e.commandId || !isoOk(e.at)) continue;
      const day = localDay(e.at);
      if (!day) continue;
      rows.push({
        commandId: e.commandId,
        at: e.at,
        day,
        taskId: String(e.taskId || ""),
        sessionId: String(e.sessionId || ""),
        providerId: String(e.providerId || ""),
        outcome: type.slice("run-".length),
      });
    } catch { /* skip bad line */ }
  }
  return store.upsertRunOutcomes(rows, inc.meta);
}

function sweepMcpAndCompacts(root: string, store: InsightsStore): { mcpCalls: number; compactions: number } {
  let mcpCalls = 0;
  let compactions = 0;

  const incMcp = readJsonlIncremental(mcpCallsFile(root), "mcp_calls", store);
  if (incMcp) {
    const rows: McpCallRow[] = [];
    for (const line of incMcp.lines) {
      try {
        const e = JSON.parse(line);
        if (!plain(e) || typeof e.id !== "string" || !isoOk(e.at) || typeof e.tool !== "string") continue;
        const day = localDay(e.at);
        if (!day) continue;
        rows.push({
          id: e.id,
          at: e.at,
          day,
          tool: e.tool.slice(0, 80),
          callerKind: String(e.callerKind || "").slice(0, 32),
          taskId: String(e.taskId || "").slice(0, 128),
          roleId: String(e.roleId || "").slice(0, 128),
          ok: e.ok === true ? 1 : 0,
          durationMs: Math.max(0, Math.round(Number(e.durationMs) || 0)),
        });
      } catch { /* skip bad line */ }
    }
    mcpCalls += store.upsertMcpCalls(rows, incMcp.meta);
  }

  const incCmp = readJsonlIncremental(compactsFile(root), "compacts_log", store);
  if (incCmp) {
    const rows: CompactionRow[] = [];
    for (const line of incCmp.lines) {
      try {
        const e = JSON.parse(line);
        if (!plain(e) || typeof e.id !== "string" || !isoOk(e.at) || typeof e.taskId !== "string") continue;
        const day = localDay(e.at);
        if (!day) continue;
        rows.push({
          eventId: `log:${e.id}`,
          at: e.at,
          day,
          sessionId: "",
          taskId: e.taskId,
          providerId: "",
          source: e.source === "manual" ? "manual" : "auto",
          ctxTokens: typeof e.ctxTokens === "number" && Number.isFinite(e.ctxTokens) ? Math.round(e.ctxTokens) : null,
        });
      } catch { /* skip bad line */ }
    }
    compactions += store.upsertCompactions(rows, incCmp.meta);
  }

  // tasks.json lastCompactAt 兜底（补齐升级前已发生过的自动压缩）
  try {
    const tasksFile = join(root, "tasks.json");
    if (existsSync(tasksFile)) {
      const tasks = JSON.parse(readFileSync(tasksFile, "utf8"));
      if (Array.isArray(tasks)) {
        const rows: CompactionRow[] = [];
        for (const t of tasks) {
          if (!t || typeof t.id !== "string" || !isoOk(t.lastCompactAt)) continue;
          const day = localDay(t.lastCompactAt);
          if (!day) continue;
          rows.push({
            eventId: `task-compact:${t.id}:${t.lastCompactAt}`,
            at: t.lastCompactAt,
            day,
            sessionId: "",
            taskId: t.id,
            providerId: t.mode === "agy-bg" ? "agy" : t.mode === "claude-bg" ? "claude" : "",
            source: "auto",
            ctxTokens: typeof t.lastCompactCtx === "number" && Number.isFinite(t.lastCompactCtx) ? Math.round(t.lastCompactCtx) : null,
          });
        }
        if (rows.length) compactions += store.upsertCompactions(rows);
      }
    }
  } catch { /* ignore */ }

  return { mcpCalls, compactions };
}

async function runSweep(root: string): Promise<InsightsSweepReport> {
  const started = Date.now();
  const store = insightsStore(root);
  const decisions = sweepDecisions(root, store);
  const shiftRuns = sweepShiftRuns(root, store);
  const friction = sweepSessionFriction(root, store);
  const journalCompactions = await sweepRunnerJournal(root, store);
  const runOutcomes = sweepRunOutcomes(root, store);
  const { mcpCalls, compactions: logCompactions } = sweepMcpAndCompacts(root, store);
  return {
    at: started,
    ms: Date.now() - started,
    decisions,
    shiftRuns,
    friction,
    compactions: journalCompactions + logCompactions,
    runOutcomes,
    mcpCalls,
  };
}

export async function sweepInsights(opts: { root?: string; maxAgeMs?: number } = {}): Promise<InsightsSweepReport> {
  const root = opts.root ?? DATA;
  const slot = sweeps.get(root) ?? {};
  sweeps.set(root, slot);
  if (slot.last && Date.now() - slot.last.at < (opts.maxAgeMs ?? 0)) return slot.last;
  if (slot.inflight) return slot.inflight;
  slot.inflight = (async () => {
    try {
      return await runSweep(root);
    } catch (error) {
      log(`insights: 增量摄取失败，删库重建（${error instanceof Error ? error.message : error}）`);
      try {
        insightsStore(root).reset();
        return await runSweep(root);
      } catch (again) {
        const msg = again instanceof Error ? again.message : String(again);
        log(`insights: 重建后仍失败，本轮放弃（${msg}）`);
        return {
          at: Date.now(),
          ms: 0,
          decisions: 0,
          shiftRuns: 0,
          friction: 0,
          compactions: 0,
          runOutcomes: 0,
          mcpCalls: 0,
          error: msg,
        };
      }
    }
  })().then((r) => {
    slot.last = r;
    return r;
  }).finally(() => {
    slot.inflight = undefined;
  });
  return slot.inflight;
}

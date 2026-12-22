// 报告草稿桥接层：扫描 V4 Shift（如 work-daily-curator）落盘的 runs/<jobId>/<YYYY-MM-DD>/draft.md，
// 供今日页（Web / Android / iOS）预览、编辑、跳过与人工确认写入（红线 4：写入飞书文档永远只走人工触发）。
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { archiveSession, isArchived } from "./archived-sessions.ts";
import { dispatchTask, loadTasksAt, mutateTasksAt, type WorkTask } from "./dispatch.ts";
import { isStrictlyWithin } from "./path-within.ts";
import { listRoles } from "./roles.ts";
import { sessionIndex } from "./session-index.ts";
import { loadShifts } from "./shift/store.ts";
import { isInterruptExit } from "./task-outcome.ts";
import { DATA, cfg, ensureDir, expandHome, log } from "./util.ts";
import { invalidateWorkItemsCache, loadSeenStore, saveSeenStore } from "./work-items.ts";

export type ReportDraftStatus = "pending" | "writing" | "written" | "skipped";

export interface ReportDraftSummary {
  id: string;            // `${jobId}:${date}`
  jobId: string;
  date: string;          // YYYY-MM-DD
  title: string;         // 例：日会周表草稿 · 2026-12-03
  roleId?: string;
  roleName?: string;
  status: ReportDraftStatus;
  diffSummary: string;   // 例：2 个空栏待填
  preview: string;       // 供列表卡与飞书卡片直接展示的核心正文摘录
  docUrl?: string;
  sourceTaskId?: string;
  writeTaskId?: string;
  lastError?: string;
  updatedAt: string;
}

export interface ReportDraftDetail extends ReportDraftSummary {
  content: string;
  filePath: string;
}

interface DraftStateRecord {
  status: ReportDraftStatus;
  writeTaskId?: string;
  /** 仅当通过今日页点击「写入」派发时为 true；写入并核验成功后自动完成该写入任务卡 */
  autoCompleteTask?: boolean;
  approvedAt?: string;
  skippedAt?: string;
  writtenAt?: string;
  lastError?: string;
  updatedAt: string;
}

interface DraftStateFile {
  version: 1;
  records: Record<string, DraftStateRecord>;
}

export interface ReportDraftsOptions {
  runsRoot?: string;
  dataRoot?: string;
  nowMs?: number;
  maxAgeDays?: number;
  includeClosed?: boolean;
  readFinalText?: (task: WorkTask) => string | undefined;
}

export type WriteTaskOutcome =
  | { kind: "running" }
  | { kind: "succeeded" }
  | { kind: "failed"; error: string; exitedZero?: boolean };

export interface ReconcileReportDraftsResult {
  changed: boolean;
  completedTaskIds: string[];
  failed: Array<{ id: string; title: string; taskId: string; error: string; exitedZero: boolean }>;
}

export interface ReportDraftRouteContext {
  humanWriteDenial?: () => string | null;
  onChanged?: () => void;
  runsRoot?: string;
  dataRoot?: string;
}

const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const MAX_DRAFT_BYTES = 512 * 1024;
/** 历史版本误把 exited + 退出码 0 判成失败的固定报错文案，用于启动/读取时安全自愈 */
const LEGACY_EXITED_ZERO_ERROR = "写入任务未成功结束（状态：exited，退出码 0）";
const WRITE_FAIL_PREFIX_RE = /^(?:REPORT_WRITE_FAILED|REPORT_WRITE_BLOCKED|SHIFT_ERROR|SHIFT_BLOCKED|SHIFT_ALERT)\s*[:：]\s*(.*)$/i;
const WRITE_NON_EXECUTED_RE = /(?:未执行任何飞书写入|已停止写入|停止写入|暂未写入飞书|未写入飞书)/;
const WRITE_CONFIRMED_RE = /(?:已完成[^\n]{0,30}写入|已成功写入|此前已成功写入|内容完好在位|幂等跳过|回读核验(?:通过|一致))/;
const RECEIPT_FAILED_STATUSES = new Set(["failed", "error", "conflict", "blocked", "aborted"]);
const inflightApprovals = new Map<string, Promise<{ ok: true; taskId: string; msg: string }>>();

export function reportDraftsRunsRoot(override?: string): string {
  const raw = String(
    override
    || process.env.OWNWARD_REPORT_DRAFTS_RUNS_ROOT
    || "~/.ownward/business/report-drafts/runs",
  ).trim();
  return resolve(expandHome(raw));
}

function stateFilePath(dataRoot = DATA): string {
  return join(dataRoot, "report-drafts-state.json");
}

function loadStateFile(dataRoot = DATA): DraftStateFile {
  const file = stateFilePath(dataRoot);
  if (!existsSync(file)) return { version: 1, records: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`report-drafts 状态文件损坏 (${file}): ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("records" in raw) || !(raw as any).records || typeof (raw as any).records !== "object" || Array.isArray((raw as any).records)) {
    throw new Error(`report-drafts 状态文件结构非法 (${file})`);
  }
  return { version: 1, records: (raw as any).records as Record<string, DraftStateRecord> };
}

function saveStateFile(state: DraftStateFile, dataRoot = DATA): void {
  ensureDir(dataRoot);
  const file = stateFilePath(dataRoot);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

export function draftKey(jobId: string, date: string): string {
  return `${jobId}:${date}`;
}

export function parseDraftKey(raw: string): { jobId: string; date: string } | null {
  const s = raw.trim();
  const idx = s.lastIndexOf(":");
  if (idx <= 0) return null;
  const jobId = s.slice(0, idx);
  const date = s.slice(idx + 1);
  if (!JOB_ID_RE.test(jobId) || !DATE_RE.test(date)) return null;
  return { jobId, date };
}

function resolveDraftPath(jobId: string, date: string, runsRoot: string): string | null {
  if (!JOB_ID_RE.test(jobId) || !DATE_RE.test(date)) return null;
  const candidate = resolve(runsRoot, jobId, date, "draft.md");
  if (!isStrictlyWithin(runsRoot, candidate)) return null;
  return candidate;
}

/** 从草稿 Markdown 中提取在线文档链接、差异摘要与核心正文预览 */
export function parseDraftMarkdown(text: string): {
  docUrl?: string;
  diffSummary: string;
  preview: string;
} {
  const docMatch = text.match(/https:\/\/[A-Za-z0-9.-]*(?:feishu\.cn|larksuite\.com)\/[^\s)>\]"']+/);
  const docUrl = docMatch?.[0]?.replace(/[.,;，。；]+$/, "");

  // 提取差异表统计（空栏待填 / 潜在冲突 / 新增无冲突 / 同义重复）
  const tags = ["空栏待填", "潜在冲突", "新增无冲突", "同义重复"] as const;
  const counts: string[] = [];
  for (const tag of tags) {
    const m = text.match(new RegExp(tag, "g"));
    if (m && m.length > 0) counts.push(`${m.length} 处${tag}`);
  }
  const diffSummary = counts.join(" · ");

  // 优先截取「待确认草稿正文」小节，避免把顶部元信息表占满预览空间
  let body = text;
  const bodyMarker = text.search(/^##\s+.*(?:待确认草稿正文|草稿正文)/m);
  if (bodyMarker >= 0) {
    body = text.slice(bodyMarker).replace(/^##[^\n]*\n+/, "");
  } else {
    // 去掉开头的 YAML frontmatter 与一级标题
    body = text.replace(/^---[\s\S]*?---\s*/, "").replace(/^#[^\n]*\n+/, "");
  }
  // 去掉尾部无关的确认提示语，保留最直观的结果/计划正文
  const cleanLines = body
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l, idx, arr) => !(l === "" && arr[idx - 1] === ""));
  const preview = cleanLines.join("\n").trim().slice(0, 1200);

  return { ...(docUrl ? { docUrl } : {}), diffSummary, preview };
}

function friendlyDraftTitle(jobId: string, date: string, shiftName?: string): string {
  if (jobId === "work-daily-curator") return `日会周表草稿 · ${date}`;
  const clean = (shiftName || jobId).replace(/^[^｜|]+[｜|]\s*/, "").trim();
  if (/草稿/.test(clean)) return `${clean} · ${date}`;
  return `${clean}草稿 · ${date}`;
}

function readFlightConclusion(flightPath?: string): string | undefined {
  if (!flightPath || !existsSync(flightPath)) return undefined;
  try {
    const raw = readFileSync(flightPath, "utf8");
    const m = /^##\s+结论\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/m.exec(raw);
    if (!m) return undefined;
    const text = m[1]!.replace(/^\*\*任务\*\*[：:]\s*/, "").trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

function readTaskFinalText(task: WorkTask, dataRoot: string): string | undefined {
  const fromFlight = readFlightConclusion(task.flightPath);
  if (fromFlight) return fromFlight;
  try {
    if (existsSync(join(dataRoot, "index", "sessions.sqlite"))) {
      const row = sessionIndex(dataRoot).list().find((r) => r.taskId === task.id);
      if (row?.lastRole === "assistant" && row.lastText.trim()) return row.lastText.trim();
    }
  } catch { /* ignore index fallback failure */ }
  return undefined;
}

function inspectWriteReceipt(
  draftFilePath?: string,
  approvedAt?: string,
): { verified: boolean; failedError?: string } {
  if (!draftFilePath) return { verified: false };
  const receiptFile = join(dirname(draftFilePath), "write-receipt.json");
  if (!existsSync(receiptFile)) return { verified: false };
  try {
    const st = statSync(receiptFile);
    const approvedMs = approvedAt ? Date.parse(approvedAt) : NaN;
    const parsed = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
    const verifiedAtMs = typeof parsed?.verified_at === "string" ? Date.parse(parsed.verified_at) : NaN;
    const receiptTimeMs = Number.isFinite(verifiedAtMs) ? verifiedAtMs : st.mtimeMs;
    if (Number.isFinite(approvedMs) && receiptTimeMs < approvedMs - 60_000) {
      return { verified: false };
    }
    const status = typeof parsed?.status === "string" ? parsed.status.trim().toLowerCase() : "";
    if (RECEIPT_FAILED_STATUSES.has(status)) {
      const reason = [parsed?.error, parsed?.reason, parsed?.message]
        .find((v): v is string => typeof v === "string" && !!v.trim())
        ?.trim();
      return { verified: false, failedError: reason || "飞书写入受阻，请打开写入会话排查" };
    }
    if (status === "verified") return { verified: true };
  } catch { /* ignore malformed receipt */ }
  return { verified: false };
}

/** 判定点击「写入」派发出的任务是否真正完成了飞书写入与核验；
 *  Runner 正常收尾在 tasks.json 中落的是 status="exited" + exitCode=0 + !uncertain，绝不把正常退出误判为失败；
 *  同时对异常退出、人工中断、状态待确认、显式阻塞/失败前缀与冲突回执保持 fail-closed。 */
export function evaluateWriteTaskOutcome(
  task: Pick<WorkTask, "id" | "status" | "exitCode" | "uncertain" | "endedAt" | "flightPath">,
  opts: { draftFilePath?: string; approvedAt?: string; finalText?: string } = {},
): WriteTaskOutcome {
  if (task.status === "running") return { kind: "running" };
  if (task.uncertain || (task.status === "exited" && task.exitCode == null)) {
    return { kind: "failed", error: "写入任务结果待确认，请打开写入会话核查后再试" };
  }
  if (isInterruptExit(task.exitCode)) {
    return { kind: "failed", error: `写入任务已中断（退出码 ${task.exitCode}），未自动完成` };
  }
  if (task.status === "exited" && task.exitCode !== 0) {
    return { kind: "failed", error: `写入任务执行失败（退出码 ${task.exitCode}）` };
  }
  const cleanExit = task.status === "done" || (task.status === "exited" && task.exitCode === 0);
  if (!cleanExit) {
    return { kind: "failed", error: `写入任务未成功结束（状态：${task.status}${task.exitCode != null ? `，退出码 ${task.exitCode}` : ""}）` };
  }

  const receipt = inspectWriteReceipt(opts.draftFilePath, opts.approvedAt);
  if (receipt.failedError) {
    return { kind: "failed", error: receipt.failedError, exitedZero: true };
  }

  const finalText = opts.finalText?.trim() || "";
  if (finalText) {
    const headLines = finalText
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:>\s*|#{1,6}\s+|[*_`]+)/, "").replace(/[*_`]+$/, "").trim())
      .filter(Boolean)
      .slice(0, 3);
    for (const line of headLines) {
      const m = WRITE_FAIL_PREFIX_RE.exec(line);
      if (m) {
        const detail = m[1]?.trim().slice(0, 200);
        return { kind: "failed", error: detail || "飞书写入未完成，请打开写入会话查看原因", exitedZero: true };
      }
    }
    if (!receipt.verified && WRITE_NON_EXECUTED_RE.test(finalText) && !WRITE_CONFIRMED_RE.test(finalText)) {
      return { kind: "failed", error: "写入任务未完成飞书写入（可能存在冲突或仍等待确认），请打开写入会话查看", exitedZero: true };
    }
  }

  return { kind: "succeeded" };
}

/** 仅对通过今日页点击「写入」且核验成功的写入任务卡执行自动收口：
 *  tasks.json 标 done + work-items 标已读 + 自动归档（保留完整历史/飞行记录，仍可直达回看）。 */
function autoCompleteWriteTask(task: WorkTask, dataRoot: string, nowMs: number): boolean {
  let changed = false;
  const endMs = Math.max(nowMs, Date.parse(task.endedAt || "") || 0);
  try {
    const tasksFile = join(dataRoot, "tasks.json");
    if (existsSync(tasksFile)) {
      mutateTasksAt(dataRoot, (tasks) => {
        const target = tasks.find((x) => x.id === task.id);
        if (target && target.status !== "done") {
          target.status = "done";
          if (!target.endedAt) target.endedAt = new Date(endMs).toISOString();
          changed = true;
        }
        return tasks;
      });
    }
  } catch (e) {
    log(`report-drafts: 自动完成任务状态失败 [${task.id}]: ${e instanceof Error ? e.message : e}`);
  }
  try {
    const store = loadSeenStore(dataRoot, nowMs);
    const prevSeen = store.seen[task.id] ?? 0;
    const hadUnread = Boolean(store.unread && task.id in store.unread);
    if (prevSeen < endMs || hadUnread) {
      store.seen[task.id] = Math.max(prevSeen, endMs);
      if (store.unread && task.id in store.unread) delete store.unread[task.id];
      saveSeenStore(store, dataRoot);
      changed = true;
    }
  } catch (e) {
    log(`report-drafts: 自动标已读失败 [${task.id}]: ${e instanceof Error ? e.message : e}`);
  }
  try {
    if (!isArchived(task.id, endMs, dataRoot)) {
      archiveSession(task.id, endMs, dataRoot);
      changed = true;
    }
  } catch (e) {
    log(`report-drafts: 自动归档写入任务卡失败 [${task.id}]: ${e instanceof Error ? e.message : e}`);
  }
  if (changed && dataRoot === DATA) {
    try { invalidateWorkItemsCache(); } catch { /* ignore */ }
  }
  return changed;
}

function resolveDraftRecord(
  key: string,
  state: DraftStateFile,
  tasksById: Map<string, WorkTask>,
  opts: {
    dataRoot: string;
    draftFilePath?: string;
    draftMtimeMs?: number;
    nowMs: number;
    readFinalText?: (task: WorkTask) => string | undefined;
  },
): {
  status: ReportDraftStatus;
  writeTaskId?: string;
  lastError?: string;
  mutated: boolean;
  completedTaskId?: string;
  failed?: { taskId: string; error: string; exitedZero: boolean };
} {
  const rec = state.records[key];
  if (!rec) return { status: "pending", mutated: false };
  const isLegacyFalseError = rec.status === "pending" && !!rec.writeTaskId && rec.lastError === LEGACY_EXITED_ZERO_ERROR;
  if ((rec.status === "writing" || isLegacyFalseError) && rec.writeTaskId) {
    const t = tasksById.get(rec.writeTaskId);
    if (t && t.status !== "running") {
      // 历史误判自愈前确认草稿文件未在写入结束后被人工重新编辑过
      const taskEndedMs = Date.parse(t.endedAt || "") || 0;
      const editedAfterWrite = isLegacyFalseError && !!opts.draftMtimeMs && !!taskEndedMs && opts.draftMtimeMs > taskEndedMs + 5_000;
      if (!editedAfterWrite) {
        const finalText = opts.readFinalText ? opts.readFinalText(t) : readTaskFinalText(t, opts.dataRoot);
        const outcome = evaluateWriteTaskOutcome(t, {
          draftFilePath: opts.draftFilePath,
          approvedAt: rec.approvedAt,
          finalText,
        });
        if (outcome.kind === "succeeded") {
          const nowIso = new Date(opts.nowMs).toISOString();
          rec.status = "written";
          rec.writtenAt = t.endedAt || nowIso;
          rec.updatedAt = nowIso;
          delete rec.lastError;
          if (rec.autoCompleteTask !== false) {
            autoCompleteWriteTask(t, opts.dataRoot, opts.nowMs);
          }
          return {
            status: "written",
            writeTaskId: rec.writeTaskId,
            mutated: true,
            completedTaskId: t.id,
          };
        }
        if (outcome.kind === "failed" && rec.status === "writing") {
          const nowIso = new Date(opts.nowMs).toISOString();
          rec.status = "pending";
          rec.lastError = outcome.error;
          rec.updatedAt = nowIso;
          return {
            status: "pending",
            writeTaskId: rec.writeTaskId,
            lastError: rec.lastError,
            mutated: true,
            failed: { taskId: t.id, error: outcome.error, exitedZero: outcome.exitedZero === true },
          };
        }
      }
    }
  }
  return {
    status: rec.status,
    ...(rec.writeTaskId ? { writeTaskId: rec.writeTaskId } : {}),
    ...(rec.lastError ? { lastError: rec.lastError } : {}),
    mutated: false,
  };
}

/** 主动对账所有在途（writing）及受旧 exited=0 误判卡住的日报写入记录：
 *  在 daemon 任务收尾（kickReap）与启动时调用，写入成功即自动完成草稿卡与写入任务卡，失败保留报错。 */
export function reconcileReportDrafts(
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot" | "nowMs" | "readFinalText"> = {},
): ReconcileReportDraftsResult {
  const dataRoot = opts.dataRoot ?? DATA;
  const state = loadStateFile(dataRoot);
  const keys = Object.keys(state.records);
  if (!keys.length) return { changed: false, completedTaskIds: [], failed: [] };

  const candidates = keys.filter((k) => {
    const rec = state.records[k];
    return !!rec?.writeTaskId && (rec.status === "writing" || (rec.status === "pending" && rec.lastError === LEGACY_EXITED_ZERO_ERROR));
  });
  if (!candidates.length) return { changed: false, completedTaskIds: [], failed: [] };

  const runsRoot = reportDraftsRunsRoot(opts.runsRoot);
  const nowMs = opts.nowMs ?? Date.now();
  const tasksById = new Map(loadTasksAt(dataRoot).map((t) => [t.id, t]));
  const shiftsById = new Map(loadShifts(dataRoot).map((s) => [s.id, s]));

  let mutated = false;
  const completedTaskIds: string[] = [];
  const failed: ReconcileReportDraftsResult["failed"] = [];

  for (const key of candidates) {
    const parsedKey = parseDraftKey(key);
    const draftFilePath = parsedKey ? resolveDraftPath(parsedKey.jobId, parsedKey.date, runsRoot) ?? undefined : undefined;
    let draftMtimeMs: number | undefined;
    if (draftFilePath && existsSync(draftFilePath)) {
      try { draftMtimeMs = statSync(draftFilePath).mtimeMs; } catch { /* ignore */ }
    }
    const resolved = resolveDraftRecord(key, state, tasksById, {
      dataRoot,
      draftFilePath,
      draftMtimeMs,
      nowMs,
      readFinalText: opts.readFinalText,
    });
    if (resolved.mutated) mutated = true;
    if (resolved.completedTaskId) completedTaskIds.push(resolved.completedTaskId);
    if (resolved.failed) {
      const title = parsedKey
        ? friendlyDraftTitle(parsedKey.jobId, parsedKey.date, shiftsById.get(parsedKey.jobId)?.name)
        : key;
      failed.push({ id: key, title, ...resolved.failed });
    }
  }

  if (mutated) {
    try { saveStateFile(state, dataRoot); } catch (e) { log(`report-drafts state save failed: ${e}`); }
  }
  return { changed: mutated, completedTaskIds, failed };
}

function matchSourceTaskId(jobId: string, date: string, mtimeMs: number, shiftsById: Map<string, ReturnType<typeof loadShifts>[number]>): string | undefined {
  const job = shiftsById.get(jobId);
  if (!job || !job.recentRuns.length) return undefined;
  // 优先找运行结束时间最接近草稿 mtime 的那次 run
  let best: { taskId: string; diff: number } | null = null;
  for (const r of job.recentRuns) {
    if (!r.taskId) continue;
    const t = Date.parse(r.endedAt || r.runAt) || 0;
    if (!t) continue;
    const diff = Math.abs(t - mtimeMs);
    if (diff < 6 * 3_600_000 && (!best || diff < best.diff)) {
      best = { taskId: r.taskId, diff };
    }
  }
  if (best) return best.taskId;
  // 兜底：若草稿日期在最近一次运行前 2 天内，返回最近一次有 taskId 的 run
  const latest = [...job.recentRuns].reverse().find((r) => !!r.taskId);
  if (latest?.taskId) {
    const draftMs = Date.parse(`${date}T00:00:00Z`) || 0;
    const runMs = Date.parse(latest.runAt) || 0;
    if (draftMs > 0 && Math.abs(runMs - draftMs) < 3 * DAY_MS) return latest.taskId;
  }
  return undefined;
}

export function listReportDrafts(opts: ReportDraftsOptions = {}): ReportDraftSummary[] {
  const runsRoot = reportDraftsRunsRoot(opts.runsRoot);
  if (!existsSync(runsRoot)) return [];
  const dataRoot = opts.dataRoot ?? DATA;
  const nowMs = opts.nowMs ?? Date.now();
  const maxAgeDays = opts.maxAgeDays ?? 14;
  const cutoffMs = nowMs - maxAgeDays * DAY_MS;

  const shifts = loadShifts(dataRoot);
  const shiftsById = new Map(shifts.map((s) => [s.id, s]));
  const rolesById = new Map(listRoles().map((r) => [r.id, r]));
  const tasksById = new Map(loadTasksAt(dataRoot).map((t) => [t.id, t]));
  const state = loadStateFile(dataRoot);
  let stateMutated = false;

  const out: ReportDraftSummary[] = [];
  let jobDirs: string[] = [];
  try { jobDirs = readdirSync(runsRoot); } catch { return []; }

  for (const jobId of jobDirs) {
    if (!JOB_ID_RE.test(jobId)) continue;
    const jobDir = resolve(runsRoot, jobId);
    if (!isStrictlyWithin(runsRoot, jobDir)) continue;
    let dateDirs: string[] = [];
    try {
      if (!statSync(jobDir).isDirectory()) continue;
      dateDirs = readdirSync(jobDir);
    } catch { continue; }

    const shift = shiftsById.get(jobId);
    // 已停用的 Shift 不再把它的草稿挂到今日页待审
    if (shift && !shift.enabled) continue;

    for (const date of dateDirs) {
      if (!DATE_RE.test(date)) continue;
      const file = resolveDraftPath(jobId, date, runsRoot);
      if (!file || !existsSync(file)) continue;
      let st;
      try { st = statSync(file); } catch { continue; }
      if (!st.isFile() || st.size === 0 || st.size > MAX_DRAFT_BYTES) continue;
      if (st.mtimeMs < cutoffMs) continue;

      const key = draftKey(jobId, date);
      const resolved = resolveDraftRecord(key, state, tasksById, {
        dataRoot,
        draftFilePath: file,
        draftMtimeMs: st.mtimeMs,
        nowMs,
        readFinalText: opts.readFinalText,
      });
      if (resolved.mutated) stateMutated = true;
      if (!opts.includeClosed && (resolved.status === "written" || resolved.status === "skipped")) continue;

      let content = "";
      try { content = readFileSync(file, "utf8"); } catch { continue; }
      const parsed = parseDraftMarkdown(content);
      const roleId = shift?.roleId;
      const roleName = roleId ? rolesById.get(roleId)?.name : undefined;
      const sourceTaskId = matchSourceTaskId(jobId, date, st.mtimeMs, shiftsById);

      out.push({
        id: key,
        jobId,
        date,
        title: friendlyDraftTitle(jobId, date, shift?.name),
        ...(roleId ? { roleId } : {}),
        ...(roleName ? { roleName } : {}),
        status: resolved.status,
        diffSummary: parsed.diffSummary,
        preview: parsed.preview,
        ...(parsed.docUrl ? { docUrl: parsed.docUrl } : {}),
        ...(sourceTaskId ? { sourceTaskId } : {}),
        ...(resolved.writeTaskId ? { writeTaskId: resolved.writeTaskId } : {}),
        ...(resolved.lastError ? { lastError: resolved.lastError } : {}),
        updatedAt: st.mtime.toISOString(),
      });
    }
  }

  if (stateMutated) {
    try { saveStateFile(state, dataRoot); } catch (e) { log(`report-drafts state save failed: ${e}`); }
  }

  return out.sort((a, b) => b.date.localeCompare(a.date) || b.updatedAt.localeCompare(a.updatedAt));
}

export function getReportDraft(
  jobId: string,
  date: string,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot" | "nowMs" | "readFinalText"> = {},
): ReportDraftDetail | null {
  const runsRoot = reportDraftsRunsRoot(opts.runsRoot);
  const file = resolveDraftPath(jobId, date, runsRoot);
  if (!file || !existsSync(file)) return null;
  let st;
  try { st = statSync(file); } catch { return null; }
  if (!st.isFile() || st.size > MAX_DRAFT_BYTES) return null;
  let content = "";
  try { content = readFileSync(file, "utf8"); } catch { return null; }

  const dataRoot = opts.dataRoot ?? DATA;
  const nowMs = opts.nowMs ?? Date.now();
  const shifts = loadShifts(dataRoot);
  const shiftsById = new Map(shifts.map((s) => [s.id, s]));
  const shift = shiftsById.get(jobId);
  const roleId = shift?.roleId;
  const roleName = roleId ? listRoles().find((r) => r.id === roleId)?.name : undefined;
  const tasksById = new Map(loadTasksAt(dataRoot).map((t) => [t.id, t]));
  const state = loadStateFile(dataRoot);
  const key = draftKey(jobId, date);
  const resolved = resolveDraftRecord(key, state, tasksById, {
    dataRoot,
    draftFilePath: file,
    draftMtimeMs: st.mtimeMs,
    nowMs,
    readFinalText: opts.readFinalText,
  });
  if (resolved.mutated) {
    try { saveStateFile(state, dataRoot); } catch (e) { log(`report-drafts state save failed: ${e}`); }
  }
  const parsed = parseDraftMarkdown(content);
  const sourceTaskId = matchSourceTaskId(jobId, date, st.mtimeMs, shiftsById);

  return {
    id: key,
    jobId,
    date,
    title: friendlyDraftTitle(jobId, date, shift?.name),
    ...(roleId ? { roleId } : {}),
    ...(roleName ? { roleName } : {}),
    status: resolved.status,
    diffSummary: parsed.diffSummary,
    preview: parsed.preview,
    ...(parsed.docUrl ? { docUrl: parsed.docUrl } : {}),
    ...(sourceTaskId ? { sourceTaskId } : {}),
    ...(resolved.writeTaskId ? { writeTaskId: resolved.writeTaskId } : {}),
    ...(resolved.lastError ? { lastError: resolved.lastError } : {}),
    updatedAt: st.mtime.toISOString(),
    content,
    filePath: file,
  };
}

export function saveReportDraft(
  jobId: string,
  date: string,
  content: string,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot"> = {},
): ReportDraftDetail {
  const runsRoot = reportDraftsRunsRoot(opts.runsRoot);
  const file = resolveDraftPath(jobId, date, runsRoot);
  if (!file || !existsSync(file)) throw new Error("找不到该草稿文件");
  if (!content.trim()) throw new Error("草稿正文不能为空");
  if (Buffer.byteLength(content, "utf8") > MAX_DRAFT_BYTES) throw new Error("草稿内容过长");

  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);

  // 用户修改已写/已跳过草稿时，将其恢复为待审状态以便按最新正文重新写入
  const dataRoot = opts.dataRoot ?? DATA;
  const state = loadStateFile(dataRoot);
  const key = draftKey(jobId, date);
  const prev = state.records[key];
  if (prev && prev.status !== "writing") {
    const nowIso = new Date().toISOString();
    state.records[key] = {
      ...prev,
      status: "pending",
      updatedAt: nowIso,
    };
    delete state.records[key]!.lastError;
    saveStateFile(state, dataRoot);
  }

  const updated = getReportDraft(jobId, date, opts);
  if (!updated) throw new Error("保存后回读草稿失败");
  return updated;
}

export function skipReportDraft(
  jobId: string,
  date: string,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot"> = {},
): { ok: true; msg: string } {
  const detail = getReportDraft(jobId, date, opts);
  if (!detail) throw new Error("找不到该草稿");
  const dataRoot = opts.dataRoot ?? DATA;
  const state = loadStateFile(dataRoot);
  const nowIso = new Date().toISOString();
  state.records[draftKey(jobId, date)] = {
    ...(state.records[draftKey(jobId, date)] || {}),
    status: "skipped",
    skippedAt: nowIso,
    updatedAt: nowIso,
  };
  saveStateFile(state, dataRoot);
  return { ok: true, msg: "已跳过本次草稿" };
}

/** 人工确认写入：仅允许人工入口调用，用户点击「写入」即最终授权，直接执行飞书局部写入并回读核验，
 *  严禁再引导用户进会话二次确认；写入核验成功后自动完成对应草稿卡与写入任务卡。 */
export async function approveReportDraftWrite(
  jobId: string,
  date: string,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot" | "nowMs" | "readFinalText"> & {
    dispatchFn?: typeof dispatchTask;
  } = {},
): Promise<{ ok: true; taskId: string; msg: string }> {
  const dataRoot = opts.dataRoot ?? DATA;
  const key = draftKey(jobId, date);
  const lockKey = `${dataRoot}:${key}`;
  const existing = inflightApprovals.get(lockKey);
  if (existing) return existing;

  const work = (async (): Promise<{ ok: true; taskId: string; msg: string }> => {
    const detail = getReportDraft(jobId, date, opts);
    if (!detail) throw new Error("找不到该草稿");
    if (detail.status === "writing" && detail.writeTaskId) {
      return { ok: true, taskId: detail.writeTaskId, msg: "正在写入飞书，完成后自动收口" };
    }
    if (detail.status === "written") {
      return { ok: true, taskId: detail.writeTaskId || "", msg: "该草稿已写入飞书并完成" };
    }

    const shift = loadShifts(dataRoot).find((s) => s.id === jobId);
    const roleId = shift?.roleId || (jobId === "work-daily-curator" ? "memory-curator-work" : "none");
    const role = roleId !== "none" ? listRoles().find((r) => r.id === roleId) : undefined;
    const roots = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
    const rawDir = shift?.dir || role?.dirs?.[0] || cfg.dispatch?.defaults?.dir || roots[0];
    const dir = rawDir ? expandHome(String(rawDir)) : undefined;

    const prompt = [
      `【人工审阅已确认 · 直接执行飞书文档安全局部写入】`,
      `用户已在 Ownward 今日页显式点击「写入」，本次操作本身即最终人工审阅与确认授权。`,
      `请**直接执行**安全局部写入飞书在线文档并完成在线回读核验，**严禁**再次向用户发起确认、**严禁**停下来询问“是否写入”或引导用户进入会话二次确认。`,
      `- 草稿文件：\`${detail.filePath}\``,
      ...(detail.docUrl ? [`- 目标文档：${detail.docUrl}`] : []),
      `- 目标日期：${date}`,
      ``,
      `执行要求：`,
      `1. 先读取上述草稿文件的最新正文（用户可能刚在审阅弹窗中修改过）；`,
      `2. 写入前核对在线文档现状：`,
      `   - 若目标栏与最新草稿已逐字一致（幂等已写），无需重复追加，完成回读核验即可；`,
      `   - 若目标栏已有不同的手填内容且存在冲突，则停止写入，并在最终回复首行以 \`REPORT_WRITE_BLOCKED: <简要冲突原因>\` 开头汇报；`,
      `3. 仅写入草稿指定的本人单元格/区域，严禁改动他人行或未授权的历史空栏；`,
      `4. 写入后必须在线回读核验内容一致，将核验回执写入同目录 \`write-receipt.json\`，并在结论中给出文档链接与写入回执；`,
      `5. 若因飞书权限失效、接口异常、草稿缺失或回读校验失败导致未能完成写入，严禁谎报成功，必须在最终回复首行以 \`REPORT_WRITE_FAILED: <简要失败原因>\` 开头汇报原因。`,
    ].join("\n");

    const task = await (opts.dispatchFn ?? dispatchTask)({
      ...(dir ? { dir } : {}),
      prompt,
      role: roleId,
      ...(shift?.engine ? { provider: shift.engine } : {}),
      ...(shift?.model ? { model: shift.model } : {}),
      ...(shift?.effort ? { effort: shift.effort } : {}),
      ordinary: true,
    });

    const state = loadStateFile(dataRoot);
    const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString();
    state.records[key] = {
      status: "writing",
      writeTaskId: task.id,
      autoCompleteTask: true,
      approvedAt: nowIso,
      updatedAt: nowIso,
    };
    saveStateFile(state, dataRoot);
    return { ok: true, taskId: task.id, msg: "已开始写入飞书，完成后自动收口" };
  })();

  inflightApprovals.set(lockKey, work);
  try {
    return await work;
  } finally {
    if (inflightApprovals.get(lockKey) === work) inflightApprovals.delete(lockKey);
  }
}

/** Shift 刚执行完时，查找本轮新落盘（mtime >= runStartMs - 60s）的待审草稿 */
export function findFreshDraftForShift(
  jobId: string,
  runStartMs: number,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot"> = {},
): ReportDraftDetail | null {
  if (!JOB_ID_RE.test(jobId)) return null;
  const runsRoot = reportDraftsRunsRoot(opts.runsRoot);
  const jobDir = resolve(runsRoot, jobId);
  if (!existsSync(jobDir) || !isStrictlyWithin(runsRoot, jobDir)) return null;
  let dates: string[] = [];
  try { dates = readdirSync(jobDir).filter((d) => DATE_RE.test(d)).sort().reverse(); } catch { return null; }

  const thresholdMs = runStartMs - 60_000;
  for (const date of dates.slice(0, 5)) {
    const file = resolveDraftPath(jobId, date, runsRoot);
    if (!file || !existsSync(file)) continue;
    try {
      const st = statSync(file);
      if (st.isFile() && st.size > 0 && st.mtimeMs >= thresholdMs) {
        return getReportDraft(jobId, date, opts);
      }
    } catch { continue; }
  }
  return null;
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

export async function routeReportDrafts(
  req: Request,
  url: URL,
  ctx: ReportDraftRouteContext = {},
): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/report-drafts" && !p.startsWith("/api/report-drafts/")) return null;

  const opts = {
    ...(ctx.runsRoot ? { runsRoot: ctx.runsRoot } : {}),
    ...(ctx.dataRoot ? { dataRoot: ctx.dataRoot } : {}),
  };

  if (req.method === "GET" && p === "/api/report-drafts") {
    try {
      const includeClosed = url.searchParams.get("all") === "1";
      const drafts = listReportDrafts({ ...opts, includeClosed });
      return json({ ok: true, drafts });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500);
    }
  }

  const itemMatch = /^\/api\/report-drafts\/([A-Za-z0-9_-]{1,64})\/(\d{4}-\d{2}-\d{2})$/.exec(p);
  if (itemMatch) {
    const [, jobId, date] = itemMatch;
    if (req.method === "GET") {
      try {
        const draft = getReportDraft(jobId!, date!, opts);
        return draft ? json({ ok: true, draft }) : json({ ok: false, msg: "找不到该草稿" }, 404);
      } catch (e) {
        return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500);
      }
    }
    if (req.method === "PUT" || req.method === "POST") {
      const deny = ctx.humanWriteDenial?.() ?? null;
      if (deny) return json({ ok: false, msg: deny, errorCode: "HUMAN_ONLY" }, 403);
      try {
        const body = await req.json() as { content?: unknown };
        if (typeof body?.content !== "string") return json({ ok: false, msg: "缺少草稿正文 content" }, 400);
        const draft = saveReportDraft(jobId!, date!, body.content, opts);
        ctx.onChanged?.();
        return json({ ok: true, draft, msg: "草稿已保存" });
      } catch (e) {
        return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
      }
    }
    return json({ ok: false, msg: "不支持的请求方法" }, 405);
  }

  const actionMatch = /^\/api\/report-drafts\/([A-Za-z0-9_-]{1,64})\/(\d{4}-\d{2}-\d{2})\/(approve|skip)$/.exec(p);
  if (actionMatch && req.method === "POST") {
    const deny = ctx.humanWriteDenial?.() ?? null;
    if (deny) return json({ ok: false, msg: deny, errorCode: "HUMAN_ONLY" }, 403);
    const [, jobId, date, action] = actionMatch;
    try {
      if (action === "skip") {
        const res = skipReportDraft(jobId!, date!, opts);
        ctx.onChanged?.();
        return json(res);
      }
      const res = await approveReportDraftWrite(jobId!, date!, opts);
      ctx.onChanged?.();
      return json(res);
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  return json({ ok: false, msg: "不支持的草稿接口" }, 404);
}

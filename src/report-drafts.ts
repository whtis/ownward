// 报告草稿桥接层：扫描 V4 Shift（如 work-daily-curator）落盘的 runs/<jobId>/<YYYY-MM-DD>/draft.md，
// 供今日页（Web / Android / iOS）预览、编辑、跳过与人工确认写入（红线 4：写入飞书文档永远只走人工触发）。
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { dispatchTask, loadTasks } from "./dispatch.ts";
import { isStrictlyWithin } from "./path-within.ts";
import { listRoles } from "./roles.ts";
import { loadShifts } from "./shift/store.ts";
import { DATA, cfg, ensureDir, expandHome, log } from "./util.ts";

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

function resolveDraftRecord(
  key: string,
  state: DraftStateFile,
  tasksById: Map<string, ReturnType<typeof loadTasks>[number]>,
): { status: ReportDraftStatus; writeTaskId?: string; lastError?: string; mutated: boolean } {
  const rec = state.records[key];
  if (!rec) return { status: "pending", mutated: false };
  if (rec.status === "writing" && rec.writeTaskId) {
    const t = tasksById.get(rec.writeTaskId);
    if (t && t.status !== "running") {
      const ok = t.status === "done" && (t.exitCode === 0 || t.exitCode == null);
      if (ok) {
        rec.status = "written";
        rec.writtenAt = t.endedAt || new Date().toISOString();
        rec.updatedAt = new Date().toISOString();
        delete rec.lastError;
        return { status: "written", writeTaskId: rec.writeTaskId, mutated: true };
      }
      rec.status = "pending";
      rec.lastError = `写入任务未成功结束（状态：${t.status}${t.exitCode != null ? `，退出码 ${t.exitCode}` : ""}）`;
      rec.updatedAt = new Date().toISOString();
      return { status: "pending", writeTaskId: rec.writeTaskId, lastError: rec.lastError, mutated: true };
    }
  }
  return {
    status: rec.status,
    ...(rec.writeTaskId ? { writeTaskId: rec.writeTaskId } : {}),
    ...(rec.lastError ? { lastError: rec.lastError } : {}),
    mutated: false,
  };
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
  const tasksById = new Map(loadTasks().map((t) => [t.id, t]));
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
      const resolved = resolveDraftRecord(key, state, tasksById);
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
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot"> = {},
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
  const shifts = loadShifts(dataRoot);
  const shiftsById = new Map(shifts.map((s) => [s.id, s]));
  const shift = shiftsById.get(jobId);
  const roleId = shift?.roleId;
  const roleName = roleId ? listRoles().find((r) => r.id === roleId)?.name : undefined;
  const tasksById = new Map(loadTasks().map((t) => [t.id, t]));
  const state = loadStateFile(dataRoot);
  const key = draftKey(jobId, date);
  const resolved = resolveDraftRecord(key, state, tasksById);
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

/** 人工确认写入：仅允许人工入口调用，派发一次明确授权的局部写入任务给对应角色 */
export async function approveReportDraftWrite(
  jobId: string,
  date: string,
  opts: Pick<ReportDraftsOptions, "runsRoot" | "dataRoot"> & {
    dispatchFn?: typeof dispatchTask;
  } = {},
): Promise<{ ok: true; taskId: string; msg: string }> {
  const detail = getReportDraft(jobId, date, opts);
  if (!detail) throw new Error("找不到该草稿");
  if (detail.status === "writing" && detail.writeTaskId) {
    return { ok: true, taskId: detail.writeTaskId, msg: "已在写入中，请查看写入任务" };
  }

  const dataRoot = opts.dataRoot ?? DATA;
  const shift = loadShifts(dataRoot).find((s) => s.id === jobId);
  const roleId = shift?.roleId || (jobId === "work-daily-curator" ? "memory-curator-work" : "none");
  const role = roleId !== "none" ? listRoles().find((r) => r.id === roleId) : undefined;
  const roots = Array.isArray(cfg.architecture?.allowedRoots) ? cfg.architecture.allowedRoots : [];
  const rawDir = shift?.dir || role?.dirs?.[0] || cfg.dispatch?.defaults?.dir || roots[0];
  const dir = rawDir ? expandHome(String(rawDir)) : undefined;

  const prompt = [
    `【人工审阅已确认 · 飞书文档安全局部写入】`,
    `用户已在 Ownward 今日页审阅并确认草稿，请将下述已审阅草稿安全局部写入对应飞书在线文档并回读核验：`,
    `- 草稿文件：\`${detail.filePath}\``,
    ...(detail.docUrl ? [`- 目标文档：${detail.docUrl}`] : []),
    `- 目标日期：${date}`,
    ``,
    `执行要求：`,
    `1. 先读取上述草稿文件的最新正文（用户可能刚在审阅弹窗中修改过）；`,
    `2. 仅写入草稿指定的本人单元格/区域，严禁改动他人行或未授权的历史空栏；`,
    `3. 写入前核对在线文档现状，若目标栏已有手填内容且存在冲突则停止写入并汇报；`,
    `4. 写入后必须在线回读核验内容一致，并在结论中给出文档链接与写入回执。`,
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
  const nowIso = new Date().toISOString();
  state.records[draftKey(jobId, date)] = {
    status: "writing",
    writeTaskId: task.id,
    approvedAt: nowIso,
    updatedAt: nowIso,
  };
  saveStateFile(state, dataRoot);
  return { ok: true, taskId: task.id, msg: "已派发写入任务" };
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

// legacy → repository 迁移冲突的「看清楚 → 人拍板 → 落盘」三步（own sessions-migrate --explain / --apply --resolve…）。
// 冲突本身在 repository.ts 的 mergeCopyForward 里判；这里只做两件事：
//   1. explain：每条冲突列出 legacy 身份、命中的每个 repository session、给一条建议（只读）
//   2. apply：按人选的策略把冲突记进 kernel/session-migration-resolutions.json（「这条 legacy 身份不再前推」），
//      先备份再写，然后跑一次正常的 copy-forward。repository 里已有的 session 一条不改、不删。
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join, relative } from "path";
import { kernelSessionsFile } from "../storage/layout.ts";
import {
  legacyIdentityFingerprint, migrateLegacySessions, readMigrationResolutions, sessionMigrationResolutionsFile,
  SessionRepositoryError, writeMigrationResolutions,
  type MigrationResolution, type SessionMigrationReport, type SessionRecord,
} from "./repository.ts";

export type ResolveStrategy = "keep-newest" | "archive-legacy";
export type ConflictSuggestion = ResolveStrategy | "needs-human";

export interface ExplainedHit {
  id: string;
  taskIds: string[];
  providerId: SessionRecord["providerId"];
  nativeRef: string | null;
  previousRefs: string[];
  lastActivityAt: string | null;
  archived: boolean;
  matchedBy: ("id" | "task" | "nativeRef")[];
}
export interface ExplainedConflict {
  key: string;
  reason: string;
  fingerprint: string;
  legacy: { providerId: SessionRecord["providerId"]; nativeRef: string | null; taskIds: string[]; lastActivityAt: string | null };
  hits: ExplainedHit[];
  /** legacy 这份身份带不带 repository 里没有的东西：没在任何命中里的 task，或 repository 不认识的原生会话 ref */
  legacyAddsInfo: boolean;
  /** legacy 带着 repository 不认识的原生会话 ref：自动策略一律不处理，只能逐 key 显式 archive-legacy */
  legacyNewRef: boolean;
  suggestion: ConflictSuggestion;
  why: string;
}
export interface MigrationExplain {
  report: SessionMigrationReport;
  conflicts: ExplainedConflict[];
  /** 不是 legacy 身份冲突的诊断（例如历史 Codex nativeRef 非法、store 校验失败），只能人看 */
  otherDiagnostics: { key: string; reason: string }[];
  summary: { total: number; byReason: Record<string, number>; bySuggestion: Record<ConflictSuggestion, number> };
}

const SUGGESTION_LABEL: Record<ConflictSuggestion, string> = { "keep-newest": "保留最新", "archive-legacy": "归档 legacy", "needs-human": "需要人看" };

/** legacy 那边的「最后活动」= 这组 task 的 startedAt / endedAt 最大值（projection 的 updatedAt 只有 startedAt）。 */
function legacyActivity(dataRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, "tasks.json"), "utf8"));
    if (!Array.isArray(raw)) return out;
    for (const t of raw) {
      if (!t || typeof t.id !== "string") continue;
      const times = [t.startedAt, t.endedAt].filter((v) => typeof v === "string" && Number.isFinite(Date.parse(v))).map((v) => new Date(v).toISOString()).sort();
      if (times.length) out.set(t.id, times.at(-1)!);
    }
  } catch { /* 坏 tasks.json 由 inventory 报 invalidFiles */ }
  return out;
}

const latest = (values: (string | null | undefined)[]): string | null => values.filter((v): v is string => !!v).sort().at(-1) ?? null;

function legacyNews(legacy: ExplainedConflict["legacy"], hits: ExplainedHit[]): { newTasks: boolean; newRef: boolean } {
  const knownTasks = new Set(hits.flatMap((h) => h.taskIds));
  const knownRefs = new Set(hits.flatMap((h) => [...(h.nativeRef ? [h.nativeRef] : []), ...h.previousRefs]));
  return { newTasks: legacy.taskIds.some((id) => !knownTasks.has(id)), newRef: !!legacy.nativeRef && !knownRefs.has(legacy.nativeRef) };
}

/** 两边的「最后活动」不是同一种时间：repository 的 updatedAt 连 control 切换 / setOptions 这种无关写入都会刷新，
 *  legacy 那边是 task 的 startedAt/endedAt（在跑的只有启动时间）。所以：
 *  - legacy 没新东西 → 归档，时间无所谓
 *  - legacy 带了 repository 不认识的 nativeRef → 需要人看，绝不按时间自动丢（丢了这条 ref 就永远不再前推）
 *  - 只多了 task 关联 → 才比时间 */
function suggest(legacy: ExplainedConflict["legacy"], hits: ExplainedHit[], news: { newTasks: boolean; newRef: boolean }): { suggestion: ConflictSuggestion; why: string } {
  if (hits.some((h) => h.archived)) return { suggestion: "archive-legacy", why: "repository 已把这份身份归档为只读，legacy 是残留" };
  if (news.newRef) return { suggestion: "needs-human", why: `legacy 带着 repository 不认识的原生会话 ref（${legacy.nativeRef!.slice(0, 8)}…），要人确认后逐条指定 archive-legacy` };
  if (!news.newTasks) {
    const handoff = hits.some((h) => /:handoff:/.test(h.id));
    return { suggestion: "archive-legacy", why: `legacy 的 task 都已归 repository 里的 session${legacy.nativeRef ? "、原生会话也认得" : "，且 legacy 没有原生会话 ref"}${handoff ? "（task 已交接到 handoff 后继）" : ""}，前推不带来新信息` };
  }
  const repoNewest = latest(hits.map((h) => h.lastActivityAt));
  if (!repoNewest || !legacy.lastActivityAt) return { suggestion: "needs-human", why: "legacy 有 repository 没有的关联，且缺最后活动时间，判断不了哪边新" };
  if (legacy.lastActivityAt > repoNewest) return { suggestion: "needs-human", why: `legacy 有 repository 没有的关联，且比 repository 新（${shortTime(legacy.lastActivityAt)} > ${shortTime(repoNewest)}）` };
  return { suggestion: "keep-newest", why: `repository 更新（${shortTime(repoNewest)} ≥ ${shortTime(legacy.lastActivityAt)}），legacy 多出的旧关联不再前推` };
}

export function explainLegacyMigration(dataRoot: string): MigrationExplain {
  const activity = legacyActivity(dataRoot);
  const conflicts: ExplainedConflict[] = [];
  const report = migrateLegacySessions(dataRoot, {
    dryRun: true,
    onConflict: (conflict, incoming, hits) => {
      const legacy = { providerId: incoming.providerId, nativeRef: incoming.nativeRef, taskIds: [...incoming.taskIds],
        lastActivityAt: latest(incoming.taskIds.map((id) => activity.get(id))) };
      const explainedHits: ExplainedHit[] = hits.map((h) => {
        const matchedBy: ExplainedHit["matchedBy"] = [];
        if (h.id === incoming.id) matchedBy.push("id");
        if (h.taskIds.some((id) => incoming.taskIds.includes(id)) || h.archive?.originalTaskRefs.some((id) => incoming.taskIds.includes(id))) matchedBy.push("task");
        if (incoming.nativeRef && h.providerId === incoming.providerId && (h.nativeRef === incoming.nativeRef || h.previousRefs?.includes(incoming.nativeRef))) matchedBy.push("nativeRef");
        return { id: h.id, taskIds: [...(h.archive?.originalTaskRefs ?? h.taskIds)], providerId: h.providerId, nativeRef: h.nativeRef, previousRefs: [...(h.previousRefs ?? [])],
          lastActivityAt: h.updatedAt ?? null, archived: !!h.archive, matchedBy };
      });
      const news = legacyNews(legacy, explainedHits);
      conflicts.push({ key: conflict.key, reason: conflict.reason, fingerprint: legacyIdentityFingerprint(incoming), legacy, hits: explainedHits,
        legacyAddsInfo: news.newTasks || news.newRef, legacyNewRef: news.newRef, ...suggest(legacy, explainedHits, news) });
    },
  });
  const explained = new Set(conflicts.map((c) => `${c.key}\0${c.reason}`));
  const otherDiagnostics = report.conflicts.filter((c) => !explained.has(`${c.key}\0${c.reason}`));
  const byReason: Record<string, number> = {};
  for (const c of conflicts) byReason[c.reason] = (byReason[c.reason] ?? 0) + 1;
  const bySuggestion: Record<ConflictSuggestion, number> = { "keep-newest": 0, "archive-legacy": 0, "needs-human": 0 };
  for (const c of conflicts) bySuggestion[c.suggestion]++;
  return { report, conflicts, otherDiagnostics, summary: { total: conflicts.length, byReason, bySuggestion } };
}

function shortTime(value: string | null): string {
  return value ? new Date(value).toISOString().slice(0, 16).replace("T", " ") + "Z" : "?";
}
const shortRef = (ref: string | null) => ref ? `${ref.slice(0, 8)}…` : "—";

/** --explain 的文本形状（测试钉住它）。不打印 cwd / providerHome 这类本机路径。 */
export function formatExplain(explain: MigrationExplain, opts: { limit?: number } = {}): string {
  const lines: string[] = [];
  const { report, conflicts } = explain;
  const shown = opts.limit && opts.limit > 0 ? conflicts.slice(0, opts.limit) : conflicts;
  lines.push(`legacy 候选 ${report.legacyCandidates}，待前推 ${report.plannedWrites}（新建 ${report.plannedCreates} / 更新 ${report.plannedUpdates}），已按记录跳过 ${report.resolvedSkipped}`);
  lines.push(`冲突 ${conflicts.length} 条${report.invalidFiles.length ? `，坏文件 ${report.invalidFiles.length} 个` : ""}${conflicts.length ? "（有冲突时整批不写）" : ""}`);
  shown.forEach((c, i) => {
    lines.push("");
    lines.push(`[${i + 1}/${conflicts.length}] legacy ${c.key} — ${c.reason}`);
    lines.push(`  legacy   ${c.legacy.providerId} ref=${shortRef(c.legacy.nativeRef)} tasks=${c.legacy.taskIds.join(",")} 最后活动 ${shortTime(c.legacy.lastActivityAt)}`);
    c.hits.forEach((h, j) => {
      lines.push(`  命中 #${j + 1}  id=${h.id} tasks=${h.taskIds.join(",")} ${h.providerId} ref=${shortRef(h.nativeRef)} 最后活动 ${shortTime(h.lastActivityAt)} ${h.archived ? "已归档" : "未归档"} 关联=${h.matchedBy.join("+") || "—"}`);
    });
    lines.push(`  建议     ${SUGGESTION_LABEL[c.suggestion]}：${c.why}`);
  });
  if (shown.length < conflicts.length) lines.push("", `……其余 ${conflicts.length - shown.length} 条省略（去掉 --limit 看全部）`);
  for (const d of explain.otherDiagnostics) lines.push("", `[诊断] ${d.key} — ${d.reason}（不属于 legacy 身份冲突，--resolve 不处理）`);
  for (const f of report.invalidFiles) lines.push(`[坏文件] ${f}`);
  lines.push("");
  const reasons = Object.entries(explain.summary.byReason).map(([r, n]) => `${r} ×${n}`).join("；") || "无";
  const s = explain.summary.bySuggestion;
  lines.push(`汇总：${explain.summary.total} 条冲突（${reasons}）；建议 保留最新 ${s["keep-newest"]} / 归档 legacy ${s["archive-legacy"]} / 需要人看 ${s["needs-human"]}`);
  if (conflicts.length) lines.push(`处理：own sessions-migrate --apply --resolve=keep-newest|archive-legacy，或 --resolve-file=<json>（{"<legacy key>": "keep-newest"|"archive-legacy"|"leave"}）逐条指定`);
  return lines.join("\n");
}

export type ResolveFile = Record<string, ResolveStrategy | "leave">;
export function parseResolveFile(text: string): ResolveFile {
  let raw: any;
  try { raw = JSON.parse(text); } catch (e) { throw new SessionRepositoryError(`--resolve-file 不是合法 JSON：${e}`); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SessionRepositoryError("--resolve-file 必须是 {\"<legacy key>\": 策略} 对象");
  for (const [key, value] of Object.entries(raw)) {
    if (value !== "keep-newest" && value !== "archive-legacy" && value !== "leave") throw new SessionRepositoryError(`--resolve-file 里 ${key} 的策略非法：${String(value)}`);
  }
  return raw as ResolveFile;
}

export interface ResolveDecision { key: string; strategy: ResolveStrategy | "leave"; resolved: boolean; why: string }
/** 每条冲突按（逐 key 文件 > 全局策略）定下处理。keep-newest 只处理「legacy 没新东西」或「只多了 task 关联且 repository 更新」的；
 *  legacy 带新 nativeRef 的一律留给人逐 key 指定。文件里写了不在冲突列表的 key（多半是拼错）直接报错。 */
export function decideResolutions(conflicts: ExplainedConflict[], strategy: ResolveStrategy | null, file: ResolveFile = {}): ResolveDecision[] {
  const known = new Set(conflicts.map((c) => c.key));
  const unknown = Object.keys(file).filter((key) => !known.has(key));
  if (unknown.length) throw new SessionRepositoryError(`--resolve-file 里有 ${unknown.length} 个 key 不在当前冲突列表（拼错或已不冲突）：${unknown.slice(0, 10).join("、")}`);
  return conflicts.map((c) => {
    const chosen = file[c.key] ?? strategy ?? "leave";
    if (chosen === "leave") return { key: c.key, strategy: "leave", resolved: false, why: "未指定处理方式" };
    if (chosen === "archive-legacy") return { key: c.key, strategy: chosen, resolved: true, why: "人选择归档 legacy" };
    if (c.hits.some((h) => h.archived) || !c.legacyAddsInfo) return { key: c.key, strategy: chosen, resolved: true, why: "legacy 没有新信息，保留 repository" };
    if (c.legacyNewRef) return { key: c.key, strategy: chosen, resolved: false, why: "legacy 带着 repository 不认识的 nativeRef，keep-newest 不处理，需逐条指定 archive-legacy" };
    const repoNewest = latest(c.hits.map((h) => h.lastActivityAt));
    if (!repoNewest || !c.legacy.lastActivityAt || c.legacy.lastActivityAt > repoNewest) return { key: c.key, strategy: chosen, resolved: false, why: "keep-newest 判不出 repository 更新（legacy 更新或缺时间），需逐条指定 archive-legacy" };
    return { key: c.key, strategy: chosen, resolved: true, why: "repository 更新，保留 repository" };
  });
}

export interface ResolveApplyResult { decisions: ResolveDecision[]; backupDir: string; backedUp: string[]; report: SessionMigrationReport }

/** --apply --resolve…：全部冲突都有处理方式才动手；先备份 kernel/sessions.json 与 resolutions 文件，再写 resolutions、跑 copy-forward。 */
export function applyResolvedMigration(dataRoot: string, opts: { strategy: ResolveStrategy | null; file?: ResolveFile; now?: Date }): ResolveApplyResult {
  const explain = explainLegacyMigration(dataRoot);
  if (explain.report.invalidFiles.length) throw new SessionRepositoryError(`有 ${explain.report.invalidFiles.length} 个坏文件，先修文件再迁移`);
  if (explain.otherDiagnostics.some((d) => d.reason !== "legacy-codex-native-ref-invalid-read-only-skipped")) throw new SessionRepositoryError("存在非 legacy 身份类诊断，--resolve 不处理，先人看 --explain");
  const decisions = decideResolutions(explain.conflicts, opts.strategy, opts.file);
  const pending = decisions.filter((d) => !d.resolved);
  if (pending.length) throw new SessionRepositoryError(`还有 ${pending.length} 条冲突没有处理方式，未写入任何文件：${pending.slice(0, 10).map((d) => `${d.key}（${d.why}）`).join("；")}`);
  const byKey = new Map(explain.conflicts.map((c) => [c.key, c]));
  const at = (opts.now ?? new Date()).toISOString();
  const existing = readMigrationResolutions(dataRoot);
  const rows = new Map<string, MigrationResolution>(existing);
  for (const d of decisions) {
    const c = byKey.get(d.key)!;
    rows.set(d.key, { key: d.key, action: "skip-legacy", strategy: d.strategy as ResolveStrategy, fingerprint: c.fingerprint, at, keptSessionIds: c.hits.map((h) => h.id).sort() });
  }
  // 先用「假定已记下」的跳过集合预演一遍：还冲突（或冒出新冲突）就一个字节都不写
  const planned = new Set(decisions.map((d) => `${d.key}\0${byKey.get(d.key)!.fingerprint}`));
  const rehearsal = migrateLegacySessions(dataRoot, { dryRun: true, extraSkip: (incoming) => planned.has(`${incoming.id}\0${legacyIdentityFingerprint(incoming)}`) });
  const stillBlocking = rehearsal.conflicts.filter((c) => c.reason !== "legacy-codex-native-ref-invalid-read-only-skipped");
  if (stillBlocking.length) throw new SessionRepositoryError(`按此方案预演仍有 ${stillBlocking.length} 条冲突，未写入任何文件`);

  // 精确到毫秒；目录已在（同一毫秒跑两次）就拒绝，绝不覆盖已有备份
  const stamp = at.replace(/[-:]/g, "").replace(/\.(\d+)Z$/, "-$1");
  const backupDir = join(dataRoot, "backups", `sessions-migrate-${stamp}`);
  if (existsSync(backupDir)) throw new SessionRepositoryError(`备份目录已存在，未写入任何文件：${relative(dataRoot, backupDir)}`);
  const backedUp: string[] = [];
  const resolutionsFile = sessionMigrationResolutionsFile(dataRoot);
  for (const file of [kernelSessionsFile(dataRoot), resolutionsFile]) {
    if (!existsSync(file)) continue;
    const target = join(backupDir, relative(dataRoot, file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
    backedUp.push(relative(dataRoot, file));
  }
  const hadResolutions = existsSync(resolutionsFile);
  writeMigrationResolutions(dataRoot, [...rows.values()]);
  try {
    const report = migrateLegacySessions(dataRoot, { dryRun: false });
    return { decisions, backupDir, backedUp, report };
  } catch (e) {
    // copy-forward 没成：resolutions 退回原样，别留下「记了却没迁」的半截状态
    if (hadResolutions) copyFileSync(join(backupDir, relative(dataRoot, resolutionsFile)), resolutionsFile);
    else rmSync(resolutionsFile, { force: true });
    throw e;
  }
}

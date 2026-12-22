// 自动项目现状（<scope>/projects/<slug>/status.md）：
// 首版采用确定性分级实证（零额外 LLM 成本、零幻觉）：
//   1. 已合入主干事实：仅读取项目已明确绑定真实代码仓的默认主干（refs/remotes/origin/HEAD → master → main），严禁扫未合并 worktree；
//   2. 近期开发与收割：结合 WorkTask（排除运行中/失败/routine/Shift）与 log/YYYY-MM.md（排除失败任务与历史导入），明确区分「已合入」与「待确认合入/上线」；
//   3. 无仓库领域角色（origin=domain）：仅输出「近期活动」，绝不编造代码状态；
//   4. 外部编辑避让：若 Obsidian 等外部工具手改了 status.md（body_hash 不一致或 managed: false），自动暂停覆写，绝不盖掉人工内容；
//   5. 惰性刷新：按 input_hash 判变化，空闲项目 0 I/O，空骨架项目不生成 status.md。
import { createHash } from "crypto";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "fs";
import { join, resolve } from "path";
import { writeFileAtomic } from "./fs-durable.ts";
import { isWithin } from "./path-within.ts";
import { ALL_SCOPES, projectDir, SCOPES_ON, type Scope } from "./paths.ts";
import { isDomainReadme, parseLogEntries } from "./project-knowledge.ts";
import {
  DEFAULT_STATUS_EXPIRE_DAYS,
  DEFAULT_STATUS_STALE_DAYS,
  formatProjectStatusDoc,
  parseProjectStatusDoc,
  type StatusFreshness,
} from "./project-status-doc.ts";
import { activeVault, listRoles, type Fail, type Result, type Role } from "./roles.ts";
import { resolveTaskAttribution, TASK_SLUG_RE } from "./task-attribution.ts";
import { cfg, expandHome, fmt, loadState, log, run, updateState } from "./util.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";
import type { WorkTask } from "./dispatch.ts";

export interface StatusCommitItem {
  sha: string;
  date: string;
  subject: string;
  branch: string;
}

export interface StatusTaskItem {
  id: string;
  date: string;
  title: string;
  solution?: string;
  confirmedMerged: boolean;
  branch?: string;
}

export interface StatusLogItem {
  month: string;
  date?: string;
  head: string;
  solution?: string;
}

export interface BuiltProjectStatus {
  slug: string;
  scope: Scope;
  isDomain: boolean;
  hasEvidence: boolean;
  asOf: string;
  generatedAt: string;
  inputHash: string;
  bodyHash: string;
  markdown: string;
  body: string;
  freshness: StatusFreshness;
  ageDays: number | null;
  commits: StatusCommitItem[];
  tasks: StatusTaskItem[];
  logs: StatusLogItem[];
}

export interface ProjectStatusSummary {
  exists: boolean;
  managed: boolean;
  paused: boolean;
  globalEnabled: boolean;
  externallyEdited: boolean;
  asOf: string;
  generatedAt: string;
  freshness: StatusFreshness;
  ageDays: number | null;
  staleDays: number;
  expireDays: number;
  preview: string;
  relPath: string;
}

export interface ProjectStatusDeps {
  loadTasks?: () => WorkTask[];
  listRoles?: () => Role[];
  scopeOfDir?: (dir: string) => Scope;
  readDefaultCommits?: (repoDir: string, sinceDate: string) => StatusCommitItem[] | Promise<StatusCommitItem[]>;
  allowedRoots?: string[];
  isPaused?: (scope: Scope, slug: string) => boolean;
  now?: Date;
}

const fail = (code: Fail["code"], msg: string): Fail => ({ ok: false, code, msg });
const isFail = (v: unknown): v is Fail => !!v && (v as any).ok === false;
const pauseKey = (scope: Scope, slug: string) => `${scope || "default"}/${slug.toLowerCase()}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1)).trimEnd()}…` : s);

export function autoStatusConfig(): { enabled: boolean; staleDays: number; expireDays: number } {
  const c = cfg.memory?.autoStatus;
  const staleDays = Number(c?.staleDays) > 0 ? Number(c.staleDays) : DEFAULT_STATUS_STALE_DAYS;
  const expireDays = Number(c?.expireDays) > staleDays ? Number(c.expireDays) : Math.max(staleDays + 1, DEFAULT_STATUS_EXPIRE_DAYS);
  return {
    enabled: c?.enabled !== false,
    staleDays,
    expireDays,
  };
}

export function isProjectStatusPaused(scope: Scope, slug: string): boolean {
  const map = loadState().projectStatusPaused;
  return !!(map && typeof map === "object" && map[pauseKey(scope, slug)] === true);
}

export function setProjectStatusPaused(scope: Scope, slug: string, paused: boolean): Result<{ paused: boolean; msg: string }> {
  const s = String(slug || "").trim().toLowerCase();
  if (!TASK_SLUG_RE.test(s)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const key = pauseKey(scope, s);
  updateState((st) => {
    if (!st.projectStatusPaused || typeof st.projectStatusPaused !== "object") st.projectStatusPaused = {};
    if (paused) st.projectStatusPaused[key] = true;
    else delete st.projectStatusPaused[key];
  });
  log(`project-status: ${key} ${paused ? "已暂停" : "已开启"}自动现状`);
  return { ok: true, paused, msg: paused ? "已暂停该项目的自动现状更新" : "已开启该项目的自动现状更新" };
}

const nativeRealpath = (p: string): string => (realpathSync.native ?? realpathSync)(p);

function safeProjectDir(slug: string, scope: Scope): { ok: true; dir: string; project: string; vaultRoot: string } | Fail {
  const project = String(slug ?? "").trim().toLowerCase();
  if (!TASK_SLUG_RE.test(project)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { root, scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const dir = projectDir(project, scope, root);
  if (!existsSync(dir)) {
    const chk = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
    if (!chk.ok) return fail("invalid", `项目 ${project} 目录非法：${chk.msg}`);
    return fail("not_found", `vault 里没有项目 ${project}`);
  }
  const safe = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
  if (!safe.ok) return fail("invalid", `项目 ${project} 目录越界或包含符号链接：${safe.msg}`);
  return { ok: true, dir: safe.physical, project, vaultRoot: root };
}

async function gitStdout(dir: string, args: string[], timeoutMs = 3000): Promise<string | null> {
  try {
    const r = await run(["git", "-C", dir, ...args], { timeoutMs, cwd: dir });
    if (r.code !== 0) return null;
    return r.stdout.trim();
  } catch {
    return null;
  }
}

/** 仅解析仓库的确认默认主干（P1-09）：
 *  1) 验证 --show-toplevel 规范物理路径与 repoDir 完全一致（禁止子目录继承外层无关仓库）；
 *  2) 有 origin 远端时优先读 refs/remotes/origin/<默认分支>（远端确认已合入，不误标未推送的本地分叉提交）；
 *  3) 纯本地仓库无 origin 时再回退 refs/heads/master → refs/heads/main；绝不读未合并 worktree HEAD。 */
export async function resolveDefaultBranch(repoDir: string): Promise<{ ref: string; branch: string } | null> {
  if (!repoDir || !existsSync(repoDir)) return null;
  let actualRepo: string;
  try {
    actualRepo = nativeRealpath(resolve(expandHome(repoDir)));
    if (!statSync(actualRepo).isDirectory()) return null;
  } catch {
    return null;
  }
  const top = await gitStdout(actualRepo, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  try {
    if (nativeRealpath(top) !== actualRepo) return null;
  } catch {
    return null;
  }

  const originHead = await gitStdout(actualRepo, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead && originHead.startsWith("origin/")) {
    const branch = originHead.slice("origin/".length).trim();
    if (branch && await gitStdout(actualRepo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) {
      return { ref: `refs/remotes/origin/${branch}`, branch };
    }
  }
  const hasOrigin = !!(await gitStdout(actualRepo, ["remote", "get-url", "origin"]));
  if (hasOrigin) {
    for (const branch of ["master", "main"]) {
      if (await gitStdout(actualRepo, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`])) {
        return { ref: `refs/remotes/origin/${branch}`, branch };
      }
    }
    // P1-H：配置了 origin 远端但无法验证远端默认分支时，绝不回落未推送的本地 master/main
    return null;
  }
  for (const branch of ["master", "main"]) {
    if (await gitStdout(actualRepo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) {
      return { ref: `refs/heads/${branch}`, branch };
    }
  }
  return null;
}

/** 读取已明确绑定且经授权仓库默认主干上的近期提交（异步不阻塞 daemon 主线程） */
export async function readDefaultBranchCommits(repoDir: string, sinceDate: string, limit = 8): Promise<StatusCommitItem[]> {
  const def = await resolveDefaultBranch(repoDir);
  if (!def) return [];
  const raw = await gitStdout(repoDir, [
    "log", def.ref, "-n", String(limit), `--since=${sinceDate} 00:00:00`,
    "--format=%H%x1f%cs%x1f%s",
  ]);
  if (!raw) return [];
  const out: StatusCommitItem[] = [];
  for (const line of raw.split("\n")) {
    const [hash, date, ...subjParts] = line.split("\x1f");
    const subject = subjParts.join(" ").replace(/\s+/g, " ").trim();
    if (!hash || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !subject) continue;
    out.push({ sha: hash.slice(0, 8), date, subject: clip(subject, 90), branch: def.branch });
  }
  return out;
}

const LOG_FILE_RE = /^\d{4}-\d{2}\.md$/;
const HISTORY_IMPORT_RE = /(?:历史导入|history[_-]?import|onboarding)/i;

/** 正向完成任务过滤（P1-09）：
 *  - 要求真实终态且成功退出（排除 running / 非零退出 / 失败部署 / 自动例行）；
 *  - 接管(adopted)或分叉(forked)占位任务必须有可验证的执行/收割/落地证据，杜绝未执行任务被渲染成「已完成」。 */
function isVerifiedCompletedTask(t: WorkTask, hasHarvestLog: boolean): boolean {
  if (
    t.kind === "role-main"
    || t.kind === "org-main"
    || t.kind === "routine"
    || t.shiftJobId
    || t.automation
    || t.deployState === "failed"
  ) return false;
  const terminalOk = t.status === "done" || (t.status === "exited" && t.exitCode === 0);
  if (!terminalOk) return false;
  if (t.exitCode !== undefined && t.exitCode !== 0) return false;
  const hasRealEvidence = !!(t.harvestedAt || t.flightPath || hasHarvestLog || t.applied || t.deployState === "applied");
  if ((t.kind === "adopted" || t.kind === "forked") && !hasRealEvidence) return false;
  return true;
}

function monthEndDate(month: string): string {
  const m = month.match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const y = Number(m[1]), mo = Number(m[2]);
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return `${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`;
}

/** P2-03：仅从日志标题开头提取业务日期（绝不误抓正文标题里提到的未来上线日期） */
function extractLogExactDate(month: string, head: string): string {
  const s = String(head || "").trim();
  const full = s.match(/^(\d{4}-\d{2}-\d{2})(?:\s|$)/)?.[1];
  if (full && full.startsWith(`${month}-`)) return full;
  const md = s.match(/^(\d{2})-(\d{2})(?:\s|$)/);
  if (md && month.endsWith(`-${md[1]}`)) return `${month}-${md[2]}`;
  return "";
}

function resolveAuthorizedRepoDir(
  rawDir: string,
  vaultRoot: string,
  scope: Scope,
  allowedRoots: readonly string[],
  scopeOfDir: (dir: string) => Scope,
): string | null {
  if (!rawDir || !allowedRoots.length) return null;
  let actualRepo: string, actualVault: string;
  try {
    actualRepo = nativeRealpath(resolve(expandHome(rawDir)));
    if (!statSync(actualRepo).isDirectory()) return null;
    actualVault = nativeRealpath(resolve(expandHome(vaultRoot)));
  } catch {
    return null;
  }
  if (isWithin(actualVault, actualRepo)) return null;
  const canonicalRoots = allowedRoots.flatMap((r) => {
    try {
      const p = nativeRealpath(resolve(expandHome(r)));
      return statSync(p).isDirectory() ? [p] : [];
    } catch { return []; }
  });
  if (!canonicalRoots.some((r) => isWithin(r, actualRepo))) return null;
  if (SCOPES_ON && scopeOfDir(actualRepo) !== scope) return null;
  return actualRepo;
}

/** 确定性构建项目现状文档（只读，不落盘；可直接用于 dry-run 预览） */
export async function buildProjectStatus(
  scope: Scope,
  slug: string,
  deps: ProjectStatusDeps = {},
): Promise<Result<{ status: BuiltProjectStatus }>> {
  const home = safeProjectDir(slug, scope);
  if (isFail(home)) return home;
  const project = home.project;
  const now = deps.now ?? new Date();
  const { staleDays, expireDays } = autoStatusConfig();
  const cutoffDate = fmt(new Date(now.getTime() - expireDays * 86_400_000), "date");

  const roles = (deps.listRoles ?? listRoles)();
  const role = roles.find((r) => r.scope === scope && r.type === "project" && r.primaryProject === project && !r.conflict) ?? null;
  const readmePath = join(home.dir, "README.md");
  const safeReadme = resolveSafeVaultPath(home.vaultRoot, readmePath, { rejectSymlink: true, mustBeMarkdown: true });
  const readmeRaw = safeReadme.ok && existsSync(safeReadme.physical) ? readFileSync(safeReadme.physical, "utf8") : "";
  const isDomain = role?.origin === "domain" || isDomainReadme(readmeRaw);

  const allTasks = deps.loadTasks ? deps.loadTasks() : (await import("./dispatch.ts")).loadTasks();
  const scopeOfDir = deps.scopeOfDir ?? (await import("./capture.ts")).scopeOf;
  const validScope = (v: unknown): v is Scope => typeof v === "string" && (ALL_SCOPES as string[]).includes(v);

  // 1) 主干已合入提交：仅非领域角色且仅读取经 allowedRoots + scope 授权的主仓库 role.dirs[0]（P1-09）
  const commits: StatusCommitItem[] = [];
  if (!isDomain && role?.dirs?.length) {
    const allowedRoots = deps.allowedRoots ?? (cfg.architecture?.allowedRoots ?? []);
    const authorizedPrimary = resolveAuthorizedRepoDir(role.dirs[0], home.vaultRoot, scope, allowedRoots, scopeOfDir);
    if (authorizedPrimary) {
      const readCommits = deps.readDefaultCommits ?? readDefaultBranchCommits;
      const seenSha = new Set<string>();
      for (const c of await readCommits(authorizedPrimary, cutoffDate)) {
        if (seenSha.has(c.sha)) continue;
        seenSha.add(c.sha);
        commits.push(c);
      }
      commits.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      commits.splice(8);
    } else if (role.dirs[0]) {
      log(`project-status: 跳过未授权或跨 scope 仓库目录 ${project} (${role.dirs[0]})`);
    }
  }

  // 2) 近期已完成 WorkTask + log/YYYY-MM.md 交叉关联（正向过滤 + 统一 scope 归属，P1-07 / P1-09）
  const logByTaskId = new Map<string, { title: string; solution: string; month: string }>();
  const extraLogs: StatusLogItem[] = [];
  const logDir = join(home.dir, "log");
  const safeLogDir = resolveSafeVaultPath(home.vaultRoot, logDir, { rejectSymlink: true });
  if (safeLogDir.ok && existsSync(safeLogDir.physical)) {
    const months = readdirSync(safeLogDir.physical).filter((f) => LOG_FILE_RE.test(f)).sort().reverse().slice(0, 2);
    for (const f of months) {
      const month = f.slice(0, 7);
      const mEnd = monthEndDate(month);
      if (!mEnd || mEnd < cutoffDate) continue;
      const lf = resolveSafeVaultPath(home.vaultRoot, join(safeLogDir.physical, f), { rejectSymlink: true, mustBeMarkdown: true });
      if (!lf.ok) continue;
      const raw = readFileSync(lf.physical, "utf8");
      const blocks = raw.split(/(?=^## )/m).filter((b) => b.trim().startsWith("## "));
      for (const block of blocks.reverse()) {
        if (HISTORY_IMPORT_RE.test(block)) continue;
        const parsed = parseLogEntries(month, block)[0];
        if (!parsed) continue;
        const taskId = block.match(/来源:\s*Ownward\s*任务\s*`([^`]+)`/)?.[1];
        const exactDate = extractLogExactDate(month, parsed.head);
        if (exactDate && exactDate < cutoffDate) continue;
        const title = parsed.head.replace(/^(?:\d{4}-\d{2}-\d{2}\s+|\d{2}-\d{2}\s+)?\d{1,2}:\d{2}\s+/, "").trim() || parsed.head;
        if (taskId) {
          if (!logByTaskId.has(taskId)) logByTaskId.set(taskId, { title, solution: parsed.solution, month });
        } else if (extraLogs.length < 4) {
          extraLogs.push({
            month,
            ...(exactDate ? { date: exactDate } : {}),
            head: clip(title, 70),
            ...(parsed.solution ? { solution: clip(parsed.solution, 90) } : {}),
          });
        }
      }
    }
  }

  const tasks: StatusTaskItem[] = [];
  const seenTaskIds = new Set<string>();
  // P1-I：先按时间窗口、完成状态和廉价 slug 预筛，并按目录缓存 scopeOfDir，避免对历史无关任务触发同步 Git 阻塞
  const dirScopeCache = new Map<string, Scope>();
  const cachedScopeOfDir = (dir: string): Scope => {
    const hit = dirScopeCache.get(dir);
    if (hit !== undefined) return hit;
    const sc = scopeOfDir(dir);
    dirScopeCache.set(dir, sc);
    return sc;
  };
  const recentCandidateTasks = allTasks
    .filter((t) => {
      if (!isVerifiedCompletedTask(t, logByTaskId.has(t.id))) return false;
      const refTs = Date.parse(t.endedAt || t.startedAt);
      if (!Number.isFinite(refTs)) return false;
      if (fmt(new Date(refTs), "date") < cutoffDate) return false;
      const quickSlug = String(
        (t.harvestFinal && t.harvestSlug) ? t.harvestSlug : (t.roleProject || t.harvestSlug || t.project || ""),
      ).trim().toLowerCase();
      return quickSlug === project;
    })
    .map((t) => ({ t, attr: resolveTaskAttribution(t, { validScope, scopeOfDir: cachedScopeOfDir, fallbackScope: SCOPES_ON ? null : "" }) }))
    .filter(({ attr }) => attr.scope === scope && attr.slug === project)
    .sort((a, b) => Date.parse(b.t.endedAt || b.t.startedAt) - Date.parse(a.t.endedAt || a.t.startedAt));

  for (const { t } of recentCandidateTasks) {
    if (seenTaskIds.has(t.id)) continue;
    const refTs = Date.parse(t.endedAt || t.startedAt);
    if (!Number.isFinite(refTs)) continue;
    const d = fmt(new Date(refTs), "date");
    if (d < cutoffDate) continue;
    seenTaskIds.add(t.id);
    const harvested = logByTaskId.get(t.id);
    const title = clip((harvested?.title || t.title || t.task || t.id).replace(/\s+/g, " ").trim(), 70);
    const confirmedMerged = t.applied === true || t.deployState === "applied";
    tasks.push({
      id: t.id,
      date: d,
      title,
      ...(harvested?.solution ? { solution: clip(harvested.solution.replace(/\s+/g, " "), 90) } : {}),
      confirmedMerged,
      ...(t.branch ? { branch: t.branch } : {}),
    });
    if (tasks.length >= 6) break;
  }

  const shownLogs = extraLogs.slice(0, Math.max(0, 6 - tasks.length));
  // P2-03：仅有精确 YYYY-MM-DD 才记入 as_of；若零提交、零任务且所有剩余日志均无精确日期，不生成永久无日期快照
  const exactDates = [
    ...commits.map((c) => c.date),
    ...tasks.map((t) => t.date),
    ...shownLogs.map((l) => l.date || ""),
  ].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  const asOf = exactDates.at(-1) || "";
  const hasEvidence = commits.length > 0 || tasks.length > 0 || (shownLogs.length > 0 && !!asOf);
  const generatedAt = now.toISOString();

  const inputHash = `sha256:${createHash("sha256").update(JSON.stringify({
    v: 2, generator: "deterministic-v1", project, scope, isDomain, staleDays, expireDays, commits, tasks, extraLogs: shownLogs,
  }), "utf8").digest("hex").slice(0, 16)}`;

  const sections: string[] = [
    `# ${project} · 当前现状（自动生成）`,
    "",
    "> 由 Ownward 基于可验证的主干提交与近期收割记录自动更新，请勿直接编辑；长期定位、架构与已知陷阱请维护 `README.md`。",
    "",
  ];

  if (isDomain) {
    sections.push(`## 近期活动（截至 ${asOf || "近期"}）`);
    for (const t of tasks) {
      sections.push(`- [${t.date}] ${t.title}（任务 \`${t.id}\`，已完成）${t.solution ? `：${t.solution}` : ""}`);
    }
    for (const l of shownLogs) {
      sections.push(`- [${l.date || l.month}] ${l.head}${l.solution ? `：${l.solution}` : ""}`);
    }
  } else {
    if (commits.length) {
      const br = commits[0].branch;
      sections.push(`## 已合入主干（${br}，近 ${expireDays} 天）`);
      for (const c of commits) {
        sections.push(`- [${c.date} \`${c.sha}\`] ${c.subject}`);
      }
      sections.push("");
    }
    if (tasks.length || shownLogs.length) {
      sections.push("## 近期开发与收割（非主干记录均标待确认合入/上线）");
      for (const t of tasks) {
        const tag = t.confirmedMerged ? "已确认上线/合入" : "已完成 · 待确认是否已合入/上线";
        sections.push(`- [${t.date}] ${t.title}（任务 \`${t.id}\`，${tag}）${t.solution ? `：${t.solution}` : ""}`);
      }
      for (const l of shownLogs) {
        sections.push(`- [${l.date || l.month}] ${l.head}（收割记录，待确认是否已合入/上线）${l.solution ? `：${l.solution}` : ""}`);
      }
    }
  }

  const body = sections.join("\n").trim();
  const { markdown, bodyHash } = formatProjectStatusDoc(
    { project, scope, asOf, generatedAt, inputHash },
    body,
  );
  const parsed = parseProjectStatusDoc(markdown, {
    nowMs: now.getTime(), staleDays, expireDays, expectedProject: project, expectedScope: scope,
  });

  return {
    ok: true,
    status: {
      slug: project,
      scope,
      isDomain,
      hasEvidence,
      asOf,
      generatedAt,
      inputHash,
      bodyHash,
      markdown: hasEvidence ? markdown : "",
      body: hasEvidence ? body : "",
      freshness: hasEvidence ? parsed.freshness : "empty",
      ageDays: hasEvidence ? parsed.ageDays : null,
      commits,
      tasks,
      logs: shownLogs,
    },
  };
}

/** 读取某个项目当前的 status.md 摘要（给角色页详情接口 GET /api/roles/:id 使用） */
export function readProjectStatusSummary(
  scope: Scope,
  slug: string,
  now = new Date(),
  isPausedFn: (sc: Scope, sl: string) => boolean = isProjectStatusPaused,
): ProjectStatusSummary {
  const project = String(slug || "").trim().toLowerCase();
  const relPath = `${scope ? `${scope}/` : ""}projects/${project}/status.md`;
  const { enabled: globalEnabled, staleDays, expireDays } = autoStatusConfig();
  const paused = isPausedFn(scope, project);
  const emptySummary: ProjectStatusSummary = {
    exists: false, managed: false, paused, globalEnabled, externallyEdited: false,
    asOf: "", generatedAt: "", freshness: "empty", ageDays: null, staleDays, expireDays, preview: "", relPath,
  };
  const home = safeProjectDir(project, scope);
  if (isFail(home)) return emptySummary;
  const f = resolveSafeVaultPath(home.vaultRoot, join(home.dir, "status.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!f.ok || !existsSync(f.physical)) return emptySummary;
  const parsed = parseProjectStatusDoc(readFileSync(f.physical, "utf8"), {
    nowMs: now.getTime(), staleDays, expireDays, expectedProject: project, expectedScope: scope,
  });
  return {
    exists: true,
    managed: parsed.managed,
    paused,
    globalEnabled,
    externallyEdited: parsed.externallyEdited,
    asOf: parsed.asOf,
    generatedAt: parsed.generatedAt,
    freshness: parsed.freshness,
    ageDays: parsed.ageDays,
    staleDays,
    expireDays,
    preview: parsed.body.slice(0, 1500),
    relPath,
  };
}

export type RefreshStatusAction =
  | "updated"
  | "unchanged"
  | "no_evidence"
  | "disabled"
  | "paused"
  | "paused_external_edit"
  | "dry_run";

/** 按需刷新 <scope>/projects/<slug>/status.md（P0-07 / P0-08）：
 *  - dryRun=true：只读预览，绝不写盘；
 *  - 严格白名单外部编辑检测：已有纯手写无 frontmatter、缺 body_hash、project/scope 不匹配、或正文指纹变化一律暂停覆写；
 *  - 异步构建前后二次核验原文件 mtime/size/软链与暂停状态（消除 TOCTOU 窗口）；
 *  - input_hash 一致时 0 写入（不污染 vault git）。 */
export async function refreshProjectStatus(
  scope: Scope,
  slug: string,
  opts: { dryRun?: boolean; force?: boolean; manual?: boolean; now?: Date; deps?: ProjectStatusDeps } = {},
): Promise<Result<{ action: RefreshStatusAction; msg: string; summary?: ProjectStatusSummary; status?: BuiltProjectStatus }>> {
  const home = safeProjectDir(slug, scope);
  if (isFail(home)) return home;
  const project = home.project;
  const now = opts.now ?? opts.deps?.now ?? new Date();
  const { enabled, staleDays, expireDays } = autoStatusConfig();
  const isPausedFn = opts.deps?.isPaused ?? isProjectStatusPaused;
  const summaryOf = () => readProjectStatusSummary(scope, project, now, isPausedFn);

  if (!opts.dryRun && !opts.manual && !enabled) {
    return { ok: true, action: "disabled", msg: "全局自动现状未开启", summary: summaryOf() };
  }
  if (!opts.dryRun && !opts.force && isPausedFn(scope, project)) {
    return { ok: true, action: "paused", msg: "该项目已暂停自动现状更新", summary: summaryOf() };
  }

  const safeDest = resolveSafeVaultPath(home.vaultRoot, join(home.dir, "status.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeDest.ok) return fail("invalid", `status.md 路径非法或为符号链接：${safeDest.msg}`);
  const dest = safeDest.physical;
  const parseOpts = { nowMs: now.getTime(), staleDays, expireDays, expectedProject: project, expectedScope: scope };

  const preExists = existsSync(dest);
  const preStat = preExists ? statSync(dest) : null;
  const preRaw = preExists ? readFileSync(dest, "utf8") : "";
  const existing = preExists ? parseProjectStatusDoc(preRaw, parseOpts) : null;
  if (!opts.dryRun && !opts.force && existing?.externallyEdited) {
    log(`project-status: ${scope ? scope + "/" : ""}${project}/status.md 非完整托管状态或被外部手工修改，已自动暂停覆写`);
    return {
      ok: true,
      action: "paused_external_edit",
      msg: "检测到 status.md 被外部手工修改（或非系统托管文档），已自动暂停覆写（如需恢复自动生成请点「恢复自动生成」）",
      summary: summaryOf(),
    };
  }

  const builtRes = await buildProjectStatus(scope, project, { ...(opts.deps || {}), now });
  if (isFail(builtRes)) return builtRes;
  const built = builtRes.status;

  if (!built.hasEvidence) {
    return {
      ok: true,
      action: "no_evidence",
      msg: `近 ${expireDays} 天暂无可验证的主干提交或收割记录，未生成 status.md`,
      summary: summaryOf(),
      status: built,
    };
  }
  if (opts.dryRun) {
    return {
      ok: true,
      action: "dry_run",
      msg: `预览生成完成（截至 ${built.asOf || "近期"}）`,
      status: built,
      summary: summaryOf(),
    };
  }
  if (!opts.force && existing && existing.managed && !existing.externallyEdited && existing.inputHash === built.inputHash) {
    return {
      ok: true,
      action: "unchanged",
      msg: `自动现状已是最新（截至 ${built.asOf || "近期"}）`,
      summary: summaryOf(),
      status: built,
    };
  }

  // 落盘前二次核验（防异步构建窗口内的暂停切换、符号链接替换或 Obsidian 外部编辑，P0-08）
  if (!opts.force && isPausedFn(scope, project)) {
    return { ok: true, action: "paused", msg: "该项目已暂停自动现状更新", summary: summaryOf() };
  }
  const postSafe = resolveSafeVaultPath(home.vaultRoot, join(home.dir, "status.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!postSafe.ok) return fail("invalid", `写入前复核失败：${postSafe.msg}`);
  if (!opts.force) {
    const postExists = existsSync(postSafe.physical);
    if (!preExists && postExists) {
      log(`project-status: 构建期间 ${project}/status.md 已被外部新建，放弃自动覆写`);
      return {
        ok: true,
        action: "paused_external_edit",
        msg: "检测到构建期间 status.md 已被外部修改，已自动暂停覆写",
        summary: summaryOf(),
      };
    }
    if (preExists && !postExists) {
      log(`project-status: 构建期间 ${project}/status.md 已被外部删除，放弃自动写回`);
      return {
        ok: true,
        action: "paused_external_edit",
        msg: "检测到构建期间 status.md 已被外部移除，已自动暂停覆写",
        summary: summaryOf(),
      };
    }
    if (preStat && postExists) {
      const curStat = statSync(postSafe.physical);
      if (curStat.mtimeMs !== preStat.mtimeMs || curStat.size !== preStat.size) {
        const postRaw = readFileSync(postSafe.physical, "utf8");
        // P1-A：任意字节（包括 frontmatter 自定义字段）在异步构建窗口被改动，一律中止覆写
        if (postRaw !== preRaw) {
          log(`project-status: 构建期间 ${project}/status.md 发生外部变更，放弃自动覆写`);
          return {
            ok: true,
            action: "paused_external_edit",
            msg: "检测到构建期间 status.md 已被外部修改，已自动暂停覆写",
            summary: summaryOf(),
          };
        }
      }
    }
  }

  writeFileAtomic(postSafe.physical, built.markdown, { mode: 0o600 });
  log(`project-status: updated ${scope ? scope + "/" : ""}${project}/status.md (as_of=${built.asOf || "stale"}, commits=${built.commits.length}, tasks=${built.tasks.length})`);
  return {
    ok: true,
    action: "updated",
    msg: `已更新自动现状（截至 ${built.asOf || "近期"}）`,
    summary: summaryOf(),
    status: built,
  };
}

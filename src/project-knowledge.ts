// 项目知识的读侧：把 <scope>/projects/<slug>/ 整个目录压成给模型读的摘要（core / full 共用统一读层）。
//
// 文件职责分层：
//   README.md      人工维护的定位、架构与已知陷阱（空骨架跳过；老文档的 ## 现状在无 status.md 时兜底）
//   status.md      系统基于主干提交与收割记录自动维护的当前现状快照（>staleDays 标过时，>expireDays 自动退出 core 常驻注入）
//   decisions.md   项目决策（本人可验证第一人称决策自动记入可撤销 + 人工晋升）
//   operations.md  部署与排障（人工晋升/编辑）
//   log/YYYY-MM.md 全自动收割的工作历史
//
// 纯函数 + 显式根目录：roles.ts（组装角色记忆包）和 project-memory.ts（写候选）都依赖它，
// 它自己不依赖 roles.ts / project-memory.ts / dispatch.ts，不会成环。
import { isStrictlyWithin } from "./path-within.ts";
import { existsSync, readFileSync, readdirSync, realpathSync } from "fs";
import { basename, dirname, join } from "path";
import type { Scope } from "./paths.ts";
import { extractReadmeCoreParts, minHits, pickRelevant, queryTokens, relevance, splitEntries, type ReadmeCoreParts } from "./memory-select.ts";
import { DEFAULT_STATUS_EXPIRE_DAYS, DEFAULT_STATUS_STALE_DAYS, parseProjectStatusDoc, type ParsedProjectStatus } from "./project-status-doc.ts";
import { cfg } from "./util.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";

/** 旧版收割建 README 时的占位行（保留识别兼容旧 vault 里成百上千份 README） */
export const LEGACY_PROJECT_README_PLACEHOLDER = "(项目当前状态、入口、未决问题——人和 AI 共同维护，这是项目唯一真相)";

/** 新建 README 骨架占位行（P3-03：对齐 README=定位/架构/陷阱、status.md=自动现状、decisions.md=决策 的新分工） */
export const PROJECT_README_PLACEHOLDER = "(项目定位、架构与入口——由人维护；当前进展由 status.md 自动更新，决策记入 decisions.md)";

const isAnyPlaceholder = (line: string) => {
  const t = line.trim();
  return t === PROJECT_README_PLACEHOLDER || t === LEGACY_PROJECT_README_PLACEHOLDER;
};

/** 新建项目 README 骨架：去掉易误导的空 ## 决策（决策统一走 decisions.md） */
export function projectReadmeSkeleton(slug: string, scope: Scope, date: string): string {
  return [
    "---", "type: project_memory", `project: ${slug}`, ...(scope ? [`scope: ${scope}`] : []), `updated_at: ${date}`, "---", "",
    `# ${slug}`, "",
    "## 定位与架构", PROJECT_README_PLACEHOLDER, "",
    "## 已知陷阱", "",
  ].join("\n");
}

/** 领域角色的虚拟项目 README（没有代码目录的那类活）。frontmatter 多一行 kind: domain。 */
export function domainReadme(name: string, slug: string, scope: Scope, description: string, date: string): string {
  return [
    "---", "type: project_memory", `project: ${slug}`, "kind: domain", ...(scope ? [`scope: ${scope}`] : []), `updated_at: ${date}`, "---", "",
    `# ${name}`, "",
    "## 定位与架构", description.trim() || PROJECT_README_PLACEHOLDER, "",
    "## 已知陷阱", "",
  ].join("\n");
}

export function isDomainReadme(text: string): boolean {
  const fm = text.match(/^---\n([\s\S]*?)\n---/);
  return !!fm && /^kind:\s*domain\s*$/m.test(fm[1]);
}

const stripFrontmatter = (t: string) => t.replace(/^---\n[\s\S]*?\n---\n?/, "");
const HIDDEN_MARK_RE = /\s*<!--\s*(?:auto|cand|src):[^\s>]+?\s*-->/g;

/** 只剩 frontmatter / 标题 / 占位行：注进去全是噪音 */
export function isSkeletonReadme(text: string): boolean {
  return stripFrontmatter(text).split("\n").every((l) => {
    const t = l.trim();
    return !t || t.startsWith("#") || isAnyPlaceholder(t);
  });
}

/** markdown 里「有没有实质条目」：顶格非标题非引导语的行 */
export function hasEntries(text: string): boolean {
  return stripFrontmatter(text).split("\n").some((raw) => raw.trim() && !/^\s/.test(raw) && !/^[>#]/.test(raw.trim()));
}

function cap(t: string, n: number): string {
  if (n <= 0) return "";
  return t.length > n ? t.slice(0, Math.max(0, n - 6)).trimEnd() + "\n…(截断)" : t;
}

function readText(file: string): string {
  try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
}

const LOG_FILE_RE = /^\d{4}-\d{2}\.md$/;
const DOC_FILE_RE = /^[^.][^/]*\.md$/;
export const CORE_DOCS = new Set(["README.md", "status.md", "decisions.md", "operations.md"]);

export interface LogEntry { month: string; head: string; problem: string; solution: string; failed: string }

/** 一个月度日志文件 → 条目（文件内按时间追加，返回时新的在前） */
export function parseLogEntries(month: string, text: string): LogEntry[] {
  const out: LogEntry[] = [];
  let cur: LogEntry | null = null;
  const field = (line: string, key: string) => {
    const m = line.match(new RegExp(`^-\\s*\\*\\*${key}\\*\\*\\s*[:：]\\s*(.*)$`));
    return m ? m[1].trim() : null;
  };
  for (const line of stripFrontmatter(text).split("\n")) {
    if (line.startsWith("## ")) {
      if (cur) out.push(cur);
      const parts = line.slice(3).split("|").map((s) => s.trim());
      const head = parts.length >= 3 ? `${parts[0]} ${parts.slice(2).join(" | ")}` : line.slice(3).trim();
      cur = { month, head, problem: "", solution: "", failed: "" };
      continue;
    }
    if (!cur) continue;
    cur.problem ||= field(line, "Problem") ?? "";
    cur.solution ||= field(line, "Solution") ?? "";
    cur.failed ||= field(line, "Failed attempt") ?? "";
  }
  if (cur) out.push(cur);
  return out.reverse();
}

const clip = (s: string, n: number) => (n <= 0 ? "" : s.length > n ? s.slice(0, Math.max(1, n - 1)).trimEnd() + "…" : s);

/** 最近 n 条工作日志的标题（新的在前） */
export function recentLogTitles(projectsBase: string, slug: string, n = 8): string[] {
  const dir = join(projectsBase, slug, "log");
  if (!isStrictlyWithin(projectsBase, dir) || !existsSync(dir)) return [];
  try {
    if (!isStrictlyWithin(realpathSync(projectsBase), realpathSync(dir))) return [];
  } catch { return []; }
  let months: string[] = [];
  try { months = readdirSync(dir).filter((f) => LOG_FILE_RE.test(f)).sort().reverse(); } catch { return []; }
  const out: string[] = [];
  for (const f of months.slice(0, 6)) {
    for (const e of parseLogEntries(f.slice(0, 7), readText(join(dir, f)))) {
      out.push(clip(e.head.replace(/^\d{1,2}:\d{2}\s+/, ""), 40));
      if (out.length >= n) return out;
    }
  }
  return out;
}

export interface ProjectKnowledgeBundle {
  dir: string;
  readme: string;
  readmeIsSkeleton: boolean;
  readmeParts: ReadmeCoreParts;
  status: ParsedProjectStatus | null;
  statusBody: string;
  staleDays: number;
  expireDays: number;
  decisions: string;
  operations: string;
  logMonths: string[];
  logEntries: LogEntry[];
  otherDocs: string[];
}

function configuredFreshnessThresholds(): { staleDays: number; expireDays: number } {
  const c = cfg.memory?.autoStatus;
  const staleDays = Number(c?.staleDays) > 0 ? Number(c.staleDays) : DEFAULT_STATUS_STALE_DAYS;
  const expireDays = Number(c?.expireDays) > staleDays ? Number(c.expireDays) : Math.max(staleDays + 1, DEFAULT_STATUS_EXPIRE_DAYS);
  return { staleDays, expireDays };
}

/** core 与 full 共用的统一项目知识读层（P0-07 叶文件软链校验 + status 身份核验 + 统一新鲜度阈值，P2-03） */
export function readProjectKnowledge(
  projectsBase: string,
  slug: string,
  opts: { nowMs?: number; staleDays?: number; expireDays?: number } = {},
): ProjectKnowledgeBundle | null {
  const safeDir = resolveSafeVaultPath(projectsBase, join(projectsBase, slug), { rejectSymlink: true });
  if (!safeDir.ok || !existsSync(safeDir.physical)) return null;
  const dir = safeDir.physical;
  const readLeaf = (rel: string): string => {
    const safe = resolveSafeVaultPath(dir, join(dir, rel), { rejectSymlink: true, mustBeMarkdown: true });
    if (!safe.ok || !existsSync(safe.physical)) return "";
    return readText(safe.physical);
  };

  const readme = readLeaf("README.md");
  const readmeIsSkeleton = !readme || isSkeletonReadme(readme);
  const readmeParts = readmeIsSkeleton ? { overview: "", legacyStatus: "", pitfalls: "" } : extractReadmeCoreParts(readme);

  const def = configuredFreshnessThresholds();
  const staleDays = opts.staleDays ?? def.staleDays;
  const expireDays = opts.expireDays ?? def.expireDays;

  const baseName = basename(projectsBase).toLowerCase();
  const parentName = basename(dirname(projectsBase)).toLowerCase();
  const expectedScope = baseName === "projects" && (parentName === "work" || parentName === "private") ? parentName : undefined;

  const statusRaw = readLeaf("status.md");
  const parsedStatus = statusRaw
    ? parseProjectStatusDoc(statusRaw, {
      nowMs: opts.nowMs,
      staleDays,
      expireDays,
      expectedProject: slug,
      ...(expectedScope !== undefined ? { expectedScope } : {}),
    })
    : null;
  // 校验 status.md 的 project / scope 身份，绝不把跨项目或跨 scope 的快照当作本项目的自动现状注入（P0-07）
  const statusIdentityOk = !!parsedStatus
    && parsedStatus.type === "project_status"
    && parsedStatus.project.toLowerCase() === slug.toLowerCase()
    && (expectedScope === undefined || parsedStatus.scope === expectedScope);
  const status = statusIdentityOk ? parsedStatus : null;
  const statusBody = status?.body
    ? status.body
      .replace(/^#\s+[^\n]*\n+/, "")
      .replace(/^>\s+[^\n]*\n+/m, "")
      .trim()
    : "";

  const decisions = readLeaf("decisions.md");
  const operations = readLeaf("operations.md");

  const safeLogDir = resolveSafeVaultPath(dir, join(dir, "log"), { rejectSymlink: true });
  const logMonths = safeLogDir.ok && existsSync(safeLogDir.physical)
    ? (() => { try { return readdirSync(safeLogDir.physical).filter((f) => LOG_FILE_RE.test(f)).sort().reverse(); } catch { return []; } })()
    : [];
  const logEntries = logMonths.slice(0, 6).flatMap((f) => parseLogEntries(f.slice(0, 7), readLeaf(join("log", f))));
  const otherDocs = (() => {
    try {
      return readdirSync(dir)
        .filter((f) => DOC_FILE_RE.test(f) && !CORE_DOCS.has(f) && resolveSafeVaultPath(dir, join(dir, f), { rejectSymlink: true, mustBeMarkdown: true }).ok)
        .sort();
    } catch { return []; }
  })();

  return { dir: join(projectsBase, slug), readme, readmeIsSkeleton, readmeParts, status, statusBody, staleDays, expireDays, decisions, operations, logMonths, logEntries, otherDocs };
}

function entryText(e: LogEntry): string {
  return [
    `- [${e.month} ${e.head}]`,
    ...(e.problem ? [`  问题：${clip(e.problem, 140)}`] : []),
    ...(e.solution ? [`  结论：${clip(e.solution, 240)}`] : []),
    ...(e.failed ? [`  踩坑：${clip(e.failed, 140)}`] : []),
  ].join("\n");
}

export interface DigestOptions {
  budget: number;
  label: string;
  pointer?: boolean;
  nowMs?: number;
}

/** 一个项目的全量记忆摘要（full 档 / chat 档），复用 readProjectKnowledge 统一读层 */
export function projectMemoryDigest(projectsBase: string, slug: string, opts: DigestOptions): string {
  const k = readProjectKnowledge(projectsBase, slug, { nowMs: opts.nowMs });
  if (!k) return "";

  const parts: string[] = [];
  let left = opts.budget;
  const take = (title: string, text: string, share: number) => {
    if (!text || left <= 0) return;
    const t = cap(text, Math.min(left, Math.floor(opts.budget * share)));
    if (!t) return;
    parts.push(title ? `#### ${title}\n${t}` : t);
    left -= t.length + title.length;
  };

  if (k.readme && !k.readmeIsSkeleton) take("", k.readme.replace(HIDDEN_MARK_RE, ""), 0.45);
  if (k.status && k.statusBody) {
    const staleTag = k.status.freshness === "expired" ? ` · 超 ${k.expireDays} 天未更新` : k.status.freshness === "stale" ? " · 可能过时" : "";
    take(`自动现状（截至 ${k.status.asOf || "近期"}${staleTag}）`, k.statusBody, 0.2);
  }
  const docBody = (t: string) => stripFrontmatter(t).trim().replace(/^#\s[^\n]*\n+/, "").replace(HIDDEN_MARK_RE, "");
  if (hasEntries(k.decisions)) take("项目决策", docBody(k.decisions), 0.2);
  if (hasEntries(k.operations)) take("部署与排障", docBody(k.operations), 0.15);

  const lines: string[] = [];
  let logLeft = left - 40;
  for (const e of k.logEntries) {
    const t = entryText(e);
    if (t.length > logLeft || lines.length >= 12) break;
    lines.push(t);
    logLeft -= t.length + 1;
  }
  if (lines.length) {
    parts.push(`#### 近期工作日志（log/，新的在前）\n${lines.join("\n")}`);
    left = logLeft;
  }

  if (k.otherDocs.length) {
    parts.push(`#### 其它文档\n${k.otherDocs.slice(0, 20).map((f) => `- ${f}`).join("\n")}${k.otherDocs.length > 20 ? `\n- …还有 ${k.otherDocs.length - 20} 份` : ""}`);
  }

  if (!parts.length) {
    if (!k.readme) return "";
    parts.push("（README 还是空模板，也还没有工作日志——这个项目的记忆是空的）");
  }
  if (opts.pointer) parts.push(`（完整记忆在 ${k.dir}/ ——log/ 按月归档；需要细节直接读，只读：结论写进最后的回复，别改这些文件）`);
  return `### ${opts.label}：${slug}\n${parts.join("\n\n")}`;
}

/**
 * 一个项目的「核心」记忆（P2-01 严格硬上限版，与 full 共享 readProjectKnowledge）：
 * 先预留标题、路径指针和已知陷阱保底额度，再在剩余预算内分配定位/现状/决策/排障/日志/目录，
 * 保证总长度严格 <= opts.budget 且已知陷阱永不被现状挤没。
 */
export function projectMemoryCore(
  projectsBase: string,
  slug: string,
  opts: { query: string; budget: number; label: string; secondary?: boolean; nowMs?: number; staleDays?: number; expireDays?: number },
): string {
  const k = readProjectKnowledge(projectsBase, slug, { nowMs: opts.nowMs, staleDays: opts.staleDays, expireDays: opts.expireDays });
  if (!k) return "";

  const tokens = queryTokens(opts.query);
  const header = `### ${opts.label}：${slug}`;
  const fullFooter = `（完整记忆在 ${k.dir}/ ——要细节就用 Read 按路径读，只读，别改这些文件）`;
  const hardBudget = Math.max(0, Math.floor(opts.budget));
  if (hardBudget <= 0) return "";
  const footer = header.length + fullFooter.length + 2 <= hardBudget
    ? fullFooter
    : clip(`（完整记忆在 ${k.dir}/）`, Math.max(0, hardBudget - header.length - 2));
  const scale = Math.max(0.35, hardBudget / 1200);

  // 先扣除固定开销（标题 + 底部路径指针），剩下的就是全部可用正文+目录预算
  let remaining = Math.max(0, hardBudget - header.length - (footer ? footer.length + 2 : 0) - 2);
  const index: string[] = [];

  // 1) 为主项目预先锁定「已知陷阱」独立保底额度（最多 min(180*scale, remaining)），绝不被任何前段挤没
  let pitfallBlock = "";
  const pitfallReserve = !opts.secondary && k.readmeParts.pitfalls
    ? Math.min(Math.floor(180 * scale), Math.max(60, Math.floor(remaining * 0.25)))
    : 0;
  remaining = Math.max(0, remaining - pitfallReserve);

  const partsBeforePitfall: string[] = [];
  const takeBudgeted = (heading: string, content: string, targetCap: number): string => {
    const budget = Math.min(targetCap, remaining - 2);
    if (!content || budget <= heading.length + 12) return "";
    const prefix = `${heading}\n`;
    const out = `${prefix}${clip(content, budget - prefix.length)}`;
    remaining = Math.max(0, remaining - out.length - 2);
    return out;
  };

  if (!opts.secondary) {
    // 2) README 定位与架构（150）
    const ov = takeBudgeted("**定位与架构**", k.readmeParts.overview, Math.floor(150 * scale));
    if (ov) partsBeforePitfall.push(ov);

    // 3) 自动现状 status.md（300；超 expireDays 退出常驻；无则兜底老 README ## 现状）
    if (k.status && k.statusBody) {
      if (k.status.freshness === "expired") {
        index.push(`status.md（截至 ${k.status.asOf}，已超过 ${k.expireDays} 天未更新）`);
      } else {
        const staleTag = k.status.freshness === "stale" ? " · 可能过时" : "";
        const st = takeBudgeted(`**当前现状（自动，截至 ${k.status.asOf || "近期"}${staleTag}）**`, k.statusBody, Math.floor(300 * scale));
        if (st) partsBeforePitfall.push(st);
      }
    } else if (k.readmeParts.legacyStatus) {
      const st = takeBudgeted("**现状**", k.readmeParts.legacyStatus, Math.floor(300 * scale));
      if (st) partsBeforePitfall.push(st);
    }

    // 4) 兑现已锁定的已知陷阱保底额度（若还有富余预算可小幅回补最多 80 字）
    if (k.readmeParts.pitfalls && pitfallReserve > 0) {
      const bonus = Math.min(Math.floor(80 * scale), Math.max(0, remaining - Math.floor(320 * scale)));
      const totalPitBudget = pitfallReserve + bonus;
      const prefix = "**已知陷阱**\n";
      pitfallBlock = `${prefix}${clip(k.readmeParts.pitfalls, Math.max(24, totalPitBudget - prefix.length))}`;
      const extraUsed = Math.max(0, pitfallBlock.length + 2 - pitfallReserve);
      remaining = Math.max(0, remaining - extraUsed);
    }
  }

  const parts: string[] = [...partsBeforePitfall, ...(pitfallBlock ? [pitfallBlock] : [])];

  // 5) 预留目录行最小预算（避免目录把总字数撑爆 hardBudget）
  const minIndexReserve = Math.min(110, Math.floor(remaining * 0.25));
  let dynamicLeft = Math.max(0, remaining - minIndexReserve);

  // 6) 项目决策（基础 260 + 可回补富余）与部署排障（基础 120）
  const pickDoc = (file: string, raw: string, title: string, shareCap: number) => {
    if (!hasEntries(raw)) return;
    const entries = splitEntries(stripFrontmatter(raw).replace(/^#\s[^\n]*\n+/, ""));
    const headerOverhead = title.length + 18;
    const docCap = Math.min(shareCap, Math.max(0, dynamicLeft - headerOverhead));
    if (docCap < 40) {
      index.push(`${file}（${entries.length} 条）`);
      return;
    }
    const { picked, rest } = pickRelevant(entries, tokens, docCap, 4);
    if (picked.length) {
      const block = `**${title}（相关的 ${picked.length} 条）**\n${picked.join("\n")}`;
      if (block.length + 2 <= dynamicLeft) {
        parts.push(block);
        dynamicLeft = Math.max(0, dynamicLeft - block.length - 2);
      } else {
        index.push(`${file}（${entries.length} 条）`);
        return;
      }
    }
    if (rest) index.push(`${file}（${picked.length ? "另有 " : ""}${rest} 条）`);
  };

  const decCap = opts.secondary ? Math.min(280, dynamicLeft) : Math.min(Math.floor(340 * scale), Math.max(Math.floor(260 * scale), dynamicLeft - Math.floor(140 * scale)));
  pickDoc("decisions.md", k.decisions, "项目决策", decCap);
  pickDoc("operations.md", k.operations, "部署与排障", opts.secondary ? 160 : Math.floor(120 * scale));

  // 7) 近期相关日志（严格装进剩余动态预算）
  const need = minHits(tokens);
  const hits = k.logEntries
    .map((e, i) => ({ e, i, s: relevance(`${e.head} ${e.problem ?? ""} ${e.solution ?? ""} ${e.failed ?? ""}`, tokens) }))
    .filter((x) => x.s >= need)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .slice(0, 2);

  if (hits.length && dynamicLeft >= 80) {
    const logPrefix = "**相关工作日志**\n";
    const logLines = hits.map(({ e }) => `- [${e.month} ${e.head}]${e.problem ? ` 问题：${clip(e.problem, 60)}` : ""}${e.solution ? ` 结论：${clip(e.solution, 90)}` : ""}${e.failed ? ` 踩坑：${clip(e.failed, 60)}` : ""}`);
    const bodyCap = dynamicLeft - logPrefix.length - 2;
    if (bodyCap >= 50) {
      const block = `${logPrefix}${clip(logLines.join("\n"), bodyCap)}`;
      parts.push(block);
      dynamicLeft = Math.max(0, dynamicLeft - block.length - 2);
    }
  }

  if (k.logMonths.length) {
    index.push(`log/（${k.logMonths.slice(0, 3).join("、")}${k.logMonths.length > 3 ? " 等" : ""}，近半年 ${k.logEntries.length} 条）`);
  }
  if (k.otherDocs.length) {
    index.push(`其它文档：${k.otherDocs.slice(0, 6).join("、")}${k.otherDocs.length > 6 ? ` 等 ${k.otherDocs.length} 份` : ""}`);
  }

  if (opts.secondary && !parts.length) {
    const rawFallback = `${header}\n（和这件事没找到相关的记录；完整记忆在 ${k.dir}/，需要时用 Read 读）`;
    return rawFallback.length <= hardBudget ? rawFallback : clip(rawFallback, hardBudget);
  }
  if (!parts.length && !index.length) return "";

  // 8) 严格按剩余字节组装目录行，保证整段输出 <= opts.budget（P2-01）
  const tailParts = footer ? [...parts, footer] : [...parts];
  const baseWithFooter = `${header}\n${tailParts.join("\n\n")}`;
  const indexBudget = hardBudget - baseWithFooter.length - 2;
  if (index.length && indexBudget >= 24) {
    const idxPrefix = "**没带进来的**：";
    const idxBody = clip(index.join("；"), Math.max(10, indexBudget - idxPrefix.length));
    parts.push(`${idxPrefix}${idxBody}`);
  }

  if (footer) parts.push(footer);
  const finalOut = `${header}\n${parts.join("\n\n")}`;
  return finalOut.length <= hardBudget ? finalOut : clip(finalOut, hardBudget);
}

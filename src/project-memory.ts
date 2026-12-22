import { writeFileAtomic } from "./fs-durable.ts";
// 项目知识层：<scope>/projects/<slug>/ 是项目的知识根目录：
//   README.md      人工维护的定位、架构与已知陷阱（section-aware 写入 ## 已知陷阱）
//   status.md      系统基于主干提交与收割记录自动维护的当前现状快照（managed: true）
//   decisions.md   项目决策（本人可验证第一人称决策自动记入可撤销 + 人工晋升）
//   operations.md  部署与排障（人工晋升/编辑）
//   _candidates/   人工待审候选池
//
// 三条硬约束（与 roles.ts 同源）：
//   1. scope 物理隔离——项目候选只落在调用方给定 scope 的 projects/ 下；
//   2. 物理路径白名单——统一从规范化真实 VAULT_ROOT 逐层校验，严禁 vault 内符号链接越界；
//   3. 人工晋升门——LLM/对话只能写 _candidates/，正式 markdown 只有人点晋升才被写入
//      （红线 4 例外仅限：单条同项目本人开发记录全段证据验证通过且无冲突的项目决策 → decisions.md；确定性自动现状 → 独立 status.md）。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { projectDir, type Scope } from "./paths.ts";
import { LEGACY_PROJECT_README_PLACEHOLDER, PROJECT_README_PLACEHOLDER, projectReadmeSkeleton } from "./project-knowledge.ts";
import { activeVault, type Fail, type Result } from "./roles.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";
import { fmt, log } from "./util.ts";

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CANDIDATE_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 1000, MAX_EVIDENCE = 2000, MAX_CANDIDATES = 200;

/** 剥离用户/模型输入里伪造的内部保留 HTML 注释标记（防 P1-02 标记注入误判） */
export const RESERVED_MARKER_RE = /<!--\s*(?:auto|cand|src):[\s\S]*?-->/gi;
export function stripReservedMarkers(s: string): string {
  return String(s ?? "").replace(RESERVED_MARKER_RE, "").trim();
}

/** 项目正式记忆的晋升目标白名单：
 *  decisions → decisions.md；operations → operations.md；pitfalls → README.md ## 已知陷阱。 */
export const PROJECT_PROMOTE_TARGETS = ["decisions", "operations", "pitfalls"] as const;
export type ProjectPromoteTarget = typeof PROJECT_PROMOTE_TARGETS[number];

/** 过渡兼容旧客户端/脚本传 "README" → 安全插入 README.md ## 现状（绝不静默转 pitfalls） */
export const LEGACY_PROJECT_PROMOTE_TARGETS = ["README"] as const;
export type AcceptedProjectPromoteTarget = ProjectPromoteTarget | (typeof LEGACY_PROJECT_PROMOTE_TARGETS)[number];

const TARGET_TITLE: Record<AcceptedProjectPromoteTarget, string> = {
  decisions: "项目决策",
  operations: "部署与排障",
  pitfalls: "已知陷阱",
  README: "项目现状",
};

export const PROJECT_CANDIDATE_KINDS = ["decision", "operations", "pitfall", "note"] as const;
export const PROJECT_CANDIDATE_SOURCE_TYPES = ["daily_extract", "collaboration", "chat", "manual", "onboarding"] as const;

export interface ProjectCandidate {
  id: string;
  project: string;
  scope: Scope;
  text: string;
  evidence: string;
  sourceChat: string;
  sourceRole: string;
  createdAt: string;
  /** 候选说的事发生在哪天（YYYY-MM-DD）：显式 sourceDate → digest:YYYY-MM-DD → 入库日期 */
  sourceDate: string;
  status: string;
  /** 可选分类元数据（旧候选文件未写时省略） */
  kind?: string;
  sourceType?: string;
  sourceId?: string;
  /** 列表读取时动态计算：与已有决策冲突或完全一致时给出提示（绝不自动删除冲突项） */
  conflictsWith?: string;
  conflictReason?: string;
  /** exact = 完全一致的重复；conflict = 疑似口径/数值/开关冲突 */
  conflictKind?: "exact" | "conflict";
}

export interface ConflictedCandidateItem {
  id: string;
  text: string;
  existing: string;
  reason: string;
}

export type ProjectFail = Fail & {
  partial?: boolean;
  target?: string;
  dest?: string;
  section?: string;
  accepted?: number;
  duplicates?: number;
  conflicted?: ConflictedCandidateItem[];
  missing?: string[];
};

const fail = (code: Fail["code"], msg: string, extra?: Partial<ProjectFail>): ProjectFail => ({ ok: false, code, msg, ...extra });

/** 来源日期：显式 YYYY-MM-DD → digest:YYYY-MM-DD → 入库那天（本地时区） */
export function candidateSourceDate(sourceChat: string, createdAt: string, explicit?: string): string {
  const exp = String(explicit ?? "").trim();
  if (DATE_RE.test(exp)) return exp;
  const d = sourceChat.match(/^digest:(\d{4}-\d{2}-\d{2})$/)?.[1];
  if (d) return d;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? fmt(new Date(t), "date") : "";
}

/** 回填进来的旧账：来源日期比入库早 7 天以上 */
export const BACKFILL_LAG_DAYS = 7;
export function isBackfilledCandidate(c: Pick<ProjectCandidate, "sourceDate" | "createdAt">): boolean {
  const src = Date.parse(`${c.sourceDate}T00:00:00`), at = Date.parse(c.createdAt);
  return Number.isFinite(src) && Number.isFinite(at) && at - src > BACKFILL_LAG_DAYS * 86_400_000;
}

const isFail = (v: unknown): v is Fail => !!v && (v as any).ok === false;
const len = (s: string) => [...s].length;

/** 项目目录 + 完整物理边界守卫（P0-07）：
 *  从规范化真实 VAULT_ROOT 逐层复核 scope → projects → slug，严禁任何一层符号链接重定向。 */
function projectHome(slug: string, scope: Scope): { ok: true; dir: string } | Fail {
  const s = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { root, scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const dir = projectDir(s, scope, root);
  if (!existsSync(dir)) {
    // 悬空软链也要明确按软链拦截而非静默 404
    const chk = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
    if (!chk.ok) return fail("invalid", `项目 ${s} 目录非法：${chk.msg}`);
    return fail("not_found", `vault 里没有项目 ${s}（${scope ? scope + "/" : ""}projects/${s}/ 不存在）`);
  }
  const safe = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
  if (!safe.ok) {
    log(`project-memory: 拒绝 ${s}——${safe.msg}`);
    return fail("invalid", `项目 ${s} 的目录是指向 vault 之外或含软链的路径，拒绝写入（项目记忆只住 vault）`);
  }
  return { ok: true, dir: safe.physical };
}

/** 给自动角色用：项目目录不存在就建出 README 骨架，已存在一律不碰。 */
export function ensureProjectHome(slug: string, scope: Scope, initialReadme?: string): { ok: true; dir: string; created: boolean } | Fail {
  const s = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { root, scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const dir = projectDir(s, scope, root);
  const safe = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
  if (!safe.ok) return fail("invalid", safe.msg);
  if (existsSync(dir)) {
    const home = projectHome(s, scope);
    return isFail(home) ? home : { ok: true, dir: home.dir, created: false };
  }
  try {
    mkdirSync(join(safe.physical, "log"), { recursive: true });
    writeFileSync(join(safe.physical, "README.md"), initialReadme ?? projectReadmeSkeleton(s, scope, fmt(new Date(), "date")), { flag: "wx" });
  } catch (e: any) {
    if (e?.code !== "EEXIST") return fail("conflict", `建项目目录失败：${String(e).slice(0, 120)}`);
  }
  log(`project-memory: 建了项目骨架 ${scope ? scope + "/" : ""}${s}/（自动角色）`);
  return { ok: true, dir: safe.physical, created: true };
}

function safeCandidatesDir(projectHomeDir: string): string | null {
  const { root } = activeVault();
  const dir = join(projectHomeDir, "_candidates");
  const safe = resolveSafeVaultPath(root, dir, { rejectSymlink: true });
  return safe.ok ? safe.physical : null;
}

/** 候选文件物理安全路径：id 白名单 + _candidates 与目标文件均不允许软链或越出真实 vaultRoot */
function candidateFile(dir: string, _scope: Scope, cid: string): string | null {
  if (!CANDIDATE_ID_RE.test(cid)) return null;
  const cdir = safeCandidatesDir(dir);
  if (!cdir) return null;
  const { root } = activeVault();
  const safe = resolveSafeVaultPath(root, join(cdir, `${cid}.md`), { rejectSymlink: true, mustBeMarkdown: true });
  return safe.ok ? safe.physical : null;
}

const cleanToken = (v: unknown, max = 64) => String(v ?? "").trim().slice(0, max).replace(/[^\w.:/@-]/g, "");

export interface CreateProjectCandidateInput {
  text?: string;
  evidence?: string;
  sourceChatId?: string;
  sourceRoleId?: string;
  kind?: string;
  sourceType?: string;
  sourceDate?: string;
  sourceId?: string;
}

export function createProjectCandidate(
  slug: string,
  scope: Scope,
  input: CreateProjectCandidateInput,
  internal?: { candidateId: string },
): Result<{ candidate: ProjectCandidate; deduplicated?: boolean }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();

  const text = stripReservedMarkers(String(input?.text ?? "")).trim();
  if (!text) return fail("invalid", "候选内容为空");
  if (len(text) > MAX_TEXT) return fail("invalid", `候选内容最多 ${MAX_TEXT} 字`);
  const evidence = stripReservedMarkers(String(input?.evidence ?? "")).trim().slice(0, MAX_EVIDENCE);
  const clean = (v: unknown) => String(v ?? "").trim().slice(0, 64).replace(/[^\w.:-]/g, "") || "-";
  const sourceChat = clean(input?.sourceChatId);
  const sourceRole = clean(input?.sourceRoleId);
  const rawKind = String(input?.kind ?? "").trim().toLowerCase();
  const kind = (PROJECT_CANDIDATE_KINDS as readonly string[]).includes(rawKind) ? rawKind : "";
  const rawSourceType = String(input?.sourceType ?? "").trim().toLowerCase();
  const sourceType = (PROJECT_CANDIDATE_SOURCE_TYPES as readonly string[]).includes(rawSourceType) ? rawSourceType : "";
  const explicitDate = DATE_RE.test(String(input?.sourceDate ?? "").trim()) ? String(input?.sourceDate).trim() : "";
  let sourceId = cleanToken(input?.sourceId, 96);

  const dir = safeCandidatesDir(home.dir);
  if (!dir) return fail("invalid", "候选目录路径非法或包含符号链接");

  // 服务端统一精确判重（P0-04）：
  // 只有规范化精确全文完全一致（保留小数点/负号等语义字符）时才幂等复用；
  // 若 sourceId 相同但正文不同，绝不吞掉新候选——清掉冲突的 sourceId 单独入池交人判断。
  if (!internal && existsSync(dir)) {
    const targetExact = normExactText(text);
    let sourceIdCollidedWithDifferentText = false;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".md")) continue;
      const existingCid = f.slice(0, -3);
      if (!CANDIDATE_ID_RE.test(existingCid)) continue;
      const ef = candidateFile(home.dir, scope, existingCid);
      if (!ef) continue;
      try {
        const existing = parseCandidate(existingCid, project, scope, readFileSync(ef, "utf8"));
        const sameText = !!targetExact && normExactText(existing.text) === targetExact;
        if (sameText) {
          log(`project-memory: dedup candidate ${scope ? scope + "/" : ""}${project}/${existing.id}`);
          return { ok: true, candidate: existing, deduplicated: true };
        }
        if (sourceId && existing.sourceId && existing.sourceId === sourceId) {
          sourceIdCollidedWithDifferentText = true;
        }
      } catch { /* 跳过损坏文件 */ }
    }
    if (sourceIdCollidedWithDifferentText) {
      sourceId = ""; // 避免同 sourceId 挂在两条不同正文上
    }
  }

  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).filter((f) => f.endsWith(".md")).length >= MAX_CANDIDATES) {
    return fail("conflict", `项目 ${project} 的候选已达上限 ${MAX_CANDIDATES} 条，先晋升或丢弃一些`);
  }

  const createdAt = new Date().toISOString();
  const day = fmt(new Date(), "date").replaceAll("-", "");
  let cid = "", file = "";
  for (let i = 0; i < 20 && !file; i++) {
    cid = `${day}-${Math.random().toString(36).slice(2, 8)}`;
    const f = candidateFile(home.dir, scope, cid);
    if (f && !existsSync(f)) file = f;
  }
  if (internal) {
    cid = internal.candidateId; file = candidateFile(home.dir, scope, cid) || "";
    if (!file || existsSync(file)) return fail("conflict", "稳定候选标识无效或已发行，不重复创建");
  }
  if (!file) return fail("conflict", "候选 id 生成失败，请重试");

  const resolvedSourceDate = candidateSourceDate(sourceChat, createdAt, explicitDate);
  writeFileAtomic(file, [
    "---",
    `project: ${project}`,
    `source_chat: ${sourceChat}`,
    `source_role: ${sourceRole}`,
    ...(kind ? [`kind: ${kind}`] : []),
    ...(sourceType ? [`source_type: ${sourceType}`] : []),
    ...(explicitDate ? [`source_date: ${explicitDate}`] : []),
    ...(sourceId ? [`source_id: ${sourceId}`] : []),
    `created_at: ${createdAt}`,
    "status: pending",
    "---",
    "",
    text,
    "",
    ...(evidence ? [`> 证据：${evidence}`, ""] : []),
  ].join("\n"), { mode: 0o600 });
  log(`project-memory: candidate ${scope ? scope + "/" : ""}${project}/${cid}（待人工晋升）`);
  const candidate: ProjectCandidate = {
    id: cid, project, scope, text, evidence, sourceChat, sourceRole, createdAt,
    sourceDate: resolvedSourceDate, status: "pending",
    ...(kind ? { kind } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(sourceId ? { sourceId } : {}),
  };
  return { ok: true, candidate };
}

function parseCandidate(cid: string, project: string, scope: Scope, raw: string): ProjectCandidate {
  const m = raw.replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = new Map<string, string>();
  for (const line of (m?.[1] || "").split("\n")) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (kv) fm.set(kv[1], kv[2].trim());
  }
  const body = raw.replace(/\r\n/g, "\n").slice(m?.[0].length || 0).trim();
  const ev = body.match(/^>\s*证据：([\s\S]*)$/m);
  const sourceChat = fm.get("source_chat") || "-", createdAt = fm.get("created_at") || "";
  const kind = fm.get("kind") || "";
  const sourceType = fm.get("source_type") || "";
  const sourceId = fm.get("source_id") || "";
  const explicitDate = fm.get("source_date") || "";
  return {
    id: cid,
    project: fm.get("project") || project,
    scope,
    text: (ev ? body.slice(0, ev.index).trim() : body).slice(0, MAX_TEXT * 2),
    evidence: (ev?.[1] || "").trim().slice(0, MAX_EVIDENCE),
    sourceChat,
    sourceRole: fm.get("source_role") || "-",
    createdAt,
    sourceDate: candidateSourceDate(sourceChat, createdAt, explicitDate),
    status: fm.get("status") || "pending",
    ...(kind ? { kind } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(sourceId ? { sourceId } : {}),
  };
}

export function listProjectCandidates(slug: string, scope: Scope): Result<{ candidates: ProjectCandidate[] }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const dir = safeCandidatesDir(home.dir);
  if (!dir || !existsSync(dir)) return { ok: true, candidates: [] };
  const existing = existingDecisionEntries(home.dir);
  const out: ProjectCandidate[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const cid = f.slice(0, -3);
    if (!CANDIDATE_ID_RE.test(cid)) { log(`project-memory: 跳过异常候选文件 ${project}/${f}`); continue; }
    const cf = candidateFile(home.dir, scope, cid);
    if (!cf) { log(`project-memory: 跳过越界/软链候选文件 ${project}/${f}`); continue; }
    try {
      const cand = parseCandidate(cid, project, scope, readFileSync(cf, "utf8"));
      const match = matchAgainstDecisions(existing, cand.text, cand.sourceId);
      if (match) {
        cand.conflictsWith = match.existing.slice(0, 120);
        cand.conflictReason = match.kind === "exact" ? "与已有决策完全一致" : match.reason;
        cand.conflictKind = match.kind;
      }
      out.push(cand);
    } catch (e) { log(`project-memory: 候选读取失败 ${project}/${f}: ${e}`); }
  }
  return { ok: true, candidates: out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) };
}

// ---- 安全 Markdown 章节插入与 frontmatter 维护（P1-02 / P1-03）----

/** 检查并解析 frontmatter 行区间；遇到未闭合 frontmatter 明确拒绝 */
function parseFrontmatterLines(lines: string[]): { ok: true; endIdx: number } | Fail {
  if (lines[0] !== "---") return { ok: true, endIdx: -1 };
  const close = lines.indexOf("---", 1);
  if (close < 0) return fail("conflict", "Markdown frontmatter 未闭合（缺少结束 ---），拒绝自动改写，请先手工修复");
  return { ok: true, endIdx: close };
}

/** 仅原地更新 frontmatter 的 updated_at 行，不改写其他行与正文 */
export function bumpFrontmatterDate(raw: string, date: string): string {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  if (lines[0] !== "---") return raw;
  const close = lines.indexOf("---", 1);
  if (close < 0) return raw;
  const idx = lines.findIndex((l, i) => i > 0 && i < close && /^updated_at\s*:/.test(l));
  if (idx >= 0) lines[idx] = `updated_at: ${date}`;
  else lines.splice(close, 0, `updated_at: ${date}`);
  return lines.join(eol);
}

/** 在给定行区间内（跳过代码围栏）精确查找正式条目末尾的 <!-- cand:<cid> --> 标记（P1-02） */
function findBulletByCandidateId(
  lines: string[],
  startLine: number,
  endLine: number,
  cid: string,
): { found: false } | { found: true; bulletText: string } {
  let fenceChar = "", fenceLen = 0;
  const candTagRe = new RegExp(`<!--\\s*cand:${cid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-->(?:\\s*<!--\\s*src:[^\\s>]+?\\s*-->)?\\s*$`);
  for (let i = startLine; i < endLine; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    if (/^(?:[-*]|\d+\.)\s+/.test(lines[i]) && candTagRe.test(lines[i])) {
      const text = lines[i].replace(/^(?:[-*]|\d+\.)\s+/, "").replace(ALL_MARKS_RE, "").trim();
      return { found: true, bulletText: text };
    }
  }
  return { found: false };
}

/** 在 Markdown 指定二级章节内安全插入条目（P1-02 / P1-03）：
 *  - 跳过 YAML frontmatter 与代码块围栏（``` / ~~~），若 frontmatter 或代码围栏未闭合直接拒绝；
 *  - 支持标准 Markdown 允许的 0-3 空格缩进 ATX 标题；
 *  - 主标题与兼容别名统一查歧义（同时存在「## 已知陷阱」与「## 陷阱」也会显式拒绝）；
 *  - 仅在目标章节内校验 candId 幂等标记（绑定正文一致性：同 ID 不同正文直接报 conflict）；
 *  - 仅原地修改 updated_at 与目标区间，绝不改写非目标区域或破坏原换行风格。 */
export function insertIntoMarkdownSection(
  raw: string,
  opts: {
    headings: readonly string[];
    defaultHeading: string;
    entry: string;
    date: string;
    stripPlaceholder?: boolean;
    candidateId?: string;
    expectedText?: string;
  },
): { ok: true; content: string; alreadyPresent: boolean } | Fail {
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const fm = parseFrontmatterLines(lines);
  if (isFail(fm)) return fm;
  const startIdx = fm.endIdx >= 0 ? fm.endIdx + 1 : 0;

  let fenceChar = "", fenceLen = 0;
  const headingsFound: Array<{ line: number; level: number; title: string }> = [];
  for (let i = startIdx; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    const hm = lines[i].match(/^ {0,3}(#{1,6})\s+(.+?)\s*$/);
    if (hm) headingsFound.push({ line: i, level: hm[1].length, title: hm[2].replace(/\s+#+\s*$/, "").trim() });
  }

  if (fenceChar) {
    return fail("conflict", "README.md 存在未闭合的代码块围栏，拒绝自动插入，请先手工修复");
  }

  const matchesTitle = (title: string, target: string) =>
    title === target || new RegExp(`^${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|[（(·:：-])`).test(title);

  // 主标题与所有别名联合检查歧义：超过 1 个即拒绝
  const allMatches = headingsFound.filter((h) => h.level === 2 && opts.headings.some((t) => matchesTitle(h.title, t)));
  if (allMatches.length > 1) {
    return fail("conflict", `README.md 存在 ${allMatches.length} 个语义重复的目标章节（${allMatches.map((x) => `## ${x.title}`).join(" / ")}），无法安全确定插入位置，请先手工整理`);
  }
  const targetHit = allMatches[0] ?? null;

  // P1-B：仅在目标章节已存在时在其区间内检查 structured candId 幂等标记；目标章节不存在时绝不跨章节误判
  const nextPeer = targetHit ? headingsFound.find((h) => h.line > targetHit.line && h.level <= targetHit.level) : undefined;
  if (targetHit && opts.candidateId) {
    const checkStart = targetHit.line + 1;
    const checkEnd = nextPeer ? nextPeer.line : lines.length;
    const hit = findBulletByCandidateId(lines, checkStart, checkEnd, opts.candidateId);
    if (hit.found) {
      if (opts.expectedText && normExactText(hit.bulletText) !== normExactText(opts.expectedText)) {
        return fail("conflict", `目标章节内已存在同 ID（${opts.candidateId}）但正文不同的条目，拒绝静默删除候选`);
      }
      return { ok: true, content: raw, alreadyPresent: true };
    }
  }

  const entryLinesArr = opts.entry.replace(/\r\n/g, "\n").trimEnd().split("\n");
  let nextLines: string[];

  if (!targetHit) {
    // 原样保留原文档所有行，仅在末尾去掉尾部空行后追加新章节
    const base = [...lines];
    while (base.length > 0 && base[base.length - 1] === "") base.pop();
    nextLines = [...base, ...(base.length ? [""] : []), `## ${opts.defaultHeading}`, "", ...entryLinesArr, ""];
  } else {
    const secStart = targetHit.line + 1;
    const secEnd = nextPeer ? nextPeer.line : lines.length;
    const secLines = lines.slice(secStart, secEnd);
    const filtered = opts.stripPlaceholder
      ? secLines.filter((l) => {
        const t = l.trim();
        return t !== PROJECT_README_PLACEHOLDER && t !== LEGACY_PROJECT_README_PLACEHOLDER;
      })
      : secLines;
    let trimEnd = filtered.length;
    while (trimEnd > 0 && !filtered[trimEnd - 1].trim()) trimEnd--;
    const headPart = lines.slice(0, secStart);
    const existingBody = filtered.slice(0, trimEnd);
    const tailPart = lines.slice(secEnd);
    nextLines = [
      ...headPart,
      ...(existingBody.length ? [...existingBody, ""] : []),
      ...entryLinesArr,
      ...(tailPart.length ? ["", ...tailPart] : [""]),
    ];
  }

  // 原地仅更新 frontmatter 的 updated_at（如果存在 frontmatter）
  if (fm.endIdx >= 0) {
    const updIdx = nextLines.findIndex((l, i) => i > 0 && i < fm.endIdx && /^updated_at\s*:/.test(l));
    if (updIdx >= 0) nextLines[updIdx] = `updated_at: ${opts.date}`;
    else nextLines.splice(fm.endIdx, 0, `updated_at: ${opts.date}`);
  }
  const content = nextLines.join(eol);
  return { ok: true, content: content.endsWith(eol) ? content : content + eol, alreadyPresent: false };
}

/** 人工晋升：候选内容写入项目正式 markdown，然后删掉候选文件。 */
export function promoteProjectCandidate(
  slug: string,
  scope: Scope,
  candidateId: string,
  target: string,
): Result<{ target: string; dest: string; section?: string; deprecated?: boolean; msg: string }> | ProjectFail {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const allowed: readonly string[] = [...PROJECT_PROMOTE_TARGETS, ...LEGACY_PROJECT_PROMOTE_TARGETS];
  if (!allowed.includes(target)) {
    return fail("invalid", `晋升目标只能是 ${PROJECT_PROMOTE_TARGETS.join("/")}`);
  }
  const cid = String(candidateId || "");
  const src = candidateFile(home.dir, scope, cid);
  if (!src) return fail("invalid", "候选 id 不合法");
  if (!existsSync(src)) return fail("not_found", "候选不存在（可能已被晋升或丢弃）");

  const cand = parseCandidate(cid, project, scope, readFileSync(src, "utf8"));
  const cleanText = stripReservedMarkers(cand.text);
  const cleanEvidence = stripReservedMarkers(cand.evidence);
  const date = fmt(new Date(), "date");
  const sourceLabel = cand.sourceChat.startsWith("digest:")
    ? `日报 ${cand.sourceDate}`
    : `对话 ${cand.sourceChat}${cand.sourceRole !== "-" ? ` · 角色 ${cand.sourceRole}` : ""}`;
  const entry = entryLines(cleanText, `${sourceLabel} · 晋升于 ${date}`, cleanEvidence, { candId: cid, sourceId: cand.sourceId });

  let destLabel = `${project}/${target}.md`;
  let section: string | undefined;
  let deprecated = false;
  let wrote: Fail | null = null;

  if (target === "pitfalls" || target === "README") {
    destLabel = `${project}/README.md`;
    section = target === "pitfalls" ? "已知陷阱" : "现状";
    deprecated = target === "README";
    const { root } = activeVault();
    const safeDest = resolveSafeVaultPath(root, join(home.dir, "README.md"), { rejectSymlink: true, mustBeMarkdown: true });
    if (!safeDest.ok) return fail("invalid", safeDest.msg);
    const current = existsSync(safeDest.physical) ? readFileSync(safeDest.physical, "utf8") : projectReadmeSkeleton(project, scope, date);
    const inserted = insertIntoMarkdownSection(current, {
      headings: target === "pitfalls" ? ["已知陷阱", "陷阱", "注意事项"] : ["现状", "当前状态"],
      defaultHeading: section,
      entry,
      date,
      stripPlaceholder: target === "README",
      candidateId: cid,
      expectedText: cleanText,
    });
    if (isFail(inserted)) return inserted;
    if (!inserted.alreadyPresent) {
      wrote = writeAtomic(safeDest.physical, inserted.content, destLabel);
    }
  } else {
    wrote = appendToProjectDoc(home.dir, project, scope, target as "decisions" | "operations", entry, { candidateId: cid, expectedText: cleanText });
  }

  if (wrote) return { ...wrote, msg: wrote.msg.replace("（可重试）", "（候选还在，可重试）") };

  try {
    rmSync(src);
  } catch (e) {
    log(`project-memory: 候选删除失败 ${project}/${cid}: ${e}`);
    return fail(
      "conflict",
      `内容已写入 ${destLabel}${section ? `（## ${section}）` : ""}，但候选文件删除失败（${String(e).slice(0, 80)}）——请重试或手动丢弃（已加防重标记，重试不会重复写入）`,
      { partial: true, target, dest: destLabel, section },
    );
  }

  log(`project-memory: promoted ${scope ? scope + "/" : ""}${project}/${cid} → ${destLabel}${section ? ` ## ${section}` : ""}`);
  const msg = deprecated
    ? `已晋升到 ${destLabel}（## 现状，旧目标 README 已弃用，建议改用已知陷阱或自动现状）`
    : section
      ? `已晋升到 ${destLabel}（## ${section}）`
      : `已晋升到 ${destLabel}`;
  return { ok: true, target, dest: destLabel, ...(section ? { section } : {}), ...(deprecated ? { deprecated: true } : {}), msg };
}

/** 丢弃候选：也是人工动作，删完就没了（正式记忆没被碰过） */
export function dismissProjectCandidate(slug: string, scope: Scope, candidateId: string): Result<{ msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const f = candidateFile(home.dir, scope, String(candidateId || ""));
  if (!f) return fail("invalid", "候选 id 不合法");
  if (!existsSync(f)) return fail("not_found", "候选不存在（可能已被晋升或丢弃）");
  rmSync(f);
  log(`project-memory: dismissed ${scope ? scope + "/" : ""}${String(slug).toLowerCase()}/${candidateId}`);
  return { ok: true, msg: "已丢弃" };
}

/** 批量丢弃：先全部校验，再动手；已经不在的如实报回来 */
export const MAX_BATCH_DISMISS = 200;
export function dismissProjectCandidates(slug: string, scope: Scope, ids: unknown): Result<{ dismissed: number; missing: string[]; msg: string }> {
  if (!Array.isArray(ids) || !ids.length) return fail("invalid", "没有选中任何候选");
  if (ids.length > MAX_BATCH_DISMISS) return fail("invalid", `一次最多丢弃 ${MAX_BATCH_DISMISS} 条`);
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const files: Array<{ cid: string; f: string }> = [];
  for (const id of ids) {
    const cid = String(id ?? "");
    const f = candidateFile(home.dir, scope, cid);
    if (!f) return fail("invalid", `候选 id 不合法：${cid.slice(0, 40)}`);
    files.push({ cid, f });
  }
  let dismissed = 0;
  const missing: string[] = [];
  for (const { cid, f } of files) {
    if (!existsSync(f)) { missing.push(cid); continue; }
    try {
      rmSync(f);
      dismissed++;
    } catch (e) {
      return fail(
        "conflict",
        `丢弃候选 ${cid} 失败（${String(e).slice(0, 80)}）——已丢弃 ${dismissed} 条，其余候选仍在`,
        { partial: dismissed > 0, missing },
      );
    }
  }
  const project = String(slug).toLowerCase();
  log(`project-memory: dismissed ${scope ? scope + "/" : ""}${project} ×${dismissed}（批量${missing.length ? `，${missing.length} 条已不在` : ""}）`);
  if (!dismissed) return fail("not_found", "选中的候选都已不在（可能已被晋升或丢弃）");
  return { ok: true, dismissed, missing, msg: missing.length ? `已丢弃 ${dismissed} 条（另 ${missing.length} 条已不在）` : `已丢弃 ${dismissed} 条` };
}

/** 一条正式记忆的 markdown：首行 bullet（可带 auto / cand / src 标记），下面缩进的来源/证据 */
function entryLines(
  text: string,
  source: string,
  evidence: string,
  marks?: { autoId?: string; candId?: string; sourceId?: string },
): string {
  const tags = [
    marks?.autoId ? `<!-- auto:${marks.autoId} -->` : "",
    marks?.candId ? `<!-- cand:${marks.candId} -->` : "",
    marks?.sourceId ? `<!-- src:${marks.sourceId} -->` : "",
  ].filter(Boolean).join(" ");
  return [
    `- ${stripReservedMarkers(text).replace(/\n+/g, " ").trim()}${tags ? ` ${tags}` : ""}`,
    `  - 来源：${source}`,
    ...(evidence ? [`  - 证据：「${stripReservedMarkers(evidence).replace(/\n+/g, " ").trim()}」`] : []),
    "",
  ].join("\n");
}

/** 检查 Markdown 文件末尾追加是否安全（P1-C）：拒绝未闭合 YAML frontmatter 或未闭合代码块围栏 */
export function validateMarkdownAppendSafe(raw: string, label: string): Fail | null {
  const lines = String(raw || "").split(/\r?\n/);
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close < 0) return fail("conflict", `${label} 存在未闭合的 YAML frontmatter，拒绝自动追加，请先手工修复`);
    start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
    }
  }
  if (fenceChar) return fail("conflict", `${label} 存在未闭合的代码块围栏，拒绝自动追加，请先手工修复`);
  return null;
}

/** 原子追加进 decisions.md / operations.md，带物理边界校验、Markdown 结构安全校验与结构化 candId 幂等检查 */
function appendToProjectDoc(
  dir: string,
  project: string,
  scope: Scope,
  target: "decisions" | "operations",
  entry: string,
  idempotency?: { candidateId: string; expectedText: string },
): Fail | null {
  const { root } = activeVault();
  const safeDest = resolveSafeVaultPath(root, join(dir, `${target}.md`), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeDest.ok) return fail("invalid", safeDest.msg);
  const dest = safeDest.physical;
  const date = fmt(new Date(), "date");
  if (existsSync(dest)) {
    const raw = readFileSync(dest, "utf8");
    const badStruct = validateMarkdownAppendSafe(raw, `${project}/${target}.md`);
    if (badStruct) return badStruct;
    const lines = raw.split(/\r?\n/);
    if (idempotency) {
      const hit = findBulletByCandidateId(lines, 0, lines.length, idempotency.candidateId);
      if (hit.found) {
        if (normExactText(hit.bulletText) !== normExactText(idempotency.expectedText)) {
          return fail("conflict", `${project}/${target}.md 中存在同 ID（${idempotency.candidateId}）但内容不同的条目，拒绝静默删除候选`);
        }
        return null;
      }
    }
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const bumped = bumpFrontmatterDate(raw, date).replace(/\s*$/, eol);
    const formattedEntry = eol === "\r\n" ? entry.replace(/\n/g, "\r\n") : entry;
    return writeAtomic(dest, `${bumped}${eol}${formattedEntry}`, `${project}/${target}.md`);
  }
  const skeleton = [
    "---", "type: project_memory", `project: ${project}`, ...(scope ? [`scope: ${scope}`] : []), `updated_at: ${date}`, "---", "",
    `# ${project} · ${TARGET_TITLE[target]}`, "",
  ].join("\n");
  return writeAtomic(dest, `${skeleton}\n${entry}`, `${project}/${target}.md`);
}

function writeAtomic(dest: string, content: string, label: string): Fail | null {
  try {
    writeFileAtomic(dest, content);
    return null;
  } catch (e) {
    log(`project-memory: 写入失败 ${label}: ${e}`);
    return fail("conflict", `写 ${label} 失败（可重试）：${String(e).slice(0, 120)}`);
  }
}

// ---- 精确判重 vs 相似/短句冲突检测（P0-04 / P0-05 / P2-04） ----
const AUTO_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
/** 仅匹配行尾合法自动标记（可后跟 src 标记），防止正文里手写示例被误当自动条目 */
const AUTO_MARK_EOL_RE = /\s*<!--\s*auto:([a-z0-9-]+)\s*-->(?:\s*<!--\s*src:[^\s>]+?\s*-->)?\s*$/;
const SRC_MARK_EOL_RE = /\s*<!--\s*src:([^\s>]+?)\s*-->\s*$/;
const ALL_MARKS_RE = /\s*<!--\s*(?:auto|cand|src):[^\s>]+?\s*-->/g;

export const DUPLICATE_SIMILARITY = 0.6;

/** 精确判重归一化（P0-04）：仅去空白与纯装饰性引号/停顿标点，严格保留 `!`、`=`、`<`、`>`、`_`、`*`、`:`、`.`、`+`、`-`、`/`、`%`、`≤`、`≥`、`≠` 等所有业务运算符与标识符分隔符！
 *  "status != 0" ≠ "status = 0"；"api_v2" ≠ "apiv2"；"等待 1.5h" ≠ "等待 15h"；"偏移量设为 -3" ≠ "偏移量设为 3" */
export const normExactText = (s: string) =>
  String(s || "")
    .toLowerCase()
    .replace(/[\s「」“”"'`（）()，,。；;、？?—]/g, "");

/** 相似度归一化（仅用于 bigram 重叠度计算，绝不用于精确判重删候选） */
const normSimText = (s: string) =>
  String(s || "")
    .toLowerCase()
    .replace(/[\s「」“”"'`（）()，,。.；;：:、!！?？\-—_*]/g, "");

/** 兼容旧导出名：指向安全的精确归一化 */
export const normDecisionText = normExactText;

function bigrams(s: string): Set<string> {
  const t = [...normSimText(s)], out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t[i] + t[i + 1]);
  return out;
}

/** 字符二元组的重叠度（以较短那条为分母） */
export function decisionSimilarity(a: string, b: string): number {
  const x = bigrams(a), y = bigrams(b);
  if (!x.size || !y.size) return normExactText(a) === normExactText(b) && !!normExactText(a) ? 1 : 0;
  let hit = 0;
  for (const g of x) if (y.has(g)) hit++;
  return hit / Math.min(x.size, y.size);
}

/** 独立完整数值 token 抽取（带边界与正负号/小数/单位）："13h" 只出 "13h"，绝不拆成 "3h"；"-3" ≠ "3"；"1.5h" ≠ "15h" */
const FULL_NUMERIC_TOKEN_RE = /(?<![a-z0-9_.+-])[+-]?\d+(?:\.\d+)?(?:\s*(?:h|hr|hrs|小时|天|日|周|月|年|分钟|min|ms|s|秒|%|条|个|次|元|万|k|kb|mb|gb|px))?(?![a-z0-9_.])/gi;

export const POLARITY_TOKENS = [
  "不开启", "不启用", "不自动", "不打开", "不允许", "不保留", "不要", "不再", "不能", "不可", "不得", "不写", "不删",
  "关闭", "停用", "禁用", "禁止", "严禁", "取消", "废弃", "移除", "删除", "手动",
  "开启", "打开", "启用", "允许", "保留", "新增", "自动", "只", "仅", "一律", "必须",
] as const;

export function extractNumericTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of String(s || "").toLowerCase().matchAll(FULL_NUMERIC_TOKEN_RE)) {
    out.add(m[0].replace(/\s+/g, ""));
  }
  return out;
}

export function extractPolarityTokens(s: string): Set<string> {
  let rest = String(s || "").toLowerCase();
  const out = new Set<string>();
  // 按长度倒序消费，防止「不开启」同时命中「开启」
  const sorted = [...POLARITY_TOKENS].sort((a, b) => b.length - a.length);
  for (const tok of sorted) {
    if (rest.includes(tok)) {
      out.add(tok);
      rest = rest.replaceAll(tok, " ");
    }
  }
  return out;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

const COMPARATOR_TOKEN_RE = /(?:!==|===|!=|==|<=|>=|≤|≥|≠|<|>|=|不超过|不少于|至少|最多|以上|以下|以内|超过)/g;

export function extractComparatorTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of String(s || "").matchAll(COMPARATOR_TOKEN_RE)) out.add(m[0]);
  return out;
}

/** 剥掉数值、比较符和开关词后的主题骨架（用于捕获 0.6 以下短句冲突：如 "SLA 3h" vs "SLA 6h"、"缓存开启" vs "缓存关闭"、"延迟<3秒" vs "延迟>3秒"） */
function topicSkeleton(s: string): string {
  let t = String(s || "").toLowerCase().replace(FULL_NUMERIC_TOKEN_RE, " ").replace(COMPARATOR_TOKEN_RE, " ");
  const sorted = [...POLARITY_TOKENS].sort((a, b) => b.length - a.length);
  for (const tok of sorted) t = t.replaceAll(tok, " ");
  return normSimText(t).replace(/(?:定为|改为|设为|调整为|默认|状态|流程|策略|规则|功能|开关)/g, "");
}

function topicSimilarity(a: string, b: string): number {
  const ta = topicSkeleton(a), tb = topicSkeleton(b);
  if (!ta || !tb || [...ta].length < 2 || [...tb].length < 2) return 0;
  if (ta === tb) return 1;
  if (ta.includes(tb) || tb.includes(ta)) {
    const shortLen = Math.min([...ta].length, [...tb].length);
    const longLen = Math.max([...ta].length, [...tb].length);
    if (shortLen >= 2 && shortLen / longLen >= 0.5) return shortLen / longLen;
  }
  return decisionSimilarity(ta, tb);
}

/** 判断两条决策文本是否存在数值/阈值、比较条件或开关/极性差异（P0-05） */
export function divergenceReason(a: string, b: string): string | null {
  if (!sameSet(extractNumericTokens(a), extractNumericTokens(b))) return "数值/阈值与已有决策不同";
  if (!sameSet(extractComparatorTokens(a), extractComparatorTokens(b))) return "比较条件/边界与已有决策不同";
  if (!sameSet(extractPolarityTokens(a), extractPolarityTokens(b))) return "开关或肯定/否定口径变化";
  return null;
}

export interface ExistingDecisionEntry { text: string; sourceId?: string }

/** Markdown-aware 决策条目解析（P0-05）：跳过 frontmatter 与代码块围栏，支持 0-3 空格缩进的 `-`/`*`/`+`/`1.`/`1)` 列表及多行正文续行 */
export function parseDecisionEntries(raw: string): ExistingDecisionEntry[] {
  const lines = String(raw || "").split(/\r?\n/);
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  const out: ExistingDecisionEntry[] = [];
  let cur: { indent: number; textParts: string[]; sourceId?: string } | null = null;
  const flush = () => {
    if (!cur) return;
    const text = cur.textParts.join(" ").replace(/\s+/g, " ").trim();
    if (text) out.push({ text, ...(cur.sourceId ? { sourceId: cur.sourceId } : {}) });
    cur = null;
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    if (/^ {0,3}#{1,6}\s+/.test(line)) { flush(); continue; }
    // 子元数据行（  - 来源： /   - 证据：）归属当前条目，不拆成新决策
    if (cur && /^\s+[-*+]\s*(?:来源|证据)[：:]/.test(line)) continue;
    const bullet = line.match(/^( {0,3})(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (bullet && (!cur || bullet[1].length <= cur.indent)) {
      flush();
      const rawBody = bullet[2];
      const src = rawBody.match(SRC_MARK_EOL_RE)?.[1];
      const text = rawBody.replace(ALL_MARKS_RE, "").trim();
      cur = { indent: bullet[1].length, textParts: text ? [text] : [], ...(src ? { sourceId: src } : {}) };
      continue;
    }
    if (cur && /^\s+/.test(line)) {
      const sub = line.trim();
      if (sub && !/^[-*+]\s*(?:来源|证据)[：:]/.test(sub)) {
        cur.textParts.push(sub.replace(ALL_MARKS_RE, "").trim());
      }
      continue;
    }
    if (!line.trim()) flush();
  }
  flush();
  return out;
}

/** 物理安全读取 decisions.md（P0-07）：校验叶文件非软链/非硬链越界；路径异常时显式返回错误而非静默吞空 */
function readSafeDecisionEntries(dir: string): { ok: true; entries: ExistingDecisionEntry[] } | Fail {
  const { root } = activeVault();
  const f = join(dir, "decisions.md");
  const safe = resolveSafeVaultPath(root, f, { rejectSymlink: true, mustBeMarkdown: true });
  if (!safe.ok) return fail("invalid", `decisions.md 路径非法或为软链：${safe.msg}`);
  if (!existsSync(safe.physical)) return { ok: true, entries: [] };
  const raw = readFileSync(safe.physical, "utf8");
  const badStruct = validateMarkdownAppendSafe(raw, "decisions.md");
  if (badStruct) return badStruct;
  return { ok: true, entries: parseDecisionEntries(raw) };
}

function existingDecisionEntries(dir: string): ExistingDecisionEntry[] {
  const r = readSafeDecisionEntries(dir);
  return r.ok ? r.entries : [];
}

export type DecisionMatch =
  | { kind: "exact"; existing: string; reason: string }
  | { kind: "conflict"; existing: string; similarity: number; reason: string };

/** 对比新决策与已有决策（P0-04 / P0-05）：
 *  - 规范化精确全文一致（保留小数/正负号等语义字符）→ exact；
 *  - 同 sourceId 但正文不同 → conflict（绝不当 duplicate 吞掉）；
 *  - 相似度 >= 0.6 或同主题（topicSimilarity >= 0.5）且数值/开关反转 → conflict（捕获短句 3h vs 6h、缓存开启 vs 缓存关闭）。 */
export function matchAgainstDecisions(
  existing: readonly ExistingDecisionEntry[],
  text: string,
  sourceId?: string,
): DecisionMatch | null {
  const tn = normExactText(text);
  let bestConflict: { existing: string; similarity: number; reason: string } | null = null;
  for (const d of existing) {
    const sameExact = !!tn && normExactText(d.text) === tn;
    if (sameExact) {
      return { kind: "exact", existing: d.text, reason: sourceId && d.sourceId === sourceId ? "同一来源已记入" : "与已有决策完全一致" };
    }
    if (sourceId && d.sourceId && d.sourceId === sourceId) {
      return { kind: "conflict", existing: d.text, similarity: 1, reason: "同一来源标识但内容不同，请人工核对" };
    }
    const sim = decisionSimilarity(text, d.text);
    const div = divergenceReason(text, d.text);
    const tSim = div ? topicSimilarity(text, d.text) : 0;
    if (sim >= DUPLICATE_SIMILARITY || (div !== null && tSim >= 0.5)) {
      const score = Math.max(sim, tSim);
      const reason = div || "与已有决策表述相近，请核对是否替代旧口径";
      if (!bestConflict || score > bestConflict.similarity) {
        bestConflict = { existing: d.text, similarity: score, reason };
      }
    }
  }
  return bestConflict ? { kind: "conflict", ...bestConflict } : null;
}

/** 日报/每日提取里「我自己的开发记录」提出的项目决策：直接记入 decisions.md，不进候选。
 *  - 精确完全一致 → 幂等跳过（duplicate）；
 *  - 冲突（含 0.6 以上、短句同主题数值/开关反转、同 sourceId 不同正文）→ 返回 conflict，由调用方退回候选交人裁决！ */
export function appendProjectDecision(
  slug: string,
  scope: Scope,
  input: { text: string; evidence?: string; sourceDate: string; sourceId?: string },
): Result<{ appended: boolean; id?: string; duplicate?: string; conflict?: string; conflictReason?: string; msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const text = stripReservedMarkers(String(input?.text ?? "")).replace(/\s+/g, " ").trim();
  if (!text) return fail("invalid", "决策内容为空");
  if (len(text) > MAX_TEXT) return fail("invalid", `决策内容最多 ${MAX_TEXT} 字`);
  const sourceId = cleanToken(input?.sourceId, 96);

  const existingRes = readSafeDecisionEntries(home.dir);
  if (isFail(existingRes)) return existingRes;
  const match = matchAgainstDecisions(existingRes.entries, text, sourceId);
  if (match?.kind === "exact") {
    const dup = match.existing.slice(0, 80);
    return { ok: true, appended: false, duplicate: dup, msg: `已有相同决策，未重复记入：${dup}` };
  }
  if (match?.kind === "conflict") {
    const existing = match.existing.slice(0, 120);
    return {
      ok: true,
      appended: false,
      conflict: existing,
      conflictReason: match.reason,
      msg: `疑似与已有决策冲突（${match.reason}）：${existing}`,
    };
  }

  const id = `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 8)}`;
  const evidence = stripReservedMarkers(String(input?.evidence ?? "")).trim().slice(0, MAX_EVIDENCE);
  const source = `日报 ${String(input.sourceDate).slice(0, 10)}（我的开发记录）· 自动记入于 ${fmt(new Date(), "date")}`;
  const wrote = appendToProjectDoc(home.dir, project, scope, "decisions", entryLines(text, source, evidence, { autoId: id, sourceId }));
  if (wrote) return wrote;
  log(`project-memory: auto ${scope ? scope + "/" : ""}${project}/decisions.md ← ${id}`);
  return { ok: true, appended: true, id, msg: `已记入 ${project}/decisions.md` };
}

export interface AutoDecision { id: string; text: string; source: string; addedAt: string }
/** 角色页「最近自动记入」：decisions.md 里带行尾合法 auto 标记的条目，新的在前（只看最近 days 天） */
export function listAutoDecisions(slug: string, scope: Scope, days = 14): Result<{ decisions: AutoDecision[] }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const { root } = activeVault();
  const safeDest = resolveSafeVaultPath(root, join(home.dir, "decisions.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeDest.ok) return fail("invalid", `decisions.md 路径非法或为软链：${safeDest.msg}`);
  const f = safeDest.physical;
  if (!existsSync(f)) return { ok: true, decisions: [] };
  const lines = readFileSync(f, "utf8").split(/\r?\n/), out: AutoDecision[] = [];
  const since = fmt(new Date(Date.now() - days * 86_400_000), "date");
  let fenceChar = "", fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    const m = lines[i].startsWith("- ") ? lines[i].match(AUTO_MARK_EOL_RE) : null;
    if (!m) continue;
    const src = lines[i + 1]?.startsWith("  - 来源：") ? lines[i + 1].slice("  - 来源：".length) : "";
    const addedAt = src.match(/自动记入于 (\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    // P2-04：必须存在合法的生成器来源行与日期，否则不视为近期可撤销自动条目
    if (!addedAt || addedAt < since) continue;
    out.push({ id: m[1], text: lines[i].slice(2).replace(ALL_MARKS_RE, "").trim(), source: src, addedAt });
  }
  return { ok: true, decisions: out.reverse() };
}

/** 撤销一条自动记入（P2-04）：
 *  - 仅匹配行尾合法 auto 标记（跳过代码围栏）；
 *  - 服务端强制核验 14 天撤销期（超期拒绝，需在笔记中手工改）；
 *  - 仅删生成器拥有的 bullet 行 + 紧随的 `  - 来源：` / `  - 证据：` 行，绝不误删用户后补的手写缩进说明。 */
export function undoAutoDecision(slug: string, scope: Scope, autoId: string, days = 14): Result<{ msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const id = String(autoId ?? "");
  if (!AUTO_ID_RE.test(id)) return fail("invalid", "条目 id 不合法");
  const { root } = activeVault();
  const safeDest = resolveSafeVaultPath(root, join(home.dir, "decisions.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeDest.ok) return fail("invalid", safeDest.msg);
  const f = safeDest.physical;
  if (!existsSync(f)) return fail("not_found", "decisions.md 不存在");
  const raw = readFileSync(f, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);

  let fenceChar = "", fenceLen = 0;
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    if (lines[i].startsWith("- ") && lines[i].match(AUTO_MARK_EOL_RE)?.[1] === id) hits.push(i);
  }
  if (!hits.length) return fail("not_found", "这条已经不在了（可能已撤销或在笔记里改过）");
  if (hits.length > 1) return fail("conflict", `decisions.md 中存在重复的自动条目 id（${id}），请在笔记中手工核对删除`);

  const at = hits[0];
  const srcLine = lines[at + 1]?.startsWith("  - 来源：") ? lines[at + 1].slice("  - 来源：".length) : "";
  const addedAt = srcLine.match(/自动记入于 (\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
  // P2-04：缺少生成器来源行或无合法自动记入日期（手写示例或被手工改造过）一律拒绝自动撤销
  if (!srcLine || !addedAt) {
    return fail("conflict", "该条目缺少系统自动记入的来源日期元数据（可能为手写或已手工编辑），拒绝自动撤销，请在笔记中手工修改");
  }
  const since = fmt(new Date(Date.now() - days * 86_400_000), "date");
  if (addedAt < since) {
    return fail("conflict", `该条自动记入已超过 ${days} 天撤销期（${addedAt}），已转正为正式决策，如需修改请在笔记中编辑`);
  }

  let end = at + 1;
  if (end < lines.length && lines[end].startsWith("  - 来源：")) end++;
  if (end < lines.length && lines[end].startsWith("  - 证据：")) end++;
  // 若紧跟其后还有用户手工补充的缩进说明，不删除空行避免黏连；否则删掉该条后的单个分隔空行
  if (end < lines.length && !lines[end].trim() && !(lines[end + 1]?.startsWith("  "))) end++;
  lines.splice(at, end - at);
  const wrote = writeAtomic(f, lines.join(eol), `${slug}/decisions.md`);
  if (wrote) return wrote;
  log(`project-memory: undo auto ${scope ? scope + "/" : ""}${slug}/decisions.md ← ${id}`);
  return { ok: true, msg: "已撤销" };
}

/** 批量记入决策：完全一致的重复项安全清理；任何冲突项严禁删除，原样保留；任何部分删除失败返回准确进度与 partial=true */
export function acceptProjectCandidates(
  slug: string,
  scope: Scope,
  ids: unknown,
): Result<{ accepted: number; duplicates: number; conflicted: ConflictedCandidateItem[]; missing: string[]; msg: string }> | ProjectFail {
  if (!Array.isArray(ids) || !ids.length) return fail("invalid", "没有选中任何候选");
  if (ids.length > MAX_BATCH_DISMISS) return fail("invalid", `一次最多 ${MAX_BATCH_DISMISS} 条`);
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const files: Array<{ cid: string; f: string }> = [];
  for (const id of ids) {
    const cid = String(id ?? "");
    const f = candidateFile(home.dir, scope, cid);
    if (!f) return fail("invalid", `候选 id 不合法：${cid.slice(0, 40)}`);
    files.push({ cid, f });
  }
  const existingRes = readSafeDecisionEntries(home.dir);
  if (isFail(existingRes)) return existingRes;
  const known = [...existingRes.entries];
  let accepted = 0, duplicates = 0;
  const missing: string[] = [];
  const conflicted: ConflictedCandidateItem[] = [];
  const date = fmt(new Date(), "date");
  for (const { cid, f } of files) {
    if (!existsSync(f)) { missing.push(cid); continue; }
    let candRaw = "";
    try {
      candRaw = readFileSync(f, "utf8");
    } catch (e) {
      return fail(
        "conflict",
        `读取候选 ${cid} 失败（${String(e).slice(0, 80)}）——已记入 ${accepted} 条、清理重复 ${duplicates} 条、冲突保留 ${conflicted.length} 条`,
        { partial: accepted > 0 || duplicates > 0, accepted, duplicates, conflicted, missing, target: "decisions", dest: `${project}/decisions.md` },
      );
    }
    const cand = parseCandidate(cid, project, scope, candRaw);
    const cleanText = stripReservedMarkers(cand.text);
    const cleanEvidence = stripReservedMarkers(cand.evidence);
    const match = matchAgainstDecisions(known, cleanText, cand.sourceId);
    if (match?.kind === "exact") {
      try {
        rmSync(f);
        duplicates++;
      } catch (e) {
        return fail(
          "conflict",
          `清理重复候选 ${cid} 失败（${String(e).slice(0, 80)}）——已记入 ${accepted} 条、清理重复 ${duplicates} 条、冲突保留 ${conflicted.length} 条`,
          { partial: accepted > 0 || duplicates > 0, accepted, duplicates, conflicted, missing, target: "decisions", dest: `${project}/decisions.md` },
        );
      }
      continue;
    }
    if (match?.kind === "conflict") {
      conflicted.push({ id: cid, text: cleanText, existing: match.existing.slice(0, 120), reason: match.reason });
      continue;
    }
    const source = cand.sourceChat.startsWith("digest:") ? `日报 ${cand.sourceDate}` : `对话 ${cand.sourceChat}`;
    const wrote = appendToProjectDoc(
      home.dir, project, scope, "decisions",
      entryLines(cleanText, `${source} · 晋升于 ${date}`, cleanEvidence, { candId: cid, sourceId: cand.sourceId }),
      { candidateId: cid, expectedText: cleanText },
    );
    if (wrote) {
      return {
        ...wrote,
        partial: accepted > 0 || duplicates > 0,
        accepted, duplicates, conflicted, missing,
        msg: `${wrote.msg}（已记入 ${accepted} 条，其余候选还在）`,
      };
    }
    try {
      rmSync(f);
    } catch (e) {
      return fail(
        "conflict",
        `已写入 ${project}/decisions.md，但删除候选 ${cid} 失败（${String(e).slice(0, 80)}）——已加防重标记，重试不会重复写入`,
        { partial: true, accepted: accepted + 1, duplicates, conflicted, missing, target: "decisions", dest: `${project}/decisions.md` },
      );
    }
    known.push({ text: cleanText, ...(cand.sourceId ? { sourceId: cand.sourceId } : {}) });
    accepted++;
  }
  log(`project-memory: accepted ${scope ? scope + "/" : ""}${project} ×${accepted}（重复 ${duplicates}，冲突保留 ${conflicted.length}）→ decisions.md`);
  if (!accepted && !duplicates && !conflicted.length) return fail("not_found", "选中的候选都已不在（可能已被晋升或丢弃）");
  const parts = [
    ...(accepted ? [`已记入决策 ${accepted} 条`] : []),
    ...(duplicates ? [`${duplicates} 条完全重复，已清理`] : []),
    ...(conflicted.length ? [`${conflicted.length} 条疑似与已有决策冲突，已保留在待审列表供逐条核对`] : []),
    ...(missing.length ? [`${missing.length} 条已不在`] : []),
  ];
  return { ok: true, accepted, duplicates, conflicted, missing, msg: parts.join("；") || "已处理" };
}

/** 待审候选条数（角色列表的角标）：只数合法文件，不解析；项目目录不在就算 0 */
export function countProjectCandidates(slug: string, scope: Scope): number {
  const home = projectHome(slug, scope);
  if (isFail(home)) return 0;
  const dir = safeCandidatesDir(home.dir);
  if (!dir) return 0;
  try { return readdirSync(dir).filter((f) => f.endsWith(".md") && CANDIDATE_ID_RE.test(f.slice(0, -3))).length; } catch { return 0; }
}

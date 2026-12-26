// Memory 层：可审计的事实库。原则：少、准、有来源、能过期。
// 主存储 = vault 的 memory/ markdown（用户在笔记 tab / Obsidian 直接看改，文件即真相）；
// LLM 只能写 _candidates/ 候选（带证据），正式记忆由人合并。
// 读取按环节给最小 memory pack，不全量注入。
import { createHash, randomUUID } from "crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { parseGoals } from "./goals.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { llmJson } from "./llm.ts";
import { ALL_SCOPES, inboxDir, memoryDir, projectDir, projectsDir, SCOPES_ON, VAULT_ROOT, WORK_SCOPE, type Scope } from "./paths.ts";
import { extractComparatorTokens, extractNumericTokens, extractPolarityTokens, normExactText, stripReservedMarkers } from "./project-memory.ts";
import { resolveTaskAttribution, TASK_SLUG_RE } from "./task-attribution.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";
import { cfg, fmt, loadState, log, updateState } from "./util.ts";

const scopeKey = (scope: Scope) => scope || "default";
const validScope = (v: unknown): v is Scope => typeof v === "string" && (ALL_SCOPES as string[]).includes(v);

/** 项目知识主页：严格只在给定 scope 下读取，且复核物理路径防软链越界 */
export function projectReadme(slug: string, scope: Scope = WORK_SCOPE): string {
  const s = String(slug || "").trim().toLowerCase();
  if (!TASK_SLUG_RE.test(s) || !validScope(scope)) return "";
  const f = join(projectDir(s, scope), "README.md");
  const safe = resolveSafeVaultPath(VAULT_ROOT, f, { rejectSymlink: true, mustBeMarkdown: true });
  if (!safe.ok || !existsSync(safe.physical)) return "";
  const t = readFileSync(safe.physical, "utf8").trim();
  return t.length > 3000 ? t.slice(0, 3000) + "\n…(截断)" : t;
}

function readCap(file: string, cap = 4000, scope: Scope = WORK_SCOPE): string {
  try {
    const safe = resolveSafeVaultPath(VAULT_ROOT, join(memoryDir(scope), file), { rejectSymlink: true, mustBeMarkdown: true });
    if (!safe.ok || !existsSync(safe.physical)) return "";
    const t = readFileSync(safe.physical, "utf8").trim();
    return t.length > cap ? t.slice(0, cap) + "\n…(截断)" : t;
  } catch { return ""; }
}

/** ISO 周编号（goals 文件名用） */
export function isoWeek(d = new Date()): string {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = x.getUTCDay() || 7;
  x.setUTCDate(x.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(x.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((x.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${x.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** 各环节的最小记忆包 */
export function memoryPack(
  kind: "triage" | "heartbeat" | "routine" | "chat" | "agent",
  project?: string,
  scope: Scope = WORK_SCOPE,
): string {
  ensureSeed(scope);
  const parts: string[] = [];
  const add = (label: string, file: string, cap?: number) => {
    const t = readCap(file, cap, scope);
    if (t) parts.push(`### ${label}\n${t}`);
  };
  const goals = "goals.md";
  switch (kind) {
    case "triage":
      add("人物（谁重要）", "people.md", 2500);
      add("通知偏好", "preferences.md", 1500);
      add("进行中的承诺", "commitments.md", 2000);
      add("本周目标", goals, 1500);
      break;
    case "heartbeat":
      add("进行中的承诺（到期要催）", "commitments.md", 2500);
      add("本周目标", goals, 1500);
      break;
    case "routine": {
      add("本周目标", goals, 2000);
      if (project) {
        const readme = projectReadme(project, scope);
        if (readme) parts.push(`### 项目记忆：${project}\n${readme}`);
      }
      add("写作偏好", "preferences.md", 1200);
      add("进行中的承诺", "commitments.md", 1500);
      break;
    }
    case "chat":
      add("用户偏好", "preferences.md", 1200);
      add("本周目标", goals, 1000);
      add("进行中的承诺", "commitments.md", 1000);
      add("已归档事实", "facts.md", 1200);
      break;
    case "agent": {
      if (project) {
        const readme = projectReadme(project, scope);
        if (readme) parts.push(`### 项目记忆：${project}\n${readme}`);
      }
      add("工程偏好", "preferences.md", 1000);
      break;
    }
  }
  return parts.length ? `\n=== 记忆（vault memory/，可能过时，与事实冲突以事实为准）===\n${parts.join("\n\n")}\n` : "";
}

/** 候选记忆按归属分流（纯函数）：
 *  1) 角色判断准则/协作约定（role_principle / principle）或归属到指定在岗角色（如 lead）的跨项目决策 → 进该角色候选（角色页审）；
 *  2) 属于有负责角色项目的决策（decision + project in owned）→ 进项目候选（角色页审）；
 *  3) 人物/承诺/目标和说不清归属的 → 留在当日全局候选。 */
export function routeCandidates(
  cands: any[],
  owned: Set<string>,
  roleIds: Set<string> = new Set(),
): { toProject: Array<{ slug: string; c: any }>; toRole: Array<{ roleId: string; c: any }>; rest: any[] } {
  const toProject: Array<{ slug: string; c: any }> = [], toRole: Array<{ roleId: string; c: any }> = [], rest: any[] = [];
  for (const c of cands) {
    const type = String(c?.type ?? "").trim().toLowerCase();
    const slug = String(c?.project ?? "").trim().toLowerCase();
    const roleId = String(c?.role ?? "").trim().toLowerCase();
    if ((type === "role_principle" || type === "principle") && roleId && roleIds.has(roleId)) {
      toRole.push({ roleId, c });
    } else if ((type === "decision" || type === "operations" || type === "pitfall" || type === "fact") && owned.has(slug)) {
      toProject.push({ slug, c });
    } else if (type === "decision" && roleId && roleIds.has(roleId)) {
      toRole.push({ roleId, c });
    } else {
      rest.push(c);
    }
  }
  return { toProject, toRole, rest };
}

export interface OwnWorkRecord {
  slug: string;
  text: string;
  source: "inbox" | "task";
  taskId?: string;
}

const normEvidence = (t: string) => t.replace(/[\s「」“”"'`]/g, "");

function normWithMap(s: string): { norm: string; map: number[] } {
  let norm = "";
  const map: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (/[\s「」“”"'`]/.test(ch)) continue;
    norm += ch;
    map.push(i);
  }
  return { norm, map };
}

function splitEvidenceFragments(evidence: string): string[] {
  return String(evidence ?? "")
    .split(/…|\.\.\.|[。；;！!？?\n]/)
    .map(normEvidence)
    .filter((f) => [...f].length >= 4);
}

/** 证据是不是出自「我自己的开发记录」（纯字符串兼容口径）：
 *  要求全部有效片段（>=4 字，且至少有一段 >=8 字）按原始顺序全部命中 ownWork（杜绝半数命中漏洞 P0-01）。 */
export function evidenceInOwnWork(evidence: string, ownWork: string): boolean {
  const hay = normEvidence(ownWork);
  const frags = splitEvidenceFragments(evidence);
  if (!hay || !frags.length || !frags.some((f) => [...f].length >= 8)) return false;
  let pos = 0;
  for (const f of frags) {
    const idx = hay.indexOf(f, pos);
    if (idx < 0) return false;
    pos = idx + f.length;
  }
  return true;
}

const POSITIVE_SWITCHES = ["开启", "打开", "启用", "允许", "保留", "新增", "自动"] as const;
const NEGATIVE_SWITCHES = ["关闭", "停用", "禁用", "禁止", "严禁", "不要", "不再", "不能", "不可", "不得", "不开启", "不启用", "不自动", "不写", "不删", "取消", "废弃", "移除", "删除", "手动"] as const;
const NEG_PREFIX_RE = /(?:不|未|勿|别|无|非|禁止|严禁|不要|不再|不能|不可|不得|暂不|暂时不要|并非|绝不|切勿|避免|免得)$/;
const NEG_SCOPE_RE = /(?:不|不要|不再|不能|不可|不得|未|勿|别|无|非|禁止|严禁|暂不|暂时不要|并非|绝不|切勿|避免|免得)/;
const DOUBLE_NEG_RE = /(?:并非不|不是不|不要不|不能不|并非未|无不|并非禁止|不是不要)/;
const TENTATIVE_RE = /(?:如果|假如|若是|除非|假设|待定|待确认|待评估|提议|建议|暂缓|拟定|讨论是否|是否需要|也许|可能要|考虑(?:改为|采用|开启|关闭|废弃|移除))/;
const COMPARATOR_RE = /(?:<=|>=|≤|≥|<|>|=|不超过|不少于|至少|最多|以上|以下|以内|超过)/g;
const ASCII_TOKEN_RE = /[a-z][a-z0-9._-]{1,}/gi;

/** 检查开关/否定词是否在记录正文里以相同极性出现（防「不开启」误命中「开启」） */
function hasPolarityToken(haystack: string, tok: string, positive: boolean): boolean {
  let idx = haystack.indexOf(tok);
  while (idx >= 0) {
    if (!positive) return true;
    const before = haystack.slice(Math.max(0, idx - 5), idx);
    if (!NEG_PREFIX_RE.test(before)) return true;
    idx = haystack.indexOf(tok, idx + tok.length);
  }
  return false;
}

function extractAsciiTokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const m of String(s || "").toLowerCase().matchAll(ASCII_TOKEN_RE)) out.add(m[0]);
  return out;
}

/** 逐字连续比对归一化（P0-01）：仅去空白与引号，严格保留 `!`、`=`、`<`、`>`、`_`、`.`、`+`、`-`、`?` 及全部否定/比较/标识符字符 */
const normVerbatim = (s: string) => String(s || "").toLowerCase().replace(/[\s「」“”"'`]/g, "");
const QUESTION_CLAUSE_RE = /[?？]|(?:^|[\s，,。；;：:])(?:是否|能否|要不要|要不要把|是不是|可否|难道)|(?:吗|呢)[?？。！!]*$/;
const LEFT_BOUNDARY_RE = /[a-z0-9_.!<>=\-+/]/;
const RIGHT_BOUNDARY_RE = /[a-z0-9_.<>=]/;

/** 校验决策正文核心陈述是否忠实提取自命中证据与原句（P0-01 严格连续子串口径）：
 *  1) 拒绝疑问句（如「是否关闭…？」）、条件句、建议/提议、双重否定；
 *  2) 决策正文（去空白引号与句末句号）必须是证据与原句中的**连续逐字子串**（绝不使用模糊二元组放行，杜绝去掉「不」字、互换数值归属、改写 `!=` 为 `=`）；
 *  3) 命中连续子串的左右边界不能落在运算符/数字/标识符内部（防 `=0` 命中 `!=0`、`3h` 命中 `13h`），且紧邻前导短语不得带否定作用域（防「暂时不要关闭回滚功能」放行「关闭回滚功能」）；
 *  4) 数值、比较符、极性词严格对齐原句与证据作为纵深兜底。 */
function decisionFidelityOk(decisionText: string, evidence: string, enclosingClause: string): boolean {
  const dec = String(decisionText || "").trim();
  if (!dec || TENTATIVE_RE.test(dec) || QUESTION_CLAUSE_RE.test(dec)) return false;
  if (TENTATIVE_RE.test(enclosingClause) || TENTATIVE_RE.test(evidence)) return false;
  if (QUESTION_CLAUSE_RE.test(enclosingClause) || QUESTION_CLAUSE_RE.test(evidence)) return false;
  if (DOUBLE_NEG_RE.test(enclosingClause) || DOUBLE_NEG_RE.test(dec)) return false;

  // 1) 完整数值 token + 比较符严格对齐
  const decNums = extractNumericTokens(dec);
  const clauseNums = extractNumericTokens(enclosingClause);
  const evNums = extractNumericTokens(evidence);
  for (const num of decNums) {
    if (!clauseNums.has(num) || !evNums.has(num)) return false;
  }
  const clauseComps = extractComparatorTokens(enclosingClause);
  const evComps = extractComparatorTokens(evidence);
  for (const comp of extractComparatorTokens(dec)) {
    if (!clauseComps.has(comp) || !evComps.has(comp)) return false;
  }

  // 2) 严格连续逐字子串匹配（仅允许去掉决策末尾句号，绝不跳字或跨子句拼凑）
  const decCore = normVerbatim(dec).replace(/[。.!！;；]+$/, "");
  if ([...decCore].length < 4) return false;
  const evVerb = normVerbatim(evidence);
  const clVerb = normVerbatim(enclosingClause);
  if (!evVerb.includes(decCore) || !clVerb.includes(decCore)) return false;

  // 3) 检查原句中是否存在边界干净且未被前导否定作用域包裹的连续命中
  const decStartsNeg = /^(?:不|未|勿|别|无|非|禁止|严禁|不要|不再|不能|不可|不得|暂不|绝不)/.test(decCore);
  const hasCleanMatch = (hay: string): boolean => {
    let idx = hay.indexOf(decCore);
    while (idx >= 0) {
      const leftCh = idx > 0 ? hay[idx - 1] : "";
      const rightCh = idx + decCore.length < hay.length ? hay[idx + decCore.length] : "";
      const boundaryOk = (!leftCh || !LEFT_BOUNDARY_RE.test(leftCh)) && (!rightCh || !RIGHT_BOUNDARY_RE.test(rightCh));
      if (boundaryOk) {
        const prefix = hay.slice(Math.max(0, idx - 10), idx).split(/[，,。；;：:\n]/).pop() || "";
        const prefixBlocked = (!decStartsNeg && NEG_SCOPE_RE.test(prefix)) || TENTATIVE_RE.test(prefix) || /(?:是否|能否|要不要|是不是)/.test(prefix);
        if (!prefixBlocked) return true;
      }
      idx = hay.indexOf(decCore, idx + 1);
    }
    return false;
  };
  if (!hasCleanMatch(clVerb) || !hasCleanMatch(evVerb)) return false;

  // 4) 极性/开关词纵深复核
  const decLower = dec.toLowerCase();
  const clauseLower = enclosingClause.toLowerCase();
  for (const tok of NEGATIVE_SWITCHES) {
    if (decLower.includes(tok) && !hasPolarityToken(clauseLower, tok, false)) return false;
  }
  for (const tok of POSITIVE_SWITCHES) {
    if (hasPolarityToken(decLower, tok, true) && !hasPolarityToken(clauseLower, tok, true)) return false;
  }
  for (const tok of extractPolarityTokens(dec)) {
    const decIdx = decLower.indexOf(tok);
    const decNegated = decIdx >= 0 && NEG_PREFIX_RE.test(decLower.slice(Math.max(0, decIdx - 5), decIdx));
    let pos = clauseLower.indexOf(tok);
    let foundCompatible = false;
    while (pos >= 0) {
      const segBefore = clauseLower.slice(Math.max(0, pos - 6), pos).split(/[，,。；;：:\n]/).pop() || "";
      const clauseNegated = NEG_SCOPE_RE.test(segBefore);
      if (clauseNegated === decNegated) { foundCompatible = true; break; }
      pos = clauseLower.indexOf(tok, pos + tok.length);
    }
    if (!foundCompatible) return false;
  }
  return true;
}

/** 剥离收割条目中的失败尝试/踩坑段落（防止排查过程中的错误尝试混入免审决策证据，P0-03） */
function stripFailedAttempts(entry: string): string {
  const lines = String(entry || "").split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (/^\s*[-*]\s*\*\*(?:Failed attempt|失败尝试|踩坑)\*\*\s*[：:]/i.test(line) || /^\s*[-*]\s*(?:Failed attempt|失败尝试|踩坑)\s*[：:]/i.test(line)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (/^\s{2,}/.test(line) && !/^\s*[-*]\s*\*\*/.test(line)) continue;
      skipping = false;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** 从 inbox 条目标题提取项目 slug：「## HH:MM | slug | title」或「## HH:MM slug ...」 */
export function parseInboxEntrySlug(entry: string): string {
  const firstLine = (entry.split("\n")[0] || "").trim();
  if (!firstLine.startsWith("## ")) return "";
  const head = firstLine.slice(3).trim();
  if (head.includes("|")) {
    const seg = (head.split("|")[1] || "").trim().toLowerCase();
    return TASK_SLUG_RE.test(seg) ? seg : "";
  }
  const m = head.match(/^(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}\s+([a-z0-9][a-z0-9._-]{0,63})(?:\s|$)/i);
  return m ? m[1].toLowerCase() : "";
}

const INBOX_HEADING_RE = /^##\s+(?:\d{4}-\d{2}-\d{2}\s+)?\d{1,2}:\d{2}(?:\s*\||\s+\S)/;

/** 围栏感知的 inbox 条目拆分（P0-03）：
 *  跳过 frontmatter 和代码块围栏内的 `## `，只认真实收割时间头；若原文被字节上限截断，丢弃末尾可能残缺的条目。 */
function splitInboxEntries(rawInbox: string, truncated = false): string[] {
  const lines = String(rawInbox || "").replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  const entries: string[][] = [];
  let cur: string[] | null = null;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fm = trimmed.match(/^(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0], n = fm[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      if (cur) cur.push(line);
      continue;
    }
    if (!fenceChar && INBOX_HEADING_RE.test(line)) {
      if (cur) entries.push(cur);
      cur = [line];
      continue;
    }
    if (cur) cur.push(line);
  }
  if (cur) entries.push(cur);
  // 原文超过字节上限被截断时，末条来源标记可能已被裁掉，保守丢弃末条
  if (truncated && entries.length > 0) entries.pop();
  return entries.map((ls) => ls.join("\n").trim()).filter(Boolean);
}

/** 从原始 ownWork 字符串拆成结构化单条记录（供直接调 extractCandidates(material, ownWork) 的调用方使用） */
export function parseOwnWorkString(ownWork: string): OwnWorkRecord[] {
  const raw = String(ownWork || "").trim();
  if (!raw) return [];
  const entries = splitInboxEntries(raw, false);
  if (entries.length) {
    return entries.map((block) => ({ slug: parseInboxEntrySlug(block), text: stripFailedAttempts(block), source: "inbox" as const }));
  }
  const out: OwnWorkRecord[] = [];
  for (const line of raw.split("\n")) {
    const l = line.trim();
    if (!l) continue;
    const m = l.match(/^\[([a-z0-9][a-z0-9._-]{0,63})\]\s+/i);
    out.push({ slug: m ? m[1].toLowerCase() : "", text: l, source: "task" });
  }
  return out;
}

function recordMatchesSlug(recordSlug: string, targetSlug: string, aliases?: ReadonlySet<string>): boolean {
  const t = targetSlug.trim().toLowerCase();
  const r = recordSlug.trim().toLowerCase();
  if (!r || !t) return false;
  if (r === t) return true;
  if (aliases?.has(r)) return true;
  return false;
}

/** 收紧版第一人称证据核验（P0-01 / P0-02）：
 *  1) 证据全部有效分段（>=4 字且至少一段 >=8 字）必须按顺序全部命中**同一条**本人可信记录（禁止半数命中与跨条拼凑）；
 *  2) 该条记录必须严格归属**同一项目**（精确 slug 或已排除独立项目的 1-to-1 曾用名，绝不接受 r.projects 关联项目）；
 *  3) 决策正文核心陈述、数值、比较符与否定作用域必须忠实于命中片段所在原句（改写/编造/翻转/条件句一律退回候选）。 */
export function evidenceMatchesProjectOwnWork(
  evidence: string,
  decisionText: string,
  targetSlug: string,
  records: readonly OwnWorkRecord[],
  aliases?: ReadonlySet<string>,
): boolean {
  const frags = splitEvidenceFragments(evidence);
  if (!frags.length || !frags.some((f) => [...f].length >= 8) || !records.length) return false;
  for (const rec of records) {
    if (!recordMatchesSlug(rec.slug, targetSlug, aliases)) continue;
    const cleanText = stripFailedAttempts(rec.text);
    const { norm: hay, map } = normWithMap(cleanText);
    let pos = 0, firstStart = -1, lastEnd = -1, allHit = true;
    for (const f of frags) {
      const idx = hay.indexOf(f, pos);
      if (idx < 0) { allHit = false; break; }
      if (firstStart < 0) firstStart = idx;
      pos = idx + f.length;
      lastEnd = pos;
    }
    if (!allHit || firstStart < 0 || lastEnd <= firstStart) continue;
    // 回溯到命中片段在原文中的完整句子边界，避免被截断的前导"暂时不要/如果/李四提议："绕过检查
    const rawStart = map[firstStart] ?? 0;
    const rawEnd = (map[lastEnd - 1] ?? (cleanText.length - 1)) + 1;
    let clauseStart = rawStart;
    while (clauseStart > 0 && !/[\n。；;！!？?]/.test(cleanText[clauseStart - 1])) clauseStart--;
    let clauseEnd = rawEnd;
    while (clauseEnd < cleanText.length && !/[\n。；;！!？?]/.test(cleanText[clauseEnd])) clauseEnd++;
    const enclosingClause = cleanText.slice(clauseStart, clauseEnd).trim();
    if (!decisionFidelityOk(decisionText, evidence, enclosingClause)) continue;
    return true;
  }
  return false;
}

type TaskLite = {
  id: string;
  project?: string;
  projectDir?: string;
  cwd?: string;
  roleProject?: string;
  roleScope?: string;
  harvestScope?: string;
  modelInput?: boolean;
  shiftJobId?: string;
  automation?: { scope?: string } | unknown;
  kind?: string;
  forkOf?: string;
  status?: string;
  exitCode?: number;
  uncertain?: boolean;
  harvestedAt?: string;
  flightPath?: string;
  applied?: boolean;
  deployState?: string;
  startedAt?: string;
  endedAt?: string;
};

const isNonFirstPersonTask = (t: Pick<TaskLite, "modelInput" | "shiftJobId" | "automation" | "kind">) =>
  !!(t.modelInput || t.shiftJobId || t.automation || t.kind === "routine" || t.kind === "role-main" || t.kind === "org-main");

/** 正向验证任务及其 forkOf 祖先链全部属于本人直接发起且已确认成功执行的可信任务（P0-03 fail-closed）：
 *  - 分叉祖先缺失或存在环 → 拒绝（绝不默认放行）；
 *  - uncertain / running / 非零退出 / 部署失败 → 拒绝；
 *  - adopted / forked 占位任务无真实执行收割证据 → 拒绝。 */
function isTrustedFirstPersonTask(t: TaskLite, taskMap: ReadonlyMap<string, TaskLite>): boolean {
  const seen = new Set<string>();
  let cur: TaskLite | undefined = t;
  while (cur) {
    if (seen.has(cur.id)) return false; // 环：fail-closed
    seen.add(cur.id);
    if (isNonFirstPersonTask(cur)) return false;
    if (cur.forkOf) {
      const parent = taskMap.get(cur.forkOf);
      if (!parent) return false; // 缺失分叉祖先：fail-closed
      cur = parent;
    } else {
      cur = undefined;
    }
  }
  if (t.uncertain) return false;
  if (t.deployState === "failed") return false;
  const terminalOk = t.status === "done" || (t.status === "exited" && t.exitCode === 0);
  if (!terminalOk) return false;
  if (t.exitCode !== undefined && t.exitCode !== 0) return false;
  const hasRealEvidence = !!(t.harvestedAt || t.flightPath || t.applied || t.deployState === "applied");
  if ((t.kind === "adopted" || t.kind === "forked") && !hasRealEvidence) return false;
  return true;
}

const UNTRUSTED_INBOX_SOURCE_RE = /(?:历史导入|history[_-]?import|来源:\s*(?:飞书|lark|github|gmail|邮件|shift|routine|外部))/i;
const PROVEN_LOCAL_SESSION_RE = /来源:\s*(?:本机交互会话|Claude Code|Codex|Agy)/i;
const HAS_STRUCTURED_CAPTURE_RE = /-\s*\*\*Problem\*\*:\s*\S[\s\S]*-\s*\*\*Solution\*\*:\s*\S/;
const AUTO_NOISE_TASK_RE = (t: TaskLite) => !!(t.shiftJobId || t.automation || t.kind === "routine" || t.kind === "role-main" || t.kind === "org-main");

export interface FilterInboxOptions {
  targetDate?: string;
  scope?: Scope;
  scopeOfDir?: (dir: string) => Scope;
  truncated?: boolean;
}

/** 白名单解析并过滤 inbox 原始全文（P0-03 / P1-G）：
 *  - 跳过代码块内伪 `## ` 标题，截断文件自动丢弃可能残缺的末条；
 *  - 若正文里的伪时间标题把一条带 `Ownward 任务` 来源的记录拆成了两段，整组按后段任务身份复核（防前半段脱钩进入免审）；
 *  - 带 Ownward 任务 ID 的条目必须反查到 `tasks.json` 中存在、本人可信（含 forkOf 祖先）、已确认成功、且同日/同 scope 的任务；
 *  - 无任务 ID 的条目必须具备正向本机收割来源证明（capture 标记或完整 Problem+Solution 结构且无任何外部来源标记），否则只进候选不进免审；
 *  - `materialMarkdown` 在入列前先完成日期/scope 过滤，绝不把跨侧条目送入错误一侧模型。 */
export function filterFirstPersonInbox(
  rawInbox: string,
  allTasks: TaskLite[],
  opts: FilterInboxOptions = {},
): { keptEntries: OwnWorkRecord[]; keptMarkdown: string; materialMarkdown: string } {
  const taskMap = new Map(allTasks.map((t) => [t.id, t]));
  const chunks = splitInboxEntries(rawInbox, !!opts.truncated);
  const keptEntries: OwnWorkRecord[] = [];
  const keptBlocks: string[] = [];
  const materialBlocks: string[] = [];

  // 预检：若某块不含任何来源标记、且紧随其后的块含 Ownward 任务 ID 但自身缺少 Problem+Solution 头，视为被正文时间标题拆开的残片
  const splitPoisoned = new Set<number>();
  for (let i = 1; i < chunks.length; i++) {
    const curTaskId = chunks[i].match(/来源:\s*Ownward\s*任务\s*`([^`]+)`/)?.[1];
    const prevHasSource = /来源:\s*/.test(chunks[i - 1]);
    if (curTaskId && !prevHasSource && !HAS_STRUCTURED_CAPTURE_RE.test(chunks[i])) {
      splitPoisoned.add(i - 1);
      splitPoisoned.add(i);
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    const trimmed = chunks[i];
    const taskId = trimmed.match(/来源:\s*Ownward\s*任务\s*`([^`]+)`/)?.[1];
    const entrySlug = parseInboxEntrySlug(trimmed);
    const t = taskId ? taskMap.get(taskId) : undefined;

    // 校验日期与 scope（先校验再决定是否放入 materialBlocks，防止跨侧/错日素材进入错误一侧模型，P1-G）
    let dateAndScopeOk = true;
    let resolvedSlug = entrySlug;
    if (taskId && t) {
      if (opts.targetDate) {
        const sDate = t.startedAt ? fmt(new Date(t.startedAt), "date") : "";
        const eDate = t.endedAt ? fmt(new Date(t.endedAt), "date") : "";
        if (sDate !== opts.targetDate && eDate !== opts.targetDate) dateAndScopeOk = false;
      }
      if (dateAndScopeOk && opts.scope !== undefined && opts.scopeOfDir) {
        const attr = resolveTaskAttribution(t as any, {
          validScope,
          scopeOfDir: opts.scopeOfDir,
          fallbackScope: SCOPES_ON ? null : "",
        });
        if (attr.scope !== opts.scope) dateAndScopeOk = false;
        else if (entrySlug && attr.slug && entrySlug !== attr.slug) dateAndScopeOk = false;
        else resolvedSlug = attr.slug || entrySlug;
      }
    }

    if (dateAndScopeOk && (!t || !AUTO_NOISE_TASK_RE(t))) {
      materialBlocks.push(trimmed);
    }

    if (splitPoisoned.has(i)) continue;

    // 第一人称免审白名单核验
    if (taskId) {
      if (!t || !dateAndScopeOk || !isTrustedFirstPersonTask(t, taskMap)) continue;
      keptEntries.push({
        slug: resolvedSlug,
        text: stripFailedAttempts(trimmed),
        source: "inbox",
        taskId,
      });
      keptBlocks.push(trimmed);
    } else {
      // 无 taskId：仅放行有正向本机收割证明（capture 标记或结构化 Problem+Solution 且无外部来源标记）且具合法项目 slug 的记录
      if (UNTRUSTED_INBOX_SOURCE_RE.test(trimmed)) continue;
      if (!entrySlug) continue;
      const hasAnySourceLine = /来源:\s*/.test(trimmed);
      const provenLocal = PROVEN_LOCAL_SESSION_RE.test(trimmed) || (!hasAnySourceLine && HAS_STRUCTURED_CAPTURE_RE.test(trimmed));
      if (!provenLocal) continue;
      keptEntries.push({
        slug: entrySlug,
        text: stripFailedAttempts(trimmed),
        source: "inbox",
      });
      keptBlocks.push(trimmed);
    }
  }
  return {
    keptEntries,
    keptMarkdown: keptBlocks.join("\n\n"),
    materialMarkdown: materialBlocks.join("\n\n"),
  };
}

/** 构造结构化本人开发证据记录列表（同日、同 scope、单条隔离） */
export function buildOwnWorkRecords(
  rawInbox: string,
  tasks: Array<TaskLite & { project: string; slug?: string; task: string }>,
  allTasks: TaskLite[],
  opts: FilterInboxOptions = {},
): OwnWorkRecord[] {
  const taskMap = new Map(allTasks.map((t) => [t.id, t]));
  const { keptEntries } = filterFirstPersonInbox(rawInbox, allTasks, opts);
  const taskRecords: OwnWorkRecord[] = tasks
    .filter((t) => isTrustedFirstPersonTask(t, taskMap))
    .map((t) => {
      const slug = String(t.slug || t.project || "").trim().toLowerCase();
      return {
        slug: TASK_SLUG_RE.test(slug) ? slug : "",
        text: `[${slug || t.project}] ${t.task}`,
        source: "task" as const,
        ...(t.id ? { taskId: t.id } : {}),
      };
    });
  return [...keptEntries, ...taskRecords];
}

/** 兼容旧字符串签名的本人开发证据汇总 */
export function ownWorkEvidence(
  inbox: string,
  tasks: Array<TaskLite & { project: string; task: string }>,
  all: TaskLite[],
): string {
  const taskMap = new Map(all.map((t) => [t.id, t]));
  const { keptMarkdown } = filterFirstPersonInbox(inbox, all);
  const nonHeading = !/^## /m.test(inbox) && !inbox.trim().startsWith("---") ? inbox.trim() : "";
  return [keptMarkdown || nonHeading, ...tasks.filter((t) => isTrustedFirstPersonTask(t, taskMap)).map((t) => `[${t.project}] ${t.task}`)]
    .filter(Boolean)
    .join("\n");
}

// ---- 全局记忆候选（<scope>/memory/_candidates/YYYY-MM-DD.md）安全合并追加 ----

export interface GlobalCandidateItem {
  type: string;
  text: string;
  evidence?: string;
  suggest?: string;
  sourceId?: string;
}

const cleanSourceId = (v: unknown) => String(v ?? "").trim().slice(0, 96).replace(/[^\w.:/@-]/g, "");
const MAX_GLOBAL_CAND_ITEMS = 30;
const MAX_GLOBAL_CAND_FILE_BYTES = 256 * 1024;
const GLOBAL_SRC_EOL_RE = /\s*<!--\s*src:([^\s>]+?)\s*-->\s*$/;

function parseExistingGlobalCandidates(raw: string): { norms: Set<string>; idToNorm: Map<string, string> } {
  const norms = new Set<string>();
  const idToNorm = new Map<string, string>();
  const lines = String(raw || "").replace(/\r\n/g, "\n").split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  let cur: { head: string; full?: string; sid?: string } | null = null;
  const flush = () => {
    if (!cur) return;
    const text = cur.full || cur.head;
    const n = normExactText(text);
    if (n) {
      norms.add(n);
      if (cur.sid) idToNorm.set(cur.sid, n);
    }
    cur = null;
  };
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fm = trimmed.match(/^(`{3,}|~{3,})/);
    if (fm) {
      const ch = fm[1][0], n = fm[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    const hm = line.match(/^##\s+\[[^\]]+\]\s+(.+)$/);
    if (hm) {
      flush();
      const rawHead = hm[1];
      const sid = rawHead.match(GLOBAL_SRC_EOL_RE)?.[1];
      const head = rawHead.replace(GLOBAL_SRC_EOL_RE, "").trim();
      cur = { head, ...(sid ? { sid } : {}) };
      continue;
    }
    if (cur && line.startsWith("- 内容：")) {
      cur.full = line.slice("- 内容：".length).trim();
    }
  }
  flush();
  return { norms, idToNorm };
}

function pidIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e?.code === "EPERM"; }
}

/** 带持有者身份令牌校验的跨进程文件锁（P1-F）：
 *  - 写入 { pid, token, createdAt }；
 *  - 仅在原持有进程已退出或超时 >15s 时回收死锁；
 *  - 释放前核验锁文件仍归属于当前 token，绝不误删后继写者的锁。 */
export function withFileLock<T>(lockPath: string, fn: () => T): T {
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
  let acquired = false;
  const deadline = Date.now() + 2_000;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try { writeFileSync(fd, payload); } finally { closeSync(fd); }
      acquired = true;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try {
        let stale = false;
        try {
          const cur = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; createdAt?: number };
          const age = Date.now() - (typeof cur.createdAt === "number" ? cur.createdAt : statSync(lockPath).mtimeMs);
          stale = (Number.isInteger(cur.pid) && !pidIsAlive(cur.pid!)) || age > 15_000;
        } catch {
          stale = Date.now() - statSync(lockPath).mtimeMs > 15_000;
        }
        if (stale) unlinkSync(lockPath);
      } catch { /* 竞态忽略 */ }
      if (Date.now() >= deadline) throw new Error("候选文件正在被其他进程写入，请稍后重试");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; token?: string };
      if (cur.pid === process.pid && cur.token === token) unlinkSync(lockPath);
    } catch { /* 已被回收或已不存在 */ }
  }
}

const MAX_GLOBAL_CAND_TEXT_CHARS = 1000;

/** 原子合并追加到 <scope>/memory/_candidates/YYYY-MM-DD.md（P0-07 / P1-F）：
 *  - 物理路径校验从规范化 VAULT_ROOT 逐层验证（禁止软链、硬链与越界）；
 *  - 保留候选完整正文（超 1000 字显式拒绝，绝不静默截断丢结论），按全文精确指纹去重，同 sourceId 不同正文绝不吞掉；
 *  - 拒绝超限批提交（>30 条）、全空白提交与 256KB 单日上限，持有者令牌文件锁防跨进程覆盖竞争。 */
export function appendGlobalMemoryCandidates(
  scope: Scope,
  date: string,
  items: readonly GlobalCandidateItem[],
  vaultOverride?: { root: string; scopes: readonly Scope[] },
): { ok: true; file: string; added: number; skipped: number } | { ok: false; code: "invalid"; msg: string } {
  const vaultRoot = vaultOverride?.root ?? VAULT_ROOT;
  const allowedScopes = vaultOverride?.scopes ?? ALL_SCOPES;
  if (typeof scope !== "string" || !(allowedScopes as readonly string[]).includes(scope)) {
    return { ok: false, code: "invalid", msg: `scope 不合法：${String(scope).slice(0, 20)}` };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, code: "invalid", msg: `日期格式必须是 YYYY-MM-DD：${date}` };
  if (!Array.isArray(items) || !items.length) return { ok: false, code: "invalid", msg: "候选列表为空" };
  if (items.length > MAX_GLOBAL_CAND_ITEMS) {
    return { ok: false, code: "invalid", msg: `单次最多提交 ${MAX_GLOBAL_CAND_ITEMS} 条候选（收到 ${items.length} 条）` };
  }

  const memDir = scope ? join(vaultRoot, scope, "memory") : join(vaultRoot, "memory");
  const dir = join(memDir, "_candidates");
  const safeDir = resolveSafeVaultPath(vaultRoot, dir, { rejectSymlink: true });
  if (!safeDir.ok) return { ok: false, code: "invalid", msg: safeDir.msg };
  const file = join(safeDir.physical, `${date}.md`);
  const safeFile = resolveSafeVaultPath(vaultRoot, file, { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeFile.ok) return { ok: false, code: "invalid", msg: safeFile.msg };

  const cleanedItems: Array<{ type: string; text: string; evidence: string; suggest: string; sourceId: string }> = [];
  for (const raw of items) {
    const text = stripReservedMarkers(String(raw?.text ?? "")).replace(/\s+/g, " ").trim();
    if ([...text].length > MAX_GLOBAL_CAND_TEXT_CHARS) {
      return { ok: false, code: "invalid", msg: `单条候选正文不能超过 ${MAX_GLOBAL_CAND_TEXT_CHARS} 字（收到 ${[...text].length} 字，拒绝静默截断）` };
    }
    cleanedItems.push({
      type: String(raw?.type ?? "note").trim().toLowerCase().replace(/[^\w-]/g, "").slice(0, 32) || "note",
      text,
      evidence: stripReservedMarkers(String(raw?.evidence ?? "")).replace(/\s+/g, " ").trim().slice(0, 300),
      suggest: stripReservedMarkers(String(raw?.suggest ?? "?")).replace(/\s+/g, " ").trim().slice(0, 80) || "?",
      sourceId: cleanSourceId(raw?.sourceId),
    });
  }
  if (!cleanedItems.some((x) => x.text.length > 0)) {
    return { ok: false, code: "invalid", msg: "候选内容均为空" };
  }

  mkdirSync(safeDir.physical, { recursive: true });
  const lockPath = join(safeDir.physical, `.${date}.lock`);
  try {
    return withFileLock(lockPath, () => {
      const recheck = resolveSafeVaultPath(vaultRoot, safeFile.physical, { rejectSymlink: true, mustBeMarkdown: true });
      if (!recheck.ok) return { ok: false, code: "invalid", msg: recheck.msg } as const;
      const existingRaw = existsSync(recheck.physical) ? readFileSync(recheck.physical, "utf8") : "";
      const { norms: existingNorms, idToNorm: existingIdToNorm } = parseExistingGlobalCandidates(existingRaw);

      const toAppend: string[] = [];
      let added = 0, skipped = 0;
      for (const item of cleanedItems) {
        if (!item.text) { skipped++; continue; }
        const norm = normExactText(item.text);
        if (norm && existingNorms.has(norm)) { skipped++; continue; }
        let sid = item.sourceId;
        if (sid && existingIdToNorm.has(sid)) {
          if (existingIdToNorm.get(sid) === norm) { skipped++; continue; }
          // 同 sourceId 但正文不同：绝不吞掉新候选，清掉冲突 sid 保留正文
          sid = "";
        }
        if (norm) {
          existingNorms.add(norm);
          if (sid) existingIdToNorm.set(sid, norm);
        }
        const headingText = item.text.length > 100 ? `${item.text.slice(0, 99)}…` : item.text;
        toAppend.push([
          `## [${item.type}] ${headingText}${sid ? ` <!-- src:${sid} -->` : ""}`,
          ...(item.text.length > 100 ? [`- 内容：${item.text}`] : []),
          ...(item.evidence ? [`- 证据：「${item.evidence}」`] : []),
          `- 建议写入：${item.suggest}`,
          "",
        ].join("\n"));
        added++;
      }

      if (!added) return { ok: true, file: recheck.physical, added: 0, skipped } as const;

      const header = [
        "---", `date: ${date}`, ...(scope ? [`scope: ${scope}`] : []), "status: pending_review", "---", "",
        `# ${date} 记忆候选（待确认）`, "",
        "> 确认后把内容合并进对应正式文件，然后删掉本文件（或整段删掉不要的）。",
        "",
      ].join("\n");
      const base = existingRaw ? existingRaw.replace(/\s*$/, "\n\n") : header;
      const nextContent = `${base}${toAppend.join("\n")}`;
      if (Buffer.byteLength(nextContent, "utf8") > MAX_GLOBAL_CAND_FILE_BYTES) {
        return { ok: false, code: "invalid", msg: `当日候选文件超过 ${Math.floor(MAX_GLOBAL_CAND_FILE_BYTES / 1024)}KB 上限，请先清理待审候选` } as const;
      }
      writeFileAtomic(recheck.physical, nextContent, { mode: 0o600 });
      log(`memory: ${scope || "default"} +${added} 条全局候选（跳过重复 ${skipped}）→ ${recheck.physical}`);
      return { ok: true, file: recheck.physical, added, skipped } as const;
    });
  } catch (e: any) {
    return { ok: false, code: "invalid", msg: String(e?.message || e).slice(0, 120) };
  }
}

// ---- 按 scope 隔离的提取状态（memoryExtractV2，向下兼容旧 work 单日状态） ----

export interface DailyExtractRetry { date: string; attempts: number; lastAt: string; gaveUp?: boolean }

interface ScopeExtractState {
  doneDate?: string;
  candidatesDay?: string;
  retry?: DailyExtractRetry;
}

function getScopeExtractState(st: Record<string, any>, scope: Scope): ScopeExtractState {
  const key = scopeKey(scope);
  if (st.memoryExtractV2 && Object.prototype.hasOwnProperty.call(st.memoryExtractV2, key)) {
    return (st.memoryExtractV2[key] || {}) as ScopeExtractState;
  }
  // 一次性旧版单侧状态回落（P1-E）：仅认已完成整轮提取的 dailyMemoryExtractDay，不因旧版提前落盘的半完成 memoryCandidatesDay 误跳过
  if (!st.memoryExtractV2Migrated && scope === WORK_SCOPE) {
    const verifiedDone = typeof st.dailyMemoryExtractDay === "string" ? st.dailyMemoryExtractDay : undefined;
    return {
      doneDate: verifiedDone,
      candidatesDay: verifiedDone && st.memoryCandidatesDay === verifiedDone ? verifiedDone : undefined,
      retry: st.dailyMemoryExtractRetry as DailyExtractRetry | undefined,
    };
  }
  return {};
}

function setScopeExtractState(scope: Scope, mut: (entry: ScopeExtractState, root: Record<string, any>) => void) {
  const key = scopeKey(scope);
  updateState((s) => {
    if (!s.memoryExtractV2 || typeof s.memoryExtractV2 !== "object") s.memoryExtractV2 = {};
    // 首次迁入 V2 时先继承旧版状态（保留已有 retry 次数与进度，P1-05）
    const cur: ScopeExtractState = Object.prototype.hasOwnProperty.call(s.memoryExtractV2, key)
      ? { ...(s.memoryExtractV2[key] || {}) }
      : { ...getScopeExtractState(s, scope) };
    mut(cur, s);
    s.memoryExtractV2[key] = cur;
    s.memoryExtractV2Migrated = true;
    if (scope === WORK_SCOPE) {
      if (cur.doneDate) s.dailyMemoryExtractDay = cur.doneDate;
      if (cur.candidatesDay) s.memoryCandidatesDay = cur.candidatesDay;
      if (cur.retry) s.dailyMemoryExtractRetry = cur.retry;
      else delete s.dailyMemoryExtractRetry;
    }
  });
}

export interface ExtractCandidatesOptions {
  scope?: Scope;
  ownRecords?: OwnWorkRecord[];
  force?: boolean;
}

/** 构造项目免审统一 1-to-1 别名表（P0-02）：
 *  - 严禁把 `r.projects` 关联项目当作主项目别名；
 *  - 将 `role.history` 与 `domain-<short>` 合并进同一冲突统计表，且共同排除同 scope 活跃主项目与已有实体项目目录；
 *  - 任意别名若被 >=2 个项目声明，或同 scope 下存在同名项目目录，一律禁用别名，只允许精确 slug。 */
export function buildStrictAliasesBySlug(
  ownedRoles: Array<{ primaryProject: string; history: string[] }>,
  scope: Scope,
  existingDirsOverride?: ReadonlySet<string>,
): Map<string, Set<string>> {
  const activeSlugs = new Set(ownedRoles.map((r) => r.primaryProject.toLowerCase()));
  const pBase = projectsDir(scope);
  const existingDirs = existingDirsOverride ?? new Set<string>(
    existsSync(pBase) ? readdirSync(pBase).map((d) => d.toLowerCase()) : [],
  );
  const claimers = new Map<string, Set<string>>();
  const addClaim = (alias: string, owner: string) => {
    const a = alias.trim().toLowerCase();
    if (!a || a === owner || activeSlugs.has(a) || existingDirs.has(a)) return;
    let s = claimers.get(a);
    if (!s) { s = new Set(); claimers.set(a, s); }
    s.add(owner);
  };
  for (const r of ownedRoles) {
    const p = r.primaryProject.toLowerCase();
    for (const h of r.history || []) addClaim(h, p);
    if (p.startsWith("domain-")) addClaim(p.slice("domain-".length), p);
  }
  const map = new Map<string, Set<string>>();
  for (const r of ownedRoles) {
    const p = r.primaryProject.toLowerCase();
    const set = new Set<string>([p]);
    for (const [alias, owners] of claimers) {
      if (owners.size === 1 && owners.has(p)) set.add(alias);
    }
    map.set(p, set);
  }
  return map;
}

const contentHash = (parts: string[], n = 12) =>
  createHash("sha256").update(parts.join("|"), "utf8").digest("hex").slice(0, n);

/** 从当日工作记录提取候选记忆（按 scope 隔离）：
 *  - 有负责角色的项目的决策：证据在单条同项目本人开发记录里全段顺序命中、正文忠实且无冲突 → 直接记入 decisions.md（自动、可撤销）；
 *    若与已有决策冲突或证据不严密 → 退回项目候选交人裁决；
 *  - 角色判断准则/协作约定/跨项目角色决策 → 稳定内容哈希 candidateId 写入角色候选（永不自动写正式文件、崩溃重跑幂等）；
 *  - 其余（人物/承诺/目标等）→ 安全合并写入 <scope>/memory/_candidates/{today}.md。
 *  完成全部落盘后才写 candidatesDay 状态标记（崩溃安全）。 */
async function extractCandidatesCore(
  material: string,
  ownWork = "",
  dateOverride?: string,
  opts: ExtractCandidatesOptions = {},
): Promise<{
  status: "extracted" | "llm_failed" | "write_failed" | "already_ran";
  file: string | null;
  routed: number;
  recorded: number;
  roleRouted: number;
  triage?: { archived: number; committed: number; merged: number; discarded: number; needsConfirm: number };
}> {
  const scope = validScope(opts.scope) ? opts.scope : WORK_SCOPE;
  ensureSeed(scope);
  const today = dateOverride || fmt(new Date(), "date");
  const st = loadState();
  const prevState = getScopeExtractState(st, scope);
  if (!opts.force && prevState.candidatesDay === today) {
    return { status: "already_ran", file: null, routed: 0, recorded: 0, roleRouted: 0 };
  }

  const { listRoles, createRoleCandidate } = await import("./roles.ts");
  const activeScopeRoles = listRoles().filter((r) => r.scope === scope && !r.conflict);
  const ownedRoles = activeScopeRoles.filter((r) => r.type === "project" && r.primaryProject);
  const owned = new Set(ownedRoles.map((r) => r.primaryProject));
  const roleIds = new Set(activeScopeRoles.map((r) => r.id));
  const roleNameByProject = new Map(ownedRoles.map((r) => [r.primaryProject, r.name]));
  const roleNameById = new Map(activeScopeRoles.map((r) => [r.id, r.name]));
  const aliasesBySlug = buildStrictAliasesBySlug(ownedRoles, scope);

  const res = await llmJson([
    "从下面的当日工作记录中提取值得记住的记忆条目，并给出准确分类，配合系统「默认自动处理 + 仅不确定/重大项交人确认」分级流程：",
    "- fact：有明确原文证据的客观事实、系统现状、接口契约或已上线变更（不夹杂推测）",
    "- person：关键人物职责、协作关系、团队归属或对接分工",
    "- commitment：明确答应别人要做的事情或项目推进中明确的约定（未确定的时间安排保留原貌，严禁脑补截止日期）",
    "- operations / pitfall：已验证的运维/排障规范或已知陷阱（项目级填 project）",
    "- decision：重要决策及理由（项目级写 project，跨项目角色拍板写 role；涉及战略/主线/长期取舍/权限红线时将 major 设为 true）",
    "- goal / preference：阶段或长期目标变化、个人长期偏好（将留待用户确认）",
    "- role_principle：角色判断原则、用户纠偏、跨角色协作约定与禁区（填 role，只提可跨次复用的稳定准则）",
    "- 临时沟通、纯过程流水、一次性寒暄不要提取（如无法避免请标 type=\"low_value\"）。",
    "严格要求：每条必须带原文证据（记录里明确说了的），禁止推断和脑补；如果内容属于推测、待确认或意图不明确，设 uncertain=true；如果是对已有记忆的进展更新，设 progress_update=true；没有值得记的就输出空数组。",
    `输出严格 JSON：{"candidates": [{"type": "fact|person|commitment|operations|pitfall|decision|goal|preference|role_principle|low_value", "text": "<一句话>", "evidence": "<原文引用>", "suggest": "<建议写进哪个文件>", "project": "<项目级条目属于下面哪个项目就填它的 slug；否则空串>", "role": "<角色原则或跨项目角色决策属于下面哪个角色就填它的 id；否则空串>", "confidence": "high|medium|low", "uncertain": false, "major": false, "progress_update": false}]}`,
    ...(ownedRoles.length ? ["", "=== 有负责角色的项目（slug：角色）===", ...ownedRoles.map((r) => `- ${r.primaryProject}：${r.name}`)] : []),
    ...(activeScopeRoles.length ? ["", "=== 在岗角色（id：名称 · 职责）===", ...activeScopeRoles.map((r) => `- ${r.id}：${r.name}${r.description ? ` · ${r.description.replace(/\s+/g, " ").slice(0, 60)}` : ""}`)] : []),
    "",
    "=== 当日记录 ===",
    material.slice(0, 30_000),
    "",
    "=== 已有记忆（避免重复提取；若属已有事项的新进展请标 progress_update=true）===",
    readCap("commitments.md", 1500, scope),
    readCap("goals.md", 1000, scope),
    readCap("people.md", 1000, scope),
    readCap("facts.md", 1000, scope),
  ].join("\n"));

  const all = res?.candidates;
  if (!Array.isArray(all)) {
    log(`memory[${scope || "default"}]: 候选记忆没提出来（模型没给结果），下次再试`);
    return { status: "llm_failed", file: null, routed: 0, recorded: 0, roleRouted: 0 };
  }
  if (!all.length) {
    setScopeExtractState(scope, (e) => { e.candidatesDay = today; });
    log(`memory[${scope || "default"}]: 今天没有候选记忆`);
    return { status: "extracted", file: null, routed: 0, recorded: 0, roleRouted: 0 };
  }

  const records = opts.ownRecords ?? parseOwnWorkString(ownWork);
  const { toProject, toRole, rest } = routeCandidates(all.slice(0, 12), owned, roleIds);
  let routed = 0, recorded = 0, roleRouted = 0;
  const triage = { archived: 0, committed: 0, merged: 0, discarded: 0, needsConfirm: 0 };
  const { createProjectCandidate, appendProjectDecision } = await import("./project-memory.ts");
  const MT = await import("./memory-triage.ts");
  const useAutoTriage = MT.autoTriageEnabled();

  const parseHint = (c: any) => ({
    confidence: c?.confidence === "low" || c?.confidence === "medium" || c?.confidence === "high" ? c.confidence : undefined,
    uncertain: c?.uncertain === true,
    major: c?.major === true,
    lowValue: String(c?.type ?? "").trim().toLowerCase() === "low_value",
    progressUpdate: c?.progress_update === true,
  });

  const bumpTriage = (action: import("./memory-triage.ts").TriageAction) => {
    if (action === "auto_archived") triage.archived++;
    else if (action === "auto_committed") triage.committed++;
    else if (action === "auto_merged") triage.merged++;
    else if (action === "auto_discarded") triage.discarded++;
    else triage.needsConfirm++;
  };

  for (const { slug, c } of toProject) {
    const type = String(c?.type ?? "decision").trim().toLowerCase() || "decision";
    const text = stripReservedMarkers(String(c.text ?? "")).slice(0, 1000);
    const evidence = stripReservedMarkers(String(c.evidence ?? "")).slice(0, 2000);
    const sourceId = `daily:${today}:${contentHash([scope || "default", today, slug, normExactText(text)])}`;
    const ownerName = roleNameByProject.get(slug) || slug;

    if (type === "decision") {
      if (evidenceMatchesProjectOwnWork(evidence, text, slug, records, aliasesBySlug.get(slug.toLowerCase())) && !c?.uncertain && !c?.major) {
        const a = appendProjectDecision(slug, scope, { text, evidence, sourceDate: today, sourceId });
        if (a.ok) {
          if (a.appended) {
            recorded++;
            bumpTriage("auto_archived");
            MT.appendTriageLedger(scope, {
              op: "record",
              entry: {
                id: a.id || `${today.replaceAll("-", "")}-${contentHash([slug, text], 6)}`,
                scope,
                date: today,
                at: new Date().toISOString(),
                source: "daily_extract",
                action: "auto_archived",
                reasonCode: "objective_fact",
                reason: "本人开发记录实证决策，自动归档",
                kind: "project",
                entity: slug,
                owner: ownerName,
                type: "decision",
                text,
                evidence,
                sourceDate: today,
                sourceId,
                targetKey: "decisions",
                targetPath: `${scope ? `${scope}/` : ""}projects/${slug}/decisions.md`,
                autoId: a.id,
                restoreSnapshot: {
                  kind: "project",
                  scope,
                  entity: slug,
                  date: today,
                  type: "decision",
                  text,
                  evidence,
                  sourceChat: `digest:${today}`,
                  sourceType: "daily_extract",
                  sourceDate: today,
                  sourceId,
                },
              },
            }, today);
            continue;
          }
          if (a.duplicate) {
            bumpTriage("auto_merged");
            MT.appendTriageLedger(scope, {
              op: "record",
              entry: {
                id: `${today.replaceAll("-", "")}-${contentHash([slug, "dup", text], 6)}`,
                scope,
                date: today,
                at: new Date().toISOString(),
                source: "daily_extract",
                action: "auto_merged",
                reasonCode: "duplicate_recorded",
                reason: "已有相同项目决策，自动合并去重",
                kind: "project",
                entity: slug,
                owner: ownerName,
                type: "decision",
                text,
                evidence,
                sourceDate: today,
                sourceId,
                targetKey: "decisions",
                targetPath: `${scope ? `${scope}/` : ""}projects/${slug}/decisions.md`,
                mergedInto: a.duplicate,
                mergeMode: "dedup",
              },
            }, today);
            log(`memory[${scope || "default"}]: ${slug} ${a.msg}`);
            continue;
          }
          if (a.conflict) {
            log(`memory[${scope || "default"}]: ${slug} ${a.msg}，退回候选`);
          }
        } else {
          log(`memory[${scope || "default"}]: 决策自动记入 ${slug} 没成功，退回候选：${(a as { msg: string }).msg}`);
        }
      }
      const r = createProjectCandidate(slug, scope, {
        text, evidence, sourceChatId: `digest:${today}`,
        kind: "decision", sourceType: "daily_extract", sourceDate: today, sourceId,
      });
      if (r.ok) {
        if (!r.deduplicated) {
          routed++;
          bumpTriage("needs_confirm");
          MT.appendTriageLedger(scope, {
            op: "record",
            entry: {
              id: `${today.replaceAll("-", "")}-${contentHash([slug, "nc", text], 6)}`,
              scope,
              date: today,
              at: new Date().toISOString(),
              source: "daily_extract",
              action: "needs_confirm",
              reasonCode: c?.major ? "major_decision" : "uncertain_or_ambiguous",
              reason: c?.major ? "重大项目决策，留待人工确认" : "非本人第一人称实证或存在冲突，留待人工确认",
              kind: "project",
              entity: slug,
              owner: ownerName,
              type: "decision",
              text,
              evidence,
              sourceDate: today,
              sourceId,
              targetKey: "decisions",
              targetPath: `${scope ? `${scope}/` : ""}projects/${slug}/decisions.md`,
            },
          }, today);
        }
      } else {
        log(`memory[${scope || "default"}]: 决策候选分给 ${slug} 没成功，留在当日候选里：${(r as { msg: string }).msg}`);
        rest.push(c);
      }
      continue;
    }

    if (useAutoTriage) {
      const tr = MT.executeTriageForItem({
        scope,
        kind: "project",
        entity: slug,
        owner: ownerName,
        type,
        text,
        evidence,
        sourceDate: today,
        sourceChat: `digest:${today}`,
        sourceType: "daily_extract",
        sourceId,
        hint: parseHint(c),
      }, { source: "daily_extract", date: today, createCandidateOnConfirm: true });
      if (tr.ok) {
        bumpTriage(tr.entry.action);
        if (tr.entry.action === "auto_archived") recorded++;
        else if (tr.entry.action === "needs_confirm" && tr.candidateCreated) routed++;
        continue;
      }
    }
    const r = createProjectCandidate(slug, scope, {
      text, evidence, sourceChatId: `digest:${today}`,
      kind: type, sourceType: "daily_extract", sourceDate: today, sourceId,
    });
    if (r.ok) { if (!r.deduplicated) { routed++; bumpTriage("needs_confirm"); } }
    else { rest.push(c); }
  }

  for (const { roleId, c } of toRole) {
    const text = stripReservedMarkers(String(c.text ?? "")).slice(0, 1000);
    const evidence = stripReservedMarkers(String(c.evidence ?? "")).slice(0, 2000);
    const dayCompact = today.replaceAll("-", "");
    const stableCid = `${dayCompact}-d${contentHash([scope || "default", today, roleId, normExactText(text)], 8)}`;
    if (useAutoTriage) {
      const tr = MT.executeTriageForItem({
        scope,
        kind: "role",
        entity: roleId,
        owner: roleNameById.get(roleId) || roleId,
        type: String(c?.type ?? "role_principle"),
        text,
        evidence,
        sourceDate: today,
        sourceChat: `digest:${today}`,
        hint: parseHint(c),
      }, { source: "daily_extract", date: today, createCandidateOnConfirm: true });
      if (tr.ok) {
        bumpTriage(tr.entry.action);
        if (tr.entry.action === "needs_confirm" && tr.candidateCreated) roleRouted++;
        continue;
      }
    }
    const r = createRoleCandidate(roleId, {
      text, evidence, sourceChatId: `digest:${today}`,
    }, { candidateId: stableCid, expectedScope: scope });
    if (r.ok) { roleRouted++; bumpTriage("needs_confirm"); }
    else if ((r as { code?: string; msg?: string }).code === "conflict" && String((r as { msg?: string }).msg || "").includes("已发行")) {
      log(`memory[${scope || "default"}]: 角色候选 ${roleId}/${stableCid} 已存在，幂等跳过`);
    } else {
      log(`memory[${scope || "default"}]: 角色候选分给 ${roleId} 没成功，留在当日候选里：${(r as { msg: string }).msg}`);
      rest.push(c);
    }
  }

  let file: string | null = null;
  let hadWriteFailure = false;
  if (rest.length) {
    if (useAutoTriage) {
      for (const c of rest.slice(0, 10)) {
        const type = String(c?.type ?? "note").trim().toLowerCase() || "note";
        const text = stripReservedMarkers(String(c?.text ?? "")).replace(/\s+/g, " ").trim().slice(0, MAX_GLOBAL_CAND_TEXT_CHARS);
        if (!text) continue;
        const sourceId = `daily:${today}:g-${contentHash([scope || "default", today, type, normExactText(text)])}`;
        const tr = MT.executeTriageForItem({
          scope,
          kind: "global",
          owner: scope === "private" ? "个人" : "工作",
          type,
          text,
          evidence: String(c?.evidence ?? ""),
          suggest: String(c?.suggest ?? "?"),
          sourceDate: today,
          sourceChat: `digest:${today}`,
          sourceId,
          hint: parseHint(c),
        }, { source: "daily_extract", date: today, createCandidateOnConfirm: true });
        if (!tr.ok) {
          hadWriteFailure = true;
          log(`memory[${scope || "default"}]: 全局条目分级落盘失败：${(tr as { msg: string }).msg}`);
          continue;
        }
        bumpTriage(tr.entry.action);
        if (tr.entry.action === "auto_archived" || tr.entry.action === "auto_committed") recorded++;
        if (tr.candidateFile && !file) file = tr.candidateFile;
      }
    } else {
      const items: GlobalCandidateItem[] = rest.slice(0, 8).map((c: any) => {
        const type = String(c?.type ?? "note");
        const text = stripReservedMarkers(String(c?.text ?? "")).replace(/\s+/g, " ").trim().slice(0, MAX_GLOBAL_CAND_TEXT_CHARS);
        return {
          type,
          text,
          evidence: String(c?.evidence ?? ""),
          suggest: String(c?.suggest ?? "?"),
          sourceId: `daily:${today}:g-${contentHash([scope || "default", today, type.toLowerCase(), normExactText(text)])}`,
        };
      });
      const appended = appendGlobalMemoryCandidates(scope, today, items);
      if (appended.ok) {
        if (appended.added > 0) { file = appended.file; triage.needsConfirm += appended.added; }
      } else {
        hadWriteFailure = true;
        log(`memory[${scope || "default"}]: 全局候选落盘失败，保留重试状态：${(appended as { msg?: string }).msg || "unknown"}`);
      }
    }
  }

  if (recorded) log(`memory[${scope || "default"}]: 自动归档/入承诺 ${recorded} 条（可撤销）`);
  if (routed) log(`memory[${scope || "default"}]: ${routed} 条项目候选留待确认`);
  if (roleRouted) log(`memory[${scope || "default"}]: ${roleRouted} 条角色原则候选留待确认`);

  if (hadWriteFailure) {
    return { status: "write_failed", file, routed, recorded, roleRouted, triage };
  }

  setScopeExtractState(scope, (e) => { e.candidatesDay = today; });
  return { status: "extracted", file, routed, recorded, roleRouted, triage };
}

/** 保持兼容返回形状 { file, routed, recorded, roleRouted } 的公开提取入口 */
export async function extractCandidates(
  material: string,
  ownWork = "",
  dateOverride?: string,
  opts: ExtractCandidatesOptions = {},
): Promise<{ file: string | null; routed: number; recorded: number; roleRouted: number }> {
  const { file, routed, recorded, roleRouted } = await extractCandidatesCore(material, ownWork, dateOverride, opts);
  return { file, routed, recorded, roleRouted };
}

export const DAILY_EXTRACT_MAX_ATTEMPTS = 6;
export interface DailyMemoryExtractScopeResult {
  scope: Scope;
  status: "extracted" | "no_evidence" | "already_ran" | "retry_later";
  file: string | null;
  routed: number;
  recorded: number;
  roleRouted: number;
  triage?: { archived: number; committed: number; merged: number; discarded: number; needsConfirm: number };
}
export interface DailyMemoryExtractResult {
  status: "extracted" | "no_evidence" | "already_ran" | "retry_later" | "busy";
  date: string;
  file: string | null;
  routed: number;
  recorded: number;
  roleRouted: number;
  triage?: { archived: number; committed: number; merged: number; discarded: number; needsConfirm: number };
  byScope?: Record<string, DailyMemoryExtractScopeResult>;
}

export function normalizeDailyExtractTime(raw?: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : "00:05";
}

/** 凌晨时点（< 12:00，如默认 00:05）提取刚结束的前一自然日；傍晚/夜间时点（>= 12:00，如 23:00）提取当天 */
export function dailyExtractTargetDate(now: Date, scheduleHm: string): string {
  return scheduleHm < "12:00"
    ? fmt(new Date(now.getTime() - 24 * 3600_000), "date")
    : fmt(now, "date");
}

let dailyExtractInFlight = false;
const MAX_INBOX_READ_BYTES = 512 * 1024;
const MAX_MATERIAL_INBOX_CHARS = 20_000;

async function runDailyExtractForScope(
  scope: Scope,
  targetDate: string,
  now: Date,
  force: boolean,
  allTasks: import("./dispatch.ts").WorkTask[],
  scopeOfDir: (dir: string) => Scope,
): Promise<{ res: DailyMemoryExtractScopeResult; touchedSlugs: Set<string> }> {
  const empty = (status: DailyMemoryExtractScopeResult["status"]): DailyMemoryExtractScopeResult =>
    ({ scope, status, file: null, routed: 0, recorded: 0, roleRouted: 0 });
  const touchedSlugs = new Set<string>();

  const st = loadState();
  const prev = getScopeExtractState(st, scope);
  if (!force && (prev.doneDate === targetDate || prev.candidatesDay === targetDate)) {
    return { res: empty("already_ran"), touchedSlugs };
  }
  if (!force && prev.retry?.date === targetDate) {
    if (prev.retry.gaveUp) return { res: empty("already_ran"), touchedSlugs };
    if (now.getTime() - Date.parse(prev.retry.lastAt) < 55 * 60_000) return { res: empty("retry_later"), touchedSlugs };
  }

  const markDone = () => setScopeExtractState(scope, (e) => {
    e.doneDate = targetDate;
    delete e.retry;
  });

  // 1) 读当日 inbox（经物理路径守卫 + 安全上限 512KB；若发生字节截断标记 truncated=true，避免残缺末条丢掉来源标记）
  const inboxFile = join(inboxDir(scope), `${targetDate}.md`);
  let rawInbox = "";
  let inboxTruncated = false;
  const safeInbox = resolveSafeVaultPath(VAULT_ROOT, inboxFile, { rejectSymlink: true, mustBeMarkdown: true });
  if (safeInbox.ok && existsSync(safeInbox.physical)) {
    const buf = readFileSync(safeInbox.physical);
    inboxTruncated = buf.byteLength > MAX_INBOX_READ_BYTES;
    rawInbox = buf.subarray(0, MAX_INBOX_READ_BYTES).toString("utf8");
  }
  const { personal } = scope === "work" && SCOPES_ON ? projectScope() : { personal: [] as string[] };
  const isPersonal = (s: string) => personal.some((p) => p && s.toLowerCase().includes(p.toLowerCase()));

  // 2) 使用共享纯函数解析任务归属（开启分流时无法可靠归属的任务不落入任意一侧，P1-07）
  const tasks = allTasks
    .filter((t) =>
      t.kind !== "role-main"
      && t.kind !== "org-main"
      && t.kind !== "routine"
      && !t.shiftJobId
      && !t.automation
      && (fmt(new Date(t.startedAt), "date") === targetDate || (t.endedAt ? fmt(new Date(t.endedAt), "date") === targetDate : false)),
    )
    .map((t) => ({ t, attr: resolveTaskAttribution(t, { validScope, scopeOfDir, fallbackScope: SCOPES_ON ? null : "" }) }))
    .filter(({ t, attr }) => attr.scope === scope && !(scope === "work" && SCOPES_ON && isPersonal(attr.slug || t.project)));

  const filterOpts: FilterInboxOptions = { targetDate, scope, scopeOfDir, truncated: inboxTruncated };
  const { keptEntries, materialMarkdown } = filterFirstPersonInbox(rawInbox, allTasks, filterOpts);
  const hasInboxEntries = materialMarkdown.trim().length > 0;
  if (!hasInboxEntries && tasks.length === 0) {
    log(`memory[${scope || "default"}]: ${targetDate} 没有开发与任务记录，跳过每日记忆提取`);
    if (!force) markDone();
    return { res: empty("no_evidence"), touchedSlugs };
  }

  for (const e of keptEntries) if (e.slug) touchedSlugs.add(e.slug);
  for (const { attr } of tasks) if (attr.slug) touchedSlugs.add(attr.slug);

  const { configuredRoutes, routesGuide } = await import("./project-routes.ts");
  // 给模型的素材先过滤掉自动化噪声后再截断 20k；第一人称免审证据走完整 rawInbox 的白名单解析
  const materialInbox = materialMarkdown.slice(0, MAX_MATERIAL_INBOX_CHARS);
  const material = [
    ...(scope === "work" && personal.length ? [`【红线】只提取公司/工作相关记忆；以下私人项目即使出现在素材里也忽略：${personal.join("、")}。`] : []),
    routesGuide(configuredRoutes(scope)),
    "=== 当日会话收割 ===",
    materialInbox || "(无)",
    `=== 当日任务（${tasks.length}）===`,
    ...(tasks.length
      ? tasks.map(({ t, attr }) => `- [${attr.slug || t.project}]${t.modelInput ? "（外部/主会话触发）" : ""} ${String(t.task || "").slice(0, 300)} → ${t.status}${t.exitCode !== undefined ? ` (exit ${t.exitCode})` : ""}`)
      : ["(无)"]),
  ].filter(Boolean).join("\n");

  const ownRecords = buildOwnWorkRecords(
    rawInbox,
    tasks.map(({ t, attr }) => ({ ...t, slug: attr.slug || t.project })),
    allTasks,
    filterOpts,
  );
  const extracted = await extractCandidatesCore(material, "", targetDate, { scope, ownRecords, force });

  // 显式按 extractCandidates 返回状态判断是否成功（llm_failed 与 write_failed 均进入重试，绝不误标完成，P1-E）
  if (extracted.status === "llm_failed" || extracted.status === "write_failed") {
    if (!force) {
      setScopeExtractState(scope, (e) => {
        const attempts = (e.retry?.date === targetDate ? e.retry.attempts : 0) + 1;
        if (attempts >= DAILY_EXTRACT_MAX_ATTEMPTS) {
          e.doneDate = targetDate;
          e.retry = { date: targetDate, attempts, lastAt: now.toISOString(), gaveUp: true };
          log(`memory[${scope || "default"}]: ${targetDate} 每日记忆提取重试已达上限（${attempts} 次），今日跳过`);
        } else {
          e.retry = { date: targetDate, attempts, lastAt: now.toISOString() };
        }
      });
    }
    return { res: empty("retry_later"), touchedSlugs };
  }

  if (!force) markDone();
  return {
    res: {
      scope,
      status: extracted.status === "already_ran" ? "already_ran" : "extracted",
      file: extracted.file,
      routed: extracted.routed,
      recorded: extracted.recorded,
      roleRouted: extracted.roleRouted,
      ...(extracted.triage ? { triage: extracted.triage } : {}),
    },
    touchedSlugs,
  };
}

/** 轻量每日记忆提取（不生成日报，覆盖全部 ALL_SCOPES）：
 *  按 scope 物理隔离收集指定日第一人称开发证据（会话收割 + 非自动例行任务），调用 extractCandidates：
 *  work 与 private 均在收紧证据校验与冲突退回前提下支持本人开发决策自动记入 decisions.md（可撤销）；
 *  他人消息 / 模型转述 / 冲突变更一律进待审候选。 */
export async function runDailyMemoryExtract(opts: { date?: string; now?: Date; force?: boolean; scopes?: Scope[] } = {}): Promise<DailyMemoryExtractResult> {
  const now = opts.now ?? new Date();
  const at = normalizeDailyExtractTime(cfg.memory?.dailyExtract?.time);
  const targetDate = opts.date || dailyExtractTargetDate(now, at);
  const empty = (status: DailyMemoryExtractResult["status"]): DailyMemoryExtractResult =>
    ({ status, date: targetDate, file: null, routed: 0, recorded: 0, roleRouted: 0 });

  if (dailyExtractInFlight) return empty("busy");

  dailyExtractInFlight = true;
  try {
    const scopes = (opts.scopes?.length ? opts.scopes.filter(validScope) : ALL_SCOPES);
    const { loadTasks } = await import("./dispatch.ts");
    const { scopeOf } = await import("./capture.ts");
    const allTasks = loadTasks();

    const byScope: Record<string, DailyMemoryExtractScopeResult> = {};
    let file: string | null = null;
    let routed = 0, recorded = 0, roleRouted = 0;
    const aggTriage = { archived: 0, committed: 0, merged: 0, discarded: 0, needsConfirm: 0 };
    const touchedByScope: Array<{ scope: Scope; slug: string }> = [];

    for (const scope of scopes) {
      try {
        const { res, touchedSlugs } = await runDailyExtractForScope(scope, targetDate, now, !!opts.force, allTasks, scopeOf);
        byScope[scopeKey(scope)] = res;
        if (res.file && !file) file = res.file;
        routed += res.routed;
        recorded += res.recorded;
        roleRouted += res.roleRouted;
        if (res.triage) {
          aggTriage.archived += res.triage.archived;
          aggTriage.committed += res.triage.committed;
          aggTriage.merged += res.triage.merged;
          aggTriage.discarded += res.triage.discarded;
          aggTriage.needsConfirm += res.triage.needsConfirm;
        }
        if (res.status === "extracted") {
          for (const slug of touchedSlugs) touchedByScope.push({ scope, slug });
        }
      } catch (e) {
        log(`memory[${scope || "default"}]: 每日提取单侧异常（不影响其他侧）：${e}`);
        byScope[scopeKey(scope)] = { scope, status: "retry_later", file: null, routed: 0, recorded: 0, roleRouted: 0 };
      }
    }

    // 每日提取完成后，共享任务/角色快照按 input_hash 惰性刷新当日有活动的项目自动现状（await + 总耗时封顶，P1-10）
    if (touchedByScope.length && cfg.prerelease?.enabled !== true && cfg.memory?.autoStatus?.enabled !== false) {
      try {
        const { refreshProjectStatus } = await import("./project-status.ts");
        const { listRoles } = await import("./roles.ts");
        const allRoles = listRoles();
        const sharedDeps = { loadTasks: () => allTasks, listRoles: () => allRoles, scopeOfDir: scopeOf };
        const refreshDeadline = Date.now() + 30_000;
        const seenTouch = new Set<string>();
        for (const { scope, slug } of touchedByScope) {
          const k = `${scopeKey(scope)}/${slug}`;
          if (seenTouch.has(k)) continue;
          seenTouch.add(k);
          if (Date.now() > refreshDeadline) {
            log(`memory: 自动现状刷新达到 30s 预算上限，跳过剩余项目`);
            break;
          }
          try {
            const stRes = await refreshProjectStatus(scope, slug, { now, deps: sharedDeps });
            if (!stRes.ok) log(`memory: 自动现状刷新未成功 ${k}: ${stRes.msg}`);
          } catch (e) {
            log(`memory: 自动现状刷新失败 ${k}: ${e}`);
          }
        }
      } catch (e) { log(`memory: 加载 project-status 失败：${e}`); }
    }

    const statuses = Object.values(byScope).map((x) => x.status);
    let aggStatus: DailyMemoryExtractResult["status"] = "no_evidence";
    if (statuses.includes("extracted")) aggStatus = "extracted";
    else if (statuses.includes("retry_later")) aggStatus = "retry_later";
    else if (statuses.length > 0 && statuses.every((s) => s === "already_ran")) aggStatus = "already_ran";
    else aggStatus = "no_evidence";

    if (aggStatus === "extracted") {
      const autoTotal = aggTriage.archived + aggTriage.committed + aggTriage.merged + aggTriage.discarded;
      const pendingTotal = aggTriage.needsConfirm || (routed + roleRouted + (file ? 1 : 0));
      if (autoTotal > 0 || pendingTotal > 0) {
        const { formatTriageBriefingLine } = await import("./memory-triage.ts");
        const { notify } = await import("./notify.ts");
        const summaryText = formatTriageBriefingLine({ total: autoTotal, ...aggTriage, undone: 0 }, pendingTotal);
        await notify(`🧠 记忆处理简报（${targetDate}）：${summaryText}（可在「今日」查看处理记录或撤销）`, {
          source: "heartbeat",
          level: "fyi",
          key: "memory-candidates",
        });
      }
    }

    return { status: aggStatus, date: targetDate, file, routed, recorded, roleRouted, triage: aggTriage, byScope };
  } finally {
    dailyExtractInFlight = false;
  }
}

/** daemon 每分钟巡检：开启 memory.dailyExtract.enabled 且到达设定时点后，对目标日执行一次记忆提取 */
export async function sweepDailyMemoryExtract(now = new Date()): Promise<DailyMemoryExtractResult | null> {
  if (cfg.memory?.dailyExtract?.enabled === false) return null;
  const at = normalizeDailyExtractTime(cfg.memory?.dailyExtract?.time);
  if (fmt(now, "time") < at) return null;
  return runDailyMemoryExtract({ now });
}

/** 工作/私人项目范围：公司文档（站会/周会/owner 周报/日报）绝不能出现私人项目。
 *  真相在 work/memory/scope.md（人可改）；返回私人项目名列表用于 work 侧防御性过滤。 */
export function projectScope(): { work: string[]; personal: string[] } {
  ensureScope();
  const text = readCap("scope.md", 4000, WORK_SCOPE);
  const section = (name: string) =>
    (text.split(`## ${name}`)[1] || "").split(/\n## /)[0]
      .split("\n").map((l) => l.replace(/^-\s*/, "").split(/[（(]/)[0].trim())
      .filter((l) => l && !l.startsWith(">") && !l.startsWith("#"));
  return { work: section("工作"), personal: section("私人") };
}

function ensureScope() {
  const dir = memoryDir(WORK_SCOPE);
  const safeDir = resolveSafeVaultPath(VAULT_ROOT, dir, { rejectSymlink: true });
  if (!safeDir.ok) return;
  const safeFile = resolveSafeVaultPath(VAULT_ROOT, join(safeDir.physical, "scope.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safeFile.ok || existsSync(safeFile.physical)) return;
  mkdirSync(safeDir.physical, { recursive: true });
  try {
    writeFileSync(safeFile.physical, [
      "---", "type: project_scope", `updated_at: ${fmt(new Date(), "date")}`, "---", "",
      "# 项目范围（工作/私人分离）", "",
      "> 公司文档（站会/周会/周报）和日报只写「工作」项目；「私人」项目绝不出现。",
      "> 项目名按 vault 里的写法（匹配不区分大小写），每行一个，直接列在对应小节下。", "",
      "## 工作", "- （在这里列工作项目名）", "",
      "## 私人", "- （在这里列私人项目名）", "",
    ].join("\n"), { flag: "wx" });
    log("memory: scope.md 已落（工作/私人项目分类，可编辑）");
  } catch (e: any) {
    if (e?.code !== "EEXIST") log(`memory: scope.md 创建失败：${e}`);
  }
}

/** 记忆杂务巡检（daemon 每 10min 调）：需要人参与的事浮到今日页收件箱，按 scope 严格物理隔离。 */
export async function sweepMemoryChores() {
  for (const scope of ALL_SCOPES) ensureSeed(scope);
  await sweepCandidateReminders();
  const { openAction, resolveActionExact } = await import("./actions.ts");
  // 2) 每周目标：单文件 goals.md 原地滚动（WORK_SCOPE，经物理路径守卫校验）
  const day = currentGoalsDay();
  const week = isoWeek(day);
  const dow = day.getDay();
  if (dow >= 1 && dow <= 5) {
    const safeGoals = resolveSafeVaultPath(VAULT_ROOT, join(memoryDir(WORK_SCOPE), "goals.md"), { rejectSymlink: true, mustBeMarkdown: true });
    if (!safeGoals.ok) return;
    const goalsFile = safeGoals.physical;
    const body = existsSync(goalsFile) ? readFileSync(goalsFile, "utf8") : "";
    const fileWeek = body.match(/^week:\s*(\S+)/m)?.[1];
    if (fileWeek !== week) {
      const afterFront = body.replace(/^---[\s\S]*?---\n/, "");
      const [curPart, histPart = ""] = afterFront.split(/^##\s+历史\s*$/m);
      const outgoing = curPart
        .replace(/^#\s+.*本周目标.*$/gm, "")
        .replace(/^>.*$/gm, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const archived = fileWeek && outgoing ? [`### ${fileWeek}`, outgoing, ""].join("\n") : "";
      const histBlocks = (archived + histPart.trim())
        .split(/(?=^###\s)/m).map((s) => s.trim()).filter(Boolean).slice(0, 8);
      const history = histBlocks.length ? ["## 历史", "", ...histBlocks.map((b) => b + "\n")].join("\n") : "";
      writeFileAtomic(goalsFile, [
        "---", "type: weekly_goals", `week: ${week}`, `updated_at: ${fmt(new Date(), "date")}`, "---", "",
        `# 本周目标（${week}）`, "",
        GOALS_PROMPT, "",
        outgoing || "- ", "",
        history,
      ].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n");
      openAction({
        id: `memory:goals:${week}`, kind: "decide", source: "dispatch",
        title: "新的一周：确认本周目标",
        reason: "沿用上周目标作基线，周会定了就改这里——routine 和 triage 都靠它组织",
        ref: { note: goalsFile },
      });
      log(`memory: rolled goals to ${week}`);
    } else if (!body.includes("删掉这行即完成")) {
      resolveActionExact(`memory:goals:${week}`, "confirmed");
    }
  }
}

/** 只更新候选对应的提醒，审核时不滚动周目标、不补建其他文件。 */
export async function sweepCandidateReminders() {
  const { openAction, resolveActionExact } = await import("./actions.ts");
  const { isEmptyCandidateTemplate } = await import("./today/memory-review.ts");
  // 1) 全局候选记忆待确认（按 scope 扫描，严格使用 resolveActionExact 绝不跨侧误关；按集合指纹复活回填与新增候选，先开卡后落水位，P1-08）
  for (const scope of ALL_SCOPES) {
    const candDir = join(memoryDir(scope), "_candidates");
    const safeCandDir = resolveSafeVaultPath(VAULT_ROOT, candDir, { rejectSymlink: true });
    const files = safeCandDir.ok && existsSync(safeCandDir.physical)
      ? readdirSync(safeCandDir.physical).filter((f) => f.endsWith(".md")).sort()
      : [];
    const cands = files.filter((f) => {
      const file = resolveSafeVaultPath(VAULT_ROOT, join(candDir, f), { rejectSymlink: true, mustBeMarkdown: true });
      if (!file.ok) return false;
      try {
        const st = statSync(file.physical);
        return st.isFile() && (st.size > 256 * 1024 || !isEmptyCandidateTemplate(readFileSync(file.physical, "utf8")));
      } catch { return true; } // 读不到的文件不能当成处理完
    });
    const actionId = scope === WORK_SCOPE ? "memory:candidates" : `memory:candidates:${scope}`;
    const label = scope === "private" ? "个人记忆候选待确认" : "记忆候选待确认";
    const sKey = scopeKey(scope);
    if (cands.length && safeCandDir.ok) {
      // 维持旧指纹口径，避免仅因升级把已关闭的提醒唤醒。
      const sigParts = files.map((f) => {
        try { const st = statSync(join(safeCandDir.physical, f)); return `${f}:${Math.floor(st.mtimeMs)}:${st.size}`; }
        catch { return f; }
      });
      const fingerprint = contentHash(sigParts, 16);
      const prevFp = String(loadState().globalCandidatesHwm?.[sKey] || "");
      const changed = fingerprint !== prevFp;
      openAction({
        id: actionId,
        kind: "decide",
        source: "dispatch",
        title: `${label}（${cands.length} 份）`,
        reason: "在工作台「今日」逐条审核。查看或关闭提醒不会写入正式记忆",
        ref: { note: join(candDir, cands[cands.length - 1]!) },
      }, { revive: changed });
      if (changed) {
        updateState((s) => {
          s.globalCandidatesHwm = { ...(s.globalCandidatesHwm || {}), [sKey]: fingerprint };
        });
      }
    } else {
      resolveActionExact(actionId, "processed");
      updateState((s) => {
        if (s.globalCandidatesHwm && sKey in s.globalCandidatesHwm) delete s.globalCandidatesHwm[sKey];
      });
    }
  }

  // 1b) 项目记忆候选（按 scope 独立高水位 Action，绝不把私人项目名串进工作侧提醒）
  try {
    const { listRoles } = await import("./roles.ts");
    const { listProjectCandidates, isBackfilledCandidate } = await import("./project-memory.ts");
    const allRoles = listRoles();
    for (const scope of ALL_SCOPES) {
      let n = 0, newest = "", backfilled = 0, top = { id: "", n: 0 };
      const names: string[] = [];
      for (const r of allRoles) {
        if (r.scope !== scope || r.type !== "project" || !r.primaryProject || r.conflict) continue;
        const c = listProjectCandidates(r.primaryProject, r.scope);
        if (!c.ok || !c.candidates.length) continue;
        n += c.candidates.length; names.push(r.name);
        if (c.candidates.length > top.n) top = { id: r.id, n: c.candidates.length };
        backfilled += c.candidates.filter(isBackfilledCandidate).length;
        for (const x of c.candidates) if (x.createdAt > newest) newest = x.createdAt;
      }
      const isWork = scope === WORK_SCOPE;
      const st = loadState();
      const cur = (isWork ? st.projectCandidatesAction : st.projectCandidatesActionByScope?.[scope]) as { id?: string; hwm?: string } | undefined;
      if (!n) {
        if (cur?.id) {
          resolveActionExact(cur.id, "processed");
          updateState((s) => {
            if (isWork) delete s.projectCandidatesAction;
            else if (s.projectCandidatesActionByScope) delete s.projectCandidatesActionByScope[scope];
          });
        }
      } else {
        let id = cur?.id || "";
        if (!id || newest > (cur?.hwm || "")) {
          if (id) resolveActionExact(id, "superseded");
          const stamp = newest.replace(/[^0-9]/g, "");
          id = isWork ? `memory:project-candidates:${stamp}` : `memory:project-candidates:${scope}:${stamp}`;
          const next = { id, hwm: newest };
          updateState((s) => {
            if (isWork) s.projectCandidatesAction = next;
            else s.projectCandidatesActionByScope = { ...(s.projectCandidatesActionByScope || {}), [scope]: next };
          });
        }
        const titlePrefix = scope === "private" ? "个人项目记忆候选待审" : "项目记忆候选待审";
        openAction({
          id, kind: "decide", source: "dispatch",
          title: `${titlePrefix}（${n} 条）`,
          reason: `点「去审候选」直接打开（角色列表上带数字角标的都有待审）：${names.slice(0, 5).join("、")}${names.length > 5 ? ` 等 ${names.length} 个角色` : ""}` +
            (backfilled ? `；其中 ${backfilled} 条是回填的旧日报决策，可在角色页筛「更早来源」批量丢弃` : ""),
          ref: top.id ? { role_id: top.id } : {},
        });
      }
    }
  } catch (e) { log(`memory: 项目记忆候选巡检失败：${e}`); }

  // 1c) 角色记忆候选（同样按 scope 物理隔离高水位 Action）
  try {
    const { listRoles, listRoleCandidates } = await import("./roles.ts");
    const allRoles = listRoles();
    for (const scope of ALL_SCOPES) {
      let n = 0, newest = "", top = { id: "", n: 0 };
      const names: string[] = [];
      for (const r of allRoles) {
        if (r.scope !== scope || r.conflict) continue;
        const c = listRoleCandidates(r.id);
        if (!c.ok || !c.candidates.length) continue;
        n += c.candidates.length; names.push(r.name);
        if (c.candidates.length > top.n) top = { id: r.id, n: c.candidates.length };
        for (const x of c.candidates) if (x.createdAt > newest) newest = x.createdAt;
      }
      const isWork = scope === WORK_SCOPE;
      const st = loadState();
      const cur = (isWork ? st.roleCandidatesAction : st.roleCandidatesActionByScope?.[scope]) as { id?: string; hwm?: string } | undefined;
      if (!n) {
        if (cur?.id) {
          resolveActionExact(cur.id, "processed");
          updateState((s) => {
            if (isWork) delete s.roleCandidatesAction;
            else if (s.roleCandidatesActionByScope) delete s.roleCandidatesActionByScope[scope];
          });
        }
      } else {
        let id = cur?.id || "";
        if (!id || newest > (cur?.hwm || "")) {
          if (id) resolveActionExact(id, "superseded");
          const stamp = newest.replace(/[^0-9]/g, "");
          id = isWork ? `memory:role-candidates:${stamp}` : `memory:role-candidates:${scope}:${stamp}`;
          const next = { id, hwm: newest };
          updateState((s) => {
            if (isWork) s.roleCandidatesAction = next;
            else s.roleCandidatesActionByScope = { ...(s.roleCandidatesActionByScope || {}), [scope]: next };
          });
        }
        const titlePrefix = scope === "private" ? "个人角色记忆候选待审" : "角色记忆候选待审";
        openAction({
          id, kind: "decide", source: "dispatch",
          title: `${titlePrefix}（${n} 条）`,
          reason: `点「去审候选」直接打开角色页审阅并晋升到原则/决策/待办：${names.slice(0, 5).join("、")}${names.length > 5 ? ` 等 ${names.length} 个角色` : ""}`,
          ref: top.id ? { role_id: top.id } : {},
        });
      }
    }
  } catch (e) { log(`memory: 角色记忆候选巡检失败：${e}`); }
}

const GOALS_PROMPT = "> 新的一周：确认/改写下面的目标（周会定了就同步过来），删掉这行即完成。";
const currentGoalsDay = () => new Date(fmt(new Date(), "date") + "T12:00:00");

function readGoalsDraft() {
  const safe = resolveSafeVaultPath(VAULT_ROOT, join(memoryDir(WORK_SCOPE), "goals.md"), { rejectSymlink: true, mustBeMarkdown: true });
  if (!safe.ok || !existsSync(safe.physical)) throw new Error("找不到本周目标，请打开笔记核对");
  const body = readFileSync(safe.physical, "utf8");
  const week = isoWeek(currentGoalsDay());
  const head = /^---\r?\n[\s\S]*?\r?\n---\r?\n\s*# 本周目标（(\d{4}-W\d{2})）[ \t]*\r?\n/.exec(body);
  if (!head || head[1] !== week || head[0].match(/^week:[ \t]*(\S+)/m)?.[1] !== week) throw new Error("目标周次或格式已变动，请打开笔记核对");
  const rest = body.slice(head[0].length);
  const history = rest.search(/^##[ \t]+历史[ \t]*\r?$/m);
  const current = history < 0 ? rest : rest.slice(0, history);
  if (!current.split(/\r?\n/).includes(GOALS_PROMPT)) throw new Error("确认提示已变动，请刷新或打开笔记核对");
  return { path: safe.physical, week, version: contentHash([body], 32), text: current.replace(GOALS_PROMPT, "").trim(),
    prefix: head[0], suffix: history < 0 ? "" : rest.slice(history), eol: body.includes("\r\n") ? "\r\n" : "\n" };
}

export function isPastGoalsReminder(id: string) {
  return /^memory:goals:\d{4}-W\d{2}$/.test(id) && id < "memory:goals:" + isoWeek(currentGoalsDay());
}

export function previewGoals() {
  const { week, version, text } = readGoalsDraft();
  return { ok: true, week, version, text };
}

export async function confirmGoals(input: { week?: unknown; version?: unknown; text?: unknown } | null) {
  const { resolveActionExact } = await import("./actions.ts");
  const lock = resolveSafeVaultPath(VAULT_ROOT, join(memoryDir(WORK_SCOPE), ".goals.lock"), { rejectSymlink: true });
  if (!lock.ok) return { ok: false, msg: "目标文件路径异常" };
  return withFileLock(lock.physical, () => {
    const draft = readGoalsDraft();
    if (input?.week !== draft.week || input.version !== draft.version) return { ok: false, msg: "目标已变动，请刷新核对后再确认" };
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text.replace(/[\s*-]/g, "") || text.length > 32_000 || /^##[ \t]+历史[ \t]*$/m.test(text) || text.includes("删掉这行即完成"))
      return { ok: false, msg: "请只填写本周目标，保留历史区不动" };
    // 简单列表、逐行纯文本转为可打勾的目标。已有复选框、标题、引用和缩进的补充说明原样保留。
    if (/^[ \t]*(~{3,}|`{3,})/m.test(text))
      return { ok: false, msg: "目标含代码块，请打开笔记核对" };
    const goals = text.split(/\r?\n/).map(line => {
      if (!line.trim() || /^(\s|#|>|<|\||[-*+] +\[[ xX]\])/.test(line)) return line;
      const item = line.replace(/^[-*+]\s+/, "").trim();
      return item && !/^[-*+]+$/.test(item) ? "- [ ] " + item : line;
    }).join(draft.eol);
    if (!parseGoals(goals).goals.length) return { ok: false, msg: "请填写至少一个本周目标" };
    const eol = draft.eol;
    writeFileAtomic(draft.path, draft.prefix + eol + goals + eol + (draft.suffix ? eol + draft.suffix : ""));
    resolveActionExact("memory:goals:" + draft.week, "confirmed");
    log("memory: goals " + draft.week + " confirmed");
    return { ok: true, msg: "本周目标已确认并写入 goals.md" };
  });
}

/** 首次落骨架：按文件独立排他创建（flag: "wx"），永不覆盖已有的正式记忆文件（P0-08） */
function ensureSeed(scope: Scope = WORK_SCOPE) {
  const dir = memoryDir(scope);
  const safeDir = resolveSafeVaultPath(VAULT_ROOT, dir, { rejectSymlink: true });
  if (!safeDir.ok) return;
  const candDir = join(safeDir.physical, "_candidates");
  const safeCand = resolveSafeVaultPath(VAULT_ROOT, candDir, { rejectSymlink: true });
  if (!safeCand.ok) return;

  const today = fmt(new Date(), "date");
  const week = isoWeek();
  const seeds: Array<[string, string]> = [
    ["preferences.md", [
      "---", "type: user_preferences", `updated_at: ${today}`, "---", "",
      "# 偏好", "",
      "## 通知",
      "- 只有需要行动的事才打扰；FYI 静默进流水",
      "- 深夜（quietHours）不推送", "",
      "## 写作（routine 草稿/日报）",
      "- 中文、直接说结论、条目化、写事实和产出，不要浮夸形容词", "",
      "## 工程",
      "- Ownward 是个人工具：无外部依赖、可维护性优先、人类可读的文件当真相", "",
    ].join("\n")],
    ["people.md", [
      "---", "type: people_memory", `updated_at: ${today}`, "---", "",
      "# 人物（triage 判断谁重要的依据）", "",
      "## （示例）张三",
      "- relation: 某项目协作方",
      "- priority: high", "",
      "> 按这个格式补充：老板、关键协作人、客户方。priority: high 的人的消息优先通知。", "",
    ].join("\n")],
    ["commitments.md", [
      "---", "type: commitments", `updated_at: ${today}`, "---", "",
      "# 进行中的承诺", "",
      "> 格式：- [ ] 内容（对谁 · due YYYY-MM-DD · 来源）；完成改 [x]，heartbeat 会催快到期的。", "",
    ].join("\n")],
    ["goals.md", [
      "---", "type: weekly_goals", `week: ${week}`, `updated_at: ${today}`, "---", "",
      `# 本周目标（${week}）`, "",
      "- （在这里写本周要推进的事，routine 草稿和 triage 都以此组织内容）", "",
      "> 周会确认的目标同步到这里；每周原地更新，不新建文件。", "",
    ].join("\n")],
  ];

  // 快速短路：目录和 4 份文件全部存在时 0 写 I/O
  if (existsSync(safeCand.physical) && seeds.every(([name]) => existsSync(join(safeDir.physical, name)))) return;

  mkdirSync(safeCand.physical, { recursive: true });
  let created = 0;
  for (const [name, content] of seeds) {
    const file = join(safeDir.physical, name);
    if (existsSync(file)) continue;
    const safeFile = resolveSafeVaultPath(VAULT_ROOT, file, { rejectSymlink: true, mustBeMarkdown: true });
    if (!safeFile.ok) continue;
    try {
      writeFileSync(safeFile.physical, content, { flag: "wx" });
      created++;
    } catch (e: any) {
      if (e?.code !== "EEXIST") log(`memory: 写入骨架失败 ${name}: ${e}`);
    }
  }
  if (created > 0) log(`memory: 补齐 ${created} 份骨架文件 → vault ${scope ? scope + "/" : ""}memory/（笔记 tab 可直接编辑）`);
}

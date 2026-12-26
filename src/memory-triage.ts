// 记忆候选分级自动处理引擎（默认自动处理，仅不确定/冲突/长期偏好/个人原则/重大决策留待人工确认）。
//
// 四类默认自动处理（全部保留原文证据、落盘可审计台账并支持 14 天内一键撤销；丢弃仅丢弃候选，绝不删除任何原始记录）：
//   1. auto_archived  有原文证据的客观事实 → 自动归档进正式记忆（facts.md / people.md / operations.md / README.md ## 已知陷阱 / decisions.md）
//   2. auto_committed 明确答应别人的事情 → 自动入承诺（commitments.md，保留未确定时间安排的原貌，不脑补截止日）
//   3. auto_merged    已经记录过的事情 → 自动合并/去重或追加进展更新（不产生重复条目）
//   4. auto_discarded 临时沟通 / 低价值 / 过期一次性事务 / 已被新结论覆盖的旧候选 → 自动丢弃候选（完整快照进台账可一键恢复）
// 两类必须留待人工确认（needs_confirm）：
//   1. 推测、意图不明确、证据不足、与已有正式记忆存在事实/口径冲突的内容
//   2. 长期偏好（preference）、个人/角色原则（role_principle / role 候选）、重大决策与战略/目标方向变更
//
// 严格物理隔离：台账落盘于 <scope>/memory/_triage/YYYY-MM.jsonl，work 与 private 永不串库。
import { createHash } from "crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { dirname, join as physicalJoin, posix, relative, sep } from "path";
import { writeFileAtomic } from "./fs-durable.ts";
import { appendGlobalMemoryCandidates, withFileLock } from "./memory.ts";
import { ALL_SCOPES, projectDir, roleDir, scopeDir, type Scope } from "./paths.ts";
import {
  bumpFrontmatterDate,
  createProjectCandidate,
  decisionSimilarity,
  divergenceReason,
  insertIntoMarkdownSection,
  listProjectCandidates,
  matchAgainstDecisions,
  normExactText,
  parseDecisionEntries,
  stripReservedMarkers,
  validateMarkdownAppendSafe,
  type ExistingDecisionEntry,
} from "./project-memory.ts";
import { activeVault, createRoleCandidate, listRoleCandidates, listRoles, type Fail, type Result } from "./roles.ts";
import { cfg, fmt, log } from "./util.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";

const { join: pJoin, dirname: pDirname } = posix;
const vaultKey = (root: string, full: string) => relative(root, full).split(sep).join("/");
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AUTO_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const AUTO_MARK_EOL_RE = /\s*<!--\s*auto:([a-z0-9-]+)\s*-->(?:\s*<!--\s*src:[^\s>]+?\s*-->)?\s*$/;
const ALL_MARKS_RE = /\s*<!--\s*(?:auto|cand|src):[^\s>]+?\s*-->/g;
const MAX_TEXT = 1000;
const MAX_EVIDENCE = 2000;
const DEFAULT_UNDO_DAYS = 14;
const STALE_EPHEMERAL_DAYS = 30;

export type TriageAction =
  | "auto_archived"
  | "auto_committed"
  | "auto_merged"
  | "auto_discarded"
  | "needs_confirm";

export type TriageReasonCode =
  | "objective_fact"
  | "explicit_commitment"
  | "duplicate_recorded"
  | "progress_update"
  | "low_value_ephemeral"
  | "superseded_candidate"
  | "uncertain_or_ambiguous"
  | "factual_conflict"
  | "long_term_preference"
  | "personal_principle"
  | "major_decision"
  | "manual_undo_restore";

export type TriageSource = "daily_extract" | "curator_ingest" | "backlog_triage" | "manual";

export interface TriageRestoreSnapshot {
  kind: "global" | "project" | "role";
  scope: Scope;
  entity?: string;
  date: string;
  type: string;
  text: string;
  evidence?: string;
  suggest?: string;
  sourceChat?: string;
  sourceRole?: string;
  sourceType?: string;
  sourceDate?: string;
  sourceId?: string;
}

export interface MemoryTriageEntry {
  id: string;
  scope: Scope;
  date: string;
  at: string;
  source: TriageSource;
  action: TriageAction;
  reasonCode: TriageReasonCode;
  reason: string;
  kind: "global" | "project" | "role";
  entity?: string;
  owner?: string;
  type: string;
  text: string;
  evidence?: string;
  sourceDate?: string;
  sourceRef?: string;
  sourceId?: string;
  targetKey?: string;
  targetPath?: string;
  autoId?: string;
  mergedInto?: string;
  mergeMode?: "dedup" | "append_progress";
  restoreSnapshot?: TriageRestoreSnapshot;
  undoneAt?: string;
  undoNote?: string;
}

export interface TriageCounts {
  total: number;
  archived: number;
  committed: number;
  merged: number;
  discarded: number;
  needsConfirm: number;
  undone: number;
}

export interface MemoryBriefingSummary {
  windowDays: number;
  todayDate: string;
  today: TriageCounts;
  recent: TriageCounts;
  byScope: Record<string, { today: TriageCounts; recent: TriageCounts; pending: number }>;
  lastRunAt?: string;
}

export interface TriageCandidateInput {
  scope: Scope;
  kind: "global" | "project" | "role";
  entity?: string;
  owner?: string;
  type: string;
  text: string;
  evidence?: string;
  suggest?: string;
  sourceDate?: string;
  sourceChat?: string;
  sourceRole?: string;
  sourceType?: string;
  sourceRef?: string;
  sourceId?: string;
  /** 仅当在 daily_extract 已通过严格第一人称证据核验时为 true */
  verifiedOwnWork?: boolean;
  /** 调用方/模型提示（服务端仍强制复核硬约束，绝不盲信） */
  hint?: {
    disposition?: TriageAction;
    confidence?: "high" | "medium" | "low";
    uncertain?: boolean;
    major?: boolean;
    lowValue?: boolean;
    progressUpdate?: boolean;
    reason?: string;
  };
  /** 人工撤销后恢复的候选不再被自动处理 */
  manualReviewOnly?: boolean;
}

export interface TriageDecision {
  action: TriageAction;
  reasonCode: TriageReasonCode;
  reason: string;
  targetKey?: string;
  targetPath?: string;
  mergedInto?: string;
  mergeMode?: "dedup" | "append_progress";
  conflictExisting?: string;
}

const emptyCounts = (): TriageCounts => ({
  total: 0,
  archived: 0,
  committed: 0,
  merged: 0,
  discarded: 0,
  needsConfirm: 0,
  undone: 0,
});

const fail = (code: Fail["code"], msg: string): Fail => ({ ok: false, code, msg });
const isFail = (v: unknown): v is Fail => !!v && (v as any).ok === false;
const len = (s: string) => [...s].length;
const cleanOneLine = (s: string) => stripReservedMarkers(s).replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
const contentHash = (parts: string[], n = 10) => createHash("sha256").update(parts.join("|"), "utf8").digest("hex").slice(0, n);
const validScope = (s: unknown): s is Scope => typeof s === "string" && activeVault().scopes.includes(s as Scope);

export function autoTriageEnabled(): boolean {
  return (cfg.memory as any)?.autoTriage?.enabled !== false;
}

export function undoRetentionDays(): number {
  const n = Number((cfg.memory as any)?.autoTriage?.undoRetentionDays);
  return Number.isFinite(n) && n >= 1 && n <= 90 ? Math.floor(n) : DEFAULT_UNDO_DAYS;
}

function safeVaultRel(relPath: string, markdown = false): { ok: true; physical: string } | Fail {
  const { root } = activeVault();
  const safe = resolveSafeVaultPath(root, relPath, { rejectSymlink: true, mustBeMarkdown: markdown });
  return safe.ok ? { ok: true, physical: safe.physical } : fail("invalid", safe.msg);
}

// ---- 分类与判定规则（纯函数 + 现有正式记忆比对） ----

const UNCERTAIN_NON_COMMITMENT_RE = /(?:推测|猜测|疑似(?!误判|异常|漏报)|可能(?:要|会|是)|也许|待核实|待确认|待评估|待定案|待定|待用户拍板|待与.{0,8}对齐定案|尚未确定|未见(?:实施)?结论|暂未确认|暂未定案|尚未实施|尚未确认投放|提议|建议考虑|是否需要|要不要|拟(?:采用|改称|由|从)|讨论是否|尚待对齐|暂留空待对齐|有待验证|效果仍待验证|尚待验证|设想|方案待验证|具体调整项待确认)/;
const SPECULATIVE_COMMITMENT_RE = /(?:推测|猜测|疑似|也许会|可能答应|建议(?:考虑|先看看)|是否需要)/;
const EXPLICIT_COMMITMENT_CUE_RE = /(?:答应|承诺|约定|约\s*(?:\d|周|下周|明天|次日|时间|好)|已分享.{0,24}会邀|负责|认领|需要|需将|需在|需与|须|补规则|跟进|核实|整理|同步|提供|复测|重约|陪同|发给|提交|推进|联系|汇报|交付|补填|研究|商量|评审)/;
const MAJOR_DECISION_RE = /(?:战略|主线收口|单一主线|暂缓.*改版|暂不.*投入|考核制度|奖惩|权责拆分|求职方向|求职定位|职业定位|不再考虑.*大厂|个人简历定型|定位聚焦|研发优先级|逐步从事后检查转向)/;
const SHIPPED_FACT_CUE_RE = /(?:PR\s*#\d+[^，。；]{0,20}上线|上线生产|上线启用|拍板并上线|已(?:正式)?上线|已(?:正式)?退役|已部署|已落地|已加.*护栏|已接入|已确认|已核实|已停用|已启用|已全链路上生产|已主动关闭|已交付|已升级为|审批同意|零\s*DDL|确认群名为|正式调整为|固定每周|部署于|存于|原生支持|当前通过|不读仓库|无法在|不允许重复使用|属于.*团队|负责.*事务|指\s*[A-Za-z\u4e00-\u9fa5]+|可对接|持锁可能阻塞|判定与.*口径不同|暂不适用|保护禁部署窗|只认|不含|导致.*封号|改用|停用.*改为|明确信息安全红线|不能部署到\s*serverless|用户明确排除|为唯一最终数据源|仅修改文案|与.*定稿)/;
const SHIPPED_EVIDENCE_RE = /(?:PR\s*#\d+|commit\s+[0-9a-f]{7,}|提交\s+[0-9a-f]{7,}|已过\s*verify\.sh|已上线|已发布|用户明确拍板|已定（用户拍板）|用户追问[^。]{0,16}拍板|实机操作与排查报告)/;
const EPHEMERAL_CHATTER_RE = /(?:草稿已备好[，,]?尚未发送|暂不合并.*PR|明早需验证|明天\s*\(\d{4}-\d{2}-\d{2}\)\s*核实|本周内.*填写|周一晨会.*发给|暂先复盘.*本轮暂不改|工作记忆整理的定时提炼仅覆盖|工作记忆候选统一通过安全接口写入|个人记忆整理员聚焦非开发类|记忆候选采用显式采纳与写入确认流程)/;
const PROMPT_ECHO_RE = /(?:工作记忆整理的定时提炼仅覆盖|工作记忆候选统一通过安全接口写入待审池|个人记忆整理员聚焦非开发类目标、承诺、人物和偏好变化)/;
const OLD_EPHEMERAL_DUE_RE = /(?:本周内|明早|明天|周一晨会|下周约|近两天|暂不合并|待明早|尚未发送|尚待落实|等用户确认后再开分支|需要统计|需要确认如何查询|提出.*新思路|想把.*换掉|请求.*增加.*字段|请求.*查看权限)/;

const CALENDAR_DATE_RE = /(?:\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2}|\d{1,2}\s*月\s*\d{1,2}\s*日)/g;

function normalizeUnitsForDedup(s: string): string {
  return String(s || "")
    .replace(/(\d+(?:\.\d+)?)\s*gb\b/gi, "$1g")
    .replace(/(\d+(?:\.\d+)?)\s*mb\b/gi, "$1m")
    .replace(/(\d+(?:\.\d+)?)\s*tb\b/gi, "$1t");
}

function extractCalendarDates(s: string): string[] {
  const out = new Set<string>();
  for (const m of String(s || "").matchAll(CALENDAR_DATE_RE)) {
    out.add(m[0].replace(/\s+/g, ""));
  }
  return [...out].sort();
}

/** 检测两条内容是否为「仅差日期戳或 GB/G 写法」的无冲突重复（若双方都含日期且日期不同、或一方显著扩展了新进展内容，绝不视为纯重复） */
function isNearDuplicateNoConflict(a: string, b: string, threshold = 0.78, relaxModalSynonyms = false): boolean {
  let na = normalizeUnitsForDedup(a);
  let nb = normalizeUnitsForDedup(b);
  const datesA = extractCalendarDates(na);
  const datesB = extractCalendarDates(nb);
  if (datesA.length > 0 && datesB.length > 0) {
    // 双方都含日历日期时，日期集合不同一律按潜在日程/口径变更处理，绝不静默去重
    if (datesA.length !== datesB.length || datesA.some((d, i) => d !== datesB[i])) return false;
  } else if (datesA.length !== datesB.length) {
    // 仅当一方带核实日期戳而另一方省略日期时剥离日期
    na = na.replace(CALENDAR_DATE_RE, "");
    nb = nb.replace(CALENDAR_DATE_RE, "");
  }
  if (relaxModalSynonyms) {
    const fold = (s: string) => s
      .replace(/(?:不得|不能|不将|不把)/g, "不")
      .replace(/必须/g, "须")
      .replace(/(?:也不只|也不能仅|也不能只|也不应只)/g, "不单凭")
      .replace(/(?:用户本人|用户)/g, "本人")
      .replace(/(?:算作|计为)/g, "计")
      .replace(/职业定位/g, "求职定位")
      .replace(/成果/g, "工作");
    na = fold(na);
    nb = fold(nb);
  }
  const la = len(normExactText(na));
  const lb = len(normExactText(nb));
  if (!la || !lb) return false;
  // 若其中一条显著更长（含新增进展细节），不按纯重复丢弃，留给进展合并或人工判断
  if (Math.min(la, lb) / Math.max(la, lb) < 0.68) return false;
  if (divergenceReason(na, nb) !== null) return false;
  return decisionSimilarity(na, nb) >= threshold;
}

function ageInDays(dateStr: string | undefined, refDate: string): number | null {
  if (!dateStr || !DATE_RE.test(dateStr) || !DATE_RE.test(refDate)) return null;
  const a = Date.parse(`${dateStr}T00:00:00Z`);
  const b = Date.parse(`${refDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.floor((b - a) / 86_400_000);
}

/** 读取目标正式 Markdown 文件中的既有条目，用于判重、冲突检测与进展合并 */
export function readFormalEntries(targetRelPath: string): { ok: true; entries: ExistingDecisionEntry[]; raw: string } | Fail {
  const safe = safeVaultRel(targetRelPath, true);
  if (isFail(safe)) return safe;
  if (!existsSync(safe.physical)) return { ok: true, entries: [], raw: "" };
  const raw = readFileSync(safe.physical, "utf8");
  const bad = validateMarkdownAppendSafe(raw, targetRelPath);
  if (bad) return bad;
  const entries = parseFormalBullets(raw);
  return { ok: true, entries, raw };
}

/** 解析正式记忆文件里的条目（兼容 `- text`、`- [ ] text`、`- [x] text`、`## 人名`） */
export function parseFormalBullets(raw: string): ExistingDecisionEntry[] {
  const base = parseDecisionEntries(raw).map((e) => ({
    ...e,
    text: e.text.replace(/^\[[ xX]\]\s+/, "").trim(),
  }));
  // 兼容 people.md 里按 `## 人名` 组织的既有联系人条目
  const lines = String(raw || "").split(/\r?\n/);
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close > 0) start = close + 1;
  }
  let fenceChar = "", fenceLen = 0;
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    const fence = trimmed.match(/^(`{3,}|~{3,})/);
    if (fence) {
      const ch = fence[1][0], n = fence[1].length;
      if (!fenceChar) { fenceChar = ch; fenceLen = n; }
      else if (ch === fenceChar && n >= fenceLen && trimmed.slice(n).trim() === "") { fenceChar = ""; fenceLen = 0; }
      continue;
    }
    if (fenceChar) continue;
    const h = lines[i].match(/^##\s+(.+?)\s*$/);
    if (!h) continue;
    const title = h[1].trim();
    if (!title || /^(?:已确认的|（示例）|历史|通知|写作|工程)/.test(title)) continue;
    const sub: string[] = [];
    for (let j = i + 1; j < lines.length && !/^##?\s+/.test(lines[j]); j++) {
      const l = lines[j].trim();
      if (l.startsWith("- ")) sub.push(l.slice(2).trim());
    }
    if (sub.length) base.push({ text: `${title} ${sub.join(" ")}` });
  }
  return base;
}

/** 确定正式记忆写入目标路径（严格限定在调用方给定 scope 内，绝不跨库） */
export function resolveTargetForInput(input: Pick<TriageCandidateInput, "scope" | "kind" | "entity" | "type">): { key: string; path: string } | null {
  const { root } = activeVault();
  const type = String(input.type || "note").trim().toLowerCase();
  if (input.kind === "project" && input.entity) {
    const home = vaultKey(root, projectDir(input.entity.toLowerCase(), input.scope, root));
    if (type === "pitfall") return { key: "pitfalls", path: pJoin(home, "README.md") };
    if (type === "operations") return { key: "operations", path: pJoin(home, "operations.md") };
    return { key: "decisions", path: pJoin(home, "decisions.md") };
  }
  if (input.kind === "role" && input.entity) {
    const home = vaultKey(root, roleDir(input.entity, input.scope, root));
    if (type === "decision") return { key: "decisions", path: pJoin(home, "decisions.md") };
    if (type === "backlog" || type === "commitment") return { key: "backlog", path: pJoin(home, "backlog.md") };
    return { key: "principles", path: pJoin(home, "principles.md") };
  }
  const memHome = vaultKey(root, physicalJoin(scopeDir(input.scope, root), "memory"));
  if (type === "commitment") return { key: "commitments", path: pJoin(memHome, "commitments.md") };
  if (type === "person") return { key: "people", path: pJoin(memHome, "people.md") };
  if (type === "preference") return { key: "preferences", path: pJoin(memHome, "preferences.md") };
  if (type === "goal") return { key: "goals", path: pJoin(memHome, "goals.md") };
  return { key: "facts", path: pJoin(memHome, "facts.md") };
}

/** 识别是否为「对已有正式条目的非冲突进展更新」（如相似度 >= 0.45 且无数值/极性冲突，或调用方显式标 progressUpdate） */
function findProgressMergeTarget(
  existing: readonly ExistingDecisionEntry[],
  text: string,
  explicitHint = false,
): ExistingDecisionEntry | null {
  let best: { entry: ExistingDecisionEntry; score: number } | null = null;
  for (const e of existing) {
    if (normExactText(e.text) === normExactText(text)) continue;
    const sim = decisionSimilarity(text, e.text);
    const div = divergenceReason(text, e.text);
    // 有数值/极性冲突时绝不静默合并，交冲突检测退回人工确认
    if (div !== null) continue;
    const threshold = explicitHint ? 0.35 : 0.62;
    if (sim >= threshold && (!best || sim > best.score)) {
      best = { entry: e, score: sim };
    }
  }
  return best?.entry ?? null;
}

/** 分级处理核心纯判定（读取同 scope 目标文件判重/判冲突，不执行任何写盘） */
export function classifyMemoryCandidate(
  input: TriageCandidateInput,
  opts: { todayDate?: string; existingEntriesOverride?: ExistingDecisionEntry[] } = {},
): TriageDecision {
  const todayDate = opts.todayDate || fmt(new Date(), "date");
  const type = String(input.type || "note").trim().toLowerCase();
  const text = cleanOneLine(input.text || "");
  const evidence = cleanOneLine(input.evidence || "");
  const hasEvidence = len(evidence) >= 6;
  const target = resolveTargetForInput(input);
  const age = ageInDays(input.sourceDate, todayDate);

  // 0) 人工撤销后退回待确认的条目永不再自动处理
  if (input.manualReviewOnly || String(input.sourceId || "").startsWith("undone:")) {
    return {
      action: "needs_confirm",
      reasonCode: "manual_undo_restore",
      reason: "人工撤销自动处理后退回，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 先读取目标正式文件已有条目（用于精确去重与事实冲突检测）；角色/项目同时检查同实体的其余正式文件避免跨档重复
  let existingEntries: ExistingDecisionEntry[] = opts.existingEntriesOverride ?? [];
  const crossEntries: ExistingDecisionEntry[] = [];
  if (!opts.existingEntriesOverride && target) {
    const readRes = readFormalEntries(target.path);
    if (readRes.ok) existingEntries = readRes.entries;
    if (input.kind === "role" && input.entity) {
      const { root } = activeVault();
      const home = vaultKey(root, roleDir(input.entity, input.scope, root));
      for (const fn of ["principles.md", "decisions.md", "backlog.md"]) {
        const p = pJoin(home, fn);
        if (p === target.path) continue;
        const r = readFormalEntries(p);
        if (r.ok) crossEntries.push(...r.entries);
      }
    } else if (input.kind === "project" && input.entity) {
      const { root } = activeVault();
      const home = vaultKey(root, projectDir(input.entity.toLowerCase(), input.scope, root));
      for (const fn of ["decisions.md", "operations.md", "README.md"]) {
        const p = pJoin(home, fn);
        if (p === target.path) continue;
        const r = readFormalEntries(p);
        if (r.ok) crossEntries.push(...r.entries);
      }
    }
  }

  const existingMatch = existingEntries.length ? matchAgainstDecisions(existingEntries, text, input.sourceId) : null;
  const crossExact = !existingMatch && crossEntries.length
    ? matchAgainstDecisions(crossEntries, text, input.sourceId)
    : null;

  // 1) 正式记忆中已完全记录过 → 自动合并（去重清理），即使是偏好/原则也无需重复弹窗
  if (existingMatch?.kind === "exact" || crossExact?.kind === "exact") {
    const hit = existingMatch?.kind === "exact" ? existingMatch : crossExact!;
    return {
      action: "auto_merged",
      reasonCode: "duplicate_recorded",
      reason: "正式记忆中已记录相同内容，自动合并去重",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
      mergedInto: hit.existing.slice(0, 120),
      mergeMode: "dedup",
    };
  }

  // 2) 明确属于 Shift 提示词自回声 / 明确低价值临时噪声 → 自动丢弃候选（原始记录保留）
  if (
    type === "low_value"
    || type === "chatter"
    || type === "ephemeral"
    || PROMPT_ECHO_RE.test(text)
    || (input.hint?.lowValue === true && type !== "preference" && type !== "role_principle" && type !== "principle")
    || (input.hint?.disposition === "auto_discarded" && type !== "preference" && type !== "role_principle" && type !== "principle")
  ) {
    return {
      action: "auto_discarded",
      reasonCode: "low_value_ephemeral",
      reason: input.hint?.reason || "临时沟通或低价值候选，自动丢弃（原始记录保留）",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 超过 30 天的过期一次性临时事务（如几个月前的「明早验证」「周一晨会发文档」「PR 暂不合并」「草稿已备好」「早期随口提议」）
  if (
    age !== null
    && age >= STALE_EPHEMERAL_DAYS
    && (
      EPHEMERAL_CHATTER_RE.test(text)
      || ((type === "commitment" || type === "goal" || type === "decision") && OLD_EPHEMERAL_DUE_RE.test(text))
    )
  ) {
    return {
      action: "auto_discarded",
      reasonCode: "low_value_ephemeral",
      reason: `距今已 ${age} 天的过期临时事务，自动丢弃候选（原始记录保留）`,
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 3) 强制人工确认红线：长期偏好、个人/角色原则
  if (type === "preference") {
    return {
      action: "needs_confirm",
      reasonCode: "long_term_preference",
      reason: "长期偏好，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }
  if (input.kind === "role" || type === "role_principle" || type === "principle") {
    return {
      action: "needs_confirm",
      reasonCode: "personal_principle",
      reason: "个人/角色原则，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 4) 与已有正式记忆冲突 → 强制留待人工确认（先排除仅差核实日期戳/单位写法的纯重复，以及无数值冲突的进展更新）
  if (existingMatch?.kind === "conflict") {
    if (!input.hint?.progressUpdate && isNearDuplicateNoConflict(text, existingMatch.existing, 0.78)) {
      return {
        action: "auto_merged",
        reasonCode: "duplicate_recorded",
        reason: "正式记忆中已记录相同内容（仅表述或日期戳略有差异），自动合并去重",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
        mergedInto: existingMatch.existing.slice(0, 120),
        mergeMode: "dedup",
      };
    }
    // 若无数值/比较符/极性/日期冲突，且调用方/特征判定为安全进展更新，则允许自动合并进展
    const div = divergenceReason(text, existingMatch.existing);
    const datesNew = extractCalendarDates(text);
    const datesOld = extractCalendarDates(existingMatch.existing);
    const dateDiverged = datesNew.length > 0 && datesOld.length > 0
      && (datesNew.length !== datesOld.length || datesNew.some((d, i) => d !== datesOld[i]));
    if (div === null && !dateDiverged && (input.hint?.progressUpdate || type === "commitment" || type === "operations" || type === "fact")) {
      const mergeTarget = findProgressMergeTarget(existingEntries, text, !!input.hint?.progressUpdate);
      if (mergeTarget) {
        return {
          action: "auto_merged",
          reasonCode: "progress_update",
          reason: "已有事项的进展更新，自动合并补充",
          ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
          mergedInto: mergeTarget.text.slice(0, 120),
          mergeMode: "append_progress",
        };
      }
    }
    return {
      action: "needs_confirm",
      reasonCode: "factual_conflict",
      reason: `与已有正式记忆存在冲突（${dateDiverged ? "日期与已有记录不同" : existingMatch.reason}），留待人工确认`,
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
      conflictExisting: existingMatch.existing.slice(0, 120),
    };
  }

  // 5) 显式低置信度 / 推测 / 意图不明 → 留待人工确认
  if (input.hint?.uncertain === true || input.hint?.confidence === "low" || input.hint?.disposition === "needs_confirm") {
    return {
      action: "needs_confirm",
      reasonCode: "uncertain_or_ambiguous",
      reason: input.hint?.reason || "存在推测或意图不明确，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 缺少足够原文证据 → 保守留待人工确认（绝不无证据自动写入正式记忆）
  if (!hasEvidence) {
    return {
      action: "needs_confirm",
      reasonCode: "uncertain_or_ambiguous",
      reason: "缺少足够原文证据，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 6) 明确答应别人的事情 → 自动入承诺（未确定时间安排保留原貌不脑补）
  if (type === "commitment") {
    if (SPECULATIVE_COMMITMENT_RE.test(text) || !EXPLICIT_COMMITMENT_CUE_RE.test(`${text} ${evidence}`)) {
      return {
        action: "needs_confirm",
        reasonCode: "uncertain_or_ambiguous",
        reason: "承诺意图不够明确，留待人工确认",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
      };
    }
    const mergeTarget = findProgressMergeTarget(existingEntries, text, !!input.hint?.progressUpdate);
    if (mergeTarget) {
      return {
        action: "auto_merged",
        reasonCode: "progress_update",
        reason: "已有承诺的进展更新，自动合并补充",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
        mergedInto: mergeTarget.text.slice(0, 120),
        mergeMode: "append_progress",
      };
    }
    return {
      action: "auto_committed",
      reasonCode: "explicit_commitment",
      reason: "明确答应他人的事项（保留原文证据与未定时间原貌），自动入承诺",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 7) 推测/待定/尚未确认的非承诺项 → 留待人工确认
  if (UNCERTAIN_NON_COMMITMENT_RE.test(text)) {
    return {
      action: "needs_confirm",
      reasonCode: "uncertain_or_ambiguous",
      reason: "包含待定、提议或尚未确认表述，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 8) 客观事实类：person / fact / operations / pitfall（有原文证据且无不确定/冲突）→ 自动归档
  if (type === "person" || type === "fact" || type === "operations" || type === "pitfall") {
    const mergeTarget = findProgressMergeTarget(existingEntries, text, !!input.hint?.progressUpdate);
    if (mergeTarget) {
      return {
        action: "auto_merged",
        reasonCode: "progress_update",
        reason: "已有事实的进展更新，自动合并补充",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
        mergedInto: mergeTarget.text.slice(0, 120),
        mergeMode: "append_progress",
      };
    }
    return {
      action: "auto_archived",
      reasonCode: "objective_fact",
      reason: "有原文证据的客观事实，自动归档",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  // 9) 目标（goal）与决策（decision）：区分「重大决策/长期方向」vs「已落地的客观事实/本人开发确认」
  if (type === "goal") {
    // 纯已上线/已落地的客观里程碑事实可自动归档；战略方向/长期目标留待确认
    if (SHIPPED_FACT_CUE_RE.test(text) && !MAJOR_DECISION_RE.test(text) && input.hint?.major !== true) {
      const factTarget = resolveTargetForInput({ ...input, type: "fact" });
      return {
        action: "auto_archived",
        reasonCode: "objective_fact",
        reason: "已落地的客观进展事实，自动归档",
        ...(factTarget ? { targetKey: factTarget.key, targetPath: factTarget.path } : {}),
      };
    }
    return {
      action: "needs_confirm",
      reasonCode: "major_decision",
      reason: "涉及阶段或长期目标方向，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  if (type === "decision" || type === "note") {
    if (input.hint?.major === true || MAJOR_DECISION_RE.test(text)) {
      return {
        action: "needs_confirm",
        reasonCode: "major_decision",
        reason: "涉及重大决策或长期方向权衡，留待人工确认",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
      };
    }
    // 本人第一人称开发记录经严格验证，或有明确上线/拍板/实证的客观技术/流程事实 → 自动归档
    const hasShippedEvidence = input.kind === "project" && SHIPPED_EVIDENCE_RE.test(evidence);
    if (input.verifiedOwnWork || SHIPPED_FACT_CUE_RE.test(text) || hasShippedEvidence) {
      const mergeTarget = findProgressMergeTarget(existingEntries, text, !!input.hint?.progressUpdate);
      if (mergeTarget) {
        return {
          action: "auto_merged",
          reasonCode: "progress_update",
          reason: "已有项目决策的进展更新，自动合并补充",
          ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
          mergedInto: mergeTarget.text.slice(0, 120),
          mergeMode: "append_progress",
        };
      }
      return {
        action: "auto_archived",
        reasonCode: "objective_fact",
        reason: input.verifiedOwnWork ? "本人开发记录实证决策，自动归档" : "有原文证据的已落地客观事实，自动归档",
        ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
      };
    }
    return {
      action: "needs_confirm",
      reasonCode: "major_decision",
      reason: "非本人第一人称或影响面较大的决策，留待人工确认",
      ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
    };
  }

  return {
    action: "needs_confirm",
    reasonCode: "uncertain_or_ambiguous",
    reason: "未命中自动处理规则，留待人工确认",
    ...(target ? { targetKey: target.key, targetPath: target.path } : {}),
  };
}

// ---- 台账存储（<scope>/memory/_triage/YYYY-MM.jsonl，严格按 scope 物理隔离） ----

function triageDirFor(scope: Scope): { ok: true; physical: string; rel: string } | Fail {
  const { root } = activeVault();
  if (!validScope(scope)) return fail("invalid", `scope 不合法：${String(scope)}`);
  const full = physicalJoin(scopeDir(scope, root), "memory", "_triage");
  const safe = resolveSafeVaultPath(root, full, { rejectSymlink: true });
  if (!safe.ok) return fail("invalid", safe.msg);
  return { ok: true, physical: safe.physical, rel: vaultKey(root, safe.physical) };
}

type LedgerLine =
  | { op: "record"; entry: MemoryTriageEntry }
  | { op: "undo"; id: string; undoneAt: string; undoNote?: string; restoredCandidate?: boolean };

export function appendTriageLedger(scope: Scope, line: LedgerLine, dateHint?: string): Result<{ file: string }> {
  const dir = triageDirFor(scope);
  if (isFail(dir)) return dir;
  const month = (dateHint && DATE_RE.test(dateHint) ? dateHint : fmt(new Date(), "date")).slice(0, 7);
  const file = physicalJoin(dir.physical, `${month}.jsonl`);
  const safeFile = resolveSafeVaultPath(activeVault().root, file, { rejectSymlink: true });
  if (!safeFile.ok) return fail("invalid", safeFile.msg);
  mkdirSync(dir.physical, { recursive: true });
  const lockPath = physicalJoin(dir.physical, `.${month}.lock`);
  try {
    withFileLock(lockPath, () => {
      appendFileSync(safeFile.physical, `${JSON.stringify(line)}\n`, { encoding: "utf8", mode: 0o600 });
    });
    return { ok: true, file: safeFile.physical };
  } catch (e: any) {
    return fail("conflict", `写入处理台账失败：${String(e?.message || e).slice(0, 120)}`);
  }
}

/** 读取指定 scope 最近 days 天的处理记录（折叠 undo 状态，最新在前） */
export function readTriageEntries(scope: Scope, opts: { days?: number; includeNeedsConfirm?: boolean; limit?: number } = {}): MemoryTriageEntry[] {
  const dir = triageDirFor(scope);
  if (isFail(dir) || !existsSync(dir.physical)) return [];
  const days = opts.days ?? undoRetentionDays();
  const sinceDate = fmt(new Date(Date.now() - days * 86_400_000), "date");
  const sinceMonth = sinceDate.slice(0, 7);
  const files = readdirSync(dir.physical)
    .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f) && f.slice(0, 7) >= sinceMonth)
    .sort();

  const byId = new Map<string, MemoryTriageEntry>();
  for (const f of files) {
    const safe = resolveSafeVaultPath(activeVault().root, physicalJoin(dir.physical, f), { rejectSymlink: true });
    if (!safe.ok) continue;
    let raw = "";
    try { raw = readFileSync(safe.physical, "utf8"); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as LedgerLine;
        if (parsed.op === "record" && parsed.entry?.id && parsed.entry.scope === scope) {
          byId.set(parsed.entry.id, { ...parsed.entry });
        } else if (parsed.op === "undo" && parsed.id) {
          const cur = byId.get(parsed.id);
          if (cur) {
            cur.undoneAt = parsed.undoneAt;
            if (parsed.undoNote) cur.undoNote = parsed.undoNote;
          }
        }
      } catch { /* 跳过损坏行 */ }
    }
  }

  let list = [...byId.values()].filter((e) => e.date >= sinceDate);
  if (!opts.includeNeedsConfirm) list = list.filter((e) => e.action !== "needs_confirm");
  list.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id)));
  return opts.limit ? list.slice(0, opts.limit) : list;
}

/** 查询全部 scope 的处理简报与近期自动处理记录（供今日页展示与撤销） */
export function buildMemoryBriefing(opts: {
  scopes?: readonly Scope[];
  days?: number;
  limit?: number;
  pendingByScope?: Record<string, number>;
  todayDate?: string;
} = {}): {
  briefing: MemoryBriefingSummary;
  records: Array<Omit<MemoryTriageEntry, "restoreSnapshot"> & { undoable: boolean }>;
  needsConfirmIndex: Map<string, MemoryTriageEntry>;
} {
  const days = opts.days ?? undoRetentionDays();
  const todayDate = opts.todayDate || fmt(new Date(), "date");
  const sinceUndo = fmt(new Date(Date.now() - undoRetentionDays() * 86_400_000), "date");
  const scopes = (opts.scopes?.length ? opts.scopes : activeVault().scopes).filter(validScope);

  const today = emptyCounts();
  const recent = emptyCounts();
  const byScope: Record<string, { today: TriageCounts; recent: TriageCounts; pending: number }> = {};
  const allAuto: Array<Omit<MemoryTriageEntry, "restoreSnapshot"> & { undoable: boolean }> = [];
  const needsConfirmIndex = new Map<string, MemoryTriageEntry>();
  let lastRunAt = "";

  const bump = (c: TriageCounts, e: MemoryTriageEntry) => {
    if (e.undoneAt) {
      c.undone++;
      return;
    }
    if (e.action === "needs_confirm") {
      c.needsConfirm++;
      return;
    }
    c.total++;
    if (e.action === "auto_archived") c.archived++;
    else if (e.action === "auto_committed") c.committed++;
    else if (e.action === "auto_merged") c.merged++;
    else if (e.action === "auto_discarded") c.discarded++;
  };

  for (const scope of scopes) {
    const sKey = scope || "default";
    const sToday = emptyCounts();
    const sRecent = emptyCounts();
    const entries = readTriageEntries(scope, { days, includeNeedsConfirm: true });
    for (const e of entries) {
      if (e.at > lastRunAt) lastRunAt = e.at;
      bump(recent, e);
      bump(sRecent, e);
      if (e.date === todayDate) {
        bump(today, e);
        bump(sToday, e);
      }
      if (e.action === "needs_confirm" && !e.undoneAt) {
        const key = `${sKey}|${normExactText(e.text)}`;
        if (!needsConfirmIndex.has(key)) needsConfirmIndex.set(key, e);
        if (e.sourceId) {
          const sk = `${sKey}|src:${e.sourceId}`;
          if (!needsConfirmIndex.has(sk)) needsConfirmIndex.set(sk, e);
        }
      } else {
        const { restoreSnapshot: _snap, ...pub } = e;
        const undoable = !e.undoneAt && e.date >= sinceUndo;
        allAuto.push({ ...pub, undoable });
      }
    }
    byScope[sKey] = {
      today: sToday,
      recent: sRecent,
      pending: opts.pendingByScope?.[sKey] ?? 0,
    };
  }

  allAuto.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id.localeCompare(b.id)));
  return {
    briefing: {
      windowDays: days,
      todayDate,
      today,
      recent,
      byScope,
      ...(lastRunAt ? { lastRunAt } : {}),
    },
    records: allAuto.slice(0, opts.limit ?? 100),
    needsConfirmIndex,
  };
}

// ---- 正式记忆安全自动写入 / 进展追加 / 撤销原语 ----

function newAutoId(todayDate: string): string {
  return `${todayDate.replaceAll("-", "")}-${Math.random().toString(36).slice(2, 8)}`;
}

function formalFileSkeleton(targetKey: string, scope: Scope, projectSlug: string | undefined, date: string): string {
  if (targetKey === "facts") {
    return [
      "---",
      "type: facts_memory",
      ...(scope ? [`scope: ${scope}`] : []),
      `updated_at: ${date}`,
      "---",
      "",
      "# 客观事实与背景知识",
      "",
      "> 有原文证据的客观事实由系统自动归档于此（均附来源与原文证据，支持一键撤销）。",
      "",
    ].join("\n");
  }
  if (targetKey === "commitments") {
    return [
      "---",
      "type: commitments",
      ...(scope ? [`scope: ${scope}`] : []),
      `updated_at: ${date}`,
      "---",
      "",
      "# 进行中的承诺",
      "",
      "> 格式：- [ ] 内容（对谁 · due YYYY-MM-DD · 来源）；完成改 [x]，heartbeat 会催快到期的。",
      "",
    ].join("\n");
  }
  if (targetKey === "people") {
    return [
      "---",
      "type: people_memory",
      ...(scope ? [`scope: ${scope}`] : []),
      `updated_at: ${date}`,
      "---",
      "",
      "# 人物（triage 判断谁重要的依据）",
      "",
    ].join("\n");
  }
  const title = targetKey === "operations" ? "部署与排障" : targetKey === "decisions" ? "项目决策" : "记忆";
  return [
    "---",
    "type: project_memory",
    ...(projectSlug ? [`project: ${projectSlug}`] : []),
    ...(scope ? [`scope: ${scope}`] : []),
    `updated_at: ${date}`,
    "---",
    "",
    `# ${projectSlug ? `${projectSlug} · ` : ""}${title}`,
    "",
  ].join("\n");
}

function buildAutoEntryBlock(opts: {
  text: string;
  evidence: string;
  sourceLabel: string;
  autoId: string;
  sourceId?: string;
  checkbox?: boolean;
}): string {
  const tags = [
    `<!-- auto:${opts.autoId} -->`,
    opts.sourceId ? `<!-- src:${opts.sourceId} -->` : "",
  ].filter(Boolean).join(" ");
  const cleanText = cleanOneLine(opts.text);
  const cleanEv = cleanOneLine(opts.evidence);
  const prefix = opts.checkbox ? "- [ ] " : "- ";
  return [
    `${prefix}${cleanText} ${tags}`,
    `  - 来源：${opts.sourceLabel}`,
    ...(cleanEv ? [`  - 证据：「${cleanEv}」`] : []),
    "",
  ].join("\n");
}

function lockPathForTarget(targetPhysical: string): string {
  const dir = dirname(targetPhysical);
  const name = targetPhysical.slice(dir.length + 1).replace(/\.md$/i, "");
  return physicalJoin(dir, `.${name}.lock`);
}

/** 安全自动写入正式记忆文件（附 <!-- auto:<id> --> 标记与来源/证据，支持幂等与一键撤销） */
function writeAutoFormalEntry(opts: {
  scope: Scope;
  targetKey: string;
  targetPath: string;
  projectSlug?: string;
  text: string;
  evidence: string;
  sourceLabel: string;
  autoId: string;
  sourceId?: string;
  date: string;
  checkbox?: boolean;
}): Result<{ path: string }> {
  const safe = safeVaultRel(opts.targetPath, true);
  if (isFail(safe)) return safe;
  mkdirSync(dirname(safe.physical), { recursive: true });
  const entry = buildAutoEntryBlock({
    text: opts.text,
    evidence: opts.evidence,
    sourceLabel: opts.sourceLabel,
    autoId: opts.autoId,
    sourceId: opts.sourceId,
    checkbox: opts.checkbox,
  });

  return withFileLock(lockPathForTarget(safe.physical), () => {
    const raw = existsSync(safe.physical) ? readFileSync(safe.physical, "utf8") : "";
    if (raw) {
      const bad = validateMarkdownAppendSafe(raw, opts.targetPath);
      if (bad) return bad;
    }
    const base = raw || formalFileSkeleton(opts.targetKey, opts.scope, opts.projectSlug, opts.date);
    if (opts.targetKey === "people" || opts.targetKey === "pitfalls") {
      const heading = opts.targetKey === "people" ? "已确认的人物" : "已知陷阱";
      const headings = opts.targetKey === "people" ? ["已确认的人物"] : ["已知陷阱", "陷阱", "注意事项"];
      const ins = insertIntoMarkdownSection(base, {
        headings,
        defaultHeading: heading,
        entry,
        date: opts.date,
      });
      if (isFail(ins)) return ins;
      writeFileAtomic(safe.physical, ins.content, { mode: 0o600 });
      return { ok: true, path: opts.targetPath };
    }
    const eol = base.includes("\r\n") ? "\r\n" : "\n";
    const bumped = bumpFrontmatterDate(base, opts.date).replace(/\s*$/, eol);
    const formatted = eol === "\r\n" ? entry.replace(/\n/g, "\r\n") : entry;
    writeFileAtomic(safe.physical, `${bumped}${eol}${formatted}`, { mode: 0o600 });
    return { ok: true, path: opts.targetPath };
  });
}

/** 在已有正式条目下安全追加一行缩进进展更新（保留原条纹丝不动，且可精准撤销） */
function appendAutoProgressUpdate(opts: {
  targetPath: string;
  matchedText: string;
  progressText: string;
  evidence: string;
  autoId: string;
  date: string;
}): Result<{ path: string }> {
  const safe = safeVaultRel(opts.targetPath, true);
  if (isFail(safe)) return safe;
  if (!existsSync(safe.physical)) return fail("not_found", `目标文件不存在：${opts.targetPath}`);
  return withFileLock(lockPathForTarget(safe.physical), () => {
    const raw = readFileSync(safe.physical, "utf8");
    const bad = validateMarkdownAppendSafe(raw, opts.targetPath);
    if (bad) return bad;
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = bumpFrontmatterDate(raw, opts.date).split(/\r?\n/);
    const targetNorm = normExactText(opts.matchedText);
    let fenceChar = "", fenceLen = 0;
    let foundIdx = -1;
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
      if (/^(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
        const clean = lines[i]
          .replace(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
          .replace(ALL_MARKS_RE, "")
          .trim();
        if (normExactText(clean) === targetNorm) {
          foundIdx = i;
          break;
        }
      }
    }
    if (foundIdx < 0) return fail("not_found", "未找到可合并的原正式条目");
    let insertAt = foundIdx + 1;
    while (insertAt < lines.length && /^\s+/.test(lines[insertAt])) insertAt++;
    const progLines = [
      `  - 进展（${opts.date}）：${cleanOneLine(opts.progressText)} <!-- auto:${opts.autoId} -->`,
      ...(opts.evidence ? [`    - 证据：「${cleanOneLine(opts.evidence)}」`] : []),
    ];
    lines.splice(insertAt, 0, ...progLines);
    const out = lines.join(eol);
    writeFileAtomic(safe.physical, out.endsWith(eol) ? out : out + eol, { mode: 0o600 });
    return { ok: true, path: opts.targetPath };
  });
}

/** 从正式 Markdown 中按精确 <!-- auto:<autoId> --> 标记移除单条自动写入或自动进展更新 */
function removeAutoBlockFromMarkdown(targetRelPath: string, autoId: string): Result<{ removed: boolean }> {
  if (!AUTO_ID_RE.test(autoId)) return fail("invalid", "autoId 不合法");
  const safe = safeVaultRel(targetRelPath, true);
  if (isFail(safe)) return safe;
  if (!existsSync(safe.physical)) return fail("not_found", `正式文件不存在：${targetRelPath}`);

  return withFileLock(lockPathForTarget(safe.physical), () => {
    const raw = readFileSync(safe.physical, "utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);
    let fenceChar = "", fenceLen = 0;
    const hits: Array<{ idx: number; isProgress: boolean }> = [];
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
      const m = lines[i].match(AUTO_MARK_EOL_RE);
      if (m?.[1] !== autoId) continue;
      if (lines[i].startsWith("- ")) hits.push({ idx: i, isProgress: false });
      else if (/^\s+-\s+进展（/.test(lines[i])) hits.push({ idx: i, isProgress: true });
    }
    if (!hits.length) return fail("not_found", "该条自动写入已不在目标文件中（可能已被撤销或手工修改）");
    if (hits.length > 1) return fail("conflict", `目标文件中存在重复的自动标记 ${autoId}，请在笔记中手工核对`);

    const { idx, isProgress } = hits[0]!;
    let end = idx + 1;
    if (isProgress) {
      if (end < lines.length && /^\s{4,}-\s+证据：/.test(lines[end])) end++;
    } else {
      if (end < lines.length && lines[end].startsWith("  - 来源：")) end++;
      if (end < lines.length && lines[end].startsWith("  - 证据：")) end++;
      if (end < lines.length && !lines[end].trim() && !(lines[end + 1]?.startsWith("  "))) end++;
    }
    lines.splice(idx, end - idx);
    writeFileAtomic(safe.physical, lines.join(eol), { mode: 0o600 });
    return { ok: true, removed: true };
  });
}

/** 恢复候选到待确认队列（打上 undone: 来源标记，防止再次被自动处理） */
function restoreCandidateFromSnapshot(snap: TriageRestoreSnapshot, entryId: string): Result<{ restoredPath?: string }> {
  const restoredSourceId = `undone:${entryId}`;
  if (snap.kind === "project" && snap.entity) {
    const r = createProjectCandidate(snap.entity, snap.scope, {
      text: snap.text,
      evidence: snap.evidence,
      sourceChatId: snap.sourceChat || `undo:${entryId}`,
      sourceRoleId: snap.sourceRole,
      kind: snap.type,
      sourceType: snap.sourceType || "manual",
      sourceDate: snap.sourceDate || snap.date,
      sourceId: restoredSourceId,
    });
    return r.ok ? { ok: true } : r;
  }
  if (snap.kind === "role" && snap.entity) {
    const r = createRoleCandidate(snap.entity, {
      text: snap.text,
      evidence: snap.evidence,
      sourceChatId: snap.sourceChat || `undo:${entryId}`,
    });
    return r.ok ? { ok: true } : r;
  }
  const r = appendGlobalMemoryCandidates(snap.scope, snap.date || fmt(new Date(), "date"), [{
    type: snap.type || "note",
    text: snap.text,
    evidence: snap.evidence,
    suggest: snap.suggest || "?",
    sourceId: restoredSourceId,
  }], activeVault());
  return r.ok ? { ok: true, restoredPath: r.file } : fail("invalid", (r as { msg: string }).msg);
}

/** 撤销单条自动处理记录（严格校验 scope 隔离、14 天窗口、防重复撤销；原文件回滚 + 按需恢复候选） */
export function undoMemoryTriageEntry(
  scope: Scope,
  entryId: string,
  opts: { restoreToPending?: boolean } = {},
): Result<{ msg: string; restored: boolean; targetPath?: string }> {
  if (!validScope(scope)) return fail("invalid", `scope 不合法：${String(scope)}`);
  const id = String(entryId || "").trim();
  if (!AUTO_ID_RE.test(id)) return fail("invalid", "处理记录 id 不合法");

  const entries = readTriageEntries(scope, { days: Math.max(undoRetentionDays() + 7, 30), includeNeedsConfirm: true });
  const entry = entries.find((e) => e.id === id);
  if (!entry) return fail("not_found", "找不到对应的处理记录（可能已超过保留期或属于其他范围）");
  if (entry.action === "needs_confirm") return fail("invalid", "待确认项尚未自动写入，请直接在待确认列表中处理");
  if (entry.undoneAt) return fail("conflict", "这条处理记录已经撤销过了");

  const days = undoRetentionDays();
  const since = fmt(new Date(Date.now() - days * 86_400_000), "date");
  if (entry.date < since) {
    return fail("conflict", `已超过 ${days} 天撤销期（${entry.date}），请在对应正式笔记中手工修改`);
  }

  let restored = false;
  let undoNote = "";

  if (entry.action === "auto_archived" || entry.action === "auto_committed") {
    if (!entry.targetPath || !entry.autoId) {
      return fail("conflict", "记录缺少目标路径或自动标记，无法自动撤销，请在笔记中手工修改");
    }
    const rm = removeAutoBlockFromMarkdown(entry.targetPath, entry.autoId);
    if (isFail(rm)) return rm;
    if (opts.restoreToPending && entry.restoreSnapshot) {
      const rest = restoreCandidateFromSnapshot(entry.restoreSnapshot, entry.id);
      if (isFail(rest)) return rest;
      restored = true;
    }
    undoNote = restored
      ? `已从 ${entry.targetPath} 撤回写入并恢复到待确认列表`
      : `已从 ${entry.targetPath} 撤回自动写入`;
  } else if (entry.action === "auto_merged") {
    if (entry.mergeMode === "append_progress" && entry.targetPath && entry.autoId) {
      const rm = removeAutoBlockFromMarkdown(entry.targetPath, entry.autoId);
      if (isFail(rm)) return rm;
    }
    const shouldRestore = opts.restoreToPending !== false && !!entry.restoreSnapshot;
    if (shouldRestore && entry.restoreSnapshot) {
      const rest = restoreCandidateFromSnapshot(entry.restoreSnapshot, entry.id);
      if (isFail(rest)) return rest;
      restored = true;
    }
    undoNote = entry.mergeMode === "append_progress"
      ? (restored ? `已撤回合并进展并恢复候选待确认` : `已撤回合并进展`)
      : (restored ? `已恢复被去重合并的候选到待确认列表` : `已标记撤销`);
  } else if (entry.action === "auto_discarded") {
    if (!entry.restoreSnapshot) return fail("conflict", "缺少原始候选快照，无法恢复");
    const rest = restoreCandidateFromSnapshot(entry.restoreSnapshot, entry.id);
    if (isFail(rest)) return rest;
    restored = true;
    undoNote = "已恢复被忽略的候选到待确认列表";
  }

  const undoneAt = new Date().toISOString();
  const logged = appendTriageLedger(scope, { op: "undo", id: entry.id, undoneAt, undoNote, restoredCandidate: restored }, entry.date);
  if (isFail(logged)) return logged;
  log(`memory-triage[${scope || "default"}]: undo ${entry.id} (${entry.action}) → ${undoNote}`);
  return { ok: true, msg: undoNote, restored, ...(entry.targetPath ? { targetPath: entry.targetPath } : {}) };
}

/** 角色页 undoAutoDecision 后同步标记对应台账记录为已撤销，保持双入口状态一致 */
export function markTriageUndoneByAutoId(scope: Scope, autoId: string): void {
  if (!validScope(scope) || !AUTO_ID_RE.test(autoId)) return;
  const entries = readTriageEntries(scope, { days: Math.max(undoRetentionDays() + 7, 30), includeNeedsConfirm: false });
  const hit = entries.find((e) => e.autoId === autoId && !e.undoneAt);
  if (!hit) return;
  appendTriageLedger(scope, {
    op: "undo",
    id: hit.id,
    undoneAt: new Date().toISOString(),
    undoNote: "已在角色页撤销",
    restoredCandidate: false,
  }, hit.date);
}

// ---- 执行单条分级处理（写入正式文件 / 追加进展 / 丢弃 / 留待确认，并写台账） ----

export interface ExecuteTriageOptions {
  source: TriageSource;
  date?: string;
  /** 若为 true，仅对 needs_confirm 创建新候选文件（用于 daily_extract / curator_ingest）；存量批处理时候选已在磁盘上，传 false */
  createCandidateOnConfirm?: boolean;
  dryRun?: boolean;
  overrideDecision?: TriageDecision;
}

export function executeTriageForItem(
  input: TriageCandidateInput,
  opts: ExecuteTriageOptions,
): Result<{ entry: MemoryTriageEntry; candidateCreated?: boolean; candidateFile?: string }> {
  if (!validScope(input.scope)) return fail("invalid", `scope 不合法：${String(input.scope)}`);
  const text = cleanOneLine(input.text || "");
  if (!text) return fail("invalid", "候选正文为空");
  if (len(text) > MAX_TEXT) return fail("invalid", `正文不能超过 ${MAX_TEXT} 字`);

  const evidence = cleanOneLine(input.evidence || "").slice(0, MAX_EVIDENCE);
  const todayDate = opts.date && DATE_RE.test(opts.date) ? opts.date : fmt(new Date(), "date");
  const decision = opts.overrideDecision ?? classifyMemoryCandidate({ ...input, text, evidence }, { todayDate });
  const entryId = newAutoId(todayDate);
  const nowIso = new Date().toISOString();
  const sourceDate = input.sourceDate && DATE_RE.test(input.sourceDate) ? input.sourceDate : todayDate;

  const snapshot: TriageRestoreSnapshot = {
    kind: input.kind,
    scope: input.scope,
    ...(input.entity ? { entity: input.entity } : {}),
    date: sourceDate,
    type: input.type || "note",
    text,
    ...(evidence ? { evidence } : {}),
    ...(input.suggest ? { suggest: input.suggest } : {}),
    ...(input.sourceChat ? { sourceChat: input.sourceChat } : {}),
    ...(input.sourceRole ? { sourceRole: input.sourceRole } : {}),
    ...(input.sourceType ? { sourceType: input.sourceType } : {}),
    sourceDate,
    ...(input.sourceId ? { sourceId: input.sourceId } : {}),
  };

  const baseEntry: MemoryTriageEntry = {
    id: entryId,
    scope: input.scope,
    date: todayDate,
    at: nowIso,
    source: opts.source,
    action: decision.action,
    reasonCode: decision.reasonCode,
    reason: decision.reason,
    kind: input.kind,
    ...(input.entity ? { entity: input.entity } : {}),
    owner: input.owner || (input.scope === "private" ? "个人" : "工作"),
    type: input.type || "note",
    text,
    ...(evidence ? { evidence } : {}),
    sourceDate,
    ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    ...(decision.targetKey ? { targetKey: decision.targetKey } : {}),
    ...(decision.targetPath ? { targetPath: decision.targetPath } : {}),
    ...(decision.mergedInto ? { mergedInto: decision.mergedInto } : {}),
    ...(decision.mergeMode ? { mergeMode: decision.mergeMode } : {}),
    restoreSnapshot: snapshot,
  };

  if (opts.dryRun) {
    return { ok: true, entry: baseEntry };
  }

  // 1) 自动归档 / 自动入承诺
  if (decision.action === "auto_archived" || decision.action === "auto_committed") {
    if (!decision.targetKey || !decision.targetPath) {
      return fail("invalid", "缺少正式记忆写入目标路径");
    }
    const actionVerb = decision.action === "auto_committed"
      ? `自动入承诺于 ${todayDate}`
      : decision.targetKey === "decisions"
        ? `自动记入于 ${todayDate}`
        : `自动归档于 ${todayDate}`;
    const originLabel = input.verifiedOwnWork
      ? `日报 ${sourceDate}（我的开发记录）`
      : input.sourceChat && input.sourceChat !== "-"
        ? `${sourceDate} · ${input.sourceChat}`
        : `日期 ${sourceDate}`;
    const wrote = writeAutoFormalEntry({
      scope: input.scope,
      targetKey: decision.targetKey,
      targetPath: decision.targetPath,
      projectSlug: input.kind === "project" ? input.entity : undefined,
      text,
      evidence,
      sourceLabel: `${originLabel} · ${actionVerb}`,
      autoId: entryId,
      sourceId: input.sourceId,
      date: todayDate,
      checkbox: decision.action === "auto_committed",
    });
    if (isFail(wrote)) {
      // 正式写入失败时不丢数据，安全退回待确认
      const fallback: MemoryTriageEntry = {
        ...baseEntry,
        action: "needs_confirm",
        reasonCode: "uncertain_or_ambiguous",
        reason: `自动写入未完成（${wrote.msg}），已退回待确认`,
      };
      return finishNeedsConfirm(input, fallback, opts);
    }
    baseEntry.autoId = entryId;
    const logged = appendTriageLedger(input.scope, { op: "record", entry: baseEntry }, todayDate);
    if (isFail(logged)) log(`memory-triage: 台账写入失败（已写入正式文件 ${decision.targetPath}）：${logged.msg}`);
    return { ok: true, entry: baseEntry };
  }

  // 2) 自动合并（去重 或 追加进展）
  if (decision.action === "auto_merged") {
    if (decision.mergeMode === "append_progress" && decision.targetPath && decision.mergedInto) {
      const merged = appendAutoProgressUpdate({
        targetPath: decision.targetPath,
        matchedText: decision.mergedInto,
        progressText: text,
        evidence,
        autoId: entryId,
        date: todayDate,
      });
      if (isFail(merged)) {
        // 找不到精确父行时安全退回自动归档或待确认，绝不吞掉内容
        const fallback: MemoryTriageEntry = {
          ...baseEntry,
          action: "needs_confirm",
          reasonCode: "uncertain_or_ambiguous",
          reason: `未能定位合并目标条目（${merged.msg}），已退回待确认`,
        };
        return finishNeedsConfirm(input, fallback, opts);
      }
      baseEntry.autoId = entryId;
    }
    const logged = appendTriageLedger(input.scope, { op: "record", entry: baseEntry }, todayDate);
    if (isFail(logged)) log(`memory-triage: 合并台账写入失败：${logged.msg}`);
    return { ok: true, entry: baseEntry };
  }

  // 3) 自动丢弃候选（原始记录绝不删除，台账保存完整 snapshot 支持一键恢复）
  if (decision.action === "auto_discarded") {
    const logged = appendTriageLedger(input.scope, { op: "record", entry: baseEntry }, todayDate);
    if (isFail(logged)) log(`memory-triage: 丢弃台账写入失败：${logged.msg}`);
    return { ok: true, entry: baseEntry };
  }

  // 4) 留待人工确认
  return finishNeedsConfirm(input, baseEntry, opts);
}

function finishNeedsConfirm(
  input: TriageCandidateInput,
  entry: MemoryTriageEntry,
  opts: ExecuteTriageOptions,
): Result<{ entry: MemoryTriageEntry; candidateCreated?: boolean; candidateFile?: string }> {
  let candidateCreated = false;
  let candidateFile: string | undefined;

  if (opts.createCandidateOnConfirm) {
    const sourceDate = entry.sourceDate || entry.date;
    if (input.kind === "project" && input.entity) {
      const r = createProjectCandidate(input.entity, input.scope, {
        text: entry.text,
        evidence: entry.evidence,
        sourceChatId: input.sourceChat || `digest:${sourceDate}`,
        sourceRoleId: input.sourceRole,
        kind: input.type || "decision",
        sourceType: input.sourceType || (opts.source === "curator_ingest" ? "collaboration" : "daily_extract"),
        sourceDate,
        sourceId: input.sourceId,
      });
      if (isFail(r)) return r;
      candidateCreated = !r.deduplicated;
    } else if (input.kind === "role" && input.entity) {
      const dayCompact = sourceDate.replaceAll("-", "");
      const stableCid = `${dayCompact}-d${contentHash([input.scope || "default", sourceDate, input.entity, normExactText(entry.text)], 8)}`;
      const r = createRoleCandidate(
        input.entity,
        { text: entry.text, evidence: entry.evidence, sourceChatId: input.sourceChat || `digest:${sourceDate}` },
        { candidateId: stableCid, expectedScope: input.scope },
      );
      if (isFail(r)) {
        if (!(r.code === "conflict" && r.msg.includes("已发行"))) return r;
      } else {
        candidateCreated = true;
      }
    } else {
      const r = appendGlobalMemoryCandidates(input.scope, sourceDate, [{
        type: input.type || "note",
        text: entry.text,
        evidence: entry.evidence,
        suggest: input.suggest || (entry.targetKey ? `${entry.targetKey}.md` : "?"),
        sourceId: input.sourceId || `triage:${sourceDate}:g-${contentHash([input.scope || "default", sourceDate, input.type, normExactText(entry.text)])}`,
      }], activeVault());
      if (!r.ok) return fail("invalid", (r as { msg: string }).msg);
      candidateCreated = r.added > 0;
      candidateFile = r.file;
    }
  }

  const logged = appendTriageLedger(input.scope, { op: "record", entry }, entry.date);
  if (isFail(logged)) log(`memory-triage: 待确认台账写入失败：${logged.msg}`);
  return { ok: true, entry, candidateCreated, ...(candidateFile ? { candidateFile } : {}) };
}

// ---- 外部整理员安全分级入库（供 work-daily-curator / private-daily-curator 调用） ----

export interface IngestGlobalItem {
  type?: string;
  text?: string;
  evidence?: string;
  suggest?: string;
  sourceId?: string;
  confidence?: "high" | "medium" | "low";
  uncertain?: boolean;
  major?: boolean;
  lowValue?: boolean;
  progressUpdate?: boolean;
  dispositionHint?: TriageAction;
  reason?: string;
}

export function ingestGlobalMemoryItems(
  scope: Scope,
  date: string,
  items: readonly IngestGlobalItem[],
  opts: { source?: TriageSource } = {},
): Result<{
  added: number;
  skipped: number;
  file?: string;
  summary: TriageCounts;
  entries: MemoryTriageEntry[];
}> {
  if (!validScope(scope)) return fail("invalid", `scope 不合法：${String(scope)}`);
  if (!DATE_RE.test(date)) return fail("invalid", `日期格式必须是 YYYY-MM-DD：${date}`);
  if (!Array.isArray(items) || !items.length) return fail("invalid", "候选列表为空");
  if (items.length > 30) return fail("invalid", `单次最多提交 30 条（收到 ${items.length} 条）`);

  const summary = emptyCounts();
  const entries: MemoryTriageEntry[] = [];
  let added = 0;
  let skipped = 0;
  let file: string | undefined;

  for (const raw of items) {
    const text = cleanOneLine(String(raw?.text ?? ""));
    if (!text) { skipped++; continue; }
    if (len(text) > MAX_TEXT) return fail("invalid", `单条正文不能超过 ${MAX_TEXT} 字`);
    const r = executeTriageForItem({
      scope,
      kind: "global",
      owner: scope === "private" ? "个人" : "工作",
      type: String(raw?.type ?? "note").trim().toLowerCase() || "note",
      text,
      evidence: String(raw?.evidence ?? ""),
      suggest: raw?.suggest ? String(raw.suggest) : undefined,
      sourceDate: date,
      sourceId: raw?.sourceId ? String(raw.sourceId) : undefined,
      hint: {
        confidence: raw?.confidence,
        uncertain: raw?.uncertain,
        major: raw?.major,
        lowValue: raw?.lowValue,
        progressUpdate: raw?.progressUpdate,
        disposition: raw?.dispositionHint,
        reason: raw?.reason,
      },
    }, {
      source: opts.source ?? "curator_ingest",
      date,
      createCandidateOnConfirm: true,
    });
    if (isFail(r)) return r;
    entries.push(r.entry);
    if (r.candidateFile && !file) file = r.candidateFile;
    if (r.entry.action === "needs_confirm") {
      summary.needsConfirm++;
      if (r.candidateCreated) added++;
      else skipped++;
    } else {
      summary.total++;
      if (r.entry.action === "auto_archived") summary.archived++;
      else if (r.entry.action === "auto_committed") summary.committed++;
      else if (r.entry.action === "auto_merged") summary.merged++;
      else if (r.entry.action === "auto_discarded") summary.discarded++;
    }
  }
  return { ok: true, added, skipped, ...(file ? { file } : {}), summary, entries };
}

export function ingestProjectMemoryItem(
  role: { id: string; name: string; primaryProject: string; scope: Scope },
  body: {
    text?: string;
    evidence?: string;
    sourceChatId?: string;
    kind?: string;
    sourceType?: string;
    sourceDate?: string;
    sourceId?: string;
    confidence?: "high" | "medium" | "low";
    uncertain?: boolean;
    major?: boolean;
    lowValue?: boolean;
    progressUpdate?: boolean;
    dispositionHint?: TriageAction;
    reason?: string;
  },
): Result<{ entry: MemoryTriageEntry; candidateCreated?: boolean }> {
  const date = body.sourceDate && DATE_RE.test(body.sourceDate) ? body.sourceDate : fmt(new Date(), "date");
  return executeTriageForItem({
    scope: role.scope,
    kind: "project",
    entity: role.primaryProject,
    owner: role.name,
    type: String(body.kind || "decision").trim().toLowerCase() || "decision",
    text: String(body.text ?? ""),
    evidence: String(body.evidence ?? ""),
    sourceChat: body.sourceChatId,
    sourceRole: role.id,
    sourceType: body.sourceType || "collaboration",
    sourceDate: date,
    sourceId: body.sourceId,
    hint: {
      confidence: body.confidence,
      uncertain: body.uncertain,
      major: body.major,
      lowValue: body.lowValue,
      progressUpdate: body.progressUpdate,
      disposition: body.dispositionHint,
      reason: body.reason,
    },
  }, {
    source: "curator_ingest",
    date,
    createCandidateOnConfirm: true,
  });
}

// ---- 存量待确认候选批处理（幂等、可 dryRun、完整留痕可撤销、绝不删除原始记录） ----

export interface BacklogTriageItemReport {
  refKey: string;
  scope: Scope;
  kind: "global" | "project" | "role";
  entity?: string;
  owner: string;
  source: string;
  sourceDate: string;
  type: string;
  text: string;
  action: TriageAction;
  reasonCode: TriageReasonCode;
  reason: string;
  targetPath?: string;
  mergedInto?: string;
  entryId?: string;
}

export interface BacklogTriageResult {
  ok: true;
  dryRun: boolean;
  date: string;
  scanned: number;
  summary: TriageCounts;
  byScope: Record<string, { scanned: number; summary: TriageCounts }>;
  items: BacklogTriageItemReport[];
  keptForConfirm: BacklogTriageItemReport[];
  cleanedEmptyFiles: string[];
}

export interface BacklogTriageOptions {
  scopes?: Scope[];
  dryRun?: boolean;
  todayDate?: string;
  /** 可选按 refKey 覆写单条决策（仅在批处理工具需要精细语义归类时使用） */
  overrides?: Record<string, TriageDecision>;
}

/** 内部解析单份全局候选文件的块（与 today/memory-review.ts 同一段落边界，确保精确删除单段、绝不破坏手写内容） */
function parseGlobalBlocksForTriage(raw: string, source: string, scope: Scope, date: string) {
  const lines = raw.split(/(?<=\n)/);
  const line = (i: number) => (lines[i] || "").replace(/\r?\n$/, "");
  let start = 0;
  if (line(0) === "---") {
    const end = lines.findIndex((_, i) => i > 0 && line(i) === "---");
    if (end < 0) return { lines, blocks: [] as Array<{ start: number; end: number; type: string; text: string; evidence: string; suggest: string; sourceId: string; rawHash: string }> };
    start = end + 1;
  }
  const blocks: Array<{ start: number; end: number; type: string; text: string; evidence: string; suggest: string; sourceId: string; rawHash: string }> = [];
  let fence = "";
  for (let i = start; i < lines.length; i++) {
    const mark = line(i).trimStart().match(/^(`{3,}|~{3,})(.*)/);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
      continue;
    }
    if (fence) continue;
    const head = line(i).match(/^## \[([\w-]+)\]\s+(.+)$/);
    if (!head) continue;
    const type = head[1].toLowerCase();
    let end = i + 1;
    const full = line(end).match(/^- 内容：(.+)$/);
    if (full) end++;
    const sidMatch = head[2].match(/\s*<!--\s*src:([\w.:/@-]+)\s*-->\s*$/);
    const sourceId = sidMatch?.[1] || "";
    const summary = head[2].replace(/\s*<!--\s*src:[\w.:/@-]+\s*-->\s*$/, "").trim();
    const text = (full?.[1] || summary).trim();
    if (!text) continue;
    let evidence = "";
    if (line(end).startsWith("- 证据：「")) {
      const from = end;
      while (end < lines.length && !/^(?:#|-\s|```|~~~)/.test(line(end + 1)) && !line(end).endsWith("」")) end++;
      if (!line(end).endsWith("」")) continue;
      evidence = lines.slice(from, ++end).join("").trimEnd().slice("- 证据：「".length, -1);
    }
    const sug = line(end).match(/^- 建议写入：(.+)$/);
    if (!sug) continue;
    end++;
    const blockRaw = lines.slice(i, end).join("").trimEnd();
    blocks.push({
      start: i,
      end,
      type,
      text,
      evidence,
      suggest: sug[1].trim(),
      sourceId,
      rawHash: createHash("sha256").update(source).update("\0").update(blockRaw).digest("hex").slice(0, 12),
    });
  }
  return { lines, blocks };
}

function isEmptyTemplateText(raw: string): boolean {
  const guide = "> 确认后把内容合并进对应正式文件，然后删掉本文件（或整段删掉不要的）。";
  const ls = raw.split(/\r?\n/).filter((l) => l.trim());
  if (!ls.length) return true;
  if (ls[0] === "---") {
    const end = ls.indexOf("---", 1);
    if (end < 0 || !ls.slice(1, end).every((l) => /^(date: \d{4}-\d\d-\d\d|scope: (work|private)|status: pending_review)$/.test(l))) return false;
    ls.splice(0, end + 1);
  }
  return /^# \d{4}-\d\d-\d\d 记忆候选(?:（待确认）)?$/.test(ls[0] || "")
    && (ls.length === 1 || (ls.length === 2 && ls[1] === guide));
}

/** 对存量待确认候选按分级规则执行幂等批处理（严格按 scope 隔离，处理后从 _candidates/ 移除已自动处理的条目；needs_confirm 原样保留） */
export function triagePendingCandidates(opts: BacklogTriageOptions = {}): BacklogTriageResult {
  const { root, scopes: allScopes } = activeVault();
  const scopes = (opts.scopes?.length ? opts.scopes.filter(validScope) : allScopes);
  const dryRun = !!opts.dryRun;
  const todayDate = opts.todayDate && DATE_RE.test(opts.todayDate) ? opts.todayDate : fmt(new Date(), "date");

  const summary = emptyCounts();
  const byScope: Record<string, { scanned: number; summary: TriageCounts }> = {};
  const items: BacklogTriageItemReport[] = [];
  const keptForConfirm: BacklogTriageItemReport[] = [];
  const cleanedEmptyFiles: string[] = [];

  const bump = (c: TriageCounts, action: TriageAction) => {
    if (action === "needs_confirm") { c.needsConfirm++; return; }
    c.total++;
    if (action === "auto_archived") c.archived++;
    else if (action === "auto_committed") c.committed++;
    else if (action === "auto_merged") c.merged++;
    else if (action === "auto_discarded") c.discarded++;
  };

  // 构建同 scope 角色与项目映射
  let roles: ReturnType<typeof listRoles> = [];
  try { roles = listRoles(); } catch { roles = []; }

  for (const scope of scopes) {
    const sKey = scope || "default";
    const sSummary = emptyCounts();
    let sScanned = 0;

    // 跟踪本批已保留为 needs_confirm 的文本（用于同批重复候选合并去重，如连续 3 天重复提取的同一条原则/目标）
    const seenBatchPending = new Map<string, { text: string; source: string }>();
    // 跟踪本批 dryRun 模式下模拟已写入的正式条目，确保 dryRun 也能正确识别同批重复
    const simulatedFormalByPath = new Map<string, ExistingDecisionEntry[]>();

    const getSimExisting = (targetPath?: string): ExistingDecisionEntry[] | undefined => {
      if (!dryRun || !targetPath) return undefined;
      if (!simulatedFormalByPath.has(targetPath)) {
        const readRes = readFormalEntries(targetPath);
        simulatedFormalByPath.set(targetPath, readRes.ok ? [...readRes.entries] : []);
      }
      return simulatedFormalByPath.get(targetPath)!;
    };

    const recordReport = (report: BacklogTriageItemReport) => {
      sScanned++;
      bump(summary, report.action);
      bump(sSummary, report.action);
      items.push(report);
      if (report.action === "needs_confirm") keptForConfirm.push(report);
    };

    const checkBatchDupDecision = (
      kind: "global" | "project" | "role",
      entity: string | undefined,
      text: string,
      baseDecision: TriageDecision,
    ): TriageDecision => {
      if (baseDecision.action !== "needs_confirm") return baseDecision;
      const bucket = `${kind}:${entity || ""}`;
      for (const [k, prev] of seenBatchPending) {
        if (!k.startsWith(`${bucket}|`)) continue;
        const exact = normExactText(prev.text) === normExactText(text);
        const nearSame = !exact && isNearDuplicateNoConflict(text, prev.text, 0.65, kind === "role");
        if (exact || nearSame) {
          return {
            action: "auto_merged",
            reasonCode: "duplicate_recorded",
            reason: "与同批保留的待确认候选内容重复，自动合并去重",
            ...(baseDecision.targetKey ? { targetKey: baseDecision.targetKey } : {}),
            ...(baseDecision.targetPath ? { targetPath: baseDecision.targetPath } : {}),
            mergedInto: prev.text.slice(0, 120),
            mergeMode: "dedup",
          };
        }
      }
      return baseDecision;
    };

    // ---- 1) 全局候选：<scope>/memory/_candidates/*.md（按日期从新到旧扫描，确保最新表述优先保留、旧重复自动合并） ----
    const gDirAbs = physicalJoin(scopeDir(scope, root), "memory", "_candidates");
    const safeGDir = resolveSafeVaultPath(root, gDirAbs, { rejectSymlink: true });
    if (safeGDir.ok && existsSync(safeGDir.physical)) {
      const files = readdirSync(safeGDir.physical)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .reverse();
      for (const fileName of files) {
        const fileAbs = physicalJoin(safeGDir.physical, fileName);
        const safeFile = resolveSafeVaultPath(root, fileAbs, { rejectSymlink: true, mustBeMarkdown: true });
        if (!safeFile.ok) continue;
        const st = lstatSync(safeFile.physical);
        if (!st.isFile() || st.size > 256 * 1024) continue;
        const date = fileName.slice(0, -3);
        const relSource = vaultKey(root, safeFile.physical);
        const raw = readFileSync(safeFile.physical, "utf8");
        if (isEmptyTemplateText(raw)) {
          if (!dryRun) {
            try { rmSync(safeFile.physical); cleanedEmptyFiles.push(relSource); } catch { /* ignore */ }
          } else {
            cleanedEmptyFiles.push(relSource);
          }
          continue;
        }
        const parsed = parseGlobalBlocksForTriage(raw, relSource, scope, date);
        const removeRanges: Array<{ start: number; end: number }> = [];

        for (const b of parsed.blocks) {
          const refKey = `global:${relSource}#${b.rawHash}`;
          const input: TriageCandidateInput = {
            scope,
            kind: "global",
            owner: scope === "private" ? "个人" : "工作",
            type: b.type,
            text: b.text,
            evidence: b.evidence,
            suggest: b.suggest,
            sourceDate: date,
            sourceRef: relSource,
            sourceId: b.sourceId || undefined,
            manualReviewOnly: b.sourceId.startsWith("undone:"),
          };
          const target = resolveTargetForInput(input);
          const simExisting = getSimExisting(target?.path);
          let decision = opts.overrides?.[refKey] ?? classifyMemoryCandidate(input, { todayDate, existingEntriesOverride: simExisting });
          if (!opts.overrides?.[refKey]) decision = checkBatchDupDecision("global", undefined, b.text, decision);

          const res = executeTriageForItem(input, {
            source: "backlog_triage",
            date: todayDate,
            createCandidateOnConfirm: false,
            dryRun,
            overrideDecision: decision,
          });
          if (isFail(res)) continue;
          const act = res.entry.action;
          if (act === "needs_confirm") {
            seenBatchPending.set(`global:|${normExactText(b.text)}`, { text: b.text, source: relSource });
          } else {
            removeRanges.push({ start: b.start, end: b.end });
            if (dryRun && (act === "auto_archived" || act === "auto_committed") && res.entry.targetPath) {
              getSimExisting(res.entry.targetPath)?.push({ text: b.text, ...(b.sourceId ? { sourceId: b.sourceId } : {}) });
            }
          }
          recordReport({
            refKey,
            scope,
            kind: "global",
            owner: scope === "private" ? "个人" : "工作",
            source: relSource,
            sourceDate: date,
            type: b.type,
            text: b.text,
            action: act,
            reasonCode: res.entry.reasonCode,
            reason: res.entry.reason,
            targetPath: res.entry.targetPath,
            mergedInto: res.entry.mergedInto,
            entryId: dryRun ? undefined : res.entry.id,
          });
        }

        if (!dryRun && removeRanges.length) {
          const lockPath = physicalJoin(safeGDir.physical, `.${date}.lock`);
          withFileLock(lockPath, () => {
            const curRaw = readFileSync(safeFile.physical, "utf8");
            if (curRaw !== raw) return; // 并发被改过时不覆写
            const nextLines = [...parsed.lines];
            for (const r of removeRanges.sort((a, b) => b.start - a.start)) {
              nextLines.splice(r.start, r.end - r.start);
            }
            const rest = nextLines.join("");
            if (isEmptyTemplateText(rest)) {
              rmSync(safeFile.physical);
              cleanedEmptyFiles.push(relSource);
            } else {
              writeFileAtomic(safeFile.physical, rest, { mode: 0o600 });
            }
          });
        }
      }
    }

    // ---- 2) 项目候选：<scope>/projects/<slug>/_candidates/*.md（按创建时间倒序，最新优先保留） ----
    const seenProjects = new Set<string>();
    const projectOwners = new Map<string, string>();
    for (const r of roles) {
      if (r.scope === scope && r.type === "project" && r.primaryProject && !r.conflict) {
        projectOwners.set(r.primaryProject, r.name);
      }
    }
    const pBaseAbs = physicalJoin(scopeDir(scope, root), "projects");
    const safePBase = resolveSafeVaultPath(root, pBaseAbs, { rejectSymlink: true });
    if (safePBase.ok && existsSync(safePBase.physical)) {
      for (const slug of readdirSync(safePBase.physical).sort()) {
        if (seenProjects.has(slug)) continue;
        seenProjects.add(slug);
        const listed = listProjectCandidates(slug, scope);
        if (!listed.ok || !listed.candidates.length) continue;
        const owner = projectOwners.get(slug) || slug;
        for (const c of listed.candidates) {
          if (c.status !== "pending") continue;
          const relSource = vaultKey(root, physicalJoin(projectDir(slug, scope, root), "_candidates", `${c.id}.md`));
          const refKey = `project:${relSource}`;
          const input: TriageCandidateInput = {
            scope,
            kind: "project",
            entity: slug,
            owner,
            type: c.kind || "decision",
            text: c.text,
            evidence: c.evidence,
            sourceDate: c.sourceDate || c.createdAt.slice(0, 10) || todayDate,
            sourceChat: c.sourceChat,
            sourceRole: c.sourceRole,
            sourceType: c.sourceType,
            sourceRef: relSource,
            sourceId: c.sourceId,
            manualReviewOnly: String(c.sourceId || "").startsWith("undone:"),
          };
          const target = resolveTargetForInput(input);
          const simExisting = getSimExisting(target?.path);
          let decision = opts.overrides?.[refKey] ?? classifyMemoryCandidate(input, { todayDate, existingEntriesOverride: simExisting });
          if (!opts.overrides?.[refKey]) decision = checkBatchDupDecision("project", slug, c.text, decision);

          const res = executeTriageForItem(input, {
            source: "backlog_triage",
            date: todayDate,
            createCandidateOnConfirm: false,
            dryRun,
            overrideDecision: decision,
          });
          if (isFail(res)) continue;
          const act = res.entry.action;
          if (act === "needs_confirm") {
            seenBatchPending.set(`project:${slug}|${normExactText(c.text)}`, { text: c.text, source: relSource });
          } else {
            if (!dryRun) {
              const safeCand = safeVaultRel(relSource, true);
              if (safeCand.ok && existsSync(safeCand.physical)) rmSync(safeCand.physical);
            } else if ((act === "auto_archived" || act === "auto_committed") && res.entry.targetPath) {
              getSimExisting(res.entry.targetPath)?.push({ text: c.text, ...(c.sourceId ? { sourceId: c.sourceId } : {}) });
            }
          }
          recordReport({
            refKey,
            scope,
            kind: "project",
            entity: slug,
            owner,
            source: relSource,
            sourceDate: input.sourceDate || todayDate,
            type: input.type,
            text: c.text,
            action: act,
            reasonCode: res.entry.reasonCode,
            reason: res.entry.reason,
            targetPath: res.entry.targetPath,
            mergedInto: res.entry.mergedInto,
            entryId: dryRun ? undefined : res.entry.id,
          });
        }
      }
    }

    // ---- 3) 角色候选：<scope>/roles/<roleId>/_candidates/*.md（原则留待确认，但自回声/同批重复自动清理） ----
    for (const r of roles) {
      if (r.scope !== scope || r.conflict) continue;
      const listed = listRoleCandidates(r.id);
      if (!listed.ok || !listed.candidates.length) continue;
      for (const c of listed.candidates) {
        if (c.status !== "pending") continue;
        const relSource = vaultKey(root, physicalJoin(roleDir(r.id, scope, root), "_candidates", `${c.id}.md`));
        const refKey = `role:${relSource}`;
        const input: TriageCandidateInput = {
          scope,
          kind: "role",
          entity: r.id,
          owner: r.name,
          type: "role_principle",
          text: c.text,
          evidence: c.evidence,
          sourceDate: c.createdAt.slice(0, 10) || todayDate,
          sourceChat: c.sourceChat,
          sourceRef: relSource,
        };
        const target = resolveTargetForInput(input);
        const simExisting = getSimExisting(target?.path);
        let decision = opts.overrides?.[refKey] ?? classifyMemoryCandidate(input, { todayDate, existingEntriesOverride: simExisting });
        if (!opts.overrides?.[refKey]) decision = checkBatchDupDecision("role", r.id, c.text, decision);

        const res = executeTriageForItem(input, {
          source: "backlog_triage",
          date: todayDate,
          createCandidateOnConfirm: false,
          dryRun,
          overrideDecision: decision,
        });
        if (isFail(res)) continue;
        const act = res.entry.action;
        if (act === "needs_confirm") {
          seenBatchPending.set(`role:${r.id}|${normExactText(c.text)}`, { text: c.text, source: relSource });
        } else if (!dryRun) {
          const safeCand = safeVaultRel(relSource, true);
          if (safeCand.ok && existsSync(safeCand.physical)) rmSync(safeCand.physical);
        }
        recordReport({
          refKey,
          scope,
          kind: "role",
          entity: r.id,
          owner: r.name,
          source: relSource,
          sourceDate: input.sourceDate || todayDate,
          type: "role_principle",
          text: c.text,
          action: act,
          reasonCode: res.entry.reasonCode,
          reason: res.entry.reason,
          targetPath: res.entry.targetPath,
          mergedInto: res.entry.mergedInto,
          entryId: dryRun ? undefined : res.entry.id,
        });
      }
    }

    byScope[sKey] = { scanned: sScanned, summary: sSummary };
  }

  return {
    ok: true,
    dryRun,
    date: todayDate,
    scanned: items.length,
    summary,
    byScope,
    items,
    keptForConfirm,
    cleanedEmptyFiles,
  };
}

/** 构造每日处理简报短句（通知与界面共用） */
export function formatTriageBriefingLine(counts: TriageCounts, pendingCount: number): string {
  const parts: string[] = [];
  if (counts.archived) parts.push(`自动归档 ${counts.archived} 条`);
  if (counts.committed) parts.push(`入承诺 ${counts.committed} 条`);
  if (counts.merged) parts.push(`合并更新 ${counts.merged} 条`);
  if (counts.discarded) parts.push(`忽略 ${counts.discarded} 条`);
  const left = pendingCount > 0 ? `仅 ${pendingCount} 条需要确认` : "暂无需要确认的条目";
  return parts.length ? `${parts.join(" · ")}；${left}` : left;
}

// 今日统一人工审核。只认服务端当前枚举出的候选，来源、作用域及目标路径都不由客户端指定。
import { createHash } from "crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from "fs";
import { join as physicalJoin, posix, relative, sep } from "path";
import { writeFileAtomic } from "../fs-durable.ts";
import { isoWeek, withFileLock } from "../memory.ts";
import { buildMemoryBriefing, type MemoryBriefingSummary } from "../memory-triage.ts";
import { projectDir, roleDir, scopeDir, type Scope } from "../paths.ts";
import {
  acceptProjectCandidates, bumpFrontmatterDate, dismissProjectCandidate, insertIntoMarkdownSection, listProjectCandidates,
  normExactText, PROJECT_PROMOTE_TARGETS, promoteProjectCandidate, stripReservedMarkers, validateMarkdownAppendSafe,
} from "../project-memory.ts";
import {
  activeVault, dismissRoleCandidate, listRoleCandidates, listRoles, PROMOTE_TARGETS, promoteRoleCandidate,
} from "../roles.ts";
import { fmt } from "../util.ts";
import { resolveSafeVaultPath } from "../vault-path-guard.ts";

// Work with slash-separated vault keys on all platforms. Only absolute roots and
// paths returned by the vault guard use native filesystem separators.
const { join, dirname } = posix;
const vaultKey = (root: string, full: string) => relative(root, full).split(sep).join("/");

type Rollover = { from: string; to: string; version: string };
type Target = { key: string; path: string; label: string; rollover?: Rollover };
export interface ReviewItem {
  id: string;
  scope: Scope;
  kind: "global" | "project" | "role";
  owner: string;
  type: string;
  text: string;
  evidence?: string;
  source: string;
  date?: string;
  suggested?: string;
  targets: Target[];
  warning?: string;
  triageReason?: string;
  triageCategory?: string;
}
type Entry = { item: ReviewItem; entity?: string; cid?: string };
type Outcome = { ok: boolean; msg: string; path?: string; duplicate?: boolean };
const fail = (msg: string): Outcome => ({ ok: false, msg });
const stale = () => fail("候选已变化或已处理，请刷新后核对");
// Preserve existing per-platform candidate IDs for retries after a partial save.
const digest = (source: string, raw: string) => createHash("sha256").update(source.split("/").join(sep)).update("\0").update(raw).digest("hex");
const globalKeys = ["facts", "people", "commitments", "preferences", "goals"];
const globalSuggestions = new Map([["fact", "facts"], ["person", "people"], ["commitment", "commitments"],
  ["preference", "preferences"], ["goal", "goals"]]);
const projectSuggestions = new Map([["decision", "decisions"], ["operations", "operations"], ["pitfall", "pitfalls"]]);
const labels: Record<string, string> = {
  facts: "事实", people: "人物", commitments: "承诺", preferences: "偏好", goals: "本周目标",
  decisions: "决策", operations: "部署与排障", pitfalls: "已知陷阱", principles: "原则", backlog: "待办",
};
function targets(home: string, keys: readonly string[]): Target[] {
  return keys.map(key => ({ key, path: join(home, key === "pitfalls" ? "README.md" : `${key}.md`), label: labels[key] }));
}

// 只有生成器的纯空模板可从计数里排除、或在最后一条人工处理成功时删除。手写字段/批注全部保留。
const guide = "> 确认后把内容合并进对应正式文件，然后删掉本文件（或整段删掉不要的）。";
export function isEmptyCandidateTemplate(raw: string): boolean {
  const lines = raw.split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return true;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end < 0 || !lines.slice(1, end).every(l =>
      /^(date: \d{4}-\d\d-\d\d|scope: (work|private)|status: pending_review)$/.test(l))) return false;
    lines.splice(0, end + 1);
  }
  return /^# \d{4}-\d\d-\d\d 记忆候选(?:（待确认）)?$/.test(lines[0] || "")
    && (lines.length === 1 || (lines.length === 2 && lines[1] === guide));
}

function safePath(path: string, markdown = false): string {
  const safe = resolveSafeVaultPath(activeVault().root, path, { rejectSymlink: true, mustBeMarkdown: markdown });
  if (!safe.ok) throw new Error("不安全的路径");
  return safe.physical;
}
function readMarkdown(path: string, optional = false): string {
  const file = safePath(path, true);
  if (optional && !existsSync(file)) return "";
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > (optional ? 4 * 1024 * 1024 : 256 * 1024)) throw new Error("文件异常或过大");
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
}

/** 只在正文提取条目，跳过代码示例。调用方先校验文件头并传入正文起点。 */
function* bodyLines(lines: string[], start: number) {
  let fence = "";
  for (let i = start; i < lines.length; i++) {
    const mark = lines[i].trimStart().match(/^(`{3,}|~{3,})(.*)/);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
    } else if (!fence) yield i;
  }
}

/** 识别可操作的独立段落，原始行留给按范围删除，绝不把整日文件重新序列化。 */
type Block = { item: ReviewItem; start: number; end: number };
function globalBlocks(raw: string, source: string, scope: Scope, date: string) {
  const lines = raw.split(/(?<=\n)/);
  const line = (i: number) => (lines[i] || "").replace(/\r?\n$/, "");
  let start = 0;
  if (line(0) === "---") {
    const end = lines.findIndex((_, i) => i > 0 && line(i) === "---");
    if (end < 0) throw new Error("缺少文件头结束标志");
    for (let i = 1; i < end; i++) {
      const field = line(i).match(/^(scope|status|date):\s*(.*?)\s*$/);
      if (field && field[2] !== ({ scope, status: "pending_review", date })[field[1]]) throw new Error("文件头不匹配");
    }
    start = end + 1;
  }
  const blocks: Block[] = [];
  const seen = new Set<string>(), duplicate = new Set<string>();
  const home = dirname(dirname(source));
  for (const i of bodyLines(lines, start)) {
    const head = line(i).match(/^## \[([\w-]+)\]\s+(.+)$/);
    if (!head) continue;
    const type = head[1];
    let end = i + 1;
    const full = line(end).match(/^- 内容：(.+)$/);
    if (full) end++;
    // 标题与长正文必须一致。只允许末尾的来源标记，其他人手写的标题或标记不能在采纳时被静默移除。
    const summary = head[2].replace(/\s*<!--\s*src:[\w.:/@-]+\s*-->\s*$/, "").trim();
    const text = full?.[1].trim() || summary;
    if (!text || !summary || stripReservedMarkers(text) !== text || (!full && summary.endsWith("…"))) continue;
    if (full && summary !== text && !(summary.endsWith("…") && summary.length > 1 && text.startsWith(summary.slice(0, -1)))) continue;
    let evidence = "";
    if (line(end).startsWith("- 证据：「")) {
      // 旧版证据可能跨行。只匹配闭合且紧跟建议行的引文，不能吞掉下一条或手工注释。
      const from = end;
      while (end < lines.length && !/^(?:#|-\s|```|~~~)/.test(line(end + 1)) && !line(end).endsWith("」")) end++;
      if (!line(end).endsWith("」")) continue;
      evidence = lines.slice(from, ++end).join("").trimEnd().slice("- 证据：「".length, -1);
    }
    if (!/^- 建议写入：.+/.test(line(end))) continue;
    end++;
    const id = digest(source, lines.slice(i, end).join("").trimEnd());
    if (seen.has(id)) duplicate.add(id);
    seen.add(id);
    // 正式目标只从类型建议。尤其旧的 weekly-goals.md 实际对应 goals.md，fact/decision 并无唯一去处。
    const suggested = globalSuggestions.get(type);
    blocks.push({ start: i, end, item: {
      id, scope, kind: "global", owner: scope === "private" ? "个人" : "工作", type, text,
      evidence, source, date, suggested, targets: targets(home, globalKeys),
    } });
  }
  const unique = blocks.filter(b => !duplicate.has(b.item.id));
  const rest = [...lines];
  for (const b of unique) rest.fill("", b.start, b.end);
  return { lines, blocks: unique, unknown: !isEmptyCandidateTemplate(rest.join("")) };
}

const currentWeek = () => isoWeek(new Date(fmt(new Date(), "date") + "T12:00:00"));

// 只接受系统的标准周模板。预览与锁内写入共用解析，确认版本绑定原文件、路径及要建立的周。
function planGoals(path: string, raw: string, to: string): { body: string; rollover?: Rollover; error?: string } {
  const refused = (why: string) => ({ body: raw, error: `${why}，请先打开目标笔记核对。候选已保留` });
  const lines = raw.split(/\r?\n/);
  const fields = lines.filter(l => /^\s*week\s*:/.test(l));
  if (!fields.length) { // 仅无周次的手工目标文件可直接追加，标准模板缺失周次则需核对
    if (lines.includes("type: weekly_goals") || lines.some(l => /^# 本周目标（\d{4}-W/.test(l)))
      return refused("目标模板缺少周次");
    return { body: raw };
  }
  const from = fields[0].match(/^week: (\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3]))$/)?.[1];
  const close = lines.indexOf("---", 1);
  if (!from || fields.length !== 1 || lines[0] !== "---" || close < 0 || lines.indexOf(fields[0]) > close
    || from > isoWeek(new Date(from.slice(0, 4) + "-12-28T12:00:00"))) return refused("目标周次格式异常");
  if (from > to) return refused("文件中已有未来周的目标");
  const title = lines.findIndex((l, i) => i > close && !!l.trim());
  const expected = `# 本周目标（${from}）`;
  if (from === to) {
    if (/^# 本周目标（/.test(lines[title]) && lines[title] !== expected) return refused("目标标题与周次不一致");
    return { body: raw };
  }
  if (!lines.slice(1, close).includes("type: weekly_goals") || lines[title] !== expected
    || validateMarkdownAppendSafe(raw, path)) return refused("无法识别旧周目标模板");
  let history = lines.length;
  for (const i of bodyLines(lines, title + 1)) {
    if (/^##\s+历史/.test(lines[i])) {
      if (history !== lines.length || lines[i] !== "## 历史") return refused("历史分隔不明确");
      history = i;
    }
    if (/^#\s/.test(lines[i]) || lines[i].trim() === `### ${from}`) return refused("目标周次或历史标题重复");
  }
  const previous = lines.slice(title + 1, history);
  if (previous.some(l => l.includes("删掉这行即完成"))) return refused("旧周目标仍待确认");
  const header = lines.slice(0, title + 1);
  header[header.indexOf(fields[0])] = `week: ${to}`;
  header[title] = `# 本周目标（${to}）`;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const body = [...header, "", "## 历史", "", `### ${from}`, ...previous, ...lines.slice(history + 1)].join(eol);
  return { body, rollover: { from, to, version: digest(path + "\0" + to, raw) } };
}

function collect() {
  const { root, scopes } = activeVault();
  const entries: Entry[] = [], warnings: string[] = [];
  for (const scope of scopes) {
    const dir = vaultKey(root, physicalJoin(scopeDir(scope, root), "memory", "_candidates"));
    try {
      const safeDir = safePath(dir);
      if (!existsSync(safeDir)) continue;
      const goals = join(dirname(dir), "goals.md");
      let plan: ReturnType<typeof planGoals>;
      try { plan = planGoals(goals, readMarkdown(goals, true), currentWeek()); }
      catch { plan = { body: "", error: "目标文件无法安全读取，请打开笔记核对" }; }
      for (const name of readdirSync(safeDir).sort().reverse()) {
        if (!name.endsWith(".md")) continue;
        const source = join(dir, name);
        try {
          if (!/^\d{4}-\d\d-\d\d\.md$/.test(name)) throw new Error("非日期文件");
          const { blocks, unknown } = globalBlocks(readMarkdown(source), source, scope, name.slice(0, -3));
          for (const { item } of blocks) {
            if (plan.rollover) item.targets.find(t => t.key === "goals").rollover = plan.rollover;
            if (plan.error && item.suggested === "goals") item.warning = plan.error;
            entries.push({ item });
          }
          if (unknown) warnings.push(`${source} 含未识别内容，已保留，请打开原笔记核对`);
        } catch { warnings.push(`${source} 无法安全解析，已跳过`); }
      }
    } catch { warnings.push(`${dir} 无法读取`); }
  }

  // 与巡检采用同一套角色与项目归属，按实际项目路径去重。来源文件摘要参与 ID，避免在旧页面确认新内容。
  const projects = new Set<string>();
  let roles: ReturnType<typeof listRoles>;
  try { roles = listRoles(); }
  catch { warnings.push("角色目录不可用，未加载角色和项目候选"); return { entries, warnings }; }
  for (const r of roles) {
    if (r.conflict) { warnings.push(`${r.name} 角色归属冲突，已跳过`); continue; }
    const scope = r.scope;
    const add = (kind: "role" | "project", entity: string, home: string, cid: string, item: Pick<ReviewItem, "type" | "text" | "date" | "evidence" | "suggested" | "warning">) => {
      const source = join(home, "_candidates", `${cid}.md`);
      try {
        const raw = readMarkdown(source);
        // 原有列表会限制展示字数。发现被截断或被外部工具改过的正文，不能让人对没看到的内容点确认。
        const body = raw.replace(/\r\n/g, "\n").replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
        const evidence = body.match(/^>\s*证据：([\s\S]*)$/m);
        if (!item.text || stripReservedMarkers(item.text) !== item.text || (evidence ? body.slice(0, evidence.index).trim() : body) !== item.text
          || (evidence?.[1] || "").trim() !== item.evidence) throw new Error("候选内容不完整");
        entries.push({ entity, cid, item: {
          ...item, id: digest(source, raw), kind, source, owner: r.name, scope,
          targets: targets(home, kind === "role" ? PROMOTE_TARGETS : PROJECT_PROMOTE_TARGETS),
        } });
      } catch { warnings.push(`${source} 无法安全解析，已跳过`); }
    };
    try {
      const candidates = listRoleCandidates(r.id);
      if (candidates.ok === false) warnings.push(`${r.name} 角色候选读取失败`);
      else for (const c of candidates.candidates) {
        if (c.status !== "pending" || c.role !== r.id) { warnings.push(`${r.name} 角色候选归属或状态异常，已跳过`); continue; }
        add("role", r.id, vaultKey(root, roleDir(r.id, scope, root)), c.id,
          { type: "note", text: c.text, evidence: c.evidence, date: c.createdAt.slice(0, 10) });
      }
    } catch { warnings.push(`${r.name} 角色候选读取失败`); }
    if (r.type !== "project" || !r.primaryProject) continue;
    const slug = r.primaryProject;
    const home = vaultKey(root, projectDir(slug, scope, root));
    if (projects.has(home)) continue;
    projects.add(home);
    try {
      const candidates = listProjectCandidates(slug, scope);
      if (candidates.ok === false) {
        if (candidates.code !== "not_found") warnings.push(`${r.name} 项目候选读取失败`);
      }
      else for (const c of candidates.candidates) {
        if (c.status !== "pending" || c.project !== slug) { warnings.push(`${r.name} 项目候选归属或状态异常，已跳过`); continue; }
        const suggested = projectSuggestions.get(c.kind);
        const warning = c.conflictKind === "exact" ? "已有相同决策，记入决策只会清理重复候选"
          : c.conflictKind ? `${c.conflictReason}，请核对已有决策「${c.conflictsWith}」` : undefined;
        add("project", slug, home, c.id, {
          type: c.kind || "note", text: c.text, evidence: c.evidence, date: c.sourceDate, suggested, warning,
        });
      }
    } catch { warnings.push(`${r.name} 项目候选读取失败`); }
  }
  return { entries, warnings };
}

const REASON_CATEGORY_LABEL: Record<string, string> = {
  factual_conflict: "事实冲突",
  uncertain_or_ambiguous: "待确认/不明确",
  long_term_preference: "长期偏好",
  personal_principle: "个人/角色原则",
  major_decision: "重大决策",
  manual_undo_restore: "已撤销退回",
};

function defaultTriageHint(item: ReviewItem): { category?: string; reason?: string } {
  if (item.warning && /冲突/.test(item.warning)) return { category: "事实冲突", reason: item.warning };
  if (item.type === "preference") return { category: "长期偏好", reason: "长期偏好，留待人工确认" };
  if (item.kind === "role" || item.type === "role_principle") return { category: "个人/角色原则", reason: "个人/角色原则，留待人工确认" };
  if (item.type === "goal") return { category: "重大决策", reason: "涉及阶段或长期目标方向，留待人工确认" };
  if (item.type === "decision") return { category: "重大决策", reason: "重要决策或待核实事项，留待人工确认" };
  return {};
}

export function listMemoryReview() {
  const { entries, warnings } = collect();
  const pendingByScope: Record<string, number> = {};
  for (const e of entries) {
    const sk = e.item.scope || "default";
    pendingByScope[sk] = (pendingByScope[sk] || 0) + 1;
  }
  const { briefing, records, needsConfirmIndex } = buildMemoryBriefing({ pendingByScope });
  const items = entries.map((e) => {
    const sk = e.item.scope || "default";
    const hit = needsConfirmIndex.get(`${sk}|${normExactText(e.item.text)}`);
    if (hit) {
      return {
        ...e.item,
        triageReason: hit.reason,
        triageCategory: REASON_CATEGORY_LABEL[hit.reasonCode] || "待确认",
      };
    }
    const def = defaultTriageHint(e.item);
    return def.reason ? { ...e.item, triageReason: def.reason, triageCategory: def.category } : e.item;
  });
  return { ok: true as const, items, warnings, briefing: briefing as MemoryBriefingSummary, records };
}

function saveGlobal(item: ReviewItem, target: Target, text: string): Outcome {
  if (!text || [...text].length > 1000 || stripReservedMarkers(text) !== text)
    return fail("正文应为 1 至 1000 字，不能包含内部标记");
  const path = target.path;
  const raw = readMarkdown(path, true);
  const invalid = validateMarkdownAppendSafe(raw, path);
  if (invalid) return fail(invalid.msg);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const goal = target.key === "goals";
  const bullet = goal || target.key === "commitments" ? `- [ ] ${text}` : `- ${text}`;
  const marker = `  <!-- cand:${item.id} -->`;
  const day = fmt(new Date(), "date");
  const week = currentWeek();
  const plan = goal ? planGoals(path, raw, week) : undefined;
  if (plan?.error) return fail(plan.error);
  if (plan?.rollover?.version !== target.rollover?.version) return fail("目标文件或周次已变化，请刷新后重新确认");
  const seed = goal
    ? `---\ntype: weekly_goals\nweek: ${week}\n---\n\n# 本周目标（${week}）\n`
    : target.key === "facts"
      ? `---\ntype: facts_memory\nupdated_at: ${day}\n---\n\n# 客观事实与背景知识\n`
      : `# ${target.label}${eol}`;
  const body = bumpFrontmatterDate(plan?.body || raw || seed, day);
  const lines = body.split(/\r?\n/);
  let at = lines.length;
  const duplicate = { ok: true, path, duplicate: true, msg: "正式记忆中已存在，只清理重复候选" };
  // 周目标编辑器直接展示 Markdown，不能写入隐藏标记。仅检查当前周的真实待办（包括已勾选），不判历史和示例。
  if (goal) {
    const start = lines[0] === "---" ? lines.indexOf("---", 1) + 1 : 0;
    for (const i of bodyLines(lines, start)) {
      if (/^##\s+历史\s*$/.test(lines[i])) { at = i; break; }
      if (lines[i].match(/^\s*[-*+]\s+\[[ xX]\]\s+(.+)$/)?.[1].trim() === text) return duplicate;
    }
  } else {
    const prior = lines.indexOf(marker);
    if (prior >= 0) {
      if (lines[prior - 1] !== bullet || validateMarkdownAppendSafe(lines.slice(0, prior).join(eol), path))
        return fail("已写入的正文有变动，请核对正式记忆，候选已保留");
      return duplicate;
    }
  }
  let next: string;
  if (target.key === "people" || target.key === "preferences") {
    // 默认文件末尾是示例人物或工程偏好，不把其他候选挂在这些小节下。
    const heading = `已确认的${target.label}`;
    const result = insertIntoMarkdownSection(body, { headings: [heading], defaultHeading: heading,
      entry: [bullet, marker].join(eol), date: day });
    if (result.ok === false) return fail("无法安全确定正式记忆的写入章节，请打开笔记核对");
    next = result.content;
  } else {
    lines.splice(at, 0, bullet, ...(goal ? [] : [marker]), "");
    next = lines.join(eol);
  }
  if (readMarkdown(path, true) !== raw) return fail("正式记忆已变化，请刷新核对");
  writeFileAtomic(safePath(path, true), next, { mode: 0o600 });
  return { ok: true, msg: `已写入 ${path}`, path };
}

function applyGlobal(item: ReviewItem, target?: Target, edited?: string): Outcome {
  const { source, date, scope, id } = item;
  // 与追加候选共用日期锁。按段落摘要重读，处理同日上一条不会让下一条的 ID 失效。
  return withFileLock(safePath(join(dirname(source), `.${date}.lock`)), () => {
    const raw = readMarkdown(source);
    const { lines, blocks } = globalBlocks(raw, source, scope, date);
    const block = blocks.find(b => b.item.id === id);
    if (!block) return stale();
    let result: Outcome = { ok: true, msg: "已丢弃候选，正式记忆未改动" };
    if (target) {
      const text = (edited ?? block.item.text).replace(/\s+/g, " ").trim();
      result = withFileLock(safePath(join(dirname(target.path), `.${target.key}.lock`)), () => saveGlobal(item, target, text));
      if (!result.ok) return result;
    }
    lines.splice(block.start, block.end - block.start);
    const rest = lines.join("");
    try {
      if (readMarkdown(source) !== raw) throw new Error("候选已变化");
      if (isEmptyCandidateTemplate(rest)) unlinkSync(safePath(source, true));
      else writeFileAtomic(safePath(source, true), rest, { mode: 0o600 });
    } catch {
      return target ? { ok: false, path: target.path, msg: `已写入 ${target.path}，清理候选失败，请刷新核对` } : stale();
    }
    return result;
  });
}

function applyEntry(entry: Entry, target?: Target, edited?: string): Outcome {
  const { item, entity, cid } = entry;
  if (item.kind === "global") return applyGlobal(item, target, edited);
  if (edited !== undefined) return fail("仅全局候选能在这里改写");
  if (digest(item.source, readMarkdown(item.source)) !== item.id) return stale();
  if (!target) {
    const result = item.kind === "role" ? dismissRoleCandidate(entity, cid) : dismissProjectCandidate(entity, item.scope, cid);
    return { ok: result.ok, msg: result.msg };
  }
  const { key, path } = target;
  const body = readMarkdown(path, true);
  const bad = validateMarkdownAppendSafe(body, path);
  if (bad) return fail(bad.msg);
  if (item.kind === "role") {
    const lines = body.split(/\r?\n/);
    const prior = lines.findIndex(l => l.startsWith("- ") && l.endsWith(` <!-- cand:${cid} -->`));
    if (prior >= 0 && validateMarkdownAppendSafe(lines.slice(0, prior).join("\n"), path))
      return fail("角色记忆中的候选标记异常，请核对正式记忆");
  }
  if (item.kind === "project" && key === "decisions") {
    // 单条同样走决策冲突检测。精确重复可安全清理，疑似冲突保留待审。
    const result = acceptProjectCandidates(entity, item.scope, [cid]);
    if (result.ok === false) return fail(result.msg);
    if (result.conflicted.length || result.missing.length) return fail(result.msg);
    return { ok: true, msg: result.msg, path, duplicate: !!result.duplicates };
  }
  const result = item.kind === "role" ? promoteRoleCandidate(entity, cid, key)
    : promoteProjectCandidate(entity, item.scope, cid, key);
  if (!result.ok) return fail(result.msg);
  return { ok: true, path, msg: result.msg, duplicate: "duplicate" in result && result.duplicate === true };
}

export async function applyMemoryReview(body: unknown) {
  const { op, items } = (body ?? {}) as { op?: unknown; items?: unknown };
  if ((op !== "accept" && op !== "dismiss") || !Array.isArray(items) || !items.length || items.length > 200
    || items.some(i => typeof i?.id !== "string" || !i.id || i.id.length > 128)
    || new Set(items.map(i => i.id)).size !== items.length)
    return { ok: false, msg: "请选择 1 至 200 条不同的候选，并明确采纳或丢弃", results: [] };
  const current = new Map(collect().entries.map(entry => [entry.item.id, entry]));
  const rolled = new Set<string>();
  function run(id: string, target: unknown, text: unknown, rollover: unknown): Outcome {
    const entry = current.get(id);
    if (!entry) return stale();
    if (op === "dismiss") {
      if (text !== undefined || target !== undefined || rollover !== undefined) return fail("丢弃候选不能同时指定写入内容或目标");
      return applyEntry(entry);
    }
    const dest = entry.item.targets.find(t => t.key === target);
    if (!dest) return fail("请选择写入的正式记忆");
    if (text !== undefined && typeof text !== "string") return fail("正文必须是文本");
    if (dest.rollover?.version !== rollover)
      return fail("目标周次或内容已变化，请刷新并确认换周");
    const result = applyEntry(entry, rolled.has(dest.path) ? { ...dest, rollover: undefined } : dest, text as string | undefined);
    if (result.ok && dest.rollover) rolled.add(dest.path);
    return result;
  }
  const results = items.map(({ id, target, text, rollover }) => {
    try { return { id, ...run(id, target, text, rollover) }; }
    catch { return { id, ok: false, msg: "文件无法安全读写，请刷新并核对原笔记和正式记忆" }; }
  });
  const count = results.filter(r => r.ok).length;
  const ok = count === results.length;
  const msg = results.length === 1 ? results[0].msg : `已处理 ${count} 条` + (ok ? "" : `，${results.length - count} 条未完成，请核对`);
  return { ok, msg, results };
}

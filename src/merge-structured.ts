// 确定性、零 LLM、100% 无损的 3-way 结构化冲突自动合流：
// - 专门消化排队并行上线时最高频的「文件末尾追加型词典 / 配置」假冲突（如 web/public/i18n-en.js、纯 JSON 对象）；
// - 严格基于 Git 索引三阶段（:1: base / :2: ours / :3: theirs）做键级 3-way 合并：
//   * 互不重叠的新增 / 单侧修改 / 单侧删除 / 双侧改成了完全相同的值 → 无损合并；
//   * 同名键双侧改为不同值、单侧修改另一侧删除、数组双侧改动或非预期语法 → 立刻退回未解决，绝不猜测丢代码；
// - 全量冲突文件都无损解决时才落盘并 git add；只要还有任一代码/语义冲突，保持现场干净交由上层退回或自动转原任务处理。
import { writeFileSync } from "fs";
import { extname, join, resolve } from "path";

export interface StructuredMergeResult {
  ok: boolean;
  content?: string;
  reason?: string;
  conflictingKeys?: string[];
}

export interface AutoResolveResult {
  ok: boolean;
  resolved: string[];
  unresolved: string[];
  reasons: Record<string, string>;
}

interface ParsedWindowDict {
  varName: string;
  headerLines: string[];
  /** 每个分段以可选的注释行开头，包含顺序键列表 */
  sections: Array<{ comment?: string; keys: string[] }>;
  entries: Map<string, string>;
  keySection: Map<string, string>;
  footerLines: string[];
}

function readJsonStringEnd(line: string, start: number): number {
  if (line[start] !== "\"") return -1;
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\"") return i + 1;
    i++;
  }
  return -1;
}

function parseDictEntryLine(line: string): { key: string; value: string } | null {
  let i = 0;
  const n = line.length;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= n || line[i] !== "\"") return null;

  const keyEnd = readJsonStringEnd(line, i);
  if (keyEnd < 0) return null;
  const rawKey = line.slice(i, keyEnd);

  i = keyEnd;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= n || line[i] !== ":") return null;
  i++;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= n || line[i] !== "\"") return null;

  const valEnd = readJsonStringEnd(line, i);
  if (valEnd < 0) return null;
  const rawVal = line.slice(i, valEnd);

  i = valEnd;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  if (i < n && line[i] === ",") i++;
  while (i < n && (line[i] === " " || line[i] === "\t")) i++;
  if (i < n) {
    const rest = line.slice(i);
    if (!/^\/\/.*$/.test(rest) && !/^\/\*.*\*\/$/.test(rest)) return null;
  }

  try {
    const key = JSON.parse(rawKey);
    const value = JSON.parse(rawVal);
    if (typeof key !== "string" || typeof value !== "string") return null;
    return { key, value };
  } catch {
    return null;
  }
}

/** 严格解析 window.<IDENT> = { "k":"v", ... }; 扁平字符串词典（如 web/public/i18n-en.js）。 */
export function parseWindowStringDict(text: string): ParsedWindowDict | null {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length && lines.at(-1) === "") lines.pop();

  let openIdx = -1;
  let varName = "";
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*window\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\{\s*$/.exec(lines[i]!);
    if (m) {
      openIdx = i;
      varName = m[1]!;
      break;
    }
  }
  if (openIdx < 0 || !varName) return null;

  let closeIdx = -1;
  for (let i = lines.length - 1; i > openIdx; i--) {
    const t = lines[i]!.trim();
    if (!t) continue;
    if (/^\}\s*;?$/.test(t)) {
      closeIdx = i;
    }
    break;
  }
  if (closeIdx < 0) return null;

  const headerLines = lines.slice(0, openIdx + 1);
  const footerLines = lines.slice(closeIdx);
  const sections: Array<{ comment?: string; keys: string[] }> = [{ keys: [] }];
  const entries = new Map<string, string>();
  const keySection = new Map<string, string>();
  let currentSectionComment = "";

  for (let i = openIdx + 1; i < closeIdx; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^\/\*.*\*\/$/.test(trimmed) || /^\/\/.*$/.test(trimmed)) {
      currentSectionComment = raw;
      sections.push({ comment: raw, keys: [] });
      continue;
    }
    const parsed = parseDictEntryLine(raw);
    if (!parsed) return null;
    entries.set(parsed.key, parsed.value);
    keySection.set(parsed.key, currentSectionComment);
    sections.at(-1)!.keys.push(parsed.key);
  }

  return { varName, headerLines, sections, entries, keySection, footerLines };
}

/** 对 window.<IDENT> = { ... } 字符串词典执行无损 3-way 键值合并，并在隔离沙盒中二次校验输出语法与键值完全一致。 */
export function mergeWindowStringDict(baseText: string, oursText: string, theirsText: string): StructuredMergeResult {
  const base = parseWindowStringDict(baseText);
  const ours = parseWindowStringDict(oursText);
  const theirs = parseWindowStringDict(theirsText);
  if (!base || !ours || !theirs) return { ok: false, reason: "非扁平 window 字符串词典格式" };
  if (base.varName !== ours.varName || ours.varName !== theirs.varName) {
    return { ok: false, reason: "词典挂载变量名不一致" };
  }

  const allKeys = new Set<string>([...base.entries.keys(), ...ours.entries.keys(), ...theirs.entries.keys()]);
  const merged = new Map<string, string>();
  const conflictingKeys: string[] = [];

  for (const k of allKeys) {
    const b = base.entries.get(k);
    const o = ours.entries.get(k);
    const t = theirs.entries.get(k);
    if (o === t) {
      if (o !== undefined) merged.set(k, o);
    } else if (o === b) {
      if (t !== undefined) merged.set(k, t);
    } else if (t === b) {
      if (o !== undefined) merged.set(k, o);
    } else {
      conflictingKeys.push(k);
    }
  }

  if (conflictingKeys.length > 0) {
    return {
      ok: false,
      reason: `词典同名键冲突（${conflictingKeys.slice(0, 3).join("、")}${conflictingKeys.length > 3 ? ` 等 ${conflictingKeys.length} 项` : ""}）`,
      conflictingKeys,
    };
  }

  // 收集 theirs 新增但 ours 没有的键，按其在 theirs 中的原分段归位（找不到原分段则附在末尾）
  const addedByTheirs = new Map<string, string[]>();
  const seenTheirs = new Set<string>();
  const oursSectionComments = new Set(ours.sections.map((s) => s.comment ?? ""));
  const fallbackSection = ours.sections.at(-1)?.comment ?? "";

  for (const sec of theirs.sections) {
    for (const k of sec.keys) {
      if (seenTheirs.has(k)) continue;
      seenTheirs.add(k);
      if (!merged.has(k) || ours.entries.has(k)) continue;
      const targetSec = oursSectionComments.has(sec.comment ?? "") ? (sec.comment ?? "") : fallbackSection;
      if (!addedByTheirs.has(targetSec)) addedByTheirs.set(targetSec, []);
      addedByTheirs.get(targetSec)!.push(k);
    }
  }

  const outLines: string[] = [...ours.headerLines];
  const emitted = new Set<string>();

  for (const sec of ours.sections) {
    const secId = sec.comment ?? "";
    const secBody: string[] = [];
    for (const k of sec.keys) {
      if (emitted.has(k) || !merged.has(k)) continue;
      emitted.add(k);
      secBody.push(`${JSON.stringify(k)}:${JSON.stringify(merged.get(k)!)},`);
    }
    const extras = addedByTheirs.get(secId) ?? [];
    for (const k of extras) {
      if (emitted.has(k) || !merged.has(k)) continue;
      emitted.add(k);
      secBody.push(`${JSON.stringify(k)}:${JSON.stringify(merged.get(k)!)},`);
    }
    if (sec.comment !== undefined) outLines.push(sec.comment);
    outLines.push(...secBody);
  }

  // 兜底：若仍有任何未发射键（极端无分段场景），补在关闭括号前
  for (const [k, v] of merged) {
    if (emitted.has(k)) continue;
    emitted.add(k);
    outLines.push(`${JSON.stringify(k)}:${JSON.stringify(v)},`);
  }

  outLines.push(...ours.footerLines);
  const content = outLines.join("\n") + "\n";

  // 沙盒执行校验：确认生成的 JS 语法有效且键值与 merged 100% 相等
  try {
    const win: Record<string, unknown> = {};
    new Function("window", content)(win);
    const loaded = win[ours.varName];
    if (!loaded || typeof loaded !== "object" || Array.isArray(loaded)) {
      return { ok: false, reason: "合并后词典自检失败（未生成对象）" };
    }
    const rec = loaded as Record<string, unknown>;
    const loadedKeys = Object.keys(rec);
    if (loadedKeys.length !== merged.size) {
      return { ok: false, reason: "合并后词典自检失败（键数不一致）" };
    }
    for (const [k, v] of merged) {
      if (rec[k] !== v) return { ok: false, reason: `合并后词典自检失败（键值不一致：${k}）` };
    }
  } catch (e) {
    return { ok: false, reason: `合并后词典语法校验失败：${e instanceof Error ? e.message : String(e)}` };
  }

  return { ok: true, content };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqualJson(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqualJson(a[k], b[k]));
  }
  return false;
}

function mergeJsonObject3Way(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>,
  prefix: string,
  conflicts: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const k of [...Object.keys(ours), ...Object.keys(theirs), ...Object.keys(base)]) {
    if (!seen.has(k)) {
      seen.add(k);
      orderedKeys.push(k);
    }
  }

  for (const k of orderedKeys) {
    const hasB = Object.prototype.hasOwnProperty.call(base, k);
    const hasO = Object.prototype.hasOwnProperty.call(ours, k);
    const hasT = Object.prototype.hasOwnProperty.call(theirs, k);
    const b = hasB ? base[k] : undefined;
    const o = hasO ? ours[k] : undefined;
    const t = hasT ? theirs[k] : undefined;
    const keyPath = prefix ? `${prefix}.${k}` : k;

    if (hasO === hasT && deepEqualJson(o, t)) {
      if (hasO) out[k] = o;
    } else if (hasO === hasB && deepEqualJson(o, b)) {
      if (hasT) out[k] = t;
    } else if (hasT === hasB && deepEqualJson(t, b)) {
      if (hasO) out[k] = o;
    } else if (hasO && hasT && isPlainObject(o) && isPlainObject(t) && (!hasB || isPlainObject(b))) {
      out[k] = mergeJsonObject3Way(hasB ? (b as Record<string, unknown>) : {}, o, t, keyPath, conflicts);
    } else {
      conflicts.push(keyPath);
    }
  }
  return out;
}

function detectJsonIndent(text: string): string | number {
  const m = /\n([ \t]+)"/.exec(text);
  if (!m) return 2;
  const ws = m[1]!;
  return ws.startsWith("\t") ? "\t" : Math.min(8, Math.max(2, ws.length));
}

/** 对纯 JSON 对象文件执行严格无损 3-way 合并（遇到数组双侧改动或同键分歧直接放弃）。 */
export function mergePlainJson(baseText: string, oursText: string, theirsText: string): StructuredMergeResult {
  let base: unknown, ours: unknown, theirs: unknown;
  try {
    base = JSON.parse(baseText);
    ours = JSON.parse(oursText);
    theirs = JSON.parse(theirsText);
  } catch {
    return { ok: false, reason: "非标准 JSON 语法" };
  }
  if (!isPlainObject(base) || !isPlainObject(ours) || !isPlainObject(theirs)) {
    return { ok: false, reason: "顶层非纯 JSON 对象" };
  }
  const conflicts: string[] = [];
  const merged = mergeJsonObject3Way(base, ours, theirs, "", conflicts);
  if (conflicts.length > 0) {
    return {
      ok: false,
      reason: `JSON 键冲突（${conflicts.slice(0, 3).join("、")}${conflicts.length > 3 ? ` 等 ${conflicts.length} 项` : ""}）`,
      conflictingKeys: conflicts,
    };
  }
  const indent = detectJsonIndent(oursText);
  const content = JSON.stringify(merged, null, indent) + "\n";
  try {
    if (!deepEqualJson(JSON.parse(content), merged)) {
      return { ok: false, reason: "合并后 JSON 自检不一致" };
    }
  } catch {
    return { ok: false, reason: "合并后 JSON 语法校验失败" };
  }
  return { ok: true, content };
}

const SKIP_JSON_BASENAMES = new Set(["package-lock.json", "npm-shrinkwrap.json", "tsconfig.tsbuildinfo"]);

export function mergeStructuredByPath(relPath: string, baseText: string, oursText: string, theirsText: string): StructuredMergeResult {
  const ext = extname(relPath).toLowerCase();
  const baseName = relPath.split("/").at(-1)?.toLowerCase() ?? "";
  if (ext === ".js") {
    return mergeWindowStringDict(baseText, oursText, theirsText);
  }
  if (ext === ".json" && !SKIP_JSON_BASENAMES.has(baseName)) {
    return mergePlainJson(baseText, oursText, theirsText);
  }
  return { ok: false, reason: "不支持结构化自动合并的文件类型" };
}

function gitRaw(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  return {
    ok: res.exitCode === 0,
    stdout: Buffer.from(res.stdout).toString("utf8"),
    stderr: Buffer.from(res.stderr).toString("utf8"),
  };
}

/** 尝试对当前 Git 合并现场中的全部冲突文件做确定性结构化 3-way 合并。
 *  严格「全过才落盘并 git add」：只要存在任一不可确定性解决的冲突文件，不改动工作区也不 stage，交回上层处理。 */
export function tryAutoResolveStructuredConflicts(repoDir: string, conflictedFiles?: readonly string[]): AutoResolveResult {
  const dir = resolve(repoDir);
  const files = conflictedFiles
    ? [...conflictedFiles]
    : gitRaw(dir, ["diff", "--name-only", "--diff-filter=U"])
      .stdout.split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

  if (!files.length) return { ok: false, resolved: [], unresolved: [], reasons: {} };

  const outputs = new Map<string, string>();
  const resolved: string[] = [];
  const unresolved: string[] = [];
  const reasons: Record<string, string> = {};

  for (const rel of files) {
    const ext = extname(rel).toLowerCase();
    if (ext !== ".js" && ext !== ".json") {
      unresolved.push(rel);
      reasons[rel] = "代码文件需语义合并";
      continue;
    }
    const base = gitRaw(dir, ["show", `:1:${rel}`]);
    const ours = gitRaw(dir, ["show", `:2:${rel}`]);
    const theirs = gitRaw(dir, ["show", `:3:${rel}`]);
    if (!base.ok || !ours.ok || !theirs.ok) {
      unresolved.push(rel);
      reasons[rel] = "缺少完整三方基准（如增删冲突或双侧新建）";
      continue;
    }
    const merged = mergeStructuredByPath(rel, base.stdout, ours.stdout, theirs.stdout);
    if (merged.ok && typeof merged.content === "string") {
      outputs.set(rel, merged.content);
      resolved.push(rel);
    } else {
      unresolved.push(rel);
      reasons[rel] = merged.reason || "无法确定性无损合并";
    }
  }

  if (unresolved.length > 0 || outputs.size === 0) {
    return { ok: false, resolved, unresolved, reasons };
  }

  for (const [rel, content] of outputs) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
  const added = gitRaw(dir, ["add", "--", ...resolved]);
  if (!added.ok) {
    return { ok: false, resolved: [], unresolved: files, reasons: { "*": added.stderr.trim() || "git add 失败" } };
  }
  const remain = gitRaw(dir, ["diff", "--name-only", "--diff-filter=U"])
    .stdout.split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (remain.length > 0) {
    return { ok: false, resolved: [], unresolved: remain, reasons: { "*": "仍有未清除的 unmerged 条目" } };
  }
  return { ok: true, resolved, unresolved: [], reasons };
}

if (import.meta.main) {
  const targetDir = process.argv[2] || process.cwd();
  const res = tryAutoResolveStructuredConflicts(targetDir);
  if (res.ok) {
    console.log(res.resolved.join(", "));
    process.exit(0);
  }
  process.exit(1);
}

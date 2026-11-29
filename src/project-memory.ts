import { writeFileAtomic } from "./fs-durable.ts";
// 项目知识层：<scope>/projects/<slug>/ 是项目的唯一真相（README/decisions/operations），
// 项目专家在对话里得出的结论只能落成候选 <scope>/projects/<slug>/_candidates/<id>.md，
// 由人点「晋升」才追加进正式 markdown。与 roles.ts 的候选门是同一条规矩，两处都不许自动化掉。
// 唯一例外（2026-10-25 用户拍板）：日报从「我自己的开发记录」里提出的项目决策——证据能在当天会话收割/任务里
// 逐字找到——直接记入 decisions.md（带 auto 标记、按相似度去重、角色页可一键撤销）。人自己做的决定不该再审一遍；
// 别人的消息、对话里存的、排查纠正、README 现状，仍然只能走候选。见 appendProjectDecision。
//
// 为什么单独一个文件而不是塞进 roles.ts：候选归属不同（项目 ≠ 角色）、目标文件不同、
// 路径根不同。共用的只有"人工晋升门"这条规矩和 vault 根（activeVault，单测注入同一个根）。
//
// 三条硬约束（与 roles.ts 同源）：
//   1. scope 物理隔离——项目候选只落在调用方给定 scope 的 projects/ 下；
//   2. 路径白名单——slug / candidateId 先过正则，落盘前再复核 startsWith(<scope>/projects/ + "/")；
//   3. 人工晋升门——LLM/对话只能写 _candidates/，正式 markdown 只有人点晋升才被追加
//      （例外只有上面那一条：自己开发记录里有原文证据的决策，自动记入且可撤销）。
import { isStrictlyWithin } from "./path-within.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { projectDir, projectsDir, type Scope } from "./paths.ts";
import { projectReadmeSkeleton } from "./project-knowledge.ts";
import { activeVault, type Fail, type Result } from "./roles.ts";
import { fmt, log } from "./util.ts";

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CANDIDATE_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MAX_TEXT = 1000, MAX_EVIDENCE = 2000, MAX_CANDIDATES = 200;

/** 项目的正式记忆三件套。README 是项目现状的唯一真相，另两份分流决策与运维——
 *  白名单写死在这里：晋升目标是拼文件名的唯一变量，绝不接受自由字符串。 */
export const PROJECT_PROMOTE_TARGETS = ["README", "decisions", "operations"] as const;
export type ProjectPromoteTarget = typeof PROJECT_PROMOTE_TARGETS[number];
const TARGET_TITLE: Record<ProjectPromoteTarget, string> = {
  README: "项目现状", decisions: "项目决策", operations: "部署与排障",
};

export interface ProjectCandidate {
  id: string;
  project: string;
  scope: Scope;
  text: string;
  evidence: string;
  sourceChat: string;
  sourceRole: string;
  createdAt: string;
  /** 候选说的事发生在哪天（YYYY-MM-DD）：日报分来的取日报日期，其余取入库日期。
   *  回填会把几个月前的日报决策一次塞进来，入库时间全是今天——按它筛才分得出旧账 */
  sourceDate: string;
  status: string;
}

const fail = (code: Fail["code"], msg: string): Fail => ({ ok: false, code, msg });

/** 来源日期：digest:YYYY-MM-DD 取日报那天，否则取入库那天（本地时区） */
export function candidateSourceDate(sourceChat: string, createdAt: string): string {
  const d = sourceChat.match(/^digest:(\d{4}-\d{2}-\d{2})$/)?.[1];
  if (d) return d;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? fmt(new Date(t), "date") : "";
}

/** 回填进来的旧账：来源日期比入库早 7 天以上（日报当晚就分，正常流程差不出这么多） */
export const BACKFILL_LAG_DAYS = 7;
export function isBackfilledCandidate(c: Pick<ProjectCandidate, "sourceDate" | "createdAt">): boolean {
  const src = Date.parse(`${c.sourceDate}T00:00:00`), at = Date.parse(c.createdAt);   // 本地零点：sourceDate 按本地时区出，和角色页筛选同一口径
  return Number.isFinite(src) && Number.isFinite(at) && at - src > BACKFILL_LAG_DAYS * 86_400_000;
}
/** tsconfig 关了 strict，判别式联合不会自动收窄——同 roles.ts，用显式守卫 */
const isFail = (v: unknown): v is Fail => !!v && (v as any).ok === false;
const len = (s: string) => [...s].length;   // 中文按字计数，同 roles.ts

/** 项目目录 + 三道门：slug 白名单 → <scope>/projects/ 字符串前缀复核 → realpath 复核。
 *  第三道是给软链准备的：字符串前缀拦不住 projects/foo -> /etc 这种目录软链（同步工具、
 *  手工 ln 都能造出来），跟着写下去就把项目记忆写到 vault 外面了。
 *  vault 根自己是软链的情况也照顾到了：两边都取 realpath 再比。
 *  不存在的项目一律 not_found：候选目录不该由候选创建凭空造出一个项目。 */
function projectHome(slug: string, scope: Scope): { ok: true; dir: string } | Fail {
  const s = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { root, scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const base = projectsDir(scope, root);
  const dir = projectDir(s, scope, root);
  if (!isStrictlyWithin(base, dir)) return fail("invalid", "项目路径越界");
  if (!existsSync(dir)) return fail("not_found", `vault 里没有项目 ${s}（${scope ? scope + "/" : ""}projects/${s}/ 不存在）`);
  try {
    if (realpathSync(dir) !== join(realpathSync(base), s)) {
      log(`project-memory: 拒绝 ${s}——目录软链指到了 ${scope ? scope + "/" : ""}projects/ 之外`);
      return fail("invalid", `项目 ${s} 的目录是指向 vault 之外的软链，拒绝写入（项目记忆只住 vault）`);
    }
  } catch (e) {
    return fail("invalid", `项目 ${s} 的目录读不到（软链断了？）：${String(e).slice(0, 80)}`);
  }
  return { ok: true, dir };
}

/** 给自动角色用：项目目录不存在就建出 README 骨架（与收割建的同一份），已存在一律不碰。
 *  自动建的 Owner 一出生就能存项目候选——候选写入要求项目目录已存在（见 projectHome），
 *  而第一次收割要等任务结束，这中间对话里点「存为项目候选」会莫名 404。 */
export function ensureProjectHome(slug: string, scope: Scope, initialReadme?: string): { ok: true; dir: string; created: boolean } | Fail {
  const s = String(slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(s)) return fail("invalid", `项目 slug 不合法：${String(slug).slice(0, 40)}`);
  const { root, scopes } = activeVault();
  if (!scopes.includes(scope)) return fail("invalid", `scope 不合法：${String(scope).slice(0, 20)}`);
  const base = projectsDir(scope, root);
  const dir = projectDir(s, scope, root);
  if (!isStrictlyWithin(base, dir)) return fail("invalid", "项目路径越界");
  if (existsSync(dir)) {
    const home = projectHome(s, scope);   // 已存在的目录照样过软链复核：不往 vault 外面认项目
    return isFail(home) ? home : { ok: true, dir: home.dir, created: false };
  }
  try {
    mkdirSync(join(dir, "log"), { recursive: true });
    writeFileSync(join(dir, "README.md"), initialReadme ?? projectReadmeSkeleton(s, scope, fmt(new Date(), "date")), { flag: "wx" });
  } catch (e: any) {
    if (e?.code !== "EEXIST") return fail("conflict", `建项目目录失败：${String(e).slice(0, 120)}`);
  }
  log(`project-memory: 建了项目骨架 ${scope ? scope + "/" : ""}${s}/（自动角色）`);
  return { ok: true, dir, created: true };
}

function candidatesDir(projectHomeDir: string): string {
  return join(projectHomeDir, "_candidates");
}

/** 候选文件路径：候选 id 白名单 + 再一次 projects/ 前缀复核（多查一次成本是零） */
function candidateFile(dir: string, scope: Scope, cid: string): string | null {
  if (!CANDIDATE_ID_RE.test(cid)) return null;
  const f = join(candidatesDir(dir), `${cid}.md`);
  const { root } = activeVault();
  return isStrictlyWithin(projectsDir(scope, root), f) ? f : null;
}

export function createProjectCandidate(
  slug: string,
  scope: Scope,
  input: { text?: string; evidence?: string; sourceChatId?: string; sourceRoleId?: string },
  internal?: { candidateId: string },
): Result<{ candidate: ProjectCandidate }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();

  const text = String(input?.text ?? "").trim();
  if (!text) return fail("invalid", "候选内容为空");
  if (len(text) > MAX_TEXT) return fail("invalid", `候选内容最多 ${MAX_TEXT} 字`);
  const evidence = String(input?.evidence ?? "").trim().slice(0, MAX_EVIDENCE);
  const clean = (v: unknown) => String(v ?? "").trim().slice(0, 64).replace(/[^\w.:-]/g, "") || "-";
  const sourceChat = clean(input?.sourceChatId);
  const sourceRole = clean(input?.sourceRoleId);

  const dir = candidatesDir(home.dir);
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

  writeFileAtomic(file, [
    "---",
    `project: ${project}`,
    `source_chat: ${sourceChat}`,
    `source_role: ${sourceRole}`,
    `created_at: ${createdAt}`,
    "status: pending",
    "---",
    "",
    text,
    "",
    ...(evidence ? [`> 证据：${evidence}`, ""] : []),
  ].join("\n"), { mode: 0o600 });
  log(`project-memory: candidate ${scope ? scope + "/" : ""}${project}/${cid}（待人工晋升）`);
  return {
    ok: true,
    candidate: { id: cid, project, scope, text, evidence, sourceChat, sourceRole, createdAt, sourceDate: candidateSourceDate(sourceChat, createdAt), status: "pending" },
  };
}

function parseCandidate(cid: string, project: string, scope: Scope, raw: string): ProjectCandidate {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  const fm = new Map<string, string>();
  for (const line of (m?.[1] || "").split("\n")) {
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (kv) fm.set(kv[1], kv[2].trim());
  }
  const body = raw.slice(m?.[0].length || 0).trim();
  const ev = body.match(/^>\s*证据：([\s\S]*)$/m);
  const sourceChat = fm.get("source_chat") || "-", createdAt = fm.get("created_at") || "";
  return {
    id: cid,
    project: fm.get("project") || project,
    scope,
    text: (ev ? body.slice(0, ev.index).trim() : body).slice(0, MAX_TEXT * 2),
    evidence: (ev?.[1] || "").trim().slice(0, MAX_EVIDENCE),
    sourceChat,
    sourceRole: fm.get("source_role") || "-",
    createdAt,
    sourceDate: candidateSourceDate(sourceChat, createdAt),
    status: fm.get("status") || "pending",
  };
}

export function listProjectCandidates(slug: string, scope: Scope): Result<{ candidates: ProjectCandidate[] }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const dir = candidatesDir(home.dir);
  if (!existsSync(dir)) return { ok: true, candidates: [] };
  const out: ProjectCandidate[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".md")) continue;
    const cid = f.slice(0, -3);
    if (!CANDIDATE_ID_RE.test(cid)) { log(`project-memory: 跳过异常候选文件 ${project}/${f}`); continue; }
    try { out.push(parseCandidate(cid, project, scope, readFileSync(join(dir, f), "utf8"))); }
    catch (e) { log(`project-memory: 候选读取失败 ${project}/${f}: ${e}`); }
  }
  return { ok: true, candidates: out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)) };
}

/** 人工晋升：候选内容追加进项目正式 markdown，然后删掉候选文件。
 *  这是三道人工审批门之一——不许被 LLM/自动流程调用（别在 chat/agent 里加调用点）。
 *
 *  两个写入风险，都在这里处理掉：
 *  1) 读-改-写整份重写，中途崩就把项目 README（项目唯一真相）截断成半份 → 临时文件 + rename，
 *     rename 在同一文件系统内是原子的：要么还是旧全文，要么已是新全文；
 *  2) 追加成功、删候选失败（权限/同步锁），旧写法会报"已晋升"然后下次晋升重复追加 →
 *     删除失败如实说出来（不许假成功），候选还在，用户能看见也能自己丢弃。
 *  并发：全程同步 fs 调用、没有 await，单个 daemon 内不会与另一次晋升交错。 */
export function promoteProjectCandidate(
  slug: string, scope: Scope, candidateId: string, target: string,
): Result<{ target: string; msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  if (!(PROJECT_PROMOTE_TARGETS as readonly string[]).includes(target)) {
    return fail("invalid", `晋升目标只能是 ${PROJECT_PROMOTE_TARGETS.join("/")}`);
  }
  const src = candidateFile(home.dir, scope, String(candidateId || ""));
  if (!src) return fail("invalid", "候选 id 不合法");
  if (!existsSync(src)) return fail("not_found", "候选不存在（可能已被晋升或丢弃）");

  const cand = parseCandidate(String(candidateId), project, scope, readFileSync(src, "utf8"));
  const date = fmt(new Date(), "date");
  const wrote = appendToProjectDoc(home.dir, project, scope, target as ProjectPromoteTarget, entryLines(cand.text, `对话 ${cand.sourceChat}${cand.sourceRole !== "-" ? ` · 角色 ${cand.sourceRole}` : ""} · 晋升于 ${date}`, cand.evidence));
  if (wrote) return { ...wrote, msg: wrote.msg.replace("（可重试）", "（候选还在，可重试）") };
  // 删候选失败不当成功报：不然下次晋升会把同一条再追加一遍
  try { rmSync(src); } catch (e) {
    log(`project-memory: 候选删除失败 ${project}/${candidateId}: ${e}`);
    return {
      ok: true, target,
      msg: `已晋升到 ${project}/${target}.md，但候选文件没删掉（${String(e).slice(0, 80)}）——请手动丢弃，否则会重复晋升`,
    };
  }
  log(`project-memory: promoted ${scope ? scope + "/" : ""}${project}/${candidateId} → ${target}.md`);
  // 只回目标名，不回绝对路径：客户端拿不到 vault 的磁盘布局（要打开文件走 /api/vault/file）
  return { ok: true, target, msg: `已晋升到 ${project}/${target}.md` };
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

/** 批量丢弃：角色页按来源日期筛出一批旧账、人勾选后一次丢掉（仍是人点的，晋升门不受影响——批量只开丢弃）。
 *  逐条走同一套 id 白名单与越界复核；已经不在的如实报回来，不算成功也不整批失败 */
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
    if (!f) return fail("invalid", `候选 id 不合法：${cid.slice(0, 40)}`);   // 先全部校验，再动手：坏一条不留半截
    files.push({ cid, f });
  }
  let dismissed = 0;
  const missing: string[] = [];
  for (const { cid, f } of files) {
    if (!existsSync(f)) { missing.push(cid); continue; }
    rmSync(f);
    dismissed++;
  }
  const project = String(slug).toLowerCase();
  log(`project-memory: dismissed ${scope ? scope + "/" : ""}${project} ×${dismissed}（批量${missing.length ? `，${missing.length} 条已不在` : ""}）`);
  if (!dismissed) return fail("not_found", "选中的候选都已不在（可能已被晋升或丢弃）");
  return { ok: true, dismissed, missing, msg: missing.length ? `已丢弃 ${dismissed} 条（另 ${missing.length} 条已不在）` : `已丢弃 ${dismissed} 条` };
}

/** 一条正式记忆的 markdown：首行 bullet（可带 auto 标记），下面缩进的来源/证据 */
function entryLines(text: string, source: string, evidence: string, autoId?: string): string {
  return [
    `- ${text.replace(/\n+/g, " ").trim()}${autoId ? ` <!-- auto:${autoId} -->` : ""}`,
    `  - 来源：${source}`,
    ...(evidence ? [`  - 证据：「${evidence.replace(/\n+/g, " ").trim()}」`] : []),
    "",
  ].join("\n");
}

/** 原子地把一条追加进项目正式 markdown。两个写入风险都在这里处理：
 *  读-改-写整份重写，中途崩会把项目 README（项目唯一真相）截断成半份 → 临时文件 + rename（同文件系统内原子）。
 *  成功返回 null，失败返回 Fail（正式文件没被动过）。 */
function appendToProjectDoc(dir: string, project: string, scope: Scope, target: ProjectPromoteTarget, entry: string): Fail | null {
  const dest = join(dir, `${target}.md`);
  const { root } = activeVault();
  if (!isStrictlyWithin(projectsDir(scope, root), dest)) return fail("invalid", "目标路径越界");
  const tmp = `${dest}.tmp`, date = fmt(new Date(), "date");
  // README 通常由收割建好；decisions/operations 第一次写入时才出现，给个标题骨架
  const body = existsSync(dest)
    ? readFileSync(dest, "utf8").replace(/\s*$/, "\n")
    : ["---", "type: project_memory", `project: ${project}`, ...(scope ? [`scope: ${scope}`] : []), `updated_at: ${date}`, "---", "",
       `# ${project} · ${TARGET_TITLE[target]}`, ""].join("\n");
  return writeAtomic(dest, tmp, `${body}\n${entry}`, `${project}/${target}.md`);
}

function writeAtomic(dest: string, tmp: string, content: string, label: string): Fail | null {
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, dest);
    return null;
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* 清不掉就留着，正式文件没被动过 */ }
    log(`project-memory: 写入失败 ${label}: ${e}`);
    return fail("conflict", `写 ${label} 失败（可重试）：${String(e).slice(0, 120)}`);
  }
}

// ---- 自动记入的决策（自己开发记录里来的）----
const AUTO_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const AUTO_MARK_RE = /\s*<!-- auto:([a-z0-9-]+) -->\s*$/;
/** 相似度够高就算同一条决策：日报每天各提一遍同一件事（10-23、10-24 两条「驾驶舱台账」就是这么来的） */
export const DUPLICATE_SIMILARITY = 0.6;

const normText = (s: string) => s.toLowerCase().replace(/[\s「」“”"'`（）()，,。.；;：:、!！?？\-—_*]/g, "");
function bigrams(s: string): Set<string> {
  const t = [...normText(s)], out = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) out.add(t[i] + t[i + 1]);
  return out;
}
/** 字符二元组的重叠度（以较短那条为分母）：一条是另一条的改写/扩写也认得出来 */
export function decisionSimilarity(a: string, b: string): number {
  const x = bigrams(a), y = bigrams(b);
  if (!x.size || !y.size) return normText(a) === normText(b) && !!normText(a) ? 1 : 0;
  let hit = 0;
  for (const g of x) if (y.has(g)) hit++;
  return hit / Math.min(x.size, y.size);
}

/** decisions.md 里已有的决策正文：顶格 bullet 行，去掉 auto 标记 */
function existingDecisions(dir: string): string[] {
  const f = join(dir, "decisions.md");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).replace(AUTO_MARK_RE, "").trim());
}

/** 和已有决策重复就返回那一条（截短），否则 null */
function duplicateOf(dir: string, text: string): string | null {
  for (const d of existingDecisions(dir)) if (decisionSimilarity(text, d) >= DUPLICATE_SIMILARITY) return d.slice(0, 80);
  return null;
}

/** 日报里「我自己的开发记录」提出的项目决策：直接记入 decisions.md，不进候选。
 *  只许 memory.ts 的日报提取在证据核对通过后调用——别的来源（别人消息/对话存的/排查纠正）一律走候选。
 *  带 `<!-- auto:id -->` 标记：角色页「最近自动记入」能列出来、一键撤销。重复的不写。 */
export function appendProjectDecision(
  slug: string, scope: Scope, input: { text: string; evidence?: string; sourceDate: string },
): Result<{ appended: boolean; id?: string; duplicate?: string; msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const project = String(slug).trim().toLowerCase();
  const text = String(input?.text ?? "").replace(/\s+/g, " ").trim();
  if (!text) return fail("invalid", "决策内容为空");
  if (len(text) > MAX_TEXT) return fail("invalid", `决策内容最多 ${MAX_TEXT} 字`);
  const dup = duplicateOf(home.dir, text);
  if (dup) return { ok: true, appended: false, duplicate: dup, msg: `已有相同决策，未重复记入：${dup}` };
  const id = `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 8)}`;
  const evidence = String(input?.evidence ?? "").trim().slice(0, MAX_EVIDENCE);
  const source = `日报 ${String(input.sourceDate).slice(0, 10)}（我的开发记录）· 自动记入于 ${fmt(new Date(), "date")}`;
  const wrote = appendToProjectDoc(home.dir, project, scope, "decisions", entryLines(text, source, evidence, id));
  if (wrote) return wrote;
  log(`project-memory: auto ${scope ? scope + "/" : ""}${project}/decisions.md ← ${id}`);
  return { ok: true, appended: true, id, msg: `已记入 ${project}/decisions.md` };
}

export interface AutoDecision { id: string; text: string; source: string; addedAt: string }
/** 角色页「最近自动记入」：decisions.md 里带 auto 标记的条目，新的在前（只看最近 days 天，更早的就是正式记忆了） */
export function listAutoDecisions(slug: string, scope: Scope, days = 14): Result<{ decisions: AutoDecision[] }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const f = join(home.dir, "decisions.md");
  if (!existsSync(f)) return { ok: true, decisions: [] };
  const lines = readFileSync(f, "utf8").split("\n"), out: AutoDecision[] = [];
  const since = fmt(new Date(Date.now() - days * 86_400_000), "date");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].startsWith("- ") ? lines[i].match(AUTO_MARK_RE) : null;
    if (!m) continue;
    const src = lines[i + 1]?.startsWith("  - 来源：") ? lines[i + 1].slice("  - 来源：".length) : "";
    const addedAt = src.match(/自动记入于 (\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    if (addedAt && addedAt < since) continue;
    out.push({ id: m[1], text: lines[i].slice(2).replace(AUTO_MARK_RE, "").trim(), source: src, addedAt });
  }
  return { ok: true, decisions: out.reverse() };
}

/** 撤销一条自动记入：删掉那条 bullet 和它缩进的来源/证据行（人点的；手写的条目没有标记，碰不到） */
export function undoAutoDecision(slug: string, scope: Scope, autoId: string): Result<{ msg: string }> {
  const home = projectHome(slug, scope);
  if (isFail(home)) return home;
  const id = String(autoId ?? "");
  if (!AUTO_ID_RE.test(id)) return fail("invalid", "条目 id 不合法");
  const f = join(home.dir, "decisions.md");
  if (!existsSync(f)) return fail("not_found", "decisions.md 不存在");
  const lines = readFileSync(f, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("- ") && l.match(AUTO_MARK_RE)?.[1] === id);
  if (at < 0) return fail("not_found", "这条已经不在了（可能已撤销或在笔记里改过）");
  let end = at + 1;
  while (end < lines.length && lines[end].startsWith("  ")) end++;
  if (end < lines.length && !lines[end].trim()) end++;
  lines.splice(at, end - at);
  const wrote = writeAtomic(f, `${f}.tmp`, lines.join("\n"), `${slug}/decisions.md`);
  if (wrote) return wrote;
  log(`project-memory: undo auto ${scope ? scope + "/" : ""}${slug}/decisions.md ← ${id}`);
  return { ok: true, msg: "已撤销" };
}

/** 批量记入决策：人在角色页勾选后一次记进 decisions.md（人点的，仍是那道门）。重复的直接清掉候选，不再写一遍 */
export function acceptProjectCandidates(slug: string, scope: Scope, ids: unknown): Result<{ accepted: number; duplicates: number; missing: string[]; msg: string }> {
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
  let accepted = 0, duplicates = 0;
  const missing: string[] = [], date = fmt(new Date(), "date");
  for (const { cid, f } of files) {
    if (!existsSync(f)) { missing.push(cid); continue; }
    const cand = parseCandidate(cid, project, scope, readFileSync(f, "utf8"));
    if (duplicateOf(home.dir, cand.text)) { rmSync(f); duplicates++; continue; }
    const source = cand.sourceChat.startsWith("digest:") ? `日报 ${cand.sourceDate}` : `对话 ${cand.sourceChat}`;
    const wrote = appendToProjectDoc(home.dir, project, scope, "decisions", entryLines(cand.text, `${source} · 晋升于 ${date}`, cand.evidence));
    if (wrote) return { ...wrote, msg: `${wrote.msg}（已记入 ${accepted} 条，其余候选还在）` };
    rmSync(f);
    accepted++;
  }
  log(`project-memory: accepted ${scope ? scope + "/" : ""}${project} ×${accepted}（重复 ${duplicates}）→ decisions.md`);
  if (!accepted && !duplicates) return fail("not_found", "选中的候选都已不在（可能已被晋升或丢弃）");
  const parts = [`已记入决策 ${accepted} 条`, ...(duplicates ? [`${duplicates} 条与已有决策重复，已清掉`] : []), ...(missing.length ? [`${missing.length} 条已不在`] : [])];
  return { ok: true, accepted, duplicates, missing, msg: parts.join("；") };
}

/** 待审候选条数（角色列表的角标）：只数文件，不解析；项目目录不在就算 0 */
export function countProjectCandidates(slug: string, scope: Scope): number {
  const home = projectHome(slug, scope);
  if (isFail(home)) return 0;
  try { return readdirSync(candidatesDir(home.dir)).filter((f) => f.endsWith(".md") && CANDIDATE_ID_RE.test(f.slice(0, -3))).length; } catch { return 0; }
}

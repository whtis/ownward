// 自动收割管线：替代「每个会话手动 session wrap」的老规矩。
// 所有 Claude Code 会话的 transcript 都在 ~/.claude/projects/——daemon 定时扫描，
// 刚沉寂的实质会话自动总结，按 git 远程分流（配了 vault.workRemoteMatch 才分：
// 远程含匹配串 = work，其余 = private；没配则全部平铺不分流）：
//   <scope>/inbox/YYYY-MM-DD.md   当日采集层（按天）
//   <scope>/projects/<slug>/log/YYYY-MM.md   项目知识层（按项目按月）
// 人不用再记得"结束前写日志"——干完活它自己落。
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { homedir } from "os";
import { ccSessionPath, listCcSessions } from "./cc-sessions.ts";
import { isWithinDataDir } from "./internal-path.ts";
import { llmJson } from "./llm.ts";
import { ALL_SCOPES, inboxDir, projectDir, SCOPES_ON, scopeForRemote, VAULT_ROOT, type Scope } from "./paths.ts";
import { projectReadmeSkeleton } from "./project-knowledge.ts";
import { captureRouteLines, configuredRoutes, pickRoute, routesFor, type ProjectRoute } from "./project-routes.ts";
import { DATA, ensureDir, fmt, log, writeFileAtomic } from "./util.ts";
import { loadTasks } from "./dispatch.ts";
import { resolveSafeVaultPath } from "./vault-path-guard.ts";

const STATE_FILE = join(DATA, "capture.json");

/** slug/scope：根目录会话第一次收割定下的归属（领域角色或留在原处）。会话变大会重收，同一个会话别一会儿归这、一会儿归那 */
interface CaptureState { [sessionId: string]: { size: number; at: string; slug?: string; scope?: Scope } }

function loadCapState(): CaptureState {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}

function saveCapState(s: CaptureState) {
  ensureDir(DATA);
  // 只留 300 条，老会话不需要追踪；改用原子写避免切换中断损坏状态
  const entries = Object.entries(s).sort((a, b) => b[1].at.localeCompare(a[1].at)).slice(0, 300);
  writeFileAtomic(STATE_FILE, JSON.stringify(Object.fromEntries(entries), null, 2));
}

/** 工作/私人分流：看 git 远程地址是否含 vault.workRemoteMatch（且不含 workRemoteExclude），不看本地路径。
 *  没有匹配远程（或不是 git 仓库）= 私人。目录已删（worktree 清理后）才退回路径兜底。
 *  没配 workRemoteMatch = 不分流，恒为空 scope。 */
const scopeCache = new Map<string, Scope>();

export function scopeOf(cwd: string): Scope {
  if (!SCOPES_ON) return "";
  const hit = scopeCache.get(cwd);
  if (hit !== undefined) return hit;
  let scope: Scope = "private";
  try {
    if (existsSync(cwd)) scope = scopeForRemote(gitRemoteText(cwd));
    else scope = scopeForRemote(cwd);   // 目录没了只能拿路径兜底（路径里通常带组织名/仓库名）
  } catch { /* 判不出来按私人处理——宁可漏进公司文档，不能错进 */ }
  scopeCache.set(cwd, scope);
  return scope;
}

const remoteCache = new Map<string, string>();
function gitRemoteText(dir: string): string {
  const hit = remoteCache.get(dir);
  if (hit !== undefined) return hit;
  let text = "";
  try {
    const r = Bun.spawnSync(["git", "-C", dir, "remote", "-v"], { timeout: 5000 });
    text = new TextDecoder().decode(r.stdout);
  } catch { /* 不是仓库/git 不在 */ }
  remoteCache.set(dir, text);
  return text;
}

// ---- 会话实际触达了哪些仓库 ----
// 会话 cwd 只是"在哪开的终端"，不是"改了哪个项目"：在 proxy-tool 开的会话可以整场都在改 voice-bot。
// 所以除了 cwd，再数 transcript 里工具调用碰过的路径（Edit/Write/Read 的 file_path、Bash 命令里的绝对路径），
// 归并到各自 git 仓库根，按触达次数定主导仓库 → 决定 scope 与 slug（见 resolveScope）。

const ABS_PATH_RE = /(?:^|[\s"'`=(\[{,;:])((?:\/Users|\/home|\/opt|\/srv|\/var|\/private|~)\/[^\s"'`)\]}<>,;|&]+)/g;
const PATH_KEYS = ["file_path", "path", "notebook_path", "cwd", "directory", "dir"];

/** 纯函数：从一次 tool_use 的 input 里抽出绝对路径（路径键 + 命令文本里的 /Users/... 字面量） */
export function pathsInToolUse(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const home = process.env.HOME || homedir() || "~";
  const out: string[] = [];
  const obj = input as Record<string, unknown>;
  for (const k of PATH_KEYS) {
    const v = obj[k];
    if (typeof v === "string" && (isAbsolute(v) || v.startsWith("~/"))) out.push(v.replace(/^~/, home));
  }
  for (const k of ["command", "cmd", "script"]) {
    const v = obj[k];
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(ABS_PATH_RE)) out.push(m[1].replace(/^~/, home));
  }
  return out;
}

/** 向上找仓库根（含 .git 目录或 worktree 的 .git 文件）；找不到返回 null。按目录缓存，整棵树最多爬 12 层。 */
const rootCache = new Map<string, string | null>();
export function repoRootOf(p: string): string | null {
  let dir = p;
  try { if (!statSync(p).isDirectory()) dir = dirname(p); } catch { dir = dirname(p); }
  const start = dir;
  const seen: string[] = [];
  for (let i = 0; i < 12 && dir && dir !== "/"; i++) {
    const hit = rootCache.get(dir);
    if (hit !== undefined) { for (const d of seen) rootCache.set(d, hit); return hit; }
    seen.push(dir);
    if (existsSync(join(dir, ".git"))) { for (const d of seen) rootCache.set(d, dir); return dir; }
    const next = dirname(dir);
    if (next === dir) break;
    dir = next;
  }
  for (const d of seen) rootCache.set(d, null);
  rootCache.set(start, null);
  return null;
}

/** 仓库显示名：优先远程 URL 最后一段（worktree 目录名不稳定），没远程用根目录名 */
export function repoNameOf(root: string, remoteText: string): string {
  const url = (remoteText.split("\n")[0] || "").trim().split(/\s+/)[1] || "";
  const seg = url.replace(/\/+$/, "").split(/[/:]/).pop() || "";
  const name = seg.replace(/\.git$/, "");
  return (name || basename(root)).toLowerCase();
}

export interface RepoTouch { name: string; root: string; scope: Scope; touches: number }

/** 把触达路径归并成仓库触达计数（最多解析 12 个不同仓库，内部目录/临时目录不算） */
export function touchedRepos(paths: string[]): RepoTouch[] {
  const byRoot = new Map<string, RepoTouch>();
  for (const p of paths) {
    if (isWithinDataDir(p, DATA) || p.startsWith("/private/tmp/") || p.startsWith("/tmp/") || p.startsWith("/private/var/")) continue;
    const root = repoRootOf(p);
    if (!root) continue;
    let t = byRoot.get(root);
    if (!t) {
      if (byRoot.size >= 12) continue;
      const remote = gitRemoteText(root);
      t = { name: repoNameOf(root, remote), root, scope: scopeForRemote(remote), touches: 0 };
      byRoot.set(root, t);
    }
    t.touches++;
  }
  return [...byRoot.values()].sort((a, b) => b.touches - a.touches);
}

/** 纯决策：cwd 的 scope/slug + 触达仓库计数 → 最终 scope/slug。
 *  主导仓库要想推翻 cwd 判定，必须触达 ≥3 次且 ≥2× 另一侧的总触达（宁可漏进公司文档，不能错进）；
 *  cwd 不是仓库（~、~/workspace）而主导仓库 ≥3 次时，slug 用主导仓库名而不是 "tis"/"workspace"。 */
export function resolveScope(cwdScope: Scope, cwdSlug: string, cwdRoot: string | null, repos: RepoTouch[]): { scope: Scope; slug: string; repos: string[] } {
  const names = repos.map((r) => r.name);
  const top = repos[0];
  if (!top) return { scope: cwdScope, slug: cwdSlug, repos: names };
  const sum = (s: Scope) => repos.filter((r) => r.scope === s).reduce((n, r) => n + r.touches, 0);
  if (top.scope !== cwdScope) {   // 不分流时两边都是 ""，自然不会进来
    const mine = Math.max(1, sum(cwdScope));  // cwd 自己至少算 1 次
    if (top.touches >= 3 && top.touches >= 2 * mine) return { scope: top.scope, slug: top.name, repos: names };
    return { scope: cwdScope, slug: cwdSlug, repos: names };
  }
  if (!cwdRoot && top.touches >= 3) return { scope: cwdScope, slug: top.name, repos: names };
  return { scope: cwdScope, slug: cwdSlug, repos: names };
}

/** 根目录（~、~/workspace 这类不是仓库的目录）里干的活、又没有主导仓库：按内容归到领域角色。
 *  只认有把握的匹配（role-auto 的 matchDomain：拿不准就算没匹配上）——归错 scope 的代价是私人内容进了
 *  公司文档，宁可留在原处（private/projects/workspace）等人在角色页归类 */
export async function domainFor(summary: string): Promise<{ slug: string; scope: Scope; roleId: string } | null> {
  try {
    const { matchDomain } = await import("./role-auto.ts");
    const m = await matchDomain(summary);
    return m.kind === "matched" && m.role ? { slug: m.role.primaryProject, scope: m.role.scope, roleId: m.role.id } : null;
  } catch (e) {
    log(`capture: 领域归属判断失败，留在原处：${String(e).slice(0, 160)}`);
    return null;
  }
}

/** ownward 内部机器会话不收割（心跳/分流/AI 对话/routine 写入/顾问咨询等）。
 *  cwd 在 vault 里的一律算内部：vault 是 Ownward 自己的记忆，永远不是工作目录——Ownward 主会话（cwd = vault 根）、
 *  以前给无仓库角色建的主会话（cwd = vault 角色目录）都在这。后者被 retireNoRepoMains 删掉任务之后，modelDriven
 *  （带 modelInput 任务的 cwd）就不再排除它，只能靠这里拦住，不让模型的话变成第一人称素材（红线 4）。
 *  vault 根配成家目录或根目录这种「什么都在里面」的路径时不按它判，免得一刀切掉全部会话 */
export function isInternal(cwd: string, title: string, vaultRoot = VAULT_ROOT): boolean {
  if (isWithinDataDir(cwd, DATA)) return true;
  if (vaultRoot && !["/", homedir()].includes(resolve(vaultRoot)) && isWithinDataDir(cwd, vaultRoot)) return true;
  if (cwd.startsWith("/private/tmp/") || cwd.startsWith("/tmp/")) return true; // scratchpad 咨询
  if (/^执行 (Heartbeat|Triage) 任务/.test(title)) return true;
  if (/工作总结代笔|写进飞书文档/.test(title.slice(0, 60))) return true;
  if (/^你是.{0,20}(顾问|共创者)/.test(title)) return true; // codex-alt 设计咨询
  return false;
}

interface Transcript { text: string; paths: string[] }

/** CC transcript → 对话文本（给模型总结）+ 工具调用触达的路径（给分流判主导仓库）。一趟读完。 */
function extractConversation(path: string, maxChars = 14_000): Transcript {
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  const out: string[] = [];
  const paths: string[] = [];
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      if (e.isSidechain || e.isMeta) continue;
      const role = e.type === "user" ? "USER" : e.type === "assistant" ? "AI" : null;
      if (!role) continue;
      const c = e.message?.content;
      if (Array.isArray(c)) {
        for (const x of c) if (x?.type === "tool_use") paths.push(...pathsInToolUse(x.input));
      }
      let text = typeof c === "string" ? c
        : Array.isArray(c) ? c.filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n") : "";
      text = text.trim();
      if (text && !text.startsWith("<")) out.push(`[${role}] ${text.slice(0, 1500)}`);
    } catch { /* skip */ }
  }
  let joined = out.join("\n");
  if (joined.length > maxChars) joined = "…(前文截断)…\n" + joined.slice(-maxChars);
  return { text: joined, paths };
}

/** 每 20 分钟扫一轮：CC + codex 沉寂 >15min 的实质会话逐个总结落盘（每轮最多 3 个控成本） */
export async function sweepCapture() {
  const { listCodexSessions, codexSessionPath, readCodexMessages } = await import("./codex-sessions.ts");
  const state = loadCapState();
  const now = Date.now();
  let budget = 3;

  // 统一候选：CC transcript + codex rollout（codex 的 scope 用 rollout 里的 git remote 判，最准）
  const candidates: { id: string; cwd: string; project: string; title: string; size: number; mtime: number; active: boolean;
    scope?: Scope; read: () => Transcript }[] = [
    ...listCcSessions(50).map((s) => ({
      ...s, read: () => extractConversation(ccSessionPath(s.id)),
    })),
    // codex_exec = `codex exec` 跑出来的（Ownward codex-bg 引擎任务、脚本调用），任务路径已有 harvest，不重复收割
    ...listCodexSessions(40).filter((s) => s.originator !== "codex_exec").map((s) => ({
      ...s,
      scope: (SCOPES_ON && s.repoUrl ? scopeForRemote(s.repoUrl) : undefined) as Scope | undefined,
      read: (): Transcript => ({
        text: readCodexMessages(codexSessionPath(s.id), 0).messages
          .map((m) => `[${m.role === "user" ? "USER" : m.role === "assistant" ? "AI" : "TOOL"}] ${m.text.slice(0, 1500)}`)
          .join("\n").slice(-14_000),
        paths: [],
      }),
    })),
  ];

  // 主会话和它开的任务不进 inbox：模型的话不能混进第一人称素材（红线 4）。任务自己的收割带来源 id，能按 id 排除
  const modelDriven = new Set(loadTasks().filter((t) => t.modelInput).map((t) => t.cwd));
  for (const s of candidates) {
    if (budget <= 0) break;
    if (s.active || now - s.mtime < 15 * 60_000) continue;  // 还在跑/刚停，等下一轮
    if (now - s.mtime > 48 * 3600_000) continue;            // 太老的不追溯
    if (s.size < 4000) continue;                            // 没聊出东西
    if (!s.cwd || isInternal(s.cwd, s.title) || modelDriven.has(s.cwd)) continue;
    const prev = state[s.id];
    if (prev && s.size < prev.size * 1.3) continue;         // 已收割且没大变化

    budget--;
    // capture.json 也是磁盘上的外部输入：slug/scope 要拼 vault 路径，形状不对的一律当没记过
    const kept = prev?.slug && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(prev.slug) && (ALL_SCOPES as string[]).includes(prev.scope ?? "")
      ? { slug: prev.slug, scope: (prev.scope ?? "") as Scope } : undefined;
    try {
      const decided = await captureOne(s, kept);
      state[s.id] = { size: s.size, at: new Date().toISOString(), ...(decided ?? kept ?? {}) };
      saveCapState(state);
    } catch (e) {
      log(`capture [${s.project}] failed: ${e}`);
      state[s.id] = { size: s.size, at: new Date().toISOString(), ...(kept ?? {}) }; // 失败也标记，别每轮烧钱重试；定下的归属照留
      saveCapState(state);
    }
  }
  // 收割完顺手同步 vault（写了才 commit，没写是 no-op）
  const { syncVault } = await import("./vault-sync.ts");
  syncVault("capture").catch(() => {});
}

/** 幂等覆盖：把含 key 的旧条目整块换成新条目，找不到就追加。
 *  条目块 = 从它的 `## ` 标题起，到下一个行首 `## ` 之前（或文件尾）。
 *  多轮任务反复收割靠这个只留一条最新的，而不是每轮追加一条互相矛盾的。
 *  key 不在任何 `## ` 块里（文件被手改坏了）时按追加处理——宁可多一条，绝不乱剪别人的内容。 */
export function upsertEntry(content: string, key: string, entry: string): string {
  const lines = content.split("\n");
  const hit = lines.findIndex((l) => l.includes(key));
  if (hit < 0) return content + entry;
  let start = hit;
  while (start >= 0 && !lines[start].startsWith("## ")) start--;
  if (start < 0) return content + entry;
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  const block = entry.replace(/\n+$/, "").split("\n");
  const rest = lines.slice(end);
  return [...lines.slice(0, start), ...block, "", ...(rest.length ? rest : [""])].join("\n");
}

/** upsertEntry 的反操作：删掉含 key 的那一整块；找不到、或 key 不在任何 `## ` 块里就原样返回（不乱剪） */
export function removeEntry(content: string, key: string): string {
  const lines = content.split("\n");
  const hit = lines.findIndex((l) => l.includes(key));
  if (hit < 0) return content;
  let start = hit;
  while (start >= 0 && !lines[start].startsWith("## ")) start--;
  if (start < 0) return content;
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

/** 把一条按 key 写进去的条目从某处整块撤掉（inbox 当天文件 + 项目当月日志）：
 *  根目录任务第一次暂时留在原处、后来归到了领域角色，原处那条要删，不然两边各一份 */
export function removeKnowledge(scope: Scope, slug: string, date: string, key: string) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  for (const rawPath of [join(inboxDir(scope), `${date}.md`), join(projectDir(slug, scope), "log", `${date.slice(0, 7)}.md`)]) {
    const safe = resolveSafeVaultPath(VAULT_ROOT, rawPath, { rejectSymlink: true, mustBeMarkdown: true });
    if (!safe.ok || !existsSync(safe.physical)) continue;
    const cur = readFileSync(safe.physical, "utf8");
    const next = removeEntry(cur, key);
    if (next !== cur) writeFileAtomic(safe.physical, next);
  }
}

/** 带 key 就整块覆盖，否则追加（经物理路径守卫校验后才写，P0-07） */
function writeEntry(file: string, entry: string, key?: string) {
  const safe = resolveSafeVaultPath(VAULT_ROOT, file, { rejectSymlink: true, mustBeMarkdown: true });
  if (!safe.ok) {
    log(`capture: 拒绝写入越界或软链路径 ${file}（${safe.msg}）`);
    return;
  }
  const target = safe.physical;
  if (!key || !existsSync(target)) { appendFileSync(target, entry); return; }
  const cur = readFileSync(target, "utf8");
  if (!cur.includes(key)) { appendFileSync(target, entry); return; }
  writeFileAtomic(target, upsertEntry(cur, key, entry));
}

/** 统一写入口：inbox（按天）+ 项目 log（按月）+ README 骨架。harvest 手动落盘也走这里。
 *  opts.key：同一来源多次收割的幂等键（条目里必须含这个串），给了就覆盖不追加。
 *  opts.date：条目归属日期，默认今天。多轮任务传任务开始那天——否则跨天续跑的任务
 *  会在新一天的文件里另起一条，旧文件里那条过期的永远留在原地。 */
export function appendKnowledge(
  cwd: string, slug: string, entry: string, scopeOverride?: Scope,
  opts?: { key?: string; date?: string },
) {
  const scope = scopeOverride ?? scopeOf(cwd);
  const date = opts?.date || fmt(new Date(), "date");
  const inbox = inboxDir(scope);
  const safeInboxDir = resolveSafeVaultPath(VAULT_ROOT, inbox, { rejectSymlink: true });
  if (safeInboxDir.ok) {
    mkdirSync(safeInboxDir.physical, { recursive: true });
    const inboxFile = join(safeInboxDir.physical, `${date}.md`);
    const safeInboxFile = resolveSafeVaultPath(VAULT_ROOT, inboxFile, { rejectSymlink: true, mustBeMarkdown: true });
    if (safeInboxFile.ok) {
      if (!existsSync(safeInboxFile.physical)) {
        const scopeLine = scope ? `scope: ${scope}\n` : "";
        try { writeFileSync(safeInboxFile.physical, `---\ndate: ${date}\n${scopeLine}type: inbox\n---\n\n# ${date}\n\n`, { flag: "wx" }); } catch { /* EEXIST */ }
      }
      writeEntry(safeInboxFile.physical, entry, opts?.key);
    }
  } else {
    log(`capture: 拒绝写入非法 inbox 目录 ${inbox}（${safeInboxDir.msg}）`);
  }

  const projDir = projectDir(slug, scope);
  const safeLogDir = resolveSafeVaultPath(VAULT_ROOT, join(projDir, "log"), { rejectSymlink: true });
  if (!safeLogDir.ok) {
    log(`capture: 拒绝写入非法项目日志目录 ${projDir}（${safeLogDir.msg}）`);
    return;
  }
  mkdirSync(safeLogDir.physical, { recursive: true });
  const safeReadme = resolveSafeVaultPath(VAULT_ROOT, join(projDir, "README.md"), { rejectSymlink: true, mustBeMarkdown: true });
  // 骨架文本只定义在 project-knowledge.ts：角色记忆包靠同一份占位行判「README 还是空模板」
  if (safeReadme.ok && !existsSync(safeReadme.physical)) {
    try { writeFileSync(safeReadme.physical, projectReadmeSkeleton(slug, scope, date), { flag: "wx" }); } catch { /* EEXIST */ }
  }
  writeEntry(join(safeLogDir.physical, `${date.slice(0, 7)}.md`), entry, opts?.key);
}

/** 收割提示词。有项目口径时多要一个 project 字段（见 project-routes.ts），没有时与原来逐字相同 */
export function capturePrompt(conversation: string, routes: ProjectRoute[]): string {
  return [
    "把这次开发会话总结成工作日志条目。输出严格 JSON（不要代码块）：",
    `{"title": "<有辨识度的标题，<=20字>",`,
    ` "problem": "<要解决什么/做什么>",`,
    ` "failed": "<失败的尝试和原因，没有则空字符串>",`,
    ` "solution": "<最终方案和关键实现>",`,
    ` "files": "<涉及的文件/提交，没有则空字符串>"}`,
    "只写事实；会话没实质工作就把 title 设为空字符串。",
    ...captureRouteLines(routes),
    "",
    conversation,
  ].join("\n");
}

/** 纯决策：模型判出的项目 → 要不要改 slug。只认候选里、且对最终 scope 生效的口径 */
export function routedSlug(answer: unknown, routes: ProjectRoute[], scope: Scope): string | null {
  return pickRoute(answer, routesFor(routes, scope))?.project ?? null;
}

/** 返回根目录会话这次定下的归属（下次重收沿用）；不是根目录会话返回 undefined */
async function captureOne(
  s: { id: string; cwd: string; project: string; title: string; scope?: Scope; read: () => Transcript },
  prev?: { slug: string; scope: Scope },
): Promise<{ slug: string; scope: Scope } | undefined> {
  const { text: conversation, paths } = s.read();
  if (conversation.length < 500) { log(`capture [${s.project}]: 对话文本不足 500 字，跳过`); return; }

  // 项目口径给全部 scope 的候选，判完再按最终 scope 筛：模型只管「是什么事」，scope 仍只由 git 远程定
  const routes = configuredRoutes("");
  const res = await llmJson(capturePrompt(conversation, routes));
  if (!res?.title) { log(`capture [${s.project}]: 无实质内容，跳过`); return; }

  // 分流/slug：cwd 判定 + 会话实际触达的仓库（在 proxy-tool 开的终端整场改 voice-bot → 归 voice-bot/work）
  const cwdSlug = (s.cwd.split("/").filter(Boolean).pop() || "misc").toLowerCase();
  const cwdScope = s.scope ?? scopeOf(s.cwd);
  const repos = paths.length ? touchedRepos(paths) : [];
  const cwdRoot = existsSync(s.cwd) ? repoRootOf(s.cwd) : null;
  let { scope, slug, repos: repoNames } = resolveScope(cwdScope, cwdSlug, cwdRoot, repos);
  // 根目录里开的会话、也没有主导仓库（飞书文档、手机运维、本机排障…）：按内容归到领域角色。
  // 目录已经不在了的（清掉的 worktree、搬走的仓库）不算根目录——那是仓库会话，不该拿去猜领域
  // 只记有把握的归属：拿不准的那次不定死（会话还在长，下次重收素材多了再判）
  let decided: { slug: string; scope: Scope } | undefined;
  // 项目口径：按内容判出的项目优先于「碰了哪个仓库」（巡检拆到巡检平台后，去 voice-bot 库里查数据的巡检活仍归巡检平台）。
  // 只在同一 scope 里改 slug，绝不因此跨 scope（scope 只由 git 远程定，宁可漏进公司文档，不能错进）
  const routed = routedSlug(res.project, routes, scope);
  if (routed && routed !== slug) {
    log(`capture: 按项目口径把「${String(res.title).slice(0, 30)}」从 ${slug} 改归 ${routed}`);
    slug = routed;
    // 根目录会话：定下来就沿用，跟领域角色那条一样，避免重收时一会儿归这、一会儿归那
    if (!cwdRoot && existsSync(s.cwd)) decided = { slug, scope };
  } else if (!cwdRoot && existsSync(s.cwd) && slug === cwdSlug) {
    if (prev) { slug = prev.slug; scope = prev.scope; decided = prev; }
    else {
      const d = await domainFor([res.title, res.problem, res.solution].filter(Boolean).join("\n"));
      if (d) { scope = d.scope; slug = d.slug; decided = { slug, scope }; }
    }
  }
  const time = fmt(new Date(), "time");
  const safeField = (v: unknown) => String(v ?? "").replace(/^(#{1,2})\s+/gm, "### ");
  const entry = [
    `## ${time} | ${slug} | ${String(res.title).replace(/\r?\n/g, " ").slice(0, 60)}`,
    `- **Problem**: ${safeField(res.problem || "(见会话)")}`,
    ...(res.failed ? [`- **Failed attempt**: ${safeField(res.failed)}`] : []),
    `- **Solution**: ${safeField(res.solution || "(见会话)")}`,
    ...(res.files ? [`- **Files**: ${safeField(res.files)}`] : []),
    ...(repoNames.length > 1 ? [`- **Repos**: ${repoNames.join(", ")}`] : []),
    `- 来源: 本机交互会话（capture）`,
    "", "",
  ].join("\n");
  appendKnowledge(s.cwd, slug, entry, scope);
  log(`capture [${scope ? `${scope}/` : ""}${slug}] ${res.title}${slug !== cwdSlug ? `（cwd=${cwdSlug}，按${routed === slug ? "项目口径" : repoNames.includes(slug) ? "触达仓库" : "内容（领域角色）"}归到 ${slug}）` : ""}`);
  return decided;
}

// 过程数据收割：从 Claude Code transcript / bg 日志提取工作过程，
// codex 总结成 Problem→Solution 笔记，按 vault 规范写 projects/{项目}/。
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { llmJson } from "./llm.ts";
import type { WorkTask } from "./dispatch.ts";
import { formatGitSummary, gitSnapshot, type GitIdentity } from "./flight-record.ts";
import { cfg, fmt, loadState, log, updateState } from "./util.ts";

const CLAUDE_PROJECTS = join(homedir(), ".claude", "projects");

/** Claude Code 把 cwd 编码成目录名（/ 和 . 替换为 -），找该目录下任务开始后最新的 transcript */
function findTranscript(cwd: string, sinceIso: string): string | null {
  const since = new Date(sinceIso).getTime() - 60_000;
  const candidates = [cwd.replaceAll("/", "-"), cwd.replaceAll(/[/.]/g, "-")];
  for (const name of candidates) {
    const dir = join(CLAUDE_PROJECTS, name);
    if (!existsSync(dir)) continue;
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .filter((f) => f.mtime >= since)
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length) return files[0].path;
  }
  return null;
}

/** 从 transcript 提取对话文本（user/assistant 的 text 部分），控制总长度 */
function extractConversation(transcriptPath: string, maxChars = 15_000): string {
  const lines = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean);
  const out: string[] = [];
  for (const line of lines) {
    try {
      const e = JSON.parse(line);
      const role = e.type === "user" ? "USER" : e.type === "assistant" ? "ASSISTANT" : null;
      if (!role) continue;
      const content = e.message?.content;
      let text = "";
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) {
        text = content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
      }
      text = text.trim();
      if (text) out.push(`[${role}] ${text.slice(0, 2000)}`);
    } catch { /* skip */ }
  }
  let joined = out.join("\n\n");
  if (joined.length > maxChars) joined = "…(前文截断)…\n" + joined.slice(-maxChars);
  return joined;
}

async function gitSummary(cwd: string, task?: Pick<WorkTask, "startHead" | "workspaceKind"> & { gitIdentity?: GitIdentity }): Promise<string> {
  return formatGitSummary(await gitSnapshot({ cwd, startHead: task?.startHead, gitIdentity: task?.gitIdentity, workspaceKind: task?.workspaceKind }));
}

/** 从任意已归档外部会话（CC / Codex / AGY）提取 user/assistant 对话文本，控制总长度 */
export async function extractObservedConversation(id: string, maxChars = 15_000): Promise<{ text: string; project: string; cwd: string }> {
  let messages: Array<{ role: string; text: string }> = [];
  let project = "misc";
  let cwd = "";
  if (id.startsWith("cdx:")) {
    const { codexSessionPath, findCodexSessionFresh, listCodexSessions, readCodexMessages } = await import("./codex-sessions.ts");
    const meta = listCodexSessions(60).find((x) => x.id === id) || findCodexSessionFresh(id)?.meta;
    project = meta?.project || "misc";
    cwd = meta?.cwd || "";
    messages = readCodexMessages(codexSessionPath(id), 0).messages;
  } else if (id.startsWith("agy:")) {
    const { agySessionPath, findAgySessionFresh, listAgySessions, readAgyMessages } = await import("./agy-sessions.ts");
    const meta = listAgySessions(60).find((x) => x.id === id) || findAgySessionFresh(id)?.meta;
    project = meta?.project || "misc";
    cwd = meta?.cwd || "";
    messages = readAgyMessages(agySessionPath(id), 0).messages;
  } else {
    const { ccSessionPath, listCcSessions, readCcMessages } = await import("./cc-sessions.ts");
    const meta = listCcSessions(80).find((x) => x.id === id);
    project = meta?.project || "misc";
    cwd = meta?.cwd || "";
    messages = readCcMessages(ccSessionPath(id), 0).messages;
  }
  const out: string[] = [];
  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = String(m.text || "").trim();
    if (text) out.push(`[${m.role === "user" ? "USER" : "ASSISTANT"}] ${text.slice(0, 2000)}`);
  }
  let joined = out.join("\n\n");
  if (joined.length > maxChars) joined = "…(前文截断)…\n" + joined.slice(-maxChars);
  return { text: joined, project, cwd };
}

async function summarizeConversationToVault(conversation: string, project: string, cwd: string): Promise<string | null> {
  if (conversation.length < 200) return null; // 没聊出东西的会话不值得落盘

  const prompt = [
    "把下面这次开发会话的过程总结成一条工作日志。输出严格 JSON（不要代码块）：",
    `{"title": "<简短有辨识度的标题，<=20字，不含特殊字符>",`,
    ` "problem": "<要解决什么问题/做什么改动>",`,
    ` "failed_attempts": "<失败的尝试和原因，没有则空字符串>",`,
    ` "solution": "<最终方案和关键实现细节>",`,
    ` "files_changed": "<涉及的文件和改动说明>"}`,
    "",
    `项目：${project}`,
    "",
    "=== git 状态 ===",
    cwd ? (existsSync(cwd) ? await gitSummary(cwd) : "(工作目录已不存在)") : "(无关联工作目录)",
    "",
    "=== 会话记录 ===",
    conversation,
  ].join("\n");

  const res = await llmJson(prompt);
  if (!res?.title) return null;

  const { appendKnowledge } = await import("./capture.ts");
  const entry = [
    `## ${fmt(new Date(), "time")} | ${project} | ${String(res.title).slice(0, 60)}`,
    `- **Problem**: ${res.problem || "(见会话)"}`,
    ...(res.failed_attempts ? [`- **Failed attempt**: ${res.failed_attempts}`] : []),
    `- **Solution**: ${res.solution || "(见会话)"}`,
    `- **Files**: ${res.files_changed || "(无)"}`,
    "", "",
  ].join("\n");
  appendKnowledge(cwd, project.toLowerCase(), entry);
  log(`harvest transcript: [${project}] ${res.title}`);
  return `${project}/${res.title}`;
}

/** 旁观会话手动落盘：支持任意 CC / Codex / AGY 外部会话 → 总结 → vault 笔记 */
export async function harvestObservedSession(id: string): Promise<string | null> {
  const { text, project, cwd } = await extractObservedConversation(id);
  return summarizeConversationToVault(text, project, cwd);
}

/** 引擎任务的素材：原始日志能到几 MB（一次 6 小时会话实测 5MB），尾部 15k 只覆盖最后一两轮，
 *  拿它总结出来的必然是「最后干了啥」而不是「这个任务干了啥」。飞行记录是每轮幂等刷新的
 *  完整过程（prompts / 审批 / 命令 / git diff / 结论），当主素材；日志尾部只补最近的细节。
 *  没有飞行记录（旧式单发任务）退回原来的日志尾部。 */
/** 飞行记录分段（assembleFlightRecord 的固定顺序），按重要性分预算 */
const FLIGHT_SECTIONS = ["## Prompts", "## 审批决策", "## 执行的命令", "## 改动", "## 结论", "## 未完成项"] as const;
const FLIGHT_PRIORITY = ["## 结论", "## 改动", "## Prompts", "## 未完成项", "", "## 审批决策", "## 执行的命令"];

/** 超长飞行记录按段裁，不再一刀切前 12k：长任务的前 12k 全是「执行的命令」，「改动」和「结论」根本进不了总结，
 *  模型只看到半截排查过程就自己编结局（2026-10-17：已经修好的 config.toml 被写成「改配置不能根治」）。
 *  结论 > 改动 > Prompts > 未完成项 > 标题 > 审批决策 > 执行的命令 依次分预算；命令段留头尾、省中间 */
export function flightMaterial(flight: string, budget = 12_000): string {
  if (flight.length <= budget) return flight;
  const cuts: { name: string; at: number }[] = [{ name: "", at: 0 }];
  let from = 0;
  for (const name of FLIGHT_SECTIONS) {
    const at = flight.indexOf(`\n${name}\n`, from);
    if (at < 0) continue;
    cuts.push({ name, at: at + 1 }); from = at + 1;
  }
  const parts = cuts.map((c, i) => ({ name: c.name, text: flight.slice(c.at, cuts[i + 1]?.at ?? flight.length) }));
  let room = budget;
  for (const name of FLIGHT_PRIORITY) {
    const part = parts.find((p) => p.name === name); if (!part) continue;
    if (part.text.length <= room) { room -= part.text.length; continue; }
    part.text = name === "## 执行的命令" ? clipMiddle(part.text, Math.max(room, 0)) : part.text.slice(0, Math.max(room - 40, 0)) + "\n…(本段截断)…\n";
    room = 0;
  }
  return parts.map((p) => p.text).join("");
}
function clipMiddle(text: string, room: number): string {
  const lines = text.split("\n"), head: string[] = [], tail: string[] = [];
  let used = 120, i = 0, j = lines.length - 1;
  while (i <= j && used + lines[i].length + 1 <= room / 2) { used += lines[i].length + 1; head.push(lines[i++]); }
  while (j >= i && used + lines[j].length + 1 <= room) { used += lines[j].length + 1; tail.unshift(lines[j--]); }
  if (!head.length) head.push(lines[0] ?? "");
  const omitted = j - i + 1;
  return [...head, ...(omitted > 0 ? [`…（中间省略 ${omitted} 行命令，完整列表见飞行记录）…`] : []), ...tail].join("\n");
}

function taskMaterial(t: WorkTask): string {
  const raw = t.logFile && existsSync(t.logFile) ? readFileSync(t.logFile, "utf8") : "";
  const flight = t.flightPath && existsSync(t.flightPath) ? readFileSync(t.flightPath, "utf8") : "";
  if (!flight) return raw.length > 15_000 ? "…(前文截断)…\n" + raw.slice(-15_000) : raw;
  const parts = [
    "--- 飞行记录（完整过程：prompts / 审批 / 命令 / git / 各轮结论）---",
    flightMaterial(flight),
  ];
  if (raw) {
    parts.push("", "--- 原始日志尾部（最近细节）---",
      raw.length > 4_000 ? "…(前文截断)…\n" + raw.slice(-4_000) : raw);
  }
  return parts.join("\n");
}

/** 收割一个任务：提取过程 → codex 总结 → 写 vault 笔记。返回笔记路径或 null。
 *  可重复调用：条目按任务 id 幂等覆盖，多轮任务每次重收都是刷新同一条，不会越积越多。 */
export async function harvestTask(t: WorkTask): Promise<string | null> {
  let process_ = "";
  if (t.mode === "terminal") {
    const transcript = findTranscript(t.cwd, t.startedAt);
    if (!transcript) { log(`harvest [${t.id}]: 未找到 transcript（会话可能还没开始/结束）`); return null; }
    process_ = extractConversation(transcript);
  } else {
    process_ = taskMaterial(t);
    if (!process_ && t.engine) try { const state=await (await import("./session-service.ts")).createSessionService(t.id,[t.cwd,...(t.extraDirs??[])]).state(t.id);process_=(state.messages??[]).filter((m:any)=>!(m.role==="system"&&["history","diagnostic"].includes(String(m.name||"")))).map((m:any)=>`[${m.role}] ${m.text}`).join("\n"); } catch { /* flight/log fallback below */ }
    if (!process_) { log(`harvest [${t.id}]: 无可验证的会话记录`); return null; }
  }

  const gitEvidence = await gitSummary(t.cwd, t);
  const prompt = [
    "把下面这次编码任务的过程总结成一条工作日志。输出严格 JSON（不要代码块）：",
    "归属规则：files_changed 只采用下方 git 状态中归属于任务身份的提交；已排除提交不得算作本任务工作，当前未提交改动只能注明为未归属现场状态。",
    "事实以飞行记录的「结论」（各轮最终答复）和「改动」（git）为准；「执行的命令」只是过程、长任务会省略中间，不许从半截命令推断做没做成。",
    `{"title": "<简短有辨识度的标题，<=20字，不含特殊字符>",`,
    ` "problem": "<要解决什么问题/做什么改动>",`,
    ` "failed_attempts": "<失败的尝试和原因，没有则空字符串>",`,
    ` "solution": "<最终方案和关键实现细节>",`,
    ` "files_changed": "<涉及的文件和改动说明>"}`,
    "",
    `任务描述：${t.task}`,
    `项目：${t.project}${t.branch ? `（分支 ${t.branch}）` : ""}`,
    `结果：${t.exitCode === undefined ? "进行中/手动结束" : t.exitCode === 0 ? "正常退出" : `退出码 ${t.exitCode}`}`,
    "",
    "=== git 状态 ===",
    gitEvidence,
    "",
    "=== 过程记录 ===",
    process_,
  ].join("\n");

  const res = await llmJson(prompt);
  if (!res?.title) { log(`harvest [${t.id}]: AI 总结失败（任务保持待收尾，稍后自动重试）`); return null; }

  const { appendKnowledge, domainFor, removeKnowledge, repoRootOf, scopeOf } = await import("./capture.ts");
  const { ALL_SCOPES, WORK_SCOPE } = await import("./paths.ts");
  const { resolveTaskAttribution, TASK_SLUG_RE } = await import("./task-attribution.ts");
  // role.json / tasks.json 都是磁盘上的外部输入：scope 要拼 vault 路径，不认识的值一律不用
  const validScope = (v: unknown): v is import("./paths.ts").Scope => typeof v === "string" && (ALL_SCOPES as string[]).includes(v);
  // 归属：带角色的任务记进角色的项目（项目 Owner 的主项目 / 领域角色的虚拟项目，scope 跟角色走）；
  // 人点名了角色却没有项目（跨项目角色等）→ 照旧按派发目录记，绝不拿模型的判断顶掉人选的角色；
  // 没带角色、又是在根目录（不是仓库）派的 → 按总结内容归到领域角色，拿不准就留在原处
  const attr = resolveTaskAttribution(t, { validScope, scopeOfDir: scopeOf, fallbackScope: WORK_SCOPE });
  const rawFallbackSlug = String(t.roleProject || t.project || "").trim().toLowerCase();
  let slug = attr.slug || (TASK_SLUG_RE.test(rawFallbackSlug) ? rawFallbackSlug : "");
  if (!slug) {
    log(`harvest [${t.id}]: 跳过收割——任务项目名不合法（${String(t.project || "").slice(0, 40)}）`);
    return null;
  }
  let scope: import("./paths.ts").Scope | undefined = attr.explicitScope && attr.scope !== null ? attr.scope : undefined;
  let moveFrom: { slug: string; scope: import("./paths.ts").Scope } | null = null;
  if (attr.finalized && attr.scope !== null) {
    // 已经归到领域角色：定死。多轮重收时总结换了措辞，模型可能改口，条目会在两个项目各留一份
    slug = attr.slug; scope = attr.scope;
  } else if (!t.roleId && !t.roleProject && !validScope(t.roleScope) && !(t.automation && validScope(t.automation.scope)) && existsSync(t.projectDir) && !repoRootOf(t.projectDir)) {
    const d = await domainFor([res.title, res.problem, res.solution].filter(Boolean).join("\n"));
    const { updateTask } = await import("./dispatch.ts");
    if (d) {
      // 之前暂时留在原处（第一轮素材太薄）的：这次归过去，原处那条按任务 id 删掉，不留两份
      if (t.harvestSlug && TASK_SLUG_RE.test(t.harvestSlug) && validScope(t.harvestScope) && (t.harvestSlug !== d.slug || t.harvestScope !== d.scope)) {
        moveFrom = { slug: t.harvestSlug, scope: t.harvestScope };
      }
      slug = d.slug; scope = d.scope;
      log(`harvest [${t.id}]: 根目录任务按内容归到领域角色 ${d.roleId}`);
      updateTask(t.id, { harvestSlug: slug, harvestScope: scope, harvestFinal: true });
    } else {
      // 拿不准就先留在原处，但不定死——第一轮常常只是待命开场，等真干了活的那次重收再判（P1-G：与实际落盘 scope 保持严格一致）
      const fallbackSc = scopeOf(t.projectDir);
      scope = fallbackSc;
      updateTask(t.id, { harvestSlug: slug, harvestScope: fallbackSc, harvestFinal: false });
    }
  }
  // 标题时间固定用任务开始时间：重收时条目仍停在它该在的时间点上，覆盖也不会把顺序搅乱
  // P0-03：清洗正文中的行首 `## `，避免任务摘要正文伪造顶层 inbox 分块边界拆离末尾来源行
  const safeField = (v: unknown) => String(v ?? "").replace(/^(#{1,2})\s+/gm, "### ");
  const started = new Date(t.startedAt);
  const entry = [
    `## ${fmt(started, "time")} | ${slug} | ${String(res.title).replace(/\r?\n/g, " ").slice(0, 60)}`,
    `- **Problem**: ${safeField(res.problem || t.task)}`,
    ...(res.failed_attempts ? [`- **Failed attempt**: ${safeField(res.failed_attempts)}`] : []),
    `- **Solution**: ${safeField(res.solution || "(见过程记录)")}`,
    `- **Files**: ${safeField(res.files_changed || "(无)")}`,
    `- 来源: Ownward 任务 \`${t.id}\`（${t.mode}${t.branch ? `，分支 ${t.branch}` : ""}）· 收割于 ${fmt(new Date(), "time")}`,
    "", "",
  ].join("\n");
  if (moveFrom) removeKnowledge(moveFrom.scope, moveFrom.slug, fmt(started, "date"), `\`${t.id}\``);
  // 记忆写在哪、角色下次就从哪读（派发目录名与主项目不一定同名）
  const finalScope = scope ?? scopeOf(t.projectDir);
  appendKnowledge(t.projectDir, slug, entry, finalScope, {
    key: `\`${t.id}\``, date: fmt(started, "date"),
  });
  // 收割完成后按 input_hash 惰性刷新该项目自动现状（仅生产、跳过失败任务，内部自带异常隔离并核验返回 ok，P1-I）
  if (cfg.prerelease?.enabled !== true && cfg.memory?.autoStatus?.enabled !== false && (t.exitCode === undefined || t.exitCode === 0)) {
    try {
      const { refreshProjectStatus } = await import("./project-status.ts");
      const stRes = await refreshProjectStatus(finalScope, slug);
      if (!stRes.ok) log(`harvest [${t.id}]: 自动现状刷新未成功：${stRes.msg}`);
    } catch (e) {
      log(`harvest [${t.id}]: 自动现状刷新失败（不影响收割）：${e}`);
    }
  }
  log(`harvest [${t.id}]: [${t.project}] ${res.title}`);
  return `${t.project}/${res.title}`;
}

const HARVEST_QUIET_MS = 15 * 60_000;   // 会话沉寂多久算「这一段告一段落」，与 sweepCapture 对齐
const HARVEST_MAX_AGE_MS = 48 * 3600_000;
const HARVEST_RETRY_BASE_MS = 20 * 60_000;
const HARVEST_RETRY_MAX_MS = 6 * 3600_000;

export interface HarvestRetry { attempts: number; nextAt: string; lastAt: string }
export function harvestRetryDelay(attempts: number): number {
  return Math.min(HARVEST_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), HARVEST_RETRY_MAX_MS);
}
export function harvestRetryEligible(retry: HarvestRetry | undefined, now: number): boolean {
  return !retry || Date.parse(retry.nextAt) <= now;
}
export function selectHarvestBudget<T extends { id: string }>(tasks: T[], retries: Record<string, HarvestRetry>, now: number, budget = 2): T[] {
  return tasks.filter((task) => harvestRetryEligible(retries[task.id], now)).slice(0, budget);
}

/** 多轮任务的收割补收。
 *
 *  背景（2026-07-17 c527f6b 埋下）：引擎任务只有首轮往日志写 OWNWARD_EXIT 走 reap，追问轮直接
 *  updateTask 收敛成 exited，reap 不再接手——通知不重复了，收割也一起没了。于是一个跑了 6 小时、
 *  追问 13 轮的任务，工作日志里永远停在第 3 分钟那个「还在读代码」的快照上。同一个根因在
 *  07-22（c57f5eb）给飞行记录修过（endTurn 里每轮 refreshFlightRecord），收割漏了。
 *
 *  这里不挂在 turn 边界上，改成按状态补：日志比上次收割新、且已经沉寂的任务重收一遍。
 *  好处是进程被闲杀、daemon 重启、任务异常死亡都同样兜得住，不依赖某个事件一定被触发到。
 *  只写笔记不发通知——当年耦合的正是这两件事。 */
export async function sweepHarvest(): Promise<void> {
  const { loadTasks, updateTask } = await import("./dispatch.ts");
  const now = Date.now();
  const retries = (loadState().harvestRetries || {}) as Record<string, HarvestRetry>;
  const candidates = loadTasks().filter((t) => {
    if (t.kind === "routine" || t.uncertain || t.mode === "terminal") return false;
    if (t.kind === "role-main" || t.kind === "org-main") return false;   // 长期会话按任务 id 覆盖收割，只会留一条不断被改写的记录
    const logMtime=t.logFile&&existsSync(t.logFile)?statSync(t.logFile).mtimeMs:0;
    const terminalAt=t.endedAt?Date.parse(t.endedAt):0;
    const mtime=Math.max(logMtime,terminalAt);
    if (!mtime || now - mtime < HARVEST_QUIET_MS || now - mtime > HARVEST_MAX_AGE_MS) return false;
    const since = t.harvestedAt ? new Date(t.harvestedAt).getTime() : 0;
    return !t.harvested || mtime > since;
  });
  // 每轮最多重收 2 个控成本；退避中的失败项不占预算，后续任务不会被饿死。
  for (const t of selectHarvestBudget(candidates, retries, now)) {
    try {
      const note = await harvestTask(t);
      if (note) {
        updateTask(t.id, { harvested: true, harvestedAt: new Date().toISOString() });
        updateState((s) => { if (s.harvestRetries) delete s.harvestRetries[t.id]; });
      } else {
        updateState((s) => {
          const previous = s.harvestRetries?.[t.id] as HarvestRetry | undefined;
          const attempts = (previous?.attempts || 0) + 1;
          s.harvestRetries ||= {};
          s.harvestRetries[t.id] = {
            attempts,
            lastAt: new Date(now).toISOString(),
            nextAt: new Date(now + harvestRetryDelay(attempts)).toISOString(),
          } satisfies HarvestRetry;
        });
      }
      log(`re-harvest [${t.id}]: ${note ? "已刷新" : "无产出"}`);
    } catch (e) {
      updateState((s) => {
        const previous = s.harvestRetries?.[t.id] as HarvestRetry | undefined;
        const attempts = (previous?.attempts || 0) + 1;
        s.harvestRetries ||= {};
        s.harvestRetries[t.id] = { attempts, lastAt: new Date(now).toISOString(), nextAt: new Date(now + harvestRetryDelay(attempts)).toISOString() } satisfies HarvestRetry;
      });
      log(`re-harvest [${t.id}] failed: ${e}`);
    }
  }
}

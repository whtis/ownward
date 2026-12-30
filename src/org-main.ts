// Ownward 主会话（org-main，多角色编排阶段 1 工作包 A）：主助手从一次性 llmJson 分派器换成一条长期存在的 Runner 会话。
// 显式新建按根会话与引擎绑定，老客户端默认按日共用。都在第一次说话时才建；cwd 是 vault 根，不开 worktree、永远没有 shell，
// 只靠 Read / Grep / Glob 看各角色与项目的记忆，靠本文件登记的工具（/mcp/agent）看在岗角色和任务、派活、追加。
// 和用户的对话仍然只在 data/assistant/thread.jsonl：assistant.ts 把每句话发进来（clientMutationId = assistant:<那句 id>，solo），
// 再按命令终态把这一轮的最后一句和派发卡投影回线程（sweepOrgMainTurns）；`/api/assistant` 契约不变，只是改成投影。
//
// 红线：模型给的 role / task id 只认服务端查表（对不上报错让它先调 list_*，不猜）；模型写的话打 modelInput（红线 4）；
// 外发永远人工点（它不碰飞书 / 上线 / 合主干，派出去的任务照常逐条审批）。
// 派发 / 追加记进 data/roles/main-requests.jsonl，agent-mcp.ts 的 sweepRequests
// 按命令终态写 reported，assistant.ts 把它投影成主对话里的结论，orgMainOutgoing 在下一句话前告诉 org-main。
import { readFileSync, realpathSync, statSync } from "fs";
import { basename, join } from "path";
import { DATA, ROOT, cfg, fmt, log } from "./util.ts";
import { addTask, defaultDispatchPermission, dispatchEngine, loadTasks, removeTask, updateTask, type WorkTask } from "./dispatch.ts";
import { activeVault } from "./roles.ts";
import { isArchived } from "./archived-sessions.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import type { SessionInput, SessionMutationResult } from "./kernel/sessions/contracts.ts";
import type { AssistantMsg, RoleBrief } from "./assistant.ts";
import { registerAgentTool, loadAgentTools, type ToolCaller } from "./agent-tool-registry.ts";
import { wrapMessageQuote } from "./message-quote.ts";
import { wrapRoleContext } from "./role-context.ts";
import { extractShareTokensFromText, formatShareContextLines, hasShareContextEnvelope, wrapShareContext } from "./share-envelope.ts";
import { DEDUPE_MS, MainError, appendLedger, grantAgentTools, guard, isWorkTask, newRequestId, readLedger, reportsBlock, serial, taskStatus, unreadReports, type MainRequest } from "./agent-mcp.ts";
import { assistantName } from "./assistant-name.ts";
import { isRoomsLabEnabled } from "./labs.ts";
import { hiddenRoomTaskIds } from "./rooms/store.ts";
import { SessionRepository, type SessionProviderId } from "./sessions/repository.ts";
import { probeInstalledClis } from "./config/cli-probe.ts";
import { providerDefaultsFromConfig, resolveEngineSpec, type DetectedClisInput } from "./engine-router.ts";
import { registerRoleProposal, roleProposal, serialRoleProposal } from "./role-proposals.ts";
import { uploadTrailer, type StagedUpload } from "./session-uploads.ts";

/** 串行键：和角色 id 不会撞（角色 id 不含 NUL） */
const ORG_KEY = "\0org-main";
/** 一条指令的上限（verbatim 不受它限，受 assistant.ts 的 MAX_TEXT） */
export const INSTRUCTION_MAX = 16_000;

export const ORG_MAIN_PROVIDERS = ["claude", "codex", "codebuddy", "agy"] as const;
export type OrgMainProvider = typeof ORG_MAIN_PROVIDERS[number];

export function orgMainProvider(c: { assistant?: { provider?: unknown } } = cfg): OrgMainProvider | undefined {
  const raw = typeof c.assistant?.provider === "string" ? c.assistant.provider.trim() : "";
  return (ORG_MAIN_PROVIDERS as readonly string[]).includes(raw) ? raw as OrgMainProvider : undefined;
}
export function orgMainModel(c: { assistant?: { model?: unknown } } = cfg): string {
  return typeof c.assistant?.model === "string" && c.assistant.model.trim() ? c.assistant.model.trim() : "opus";
}
/** CLI 等一次 MCP 工具调用的上限：沿用 consultTimeoutSec，另留 30 秒给返回。 */
export function orgMainToolTimeoutMs(c: { assistant?: { consultTimeoutSec?: unknown } } = cfg): number {
  const s = Number(c?.assistant?.consultTimeoutSec);
  return (Number.isFinite(s) && s > 0 ? s : 300) * 1000 + 30_000;
}
type OrgTurn = Pick<AssistantMsg, "id" | "threadId" | "engineScope" | "engine" | "isolated">;
function orgCardKey(user?: OrgTurn): string | undefined {
  const engine = user?.engine;
  // 默认档同样按根会话复用。无需把当前默认引擎写成显式选择（会覆盖执行角色自己的引擎）。
  if (user?.isolated) {
    const selection = engine ? JSON.stringify([engine.provider, engine.model || "", engine.effort || ""]) : "auto";
    return `card:${user.threadId || user.id}|${selection}`;
  }
  if (!engine) return undefined;
  const scope = user.engineScope || user.threadId || user.id;
  return JSON.stringify([scope, engine.provider, engine.model || "", engine.effort || ""]);
}
export function orgCardThreadId(key?: string): string | undefined {
  if (!key) return undefined;
  if (key.startsWith("card:")) return key.slice(5).split("|")[0];
  if (!key.startsWith("[")) return key;
  try {
    const [scope] = JSON.parse(key);
    return typeof scope === "string" && !scope.startsWith("default:") ? scope : undefined;
  } catch { return undefined; }
}
export function orgMainTask(tasks: WorkTask[], user?: OrgTurn): WorkTask | undefined {
  const key = orgCardKey(user);
  const matches = (task: WorkTask) => task.kind === "org-main" && task.orgCardKey === key;
  return tasks.findLast((task) => matches(task) && !task.orgRetired) ?? tasks.findLast(matches);
}

// ---- 依赖（生产走真实实现；单测整份替换，不碰真实 tasks.json / Runner） ----
export interface OrgMainDeps {
  root: string;
  tasks: () => WorkTask[];
  addTask: (t: WorkTask) => void;
  removeTask: (id: string) => void;
  updateTask: (id: string, patch: Partial<WorkTask>) => void;
  vaultRoot: () => string;
  sessionOf: (taskId: string) => { id: string; nativeRef: string | null; cwd?: string; providerId?: SessionProviderId; model?: string; effort?: string } | null;
  cwdExists: (cwd: string) => boolean;
  /** providerId 可选：没给就按引擎缺省回退（生产 realDeps 恒取 roleEngineOf 的结果，注入测试可忽略） */
  createSession: (input: { taskId: string; cwd: string; model?: string; effort?: string; providerId?: "claude" | "codex" | "codebuddy" | "agy" | "pi" }) => Promise<{ id: string }>;
  grant: (sessionId: string) => Promise<boolean | void>;
  /** 在岗、无冲突的角色（字段同 assistant.ts roleBriefs） */
  roles: () => Promise<RoleBrief[]>;
  commands: (sessionId: string) => BridgeCommand[];
  userMsg: (id: string) => Promise<AssistantMsg | undefined>;
  images: (m: AssistantMsg | undefined) => Promise<{ media_type: string; data: string }[]>;
  uploads?: (m: AssistantMsg | undefined) => Promise<{ scope: string; dir: string; files: StagedUpload[] } | null>;
  addDirectory?: (taskId: string, dir: string) => Promise<void>;
  dispatch: (input: { dir?: string; prompt: string; role: string; provider?: "claude" | "codex" | "codebuddy" | "agy" | "pi"; model?: string; effort?: string; images?: { media_type: string; data: string }[]; uploadScope?: string; mainRequestId?: string; modelInput?: boolean }) => Promise<WorkTask>;
  send: (taskId: string, input: SessionInput) => Promise<SessionMutationResult>;
  archived: (t: WorkTask) => boolean;
  snapshot: (t: WorkTask) => Promise<any>;
  detectedClis: () => DetectedClisInput | null;
}
const realDeps: OrgMainDeps = {
  root: DATA,
  tasks: () => loadTasks(),
  addTask: (t) => addTask(t),
  removeTask: (id) => removeTask(id),
  updateTask: (id, patch) => { updateTask(id, patch); },
  vaultRoot: () => activeVault().root,
  sessionOf: (taskId) => { const s = new SessionRepository(DATA).getByTaskId(taskId); return s ? { id: s.id, nativeRef: s.nativeRef ?? null, cwd: s.cwd, providerId: s.providerId, model: s.model, effort: s.effort } : null; },
  cwdExists: (cwd) => { try { return !!cwd && statSync(cwd).isDirectory(); } catch { return false; } },
  createSession: async ({ taskId, cwd, model, effort, providerId }) => {
    const { createNewSessionService } = await import("./session-service.ts");
    const access = defaultDispatchPermission() === "bypass" ? "full-access" : "workspace";
    // providerId 由 ensureOrgMain 经 roleEngineOf 解析后传入；注入的测试 deps 不带就回退到旧缺省值
    return createNewSessionService([cwd]).create({ taskId, providerId: providerId ?? "claude", cwd, control: "ownward", extraDirs: [], model, ...(effort ? { effort } : {}) }, { roots: [cwd], access });
  },
  grant: async (sessionId) => { await loadAgentTools(); return grantAgentTools(sessionId, DATA, true, { kind: "org-main", toolTimeoutMs: orgMainToolTimeoutMs() }); },
  roles: async () => (await import("./assistant.ts")).roleBriefs(),
  commands: (sessionId) => new SessionRunnerBridgeStore(DATA).list(sessionId),
  userMsg: async (id) => (await import("./assistant.ts")).assistantUserMsg(id),
  images: async (m) => (await import("./assistant.ts")).loadAssistantImages(m),
  uploads: async (m) => (await import("./assistant.ts")).loadAssistantUploads(m),
  addDirectory: async (taskId, dir) => {
    let realDir = dir;
    try { realDir = realpathSync(dir); } catch { /* 兜底原路径 */ }
    const session = new SessionRepository(DATA).getByTaskId(taskId);
    const granted = new Set(session?.extraDirs ?? []);
    if (granted.has(dir) || granted.has(realDir)) return;
    const { PROVIDER_CAPABILITIES } = await import("./kernel/sessions/runner-consumer.ts");
    if (session && !PROVIDER_CAPABILITIES[session.providerId].has("add-dir")) return;
    const { createSessionService } = await import("./session-service.ts");
    await createSessionService(taskId, [...(cfg.architecture?.allowedRoots ?? []), realDir]).addDirectory(taskId, realDir);
  },
  dispatch: async (input) => (await import("./dispatch.ts")).dispatchTask({ ...input, ordinary: true }),
  send: async (taskId, input) => { const { createSessionService } = await import("./session-service.ts"); return createSessionService(taskId, cfg.architecture?.allowedRoots ?? []).send(taskId, input); },
  archived: (t) => isArchived(t.id, Date.parse(t.endedAt || t.startedAt) || 0),
  snapshot: async (t) => (await import("./command-report.ts")).taskSnapshot(t),
  detectedClis: () => probeInstalledClis(),
};
let deps: OrgMainDeps = realDeps;
export function useOrgMainDepsForTest(patch: Partial<OrgMainDeps> | null): void { deps = patch ? { ...realDeps, ...patch } : realDeps; }

/** pi 没有 CLI 级 /mcp/agent 注入协议，主会话（org-main）必须走支持编排 MCP 的引擎；
 *  全局活跃引擎设为 pi 时只影响普通任务派发，主会话自动避开 pi 回落到其余可用引擎。 */
function orgCapableDetected(raw: DetectedClisInput | null): DetectedClisInput | null {
  if (!raw) return null;
  const installedProviders = Array.isArray(raw.installedProviders) ? raw.installedProviders.filter((p) => p !== "pi") : undefined;
  const recommendedProvider = raw.recommendedProvider === "pi" ? (installedProviders?.[0] ?? "") : raw.recommendedProvider;
  return { ...raw, pi: { id: "pi", installed: false, bin: null }, ...(installedProviders ? { installedProviders } : {}), ...(recommendedProvider !== undefined ? { recommendedProvider } : {}) };
}

function defaultOrgSpec() {
  const providerDefaults = providerDefaultsFromConfig(cfg);
  const assistantProvider = orgMainProvider();
  if (assistantProvider) {
    const assistantModel = typeof cfg.assistant?.model === "string" ? cfg.assistant.model.trim() : "";
    return resolveEngineSpec({
      activeEngine: { provider: assistantProvider, model: assistantModel, effort: "" },
      providerDefaults,
      detectedClis: orgCapableDetected(deps.detectedClis()),
    });
  }
  const active = cfg.activeEngine?.provider === "pi" ? undefined : cfg.activeEngine;
  const defaults = cfg.dispatch?.defaults?.provider === "pi" ? { ...cfg.dispatch.defaults, provider: "", model: "", effort: "" } : cfg.dispatch?.defaults;
  return resolveEngineSpec({ activeEngine: active, dispatchDefaults: defaults, providerDefaults,
    legacyFallback: { model: orgMainModel() }, detectedClis: orgCapableDetected(deps.detectedClis()) });
}

/** 已有主会话与当前默认不同，给这次发送单独绑定当前默认，以便并发、排队和恢复。 */
export function orgDraftDefault(): Pick<AssistantMsg, "engine" | "engineScope"> {
  const shared = orgMainTask(deps.tasks());
  if (!shared || shared.orgRetired) return {};
  const { providerId, model, effort } = defaultOrgSpec();
  if (shared.mode === `${providerId}-bg` && shared.model === model && shared.effort === effort) return {};
  return { engineScope: `default:${fmt(new Date(), "date")}`, engine: { provider: providerId, ...(model && { model }), ...(effort && { effort }) } };
}

/** 输入框只读预览。不能调用 ensureOrgMain（建任务、授权），也不能把预览值当成用户的显式选择。 */
export function orgReplyEngine(turn?: OrgTurn): AssistantMsg["engine"] {
  if (turn) {
    const task = orgMainTask(deps.tasks(), turn);
    if (task && !task.orgRetired) {
      const session = deps.sessionOf(task.id);
      if (session?.providerId) return { provider: session.providerId, model: session.model, effort: session.effort };
      const provider = ORG_MAIN_PROVIDERS.find(p => task.mode === `${p}-bg`);
      if (provider) return { provider, model: task.model, effort: task.effort };
    }
    if (turn.engine) return turn.engine;
  }
  const { providerId, model, effort } = defaultOrgSpec();
  return { provider: providerId, model, effort };
}

// ---- 建主会话 ----
/** 复用当前卡的引擎绑定或共享主会话。这里只建会话并签发工具授权，不发话。 */
export function ensureOrgMain(user?: OrgTurn): Promise<WorkTask> {
  const cardKey = orgCardKey(user);
  return serial(ORG_KEY, async () => {
    const today = fmt(new Date(), "date");
    const existing = orgMainTask(deps.tasks(), user);
    if (existing && !existing.orgRetired) {
      const s = deps.sessionOf(existing.id);
      const startedMs = existing.startedAt ? Date.parse(existing.startedAt) : NaN;
      const startedDay = Number.isFinite(startedMs) ? fmt(new Date(startedMs), "date") : today;
      const busyNow = s ? deps.commands(s.id).some((c) => !c.terminal && TURN_KINDS.has(c.kind)) : false;
      if (cardKey || startedDay === today || busyNow) {
        if (s) {
          const toolsChanged = (await deps.grant(s.id)) === true;
          // 既有常驻主会话空闲且授权工具清单变更（如热开关实验室功能）：轮转新会话，确保 AGY ACP / Claude 进程重新握手拉取新 MCP 工具表
          if (!toolsChanged || busyNow || !s.nativeRef) return existing;
          deps.updateTask(existing.id, { orgRetired: true });
          log(`org main rotated for toolset change: retired [${existing.id}]`);
        } else {
          const providerId = existing.mode === "codex-bg" ? "codex" : existing.mode === "codebuddy-bg" ? "codebuddy" : existing.mode === "agy-bg" ? "agy" : existing.mode === "pi-bg" ? "pi" : "claude";
          const session = await deps.createSession({ taskId: existing.id, cwd: existing.cwd, model: existing.model, effort: existing.effort, providerId });
          await deps.grant(session.id);
          return existing;
        }
      } else {
        deps.updateTask(existing.id, { orgRetired: true });
        log(`org main rotated for ${today}: retired [${existing.id}] (${startedDay})`);
      }
    }
    if (user?.engine?.provider === "pi") {
      throw new Error("pi 暂不支持 Ownward 主会话 MCP 编排工具，请改选 Claude / Codex / Antigravity，或在「指定目录派任务」中使用 pi");
    }
    const spec = user?.engine
      ? { providerId: user.engine.provider, model: user.engine.model, effort: user.engine.effort }
      : defaultOrgSpec();
    const root = deps.vaultRoot(), model = spec.model, name = assistantName();
    const id = `${fmt(new Date(), "date").replaceAll("-", "")}-${Math.random().toString(36).slice(2, 6)}`;
    const t: WorkTask = {
      id, project: basename(root) || "vault", projectDir: root, cwd: root, task: `${name} 主会话`, title: `${name} 主会话`, mode: `${spec.providerId}-bg`, engine: true, kind: "org-main", model, ...(spec.effort ? { effort: spec.effort } : {}),
      ...(cardKey && { orgCardKey: cardKey }), modelInput: true, startedAt: new Date().toISOString(), status: "exited", exitCode: 0, harvested: true,
    };
    deps.addTask(t);
    try {
      const session = await deps.createSession({ taskId: id, cwd: root, model, ...(spec.effort ? { effort: spec.effort } : {}), providerId: spec.providerId });
      await deps.grant(session.id);
    } catch (e) { deps.removeTask(id); throw e; }
    log(`org main created: [${id}] cwd=${root} model=${model}`);
    return t;
  });
}

// ---- 触发这一轮的那句 user ----
const TURN_KINDS = new Set(["start-run", "resume-run", "send-input"]);
const USER_MUTATION = /^assistant:([A-Za-z0-9-]{1,80})(?::[A-Za-z0-9._:-]*)?$/;
/** 某个已知 Run 的来源只认该轮的输入命令。终结不影响归属，中断、审批答复等控制命令也会共用 runId。 */
export function userMsgIdForRun(commands: readonly BridgeCommand[], runId: string): string | null {
  const matches = commands.filter(c => c.runId === runId && TURN_KINDS.has(c.kind));
  return matches.length === 1 ? USER_MUTATION.exec(matches[0].clientMutationId || "")?.[1] ?? null : null;
}
/**
 * 纯函数：org-main 会话的 bridge 命令 → 正在跑的这一轮是哪句 user 发起的（AssistantMsg.id）。
 * 规则：取没终结的回合命令（start-run / resume-run / send-input）里最新的一条；它的 clientMutationId 是
 * `assistant:<id>`（或 `assistant:<id>:<后缀>`，同一句话引出的补充轮）就回 <id>，否则（不是用户的话引起的、没有在跑的）回 null。
 */
export function userMsgIdOf(commands: readonly (Pick<BridgeCommand, "kind" | "terminal" | "clientMutationId" | "createdAt"> & { cursor?: number })[]): string | null {
  const all = commands.filter((c) => !c.terminal && TURN_KINDS.has(c.kind));
  if (!all.length) return null;
  // 主会话的话都是 solo 帧，正常同一时刻只有一条没终结的回合命令。万一有两条（绕过忙时队列的重发），先认已经产出事件的那条：
  // 调工具（派活 / ask_user）的那一轮一定已经有事件，刚提交、还没开跑的那条 cursor 还是 0——取最新的会把卡挂到下一句名下（评审 L3）
  const started = all.filter((c) => (c.cursor ?? 0) > 0), live = started.length ? started : all;
  const cur = live.reduce((a, b) => ((Date.parse(b.createdAt) || 0) >= (Date.parse(a.createdAt) || 0) ? b : a));
  return USER_MUTATION.exec(cur.clientMutationId || "")?.[1] ?? null;
}
export async function turnUser(c: ToolCaller): Promise<AssistantMsg | undefined> {
  const s = deps.sessionOf(c.mainTask.id);
  const id = s ? userMsgIdOf(deps.commands(s.id)) : null;
  if (!id) return undefined;
  const m = await deps.userMsg(id);
  return m?.role === "user" ? m : undefined;
}

// ---- 工具 ----
const RECENT_MS = 7 * 86400_000;
export const oneLine = (s: unknown, n: number) => String(s ?? "").split("\n")[0].slice(0, n);
/** 跨角色的「活」：排除主会话（角色的、Ownward 的）、routine、evolve，只要引擎任务 */
export const isActivity = (t: WorkTask) => !!t.engine && isWorkTask(t) && t.kind !== "routine" && t.kind !== "evolve";
const recent = (t: WorkTask, now: number) => t.status === "running" || now - (Date.parse(t.endedAt || t.startedAt) || 0) <= RECENT_MS;
function hasAliveCwd(t: WorkTask): boolean {
  const cwd = deps.sessionOf(t.id)?.cwd || t.cwd || "";
  return !cwd || deps.cwdExists(cwd);
}
async function statusOf(t: WorkTask): Promise<string> {
  let s: any = null;
  if (t.status === "running") { try { s = await deps.snapshot(t); } catch { /* 读不到就只报任务表里的 */ } }
  const st = taskStatus(t, s);
  return st === "空闲" && t.status === "running" && !s ? "进行中" : st;
}
export async function roleOf(id: unknown): Promise<RoleBrief> {
  const roles = await deps.roles(), role = roles.find((r) => r.id === id);
  if (!role) throw new MainError(`没有在岗角色「${String(id ?? "").slice(0, 64)}」。先调 list_roles，role 原样照抄那里的 id。`);
  return role;
}
const caller = (c: ToolCaller) => { if (c.kind !== "org-main" || c.mainTask.kind !== "org-main") throw new MainError("这个工具只给 Ownward 主会话"); return c; };

export async function listRolesTool(c: ToolCaller): Promise<unknown> {
  caller(c);
  const hiddenTasks = hiddenRoomTaskIds(deps.root, isRoomsLabEnabled());
  // 只附带当前在办任务（历史 7 天任务走 list_tasks），并省去空字段，避免角色多时 JSON 超过 CLI 工具输出阈值溢写到文件而多耗一整轮推理
  const tasks = deps.tasks().filter((t) => isActivity(t) && t.status === "running" && !hiddenTasks.has(t.id));
  const roles = await deps.roles();
  return { roles: await Promise.all(roles.map(async (r) => {
    const activeTasks = await Promise.all(
      tasks.filter((t) => t.roleId === r.id).slice(-5).reverse().map(async (t) => ({
        id: t.id,
        title: oneLine(t.title || t.task, 80),
        status: await statusOf(t),
      })),
    );
    const out: Record<string, unknown> = { id: r.id, name: r.name };
    if (r.type) out.type = r.type;
    if (r.origin) out.origin = r.origin;
    if (r.primaryProject) out.primaryProject = r.primaryProject;
    if (r.projects?.length) out.projects = r.projects;
    if (r.dir) out.dir = r.dir;
    if (r.description) out.description = oneLine(r.description, 160);
    out.consultable = false; // 保留 list_roles 响应字段，角色主会话已退役。
    if (activeTasks.length) out.tasks = activeTasks;
    return out;
  })) };
}

export async function listTasksTool(c: ToolCaller, role?: unknown): Promise<unknown> {
  caller(c);
  const r = role === undefined || role === null || role === "" ? null : await roleOf(role);
  const now = Date.now();
  const hiddenTasks = hiddenRoomTaskIds(deps.root, isRoomsLabEnabled());
  const list = deps.tasks().filter((t) => isActivity(t) && recent(t, now) && !hiddenTasks.has(t.id) && (!r || t.roleId === r.id) && !deps.archived(t) && (t.status === "running" || hasAliveCwd(t))).slice(-25).reverse();
  return { tasks: await Promise.all(list.map(async (t) => ({
    task_id: t.id, title: oneLine(t.title || t.task, 80), role: t.roleId || "", role_name: t.roleName || "", project: t.project, branch: t.branch || "", status: await statusOf(t), started_at: t.startedAt,
    ...(t.launchAcceptedAt ? { last_turn_at: t.launchAcceptedAt } : {}),
    ...(t.endedAt ? { ended_at: t.endedAt } : {}),
    ...(t.shiftJobId ? { shift_job_id: t.shiftJobId } : {}),
  }))) };
}

/** verbatim：用触发这一轮的那句 user 全文；否则用模型写的 instruction（≤ INSTRUCTION_MAX） */
export async function textFor(c: ToolCaller, raw: unknown, verbatim: unknown, field: string): Promise<{ text: string; user?: AssistantMsg }> {
  const user = await turnUser(c);
  if (verbatim === true) {
    if (!user) throw new MainError("verbatim 只能原文照转用户这一轮说的话；这一轮不是用户的一句话引起的，请自己写 " + field + "。");
    const fallback = user.text.trim() ? user.text : (user.uploads?.length && user.images?.length ? "请查看附图与附件" : user.uploads?.length ? "请查看附件" : user.images?.length ? "请查看附图" : "");
    if (!fallback) throw new MainError(`${field} 不能为空`);
    return { text: fallback, user };
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) throw new MainError(`${field} 不能为空`);
  if (text.length > INSTRUCTION_MAX) throw new MainError(`${field} 太长（上限 ${INSTRUCTION_MAX} 字）。长材料用 verbatim: true 原文照转`);
  return { text, user };
}
// 卡上作答的那句（user.answers）正文是「模型写的题 → 模型写的选项」：照转了也算模型写的，不能当人的原话（红线 4）
export const isModelWritten = (text: string, user?: AssistantMsg) => !!user?.answers || text.trim() !== (user?.text ?? "").trim();
export const sameRequest = (r: MainRequest, org: string, kind: MainRequest["kind"], text: string, now: number, extra: (r: MainRequest) => boolean) =>
  r.mainTaskId === org && r.kind === kind && r.text === text && r.outcome !== "failed" && extra(r) && now - (Date.parse(r.at) || 0) < DEDUPE_MS;

async function roleRequestChain(user?: AssistantMsg): Promise<{ original: AssistantMsg; ids: Set<string>; messages: AssistantMsg[] } | undefined> {
  if (!user) return;
  const ids = new Set([user.id]), messages = [user];
  if (!user.answers && !user.threadId) return { original: user, ids, messages };
  const { readThread } = await import("./assistant.ts");
  const cards = readThread(deps.root).filter((m) => m.role === "assistant" && m.askUser);
  while (user.answers || user.threadId) {
    const parent = user.answers
      ? cards.find((card) => card.askUser?.id === user!.answers!.askId)?.replyTo
      : user.threadId;
    if (!parent || ids.has(parent)) return user.answers ? undefined : { original: user, ids, messages };
    const message = await deps.userMsg(parent);
    if (message?.role !== "user" || message.id !== parent) return user.answers ? undefined : { original: user, ids, messages };
    ids.add(parent);
    messages.unshift(message);
    user = message;
  }
  return { original: user, ids, messages };
}
async function serialRoute<T>(user: AssistantMsg | undefined, run: () => Promise<T>): Promise<T> {
  const original = (await roleRequestChain(user))?.original;
  if (!original) return run();
  return serialRoleProposal(original.id, deps.root, async () => {
    if (roleProposal(original.id, deps.root)) throw new MainError("这件事已提出角色建议。请等用户确认，不要另行派发或追加。");
    return run();
  });
}
export async function proposeRoleTool(c: ToolCaller, args: Record<string, unknown>): Promise<unknown> {
  caller(c);
  const turn = await turnUser(c), request = await roleRequestChain(turn);
  if (!request || !turn) throw new MainError("没有可关联的原始用户消息。不能替用户猜一件事来创建角色。");
  if (turn.answers && !turn.answers.picks.some((p) => p.labels.includes("都不合适，建新角色"))) throw new MainError("用户未在候选里选择建新角色");
  const { original: user, ids } = request;
  return serialRoleProposal(user.id, deps.root, async () => {
    await guard(c);
    await deps.roles(); // 目录读失败不能当作没有角色。
    if (readLedger(deps.root).some((r) => r.mainTaskId === c.mainTask.id && r.userMsgId && ids.has(r.userMsgId))) throw new MainError("这件事已经尝试派发或追加，不能再提建角色并交办");
    const existing = roleProposal(user.id, deps.root);
    const p = existing ?? registerRoleProposal(user, c.mainTask.id, args, deps.root, undefined, undefined, request.messages);
    return { proposal_id: p.id, status: p.status, note: "建议已交给用户确认，不会直接建角色或派活。结束本轮，等用户点卡。" };
  });
}

function continuableTask(t: WorkTask, now: number): boolean {
  if (!isActivity(t) || t.uncertain || t.workflowAttemptId || t.verticalId || t.roomId || t.status === "done") return false;
  if (t.status !== "running") {
    const ended = Date.parse(t.endedAt || "");
    if (t.exitCode !== 0 || !Number.isFinite(ended) || fmt(new Date(ended), "date") !== fmt(new Date(now), "date")) return false;
  }
  return !deps.archived(t) && hasAliveCwd(t);
}

export async function dispatchTaskTool(c: ToolCaller, args: Record<string, unknown>): Promise<unknown> {
  caller(c);
  const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const rawRole = optStr(args.role);
  const zeroRole = !rawRole || rawRole === "none";
  const role = zeroRole ? { id: "none", name: "直派执行器" } : await roleOf(rawRole);
  const dispatchDir = optStr(args.dir) || role.dir;
  const { text, user } = await textFor(c, args.instruction, args.verbatim, "instruction");
  return serialRoute(user, () => serial(role.id, async () => {
    await guard(c);
    const org = c.mainTask.id, now = Date.now(), root = deps.root;
    const rawThreadId = optStr(args.thread_id);
    let threadId = user?.threadId;
    if (!threadId && rawThreadId) {
      const { readThread, resolveCurrentThreadRoot } = await import("./assistant.ts");
      threadId = resolveCurrentThreadRoot(readThread(root), rawThreadId, user?.id);
    }
    const topic = threadId || user?.id;
    const starts = readLedger(root).filter(r => r.kind === "start" && r.mainTaskId === org && r.roleId === role.id
      && (r.threadId || r.userMsgId) === topic);
    // 同一用户轮的重试才幂等。后续轮即便文字相同也可能换了附件、引用或执行范围。
    const seen = starts.find(r => sameRequest(r, org, "start", text, now, x => !!x.taskId && x.userMsgId === user?.id && (x.dispatchDir ?? role.dir) === dispatchDir));
    if (seen?.taskId) return { task_id: seen.taskId, role: role.id, deduped: true, note: "10 分钟内给这个角色开过同样的任务，返回原任务。结论会直接显示给用户，不要轮询" };
    // 即使用户补充时首轮派发卡还没投影，执行任务与台账也已经绑定。不能把开新任务
    // 静默改成向旧工作区写入，必须让 follow_task 重新核对话题归属、附件与权限。
    if (user && !zeroRole && !optStr(args.separate_reason) && starts.length) {
      const ids = new Map(starts.filter(r => r.taskId && r.outcome !== "failed").map(r => [r.taskId, r.id]));
      const linked = deps.tasks().filter(t => t.roleId === role.id && ids.has(t.id) &&
        t.mainRequestId === ids.get(t.id) && continuableTask(t, now));
      if (linked.length === 1) {
        throw new MainError(`本话题该角色已有可续聊任务 ${linked[0]!.id}。同一事项请用 follow_task 追加，普通追问直接回答。确需独立并行、另开工作区或用户明确要求分开时才用 separate_reason 说明原因。尚未派发或追加。`);
      }
    }
    const userShareIds = extractShareTokensFromText(user?.text);
    const id = newRequestId();
    appendLedger({ ev: "requested", id, roleId: role.id, mainTaskId: org, kind: "start", text, at: new Date().toISOString(), ...(dispatchDir ? { dispatchDir } : {}), ...(user ? { userMsgId: user.id } : {}), ...(threadId ? { threadId } : {}), ...(userShareIds.length ? { shareIds: userShareIds } : {}) }, root);
    let task: WorkTask;
    try {
      const images = await deps.images(user);
      const uploads = deps.uploads ? await deps.uploads(user) : null;
      // 评审 M3：request id 和 modelInput 在建任务时一次写好（透传到 startWork），不是开出来再补——中间崩了 sweep 查不回、红线 4 也漏
      const engine = dispatchEngine(user?.engine) ?? {
        provider: optStr(args.engine) as "claude" | "codex" | "agy" | undefined,
        model: optStr(args.model), effort: optStr(args.effort),
      };
      let dispatchPrompt = text;
      if ((threadId || userShareIds.length) && !hasShareContextEnvelope(text)) {
        try {
          const { listSharesForContext } = await import("./share.ts");
          const threadShares = listSharesForContext({
            ...(threadId ? { threadId } : {}),
            ...(userShareIds.length ? { shareIds: userShareIds } : {}),
            roleId: role.id,
          });
          if (threadShares.length) dispatchPrompt = wrapShareContext(threadShares) + text;
        } catch { /* best-effort */ }
      }
      task = await deps.dispatch({ dir: dispatchDir, prompt: dispatchPrompt, role: role.id, ...engine, ...(images.length ? { images } : {}), ...(uploads ? { uploadScope: uploads.scope } : {}), mainRequestId: id, modelInput: isModelWritten(text, user) });
    } catch (e) {
      const msg = `没派出去（${role.name}）：${String((e as Error)?.message || e).slice(0, 300)}`;
      // 工具报错它当场就知道了：台账同时记成已读，不在下一句话里再说一遍
      appendLedger({ ev: "reported", id, outcome: "failed", report: msg, at: new Date().toISOString() }, root);
      appendLedger({ ev: "read", ids: [id], at: new Date().toISOString() }, root);
      throw new MainError(msg);
    }
    // 老的派发入口（测试注入的 deps）没写上就补一次：生产走 startWork 已经带上了
    if (task.mainRequestId !== id) deps.updateTask(task.id, { mainRequestId: id, ...(isModelWritten(text, user) ? { modelInput: true } : {}) });
    appendLedger({ ev: "task", id, taskId: task.id, mutationId: `dispatch:${task.id}`, at: new Date().toISOString() }, root);
    return { task_id: task.id, role: role.id, note: "结论会直接显示给用户，不要轮询" };
  }));
}

export async function followTaskTool(c: ToolCaller, args: Record<string, unknown>): Promise<unknown> {
  caller(c);
  const taskId = String(args.task_id ?? "");
  // 评审 L8：和 list_tasks 同口径（活、7 天内或在跑、未归档），不许往陈年任务 / 接管的会话里追加并打上不可撤销的 modelInput
  const t = deps.tasks().find((x) => x.id === taskId && isActivity(x) && recent(x, Date.now()));
  if (!t || deps.archived(t)) throw new MainError(`任务「${taskId.slice(0, 64)}」不存在、已归档、太久没动或不能追加。先调 list_tasks，task_id 原样照抄。`);
  if (!hasAliveCwd(t)) throw new MainError(`任务「${t.id}」的原工作目录已不存在（可能已被清理），无法追加续聊。请改用 dispatch_task 为该角色开新任务（若要原地更新已有 HTML 分享，在新任务说明里附上原 share_id 即可）。`);
  const { text, user } = await textFor(c, args.message, args.verbatim, "message");
  const callerKey = c.mainTask.orgCardKey;
  if (callerKey?.startsWith("card:") && (!user?.isolated || orgCardThreadId(callerKey) !== (user.threadId || user.id))) {
    throw new MainError("无法确认当前独立会话的发言，不能追加任务。");
  }
  return serialRoute(user, () => serial(t.roleId || ORG_KEY, async () => {
    await guard(c);
    const org = c.mainTask.id, now = Date.now(), root = deps.root;
    const ledger = readLedger(root);
    let threadId = user?.threadId;
    const { readThread, resolveThreadRoot, threadParents } = await import("./assistant.ts");
    const all = readThread(root), owner = threadParents(all).taskOwner.get(t.id);
    const ownerRoot = owner && resolveThreadRoot(all, owner);
    // 任务创建时已写 mainRequestId，而 task 事件和派发卡可能尚未落盘。用最初的 start
    // 反查所属会话，不能因为看不到派发卡就允许共享会话给另一个独立会话追加。
    const start = ledger.find((r) => r.kind === "start" && (t.mainRequestId ? r.id === t.mainRequestId : r.taskId === t.id));
    const source = start && deps.tasks().find((x) => x.id === start.mainTaskId);
    const first = start && all.find((m) => m.id === start.userMsgId);
    const startRoot = source?.orgCardKey?.startsWith("card:") ? orgCardThreadId(source.orgCardKey)
      : first?.isolated ? first.threadId || first.id : undefined;
    if (user?.quote && (ownerRoot ?? startRoot ?? start?.threadId) !== user.threadId) {
      throw new MainError("引用回复不能追加到其他事项的任务，请在对应会话操作。");
    }
    if (user?.isolated) {
      const current = threadId || user.id;
      const owners = [ownerRoot, startRoot].filter(Boolean);
      const own = owners.length ? owners.every((id) => id === current) : start?.mainTaskId === org;
      if (!own) throw new MainError("这项任务不属于当前会话。请在原会话续聊，或用 dispatch_task 在这里另开任务。");
    } else {
      if (startRoot || (ownerRoot && all.find(m => m.id === ownerRoot)?.isolated)) throw new MainError("这项任务属于独立会话，请在原会话续聊。");
      if (t.mainRequestId && !ownerRoot && !source && !first) throw new MainError("无法确认原派发会话，不能追加任务。");
      if (ownerRoot && ownerRoot !== user?.id) threadId ??= ownerRoot;
    }
    const seen = ledger.find((r) => sameRequest(r, org, "continue", text, now, (x) => x.taskId === t.id && x.userMsgId === user?.id));
    if (seen) return { task_id: t.id, deduped: true, note: "10 分钟内给这个任务发过同样的话，没有再发" };
    const userShareIds = extractShareTokensFromText(user?.text);
    const id = newRequestId(), mutationId = `main:${id}`, at = new Date().toISOString();
    appendLedger({ ev: "requested", id, roleId: t.roleId || "", mainTaskId: org, kind: "continue", text, at, taskId: t.id, mutationId, ...(user ? { userMsgId: user.id } : {}), ...(threadId ? { threadId } : {}), ...(userShareIds.length ? { shareIds: userShareIds } : {}) }, root);
    const fail = (msg: string) => { appendLedger({ ev: "reported", id, outcome: "failed", report: msg, title: t.title, at: new Date().toISOString() }, root); appendLedger({ ev: "read", ids: [id], at: new Date().toISOString() }, root); return new MainError(msg); };
    // 先打标记再发：哪怕发送结果未知，这个任务也已经收到过模型的话（标记不可撤销）
    if (isModelWritten(text, user)) deps.updateTask(t.id, { modelInput: true });
    let images: { media_type: string; data: string }[] = [];
    let uploads: { scope: string; dir: string; files: StagedUpload[] } | null = null;
    try {
      images = await deps.images(user);
      uploads = deps.uploads ? await deps.uploads(user) : null;
    } catch (e) { throw fail(String((e as Error)?.message || e).slice(0, 300)); }
    try {
      if (uploads?.files.length) await deps.addDirectory?.(t.id, uploads.dir);
      let outText = uploads?.files.length && !text.includes(uploads.dir) ? text + uploadTrailer(uploads.files) : text;
      if (!/^\/\S/.test(outText.trim()) && !hasShareContextEnvelope(outText)) {
        try {
          const { listSharesForContext } = await import("./share.ts");
          const taskShares = listSharesForContext({
            taskIds: [t.id],
            ...(threadId ? { threadId } : {}),
            ...(userShareIds.length ? { shareIds: userShareIds } : {}),
            ...(t.roleId ? { roleId: t.roleId } : {}),
          });
          if (taskShares.length) outText = wrapShareContext(taskShares) + outText;
        } catch { /* best-effort */ }
      }
      const r = await deps.send(t.id, { text: outText, images, clientMutationId: mutationId, solo: true });
      return { task_id: t.id, queued: !!r?.queued, note: r?.queued ? "对方在忙，已排队，这一轮结束就发出。结论会直接显示给用户，不要轮询。" : "已发送。结论会直接显示给用户，不要轮询。" };
    } catch (e: any) {
      if (e?.outcomeUnknown === true) return { task_id: t.id, note: "发送结果未知，不要重发。结论会照常显示。" };
      throw fail(`没发出去：${String(e?.message || e).slice(0, 300)}`);
    }
  }));
}

// ---- 发话：信封 + 未读结论 ----
const ROOMS_LAB_ON_GUIDE = [
  "## 实验室能力（已开启：协作室）",
  "- 你可以使用站内多角色协作室工具（`open_room` / `list_rooms` / `upgrade_task_to_room`）：当事项需要多阶段对齐（产品 UI/交互/AC → 项目研发 → 独立 QA 验收 → 一键交付）或跨角色接力时，可调 `open_room` 开协作室，或在用户想给已有单任务补充产品/独立验收时调 `upgrade_task_to_room`。",
  "- 问答和能用已授权只读工具解决的查询直接处理。需要执行角色时先续原任务。",
].join("\n");

const ROOMS_LAB_OFF_GUIDE = "当前未开启「设置 → 实验室 → 协作室」：不要新建或升级协作室。确需执行角色时使用常规任务工具（`follow_task` / `dispatch_task`）。";

/** 指令：prompts/assistant.md 全文 + 实验室状态指引 + 界面上的名字。读不到就抛：没有指令的主会话不该收话（调用方降级到老路径） */
export function orgMainInstructions(
  name = assistantName(),
  read: () => string = () => readFileSync(join(ROOT, "prompts", "assistant.md"), "utf8"),
  roomsEnabled = isRoomsLabEnabled(),
): string {
  const body = read().trim();
  if (!body) throw new MainError("prompts/assistant.md 是空的");
  const labNote = roomsEnabled ? ROOMS_LAB_ON_GUIDE : ROOMS_LAB_OFF_GUIDE;
  return `${body}\n\n${labNote}\n\n你在界面上的名字是「${name}」（用户可能这样称呼你）。`;
}
/** 主会话的话发出去之前：第一轮 / 指令或名字变了带指令信封；有未读结论就带上，commit 时标已读。
 *  在忙就不带：排队的话会合并成一帧，信封只能在开头；未读留到下一句 */
async function recentCarryOverDigest(root: string): Promise<string> {
  try {
    const { readAssistantContext, sharedConversationMessages } = await import("./assistant.ts");
    const lines = sharedConversationMessages(readAssistantContext(root)).slice(-12);
    const items: string[] = [];
    for (const m of lines) {
      if (m.divider) continue;
      const tag = m.role === "user" ? "用户" : "主助手";
      items.push(`- ${tag}：${m.text.replace(/\s+/g, " ").trim().slice(0, 140)}`);
    }
    if (items.length <= 1) return "";
    return ["近期主对话摘要（按日轮转续接，仅供背景参考）：", ...items.slice(0, -1)].join("\n");
  } catch {
    return "";
  }
}

function cardHistoryLine(m: AssistantMsg): string {
  const text = m.text.trim();
  const proactiveNotice = m.role === "assistant" && !m.replyTo;
  const maxLen = proactiveNotice ? 2400 : 480;
  const headLen = proactiveNotice ? 1600 : 320;
  const tailLen = proactiveNotice ? 700 : 160;
  const excerpt = text.length <= maxLen ? text : `${text.slice(0, headLen)}…${text.slice(-tailLen)}`;
  const speaker = m.role === "user" ? "用户" : proactiveNotice ? "主助手（主动提醒）" : "主助手";
  return `- ${speaker}：${JSON.stringify(excerpt)}`;
}

async function buildThreadHints(root: string, user: AssistantMsg | undefined, nativeRef: string | null, busy: boolean): Promise<{ inline: string; context: string; memberIds?: Set<string> }> {
  if (!user) return { inline: "", context: "" };
  if (user.isolated && !user.threadId) return {
    inline: "【用户新建了独立会话。问答和授权范围内的查询直接处理。不要归入旧卡或追加到旧任务。】\n",
    context: "", memberIds: new Set([user.id]),
  };
  try {
    const { currentConversationSlice, filterRoutineShiftNotices, readAssistantContext, sharedConversationMessages, threadParents } = await import("./assistant.ts");
    const all = readAssistantContext(root);
    if (!all.length) return { inline: "", context: "" };
    if (user.threadId) {
      const { rootOf } = threadParents(all);
      const targetRoot = rootOf(user.threadId);
      const index = all.findIndex((m) => m.id === user.id);
      const preceding = index < 0 ? all : all.slice(0, index);
      const members = preceding.filter((m) => !m.divider && rootOf(m.role === "user" ? m.id : (m.replyTo || m.id)) === targetRoot);
      const memberIds = new Set<string>([targetRoot, ...members.filter((m) => m.role === "user").map((m) => m.id)]);
      const previousTurn = members.findLast((m) => m.role === "user");
      // 主动发出的提醒/告警卡（如 Git 清理提醒、Shift 告警）由 daemon 直接写入 thread.jsonl，主会话此前从未见过；
      // 首次从该卡续聊（尚无前序用户轮次）必须携带完整前文，不能因复用当天 nativeRef 退化成 260 字截断。
      const hasProactiveRoot = !previousTurn && members.some((m) => m.role === "assistant" && !m.replyTo);
      const carryHistory = !nativeRef || hasProactiveRoot || orgCardKey(previousTurn) !== orgCardKey(user);
      const firstUser = members.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").trim().slice(0, 260) || "";
      const firstNoticeMsg = !firstUser ? members.find((m) => m.role === "assistant" && !m.replyTo && m.text.trim()) : undefined;
      const firstNotice = firstNoticeMsg
        ? (firstNoticeMsg.shift?.jobName ? `${firstNoticeMsg.shift.jobName}：${firstNoticeMsg.text}` : firstNoticeMsg.text)
            .replace(/\s+/g, " ").trim().slice(0, 260)
        : "";
      const lastReplyMsg = [...members].reverse().find((m) => m.role === "assistant" && !m.error && m.text.trim())
        ?? [...members].reverse().find((m) => m.role === "assistant" && m.text.trim());
      const lastReply = lastReplyMsg?.text.replace(/\s+/g, " ").trim().slice(0, 260) || "";
      const taskIds = [...new Set(members.map((m) => m.dispatch?.taskId).filter(Boolean) as string[])];
      const shiftTaskIds = [...new Set(members.map((m) => m.shift?.taskId).filter(Boolean) as string[])];
      let threadShares: Awaited<ReturnType<typeof import("./share.ts").listSharesForContext>> = [];
      try {
        const { listSharesForContext } = await import("./share.ts");
        threadShares = listSharesForContext({ threadId: targetRoot, taskIds: [...new Set([...taskIds, ...shiftTaskIds])] });
      } catch { /* best-effort */ }
      if (!firstUser && !firstNotice && !lastReply && !taskIds.length && !shiftTaskIds.length && !threadShares.length) return { inline: "", context: "" };
      const taskById = new Map(deps.tasks().map((t) => [t.id, t]));
      const formatLinkedTask = (tid: string) => {
        const task = taskById.get(tid);
        return task && task.status !== "running" && !hasAliveCwd(task) ? `${tid}（原工作目录已清理，需改用 dispatch_task 开新任务）` : tid;
      };
      const reusable = taskIds.filter(id => {
        const task = taskById.get(id);
        return task && continuableTask(task, Date.now());
      });
      const lines = [
        `【当前消息在续事项卡片 thread_id=${targetRoot}】`,
        ...(firstUser ? [`- 该卡首问：${firstUser}`] : firstNotice ? [`- 该卡主动提醒：${firstNotice}`] : []),
        ...(carryHistory
          ? ["该卡最近的对话（仅供上下文）：", ...members.filter((m) => m.text.trim()).slice(-10).map(cardHistoryLine)]
          : lastReply ? [`- 该卡最近回复：${lastReply}`] : []),
        `- 已关联任务：${taskIds.length ? taskIds.map(formatLinkedTask).join("、") : busy ? "发送时上一轮仍在处理，先看上一轮结果，避免重复派发" : "尚无"}`,
        ...(reusable.length === 1 ? [`- 若需继续同一项执行，直接 follow_task 到 ${reusable[0]}；普通咨询就在此回答。`] : []),
        ...(shiftTaskIds.length ? [`- 关联定时执行任务：${shiftTaskIds.join("、")}`] : []),
        ...(threadShares.length ? [
          "- 已发布 HTML 分享（修改时默认复用原链接：原任务若仍活跃可 follow_task，否则直接 dispatch_task 并附上原 share_id 原地更新，保持权限与访问码不变；仅明确要求「另出一版 / 保留旧版」才新建）：",
          ...formatShareContextLines(threadShares).map((l) => `  ${l}`),
        ] : []),
      ];
      return { inline: `${lines.join("\n")}\n\n`, context: "", memberIds };
    }
    // 手选模型新开一张卡时没有前文，其他卡的摘要和未读结论留在各自的会话中。
    if (user.engine && !user.engineScope?.startsWith("default:")) return { inline: "", context: "", memberIds: new Set([user.id]) };
    if (busy) return { inline: "", context: "" };
    const cur = currentConversationSlice(filterRoutineShiftNotices(sharedConversationMessages(all))).filter((m) => m.id !== user.id && !m.divider);
    if (!cur.length) return { inline: "", context: "" };
    const { rootOf } = threadParents(cur);
    const cards = new Map<string, { firstUser: string; firstNotice: string; lastReply: string; tasks: Set<string>; lastTs: string }>();
    for (const m of cur) {
      const k = rootOf(m.role === "user" ? m.id : (m.replyTo || m.id));
      let c = cards.get(k);
      if (!c) cards.set(k, (c = { firstUser: "", firstNotice: "", lastReply: "", tasks: new Set(), lastTs: m.ts || "" }));
      if (m.role === "user" && !c.firstUser) c.firstUser = m.text.replace(/\s+/g, " ").trim().slice(0, 80);
      if (m.role === "assistant" && !m.replyTo && !c.firstNotice) {
        const heading = m.shift?.jobName ? `${m.shift.jobName}：${m.text}` : m.text;
        c.firstNotice = heading.replace(/\s+/g, " ").trim().slice(0, 80);
      }
      if (m.role === "assistant" && !m.error && m.text) c.lastReply = m.text.replace(/\s+/g, " ").trim().slice(0, 100);
      if (m.dispatch?.taskId) c.tasks.add(m.dispatch.taskId);
      if ((m.ts || "") > c.lastTs) c.lastTs = m.ts;
    }
    let listSharesForContextFn: ((opts: { threadId?: string; taskIds?: readonly string[]; limit?: number }) => { shareId: string; revision: number }[]) | null = null;
    try { listSharesForContextFn = (await import("./share.ts")).listSharesForContext; } catch { /* best-effort */ }
    const rows = [...cards.entries()]
      .filter(([, c]) => !!c.firstUser || !!c.firstNotice)
      .sort((a, b) => b[1].lastTs.localeCompare(a[1].lastTs))
      .slice(0, 6)
      .map(([tid, c]) => {
        const cardShares = listSharesForContextFn ? listSharesForContextFn({ threadId: tid, taskIds: [...c.tasks], limit: 2 }) : [];
        const shareHint = cardShares.length ? ` | 分享:${cardShares.map((s) => `${s.shareId}(v${s.revision})`).join(",")}` : "";
        const head = c.firstUser ? `首问:${c.firstUser}` : `提醒:${c.firstNotice}`;
        const tail = c.lastReply && (c.firstUser || c.lastReply !== c.firstNotice) ? ` | 最近:${c.lastReply}` : "";
        return `- thread_id=${tid}${c.tasks.size ? ` | 任务:${[...c.tasks].join(",")}` : ""}${shareHint} | ${head}${tail}`;
      });
    if (!rows.length) return { inline: "", context: "" };
    return {
      inline: "",
      context: ["【当前对话卡片（若用户这句话明确是在续其中某一件，调 dispatch_task / ask_user 时传 thread_id，或纯文字回复末尾写 <!-- thread:<thread_id> -->；全新事项勿传）】", ...rows].join("\n"),
    };
  } catch {
    return { inline: "", context: "" };
  }
}

export async function orgMainOutgoing(t: WorkTask, text: string, state: { nativeRef: string | null; busy: boolean }, root = DATA, instructions = orgMainInstructions, user?: AssistantMsg): Promise<{ text: string; commit: () => void }> {
  if (/^\/\S/.test(text.trim())) return { text, commit: () => {} };
  const hints = await buildThreadHints(root, user, state.nativeRef, state.busy);
  const bodyText = `${hints.inline}${wrapMessageQuote(user?.quote)}${text}`;
  if (state.busy) return { text: bodyText, commit: () => {} };
  const name = assistantName(), body = instructions(name);
  const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16);
  const fresh = !state.nativeRef || t.mainMemoryHash !== hash;
  const cardOnly = !!user?.threadId || !!hints.memberIds;
  const unread = unreadReports(t.id, root).filter((r) => !cardOnly ||
    (r.userMsgId && hints.memberIds?.has(r.userMsgId)) || (r.threadId && hints.memberIds?.has(r.threadId)));
  if (!fresh && !unread.length && !hints.context) return { text: bodyText, commit: () => {} };
  const carry = fresh && !state.nativeRef && !cardOnly ? await recentCarryOverDigest(root) : "";
  const parts = [...(fresh ? [body] : []), ...(carry ? [carry] : []), reportsBlock(unread), ...(hints.context ? [hints.context] : [])].filter(Boolean);
  return {
    text: wrapRoleContext({ id: "org-main", name, projects: [] }, parts.join("\n\n")) + bodyText,
    commit: () => {
      if (fresh) deps.updateTask(t.id, { mainMemoryHash: hash });
      if (unread.length) appendLedger({ ev: "read", ids: unread.map((r) => r.id), at: new Date().toISOString() }, root);
    },
  };
}

// ---- 登记（模块加载时；/mcp/agent 的 tools/list、tools/call 读注册表） ----
const RO = { readOnlyHint: true };
registerAgentTool({ name: "list_roles", kinds: ["org-main"], annotations: RO, inputSchema: { type: "object", properties: {}, additionalProperties: false },
  description: "列出在岗角色的 id、名字、类型、项目、目录、描述和在办任务。需要确定执行角色时查询，role 只能用这里的 id。已知同一事项的 task_id 时直接 follow_task。",
  handler: (c) => listRolesTool(c) });
registerAgentTool({ name: "list_tasks", kinds: ["org-main"], annotations: RO, inputSchema: { type: "object", properties: { role: { type: "string", description: "只看这个角色的（list_roles 里的 id）；不填看全部" } }, additionalProperties: false },
  description: "列出最近的任务（在办和最近 7 天，新的在前）：task_id、标题、角色、项目、分支、状态（进行中 / 等用户批准 / 空闲 / 流水线状态…）、started_at 及最近轮次时间 last_turn_at / ended_at（可区分定时初轮与后续人工追问轮）。用户说「刚才那个」「那个任务」时先调它找 task_id。",
  handler: (c, a) => listTasksTool(c, a.role) });
registerAgentTool({ name: "propose_role", kinds: ["org-main"],
  inputSchema: { type: "object", properties: {
    kind: { type: "string", enum: ["domain", "owner"] }, name: { type: "string", maxLength: 30 }, description: { type: "string", maxLength: 200 },
    scope: { type: "string", enum: ["work", "private"] }, dispatch: { type: "boolean" }, project_dir: { type: "string" },
  }, required: ["kind", "name", "description", "dispatch"], additionalProperties: false },
  description: "只提交一份待确认的角色建议，不创建角色、不派活。仅确有长期缺口、用户明确要建，或用户在候选里选择「都不合适，建新角色」时调用。领域角色用 domain，scope 不明则省略；明确的 Git 仓库 Owner 用 owner，project_dir 必须是已知的授权仓库路径。dispatch=true 给创建并交办/只做这次的选项；只要建角色用 false。调用后结束本轮，等用户点卡。",
  handler: (c, a) => proposeRoleTool(c, a) });
registerAgentTool({ name: "dispatch_task", kinds: ["org-main"],
  inputSchema: { type: "object", properties: {
    role: { type: "string", description: "接活的角色 id（list_roles 原样照抄；Day-1 尚无角色时可传 'none' 配合 dir 直接执行）" },
    dir: { type: "string", description: "可选：工作目录绝对路径（role='none' 开箱直跑或覆盖角色默认目录时使用）" },
    instruction: { type: "string", description: "写给角色的任务说明：背景、要做到什么、怎么算做完。对方看不到你们的对话。上限 16000 字" },
    separate_reason: { type: "string", description: "同一话题同角色已有可续任务，确需独立并行、不同工作区或用户明确要求另开时才填具体理由。普通补充用 follow_task。" },
    verbatim: { type: "boolean", description: "true = 把用户这一轮的原话一字不改转过去（长材料用它，不要概括），instruction 可省略" },
    engine: { type: "string", enum: ["agy", "claude", "codex"], description: "可选：单次显式指定执行引擎（覆盖全局活跃档位与角色默认；未指定时自动跟随当前活跃引擎）" },
    model: { type: "string", description: "可选：单次显式指定模型（如 opus / sonnet / gemini-4-carbon / gpt-5.6-sol）" },
    effort: { type: "string", description: "可选：单次显式指定思考深度（low / medium / high / xhigh / max）" },
    thread_id: { type: "string", description: "可选：当用户这句话是在续【当前对话卡片】里某张已有卡片（如先讨论完方案、现在拍板说「修 / 可以开始改」）时，填入对应的 thread_id，使任务与结论归入原卡片；新事项不填" },
  }, additionalProperties: false },
  description: "仅在确需角色执行且无可续任务时开新任务。问答与已授权的只读查询直接完成，耗时长也不另派。同一事项用 follow_task。Git 仓库开 worktree，权限按派发默认值，用户本轮附图自动转交。立即返回 task_id，结论直接显示，请勿轮询。",
  handler: (c, a) => dispatchTaskTool(c, a) });
registerAgentTool({ name: "follow_task", kinds: ["org-main"],
  inputSchema: { type: "object", properties: {
    task_id: { type: "string", description: "已有任务的 id（list_tasks / list_roles 原样照抄）" },
    message: { type: "string", description: "追加给它的话，上限 16000 字" },
    verbatim: { type: "boolean", description: "true = 把用户这一轮的原话一字不改转过去，message 可省略" },
  }, required: ["task_id"], additionalProperties: false },
  description: "把一句话追加到当前在办或当天刚结束的近期同一任务（用户明确在跟进刚才那个任务：「刚才那个再加个测试」「改一下刚才的 HTML 页面」）。跨天已结束的历史会话、或工作目录已清理的任务请改用 dispatch_task 开新任务，不要硬塞回旧会话。对方在忙就排队；流水线任务从「修改」重新走，已上线的不能再改（开新任务）。立刻返回，结论直接显示给用户，不要轮询。",
  handler: (c, a) => followTaskTool(c, a) });

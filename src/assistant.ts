// 主助手「Ownward」（桌面端改版二期，2026-10-29 用户拍板）：一个大总管。
// 你说一句话，它判断交给哪个角色——直接派新任务，或者把话追加到那个角色已有的会话里；只有拿不准找谁才出一张
// 选角色的卡问你。它自己不干活：不读代码、不改文件、不回答专业问题（那是角色的事），也不碰心跳和日报（留在今日页）。
//
// 决策规则在 prompts/assistant.md（行为即配置，整段塞进 llmJson 的提示词）；模型只给出「交给谁、说什么」，
// 角色 / 任务 id 一律回到这里按白名单校验，对不上就降级成问人——模型编出来的 id 不许落成真实动作。
// 派任务走 dispatchTask（与 /api/work 同一道 allowedRoots 闸，权限档跟随派发默认值，和网页「新建」表单一样）。
// 长材料（> LONG_TEXT 字）不拒收：分派引擎只看节选决定交给谁，原文一字不改完整交给角色（2026-11-05 用户点名：让人先去角色里发太麻烦）。
//
// 对话记录 data/assistant/thread.jsonl：只追加，一行一条，坏行跳过。规则 9：每句话都要有下文——
// 派出去了、问你了、失败了说为什么；daemon 重启丢了在途的那句，读的时候标成 orphan 让你重发，不装作没发生过。
// 派出去的活做完，结论带回这条对话（sweepAssistantReports）：大总管要能回话，不能让人挨个点进子会话看。
// 只带派出去那件事的第一轮结论；人在子会话里接着聊的不再转发，那是另一段对话。
//
// 2026-11-06 多角色编排阶段 1：默认（assistant.mode = "session"）不再一次性 llmJson 分派，而是把这句话发进长期存在的
// Ownward 主会话（org-main.ts，clientMutationId = assistant:<这句 id>、solo 独占一帧）。它自己查 vault 记忆、问角色、派活；
// 这一轮到终态后 sweepOrgMainTurns 把最后一句和这一轮的派发卡投影回这条对话（判定同 command-report.ts），派出去的任务结论
// 走主会话台账（role-main.ts sweepRequests → reported）投影回来。主会话起不来（Runner 不在、建不出来）就走下面的老路径
// （prompts/assistant-simple.md + llmJson），那条回话标 mode: "simple"；assistant.mode = "simple" 整体用老路径。
//
// 一句话从哪来，回话就回到哪：工作台 / App 来的看对话记录；飞书私聊来的（origin.kind = lark，lark-assistant.ts 收的）
// 每条回话（派了 / 追加了 / 选角色卡 / 直接回答 / 失败 / 带回的结论）都再发回那个私聊——append 落盘后统一经 deliver 送出。
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA, cfg, ensureDir, log, ROOT } from "./util.ts";
import { listRoles } from "./roles.ts";
import { dispatchEngine, dispatchTask, loadTasks, updateTask } from "./dispatch.ts";
import { LOST_AFTER_MS, NO_CONCLUSION, judgeCommand, realCommandDeps, type CommandDeps, type CommandOutcome } from "./command-report.ts";
import { readLedger, type MainRequest } from "./agent-mcp.ts";
import { askAnswerText, askFallbackText, asksFile, readAsks, validatePicks, type AskPick, type AskQuestion, type AskRecord } from "./ask-ledger.ts";
import type { WorkTask } from "./dispatch.ts";
import { clearManualUnread, invalidateWorkItemsCache, notifyWorkChanged } from "./work-items.ts";
import { IMAGE_TYPES, validateImageInputs } from "./image-input.ts";
import { listUploads, sealUploadScope, uploadScopeDir, uploadTrailer, type StagedUpload } from "./session-uploads.ts";
import { assistantName } from "./assistant-name.ts";
import { assistantCardRoute } from "./notify-target.ts";
import type { NotifyOptions } from "./notify.ts";
import { defaultCodexModel } from "./session-options.ts";
import { roleEngineOf, type RoleProviderId } from "./role-engine.ts";
import { orgDraftDefault, orgMainTask, orgReplyEngine } from "./org-main.ts";
import { canReplyWithQuote, matchesQuote, parseMessageQuote, QUOTE_LIMIT, QUOTE_MISMATCH, QUOTE_TEXT_REQUIRED, wrapMessageQuote, type MessageQuote } from "./message-quote.ts";
import { threadParents } from "./assistant-thread-parents.ts";
export { threadParents } from "./assistant-thread-parents.ts";
import { assistantControlTarget, assistantMessageId, assistantBindingFor, assistantSessionBindings, assistantTurnControls, type AssistantControlRequest, type AssistantTurnControl } from "./assistant-control.ts";
import { SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
import { getBreakerIncident } from "./heartbeat-breaker.ts";
import { isArchived } from "./archived-sessions.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { roleProposal, roleProposalText, sweepRoleProposals, type RoleProposalView } from "./role-proposals.ts";
import { reconcileArchivedThreads } from "./archive-sync.ts";
export { assistantName };

export interface AssistantDispatch { taskId: string; roleId?: string; roleName?: string; project?: string; mode: "new" | "follow"; /** 追加那句话的命令身份。新任务固定是 dispatch:<任务 id>，不用记 */ mutationId?: string;
  /** Ownward 主会话派的（data/roles/main-requests.jsonl 的请求 id）：结论从那份台账投影回来，不再自己判一遍 */ requestId?: string }
export interface AssistantAsk { options: { roleId: string; name: string; why?: string }[]; instruction: string }
/** 这句话从哪来的（没有 = 工作台 / App）。目前只有飞书私聊：chatId 是回话要发回的会话，messageId 是那条消息 */
export interface AssistantOrigin { kind: "lark"; chatId: string; messageId: string; botId?: string; profile?: string }
export interface AssistantEngine { provider: RoleProviderId; model?: string; effort?: string }
/** HTTP 输入只提取 provider/model/effort 三个字段，并复用会话创建时的组合校验。 */
export function assistantEngine(raw: unknown): AssistantEngine | undefined {
  if (raw === undefined) return undefined;
  const value = raw as Partial<Record<keyof AssistantEngine, unknown>> | null;
  if (!value || typeof value.provider !== "string" || !value.provider.trim()
      || (value.model !== undefined && typeof value.model !== "string")
      || (value.effort !== undefined && typeof value.effort !== "string")) throw new Error("本次发送的引擎配置无效");
  const provider = value.provider.trim();
  const effort = typeof value.effort === "string" ? value.effort.trim() : undefined;
  const model = (typeof value.model === "string" && value.model.trim()) || (provider === "codex" && effort ? defaultCodexModel(cfg.llm?.codexModel) : undefined);
  const { providerId, ...options } = roleEngineOf({ engine: provider, model, effort });
  return { provider: providerId, ...options };
}
/** daemon 侧支持一次性 `-p` JSON 决策的后端（llm.ts 的 LlmEngine）；pi 仅作 Runner 会话引擎，不走 daemon 决策调用 */
const DAEMON_BACKENDS: readonly string[] = ["claude", "codex", "codebuddy", "agy"];
const isDaemonBackend = (provider: string): provider is "claude" | "codex" | "codebuddy" | "agy" => DAEMON_BACKENDS.includes(provider);
export interface AssistantMsg {
  engineScope?: string;       // 默认档共享 default:<日期>；重发和作答沿用原消息的路由键
  engine?: AssistantEngine;   // 只绑定这一句；队列、重试和模型工具按消息身份取值
  id: string;
  role: "user" | "assistant";
  text: string;
  ts: string;
  quote?: MessageQuote;
  cid?: string;               // 客户端去重键：同一句话重试不重复处理
  origin?: AssistantOrigin;   // user 那句从哪来；主助手对它的回话也发回那里（deliver）
  replyTo?: string;           // assistant 回应的是哪句 user
  /** 归属哪件事（根锚点 id：根 user.id 或系统/主助手主动发出的独立消息 id）。首问不带；续聊（点卡片「接着说」、答 ask_user、追加同 taskId、主会话识别续接）指向根锚点 id */
  threadId?: string;
  isolated?: true;           // 用户显式新建的独立会话。每一轮持久化，恢复/重试时仍按根 id 找 Runner。
  dispatch?: AssistantDispatch;
  ask?: AssistantAsk;
  resolves?: string;          // 回应的是哪张选角色卡（点了某个角色之后派出去的那条）
  error?: boolean;
  /** Runner never received this input. The original message and any attachments remain in the thread. */
  delivery?: "withdrawn" | "breaker-rejected" | "engine-rejected";
  resendOf?: string;          // 同一话题人工重发的原消息 id（明确拒收或没有回话）
  reportFor?: string;         // 这是哪条派发的结果（一条派发只带回一次）
  report?: AssistantReport;
  /** user 那句附的图：字节落 data/assistant/images/<file>，这里只记文件名。派发 / 追加 / 选角色后派发时原样转给角色 */
  images?: AssistantImage[];
  /** user 那句附的文件：落盘在 data/uploads/<uploadScope>/，这里只记 scope 与文件清单。派发 / 追加 / 重发时一并授权并附路径 */
  uploadScope?: string;
  uploads?: AssistantUpload[];
  /** 这条回话走的是老路径（llmJson 分派），因为 Ownward 主会话这次用不了。主会话正常回的不带 */
  mode?: "simple";
  /** 主会话 ask_user 的卡（ask-ledger.ts）：text 是纯文本兜底（移动端不认识这个字段，照旧画正文）。answer 只在 /api/assistant 投影时补上 */
  askUser?: AssistantAskUser;
  /** 角色建议的实时状态由服务端按原消息查表，线程只保存初次投影。 */
  roleProposal?: RoleProposalView;
  /** user 那句是在回答哪张 ask_user 卡（卡上点「提交」发的）：一张卡只认第一次，重复提交回原来那句 */
  answers?: { askId: string; picks: AskPick[] };
  /** 「新对话」分隔线（assistantNew）：主会话在这里丢了上下文重开。text 是给不认识这个字段的客户端（移动端）看的兜底 */
  divider?: true;
  /** 由 Shift 定时任务主动冒泡到主助手的通知元数据（仅异常/告警/自动暂停或显式 main 模式写入） */
  shift?: AssistantShiftMeta;
}
export interface AssistantShiftMeta {
  jobId: string;
  jobName?: string;
  taskId?: string;
  status: "error" | "alert" | "auto_paused" | "ok";
}
export interface AssistantAskUser { id: string; questions: AskQuestion[]; modelInput: true; answer?: { msgId: string; ts: string; picks: AskPick[] } }
export interface AssistantImage { file: string; mediaType: string }
export interface AssistantUpload { name: string; bytes: number }
export interface AssistantReport { taskId: string; roleName?: string; project?: string; outcome: CommandOutcome; truncated?: boolean }

/** 模型的决定（未校验）。只认这四种动作 */
export interface RawDecision { action?: unknown; roleId?: unknown; taskId?: unknown; threadId?: unknown; instruction?: unknown; options?: unknown; reply?: unknown }
export interface RoleBrief { id: string; name: string; type?: string; origin?: string; primaryProject?: string; projects?: string[]; dir?: string; description?: string }
export interface TaskBrief { id: string; title: string; roleId?: string; roleName?: string; project?: string; status?: string; startedAt?: string }
export type Plan =
  | { kind: "dispatch"; role: RoleBrief; instruction: string; reply: string; threadId?: string }
  | { kind: "follow"; task: TaskBrief; instruction: string; reply: string; threadId?: string }
  | { kind: "ask"; options: { roleId: string; name: string; why?: string }[]; instruction: string; reply: string; threadId?: string }
  | { kind: "reply"; reply: string; threadId?: string };

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * 纯函数：把模型的决定校验成可执行的计划。角色 / 任务 id 只认上下文里给出的；对不上就降级：
 * 派给不存在的角色 → 问人（拿上下文里的候选）；追问不存在的任务 → 当新任务派给模型选的角色（还对不上就问人）。
 * instruction 为空就用用户原话——宁可原样转交，也不让「派出去一个空任务」发生。
 */
export function planFromDecision(raw: RawDecision | null, ctx: { roles: RoleBrief[]; tasks: TaskBrief[]; userText: string; threadIds?: ReadonlySet<string> }): Plan {
  const userText = ctx.userText.trim();
  const instruction = str(raw?.instruction, MAX_TEXT) || userText;
  const reply = str(raw?.reply, 200);
  const rawTid = str(raw?.threadId, 80);
  const threadExtra = rawTid && ctx.threadIds?.has(rawTid) ? { threadId: rawTid } : {};
  const roleOf = (id: unknown) => ctx.roles.find((r) => r.id === id);
  const fallbackAsk = (why: string): Plan => ({
    kind: "ask", instruction, reply: reply || why, ...threadExtra,
    options: ctx.roles.slice(0, 4).map((r) => ({ roleId: r.id, name: r.name })),
  });
  const action = raw?.action;
  if (action === "reply") return { kind: "reply", reply: reply || "收到。", ...threadExtra };
  if (action === "follow_up") {
    const task = ctx.tasks.find((t) => t.id === raw?.taskId);
    if (task) return { kind: "follow", task, instruction, reply, ...threadExtra };
    const role = roleOf(raw?.roleId);
    return role ? { kind: "dispatch", role, instruction, reply, ...threadExtra } : fallbackAsk("没对上你说的那个任务，交给谁？");
  }
  if (action === "ask") {
    const opts = (Array.isArray(raw?.options) ? raw!.options as any[] : [])
      .map((o) => ({ role: roleOf(o?.roleId), why: str(o?.why, 80) }))
      .filter((o): o is { role: RoleBrief; why: string } => !!o.role)
      .filter((o, i, all) => all.findIndex((x) => x.role.id === o.role.id) === i)
      .slice(0, 4)
      .map((o) => ({ roleId: o.role.id, name: o.role.name, ...(o.why ? { why: o.why } : {}) }));
    return opts.length ? { kind: "ask", options: opts, instruction, reply: reply || "这件事交给谁？", ...threadExtra } : fallbackAsk("这件事交给谁？");
  }
  // dispatch（缺省）
  const role = roleOf(raw?.roleId);
  if (role) return { kind: "dispatch", role, instruction, reply, ...threadExtra };
  return fallbackAsk(raw ? "没拿准交给谁，你选一个：" : "分派引擎这次没给出结果，你直接选交给谁：");
}

/** 交给角色的话是不是模型改写过的。改写过的就不是人的原话：任务要打 modelInput，t.task 和收割条目不算人的决策证据（红线 4）。
 *  原样转交的不算（instruction 为空时用的就是用户原话） */
export function isModelWritten(instruction: string, userText: string | undefined): boolean {
  return instruction.trim() !== (userText ?? "").trim();
}

/** 纯函数：读出来的消息 + 在途集合 → 给前端的状态。orphan = 有 user 没下文、也不在处理中（daemon 重启丢了） */
export function threadState(msgs: AssistantMsg[], pending: Set<string>) {
  const answered = new Set(msgs.filter((m) => m.role === "assistant" && m.replyTo).map((m) => m.replyTo!));
  // 已人工重发的孤立消息由新一轮承接，失败仍留在新一轮，不重复提示原消息。
  for (const m of msgs) if (m.role === "user" && m.resendOf) answered.add(m.resendOf);
  const resolved = new Set(msgs.filter((m) => m.resolves).map((m) => m.resolves!));
  return {
    messages: msgs,
    busy: msgs.filter((m) => m.role === "user" && pending.has(m.id)).map((m) => m.id),
    orphans: msgs.filter((m) => m.role === "user" && !answered.has(m.id) && !pending.has(m.id)).map((m) => m.id),
    resolvedAsks: [...resolved],
  };
}

export function parseThread(raw: string): AssistantMsg[] {
  const out: AssistantMsg[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m.id === "string" && (m.role === "user" || m.role === "assistant") && typeof m.text === "string") out.push(m);
    } catch { /* 坏行跳过：一行写坏不该让整段对话读不出来 */ }
  }
  return out;
}

/** 这条消息能否作为主对话一张事卡的根锚点：用户的首问，或由系统/主助手主动发出的独立消息（无 replyTo、非分隔线） */
export const isThreadAnchorMsg = (m: Pick<AssistantMsg, "role" | "divider" | "replyTo">): boolean =>
  !m.divider && (m.role === "user" || (m.role === "assistant" && !m.replyTo));

/** 校验并归一候选 threadId 到真实存在的根锚点（根 user.id 或主动发出的独立 assistant 提醒 id）；不存在或等于自身（excludeUserId）则返回 undefined */
export function resolveThreadRoot(all: readonly AssistantMsg[], targetId: string | undefined, excludeUserId?: string): string | undefined {
  const tid = typeof targetId === "string" ? targetId.trim() : "";
  if (!tid) return undefined;
  const hit = all.find((m) => !m.divider && m.id === tid) ?? all.find(m => m.askUser?.id === tid);
  if (!hit) return undefined;
  const turnKey = hit.role === "user" ? hit.id : (hit.replyTo || hit.id);
  if (!turnKey || !all.some((m) => isThreadAnchorMsg(m) && m.id === turnKey)) return undefined;
  const root = threadParents(all).rootOf(turnKey);
  if (!root || root === excludeUserId || !all.some((m) => isThreadAnchorMsg(m) && m.id === root)) return undefined;
  return root;
}

/** 续聊同一张卡片且用户未显式换引擎时，沿用该卡最近一次专属引擎绑定（不覆盖 default:<日期> 共享会话） */
export function threadInheritedEngine(all: readonly AssistantMsg[], threadId: string): Pick<AssistantMsg, "engine" | "engineScope"> | null {
  const { rootOf } = threadParents(all);
  const targetRoot = rootOf(threadId);
  const prev = all.findLast((m) => !m.divider && m.role === "user" && rootOf(m.id) === targetRoot);
  if (!prev?.engine || prev.engineScope?.startsWith("default:")) return null;
  return { engine: prev.engine, engineScope: prev.engineScope || prev.threadId || prev.id };
}

/** 和 assistantSend 普通发送共用绑定顺序。无 threadId 时预览独立新话题。 */
function defaultTurnBinding(all: readonly AssistantMsg[], threadId: string | undefined, isolated: boolean): Pick<AssistantMsg, "engine" | "engineScope"> {
  const inherited = threadId ? threadInheritedEngine(all, threadId) : null;
  if (inherited) return inherited;
  if (sessionModeConfigured()) return isolated ? {} : orgDraftDefault();
  return cfg.activeEngine?.provider ? { engine: assistantEngine(cfg.activeEngine) } : {};
}

export function assistantReplyEngine(messages: readonly AssistantMsg[] = [], threadId?: string): AssistantEngine | undefined {
  try {
    const root = threadId ? resolveThreadRoot(messages, threadId) : undefined;
    if (threadId && !root) return undefined;
    const isolated = !root || !!messages.find(m => m.id === root)?.isolated;
    const binding = defaultTurnBinding(messages, root, isolated);
    if (!sessionModeConfigured()) return binding.engine;
    return orgReplyEngine(root ? { id: root, threadId: root, ...(isolated && { isolated: true }), ...binding } : undefined);
  } catch {
    // 缺配置或模型已下线时不猜读数，也不能阻断 /api/state 和会话历史。
    return undefined;
  }
}

/** 老客户端的默认会话仍可复用历史，但不把独立会话当成背景或自动归并的候选。 */
export function sharedConversationMessages(all: readonly AssistantMsg[]): AssistantMsg[] {
  const isolated = new Set(all.filter(m => m.isolated).map(m => m.id));
  return all.filter(m => !m.isolated && !isolated.has(m.replyTo || "") && !isolated.has(m.threadId || ""));
}

/** 当前这段对话（最后一条分隔线之后，加上分隔线后有新结论带进来的旧事项）里的消息子集 */
export function currentConversationSlice(all: readonly AssistantMsg[]): AssistantMsg[] {
  let at = -1;
  for (let i = all.length - 1; i >= 0; i--) if (all[i].divider) { at = i; break; }
  if (at < 0) return [...all];
  const pre = all.slice(0, at), after = all.slice(at + 1);
  const { rootOf } = threadParents(pre);
  const wantedRoots = new Set<string>();
  for (const m of after) {
    const ref = m.replyTo || m.threadId;
    if (ref && pre.some((p) => p.id === ref || p.replyTo === ref)) wantedRoots.add(rootOf(ref));
  }
  if (!wantedRoots.size) return after;
  const pulled = pre.filter((m) => {
    if (m.divider || m.report) return false;
    const k = m.role === "user" ? m.id : (m.replyTo || m.id);
    return wantedRoots.has(rootOf(k));
  });
  return [...pulled, ...after];
}

/** 只认当前对话段里的事项根（防主会话把 /new 之后的新话误并进更早对话的旧卡） */
export function resolveCurrentThreadRoot(all: readonly AssistantMsg[], targetId: string | undefined, excludeUserId?: string): string | undefined {
  // 模型给出的归并建议不能改变用户显式选定的会话。首问没有父级。
  const turn = excludeUserId && all.find((m) => m.role === "user" && m.id === excludeUserId);
  if (turn && turn.isolated) return turn.threadId;
  return resolveThreadRoot(currentConversationSlice(sharedConversationMessages(all)), targetId, excludeUserId);
}

const THREAD_TAG_RE = /<!--\s*thread:([A-Za-z0-9-]+)\s*-->/g;
/** 剥离主会话纯文字回复末尾的 <!-- thread:<id> --> 标记，绝不让原始标记漏进界面 */
export function extractThreadTag(raw: string): { text: string; threadId?: string } {
  let last: string | undefined;
  const cleaned = String(raw ?? "").replace(THREAD_TAG_RE, (_m, id: string) => { last = id; return ""; }).trim();
  return { text: cleaned, ...(last ? { threadId: last } : {}) };
}

// ---- 派出去的活带回结论 ----
const REPORT_MAX_AGE_MS = 7 * 24 * 3600_000;

// ---- 附图 ----
// 主助手自己不看图（分派引擎是纯文本），图是给接手角色的：收的时候按 image-input 同一套判据校验、落盘，
// 派发 / 追加时再读出来塞进那个会话的首轮。线程里只记文件名，jsonl 不塞 base64。
const imagesDir = (root = DATA) => join(root, "assistant", "images");
const IMAGE_FILE = /^[a-z0-9]+-[a-z0-9]+-[0-5]\.(?:png|jpg|webp|gif)$/;
export function saveAssistantImages(msgId: string, raw: unknown, root = DATA): { ok: true; images: AssistantImage[] } | { ok: false; msg: string } {
  const v = validateImageInputs(raw);
  if ("msg" in v) return { ok: false, msg: v.msg };
  if (!v.images.length) return { ok: true, images: [] };
  ensureDir(imagesDir(root));
  return { ok: true, images: v.images.map((im, i) => { const file = `${msgId}-${i}.${im.ext}`; writeFileSync(join(imagesDir(root), file), im.bin, { mode: 0o600 }); return { file, mediaType: im.mediaType }; }) };
}
/** 读回一句话的附图（给引擎会话首轮用）。读不到就抛：不悄悄少转一张 */
export function loadAssistantImages(m: Pick<AssistantMsg, "images"> | undefined, root = DATA): { media_type: string; data: string }[] {
  return (m?.images ?? []).map((im) => {
    if (!IMAGE_FILE.test(im.file) || !IMAGE_TYPES[im.mediaType]) throw new Error(`附图记录不合法：${im.file}`);
    try { return { media_type: im.mediaType, data: readFileSync(join(imagesDir(root), im.file)).toString("base64") }; }
    catch { throw new Error(`附图 ${im.file} 读不出来了，重发一遍带上图`); }
  });
}
/** /api/assistant/image：工作台对话里画缩略图。只认线程里登记过的文件名 */
export function assistantImageFile(msgId: string, index: number, root = DATA): { path: string; mediaType: string } | null {
  const m = readThread(root).find((x) => x.id === msgId && x.role === "user");
  const im = m?.images?.[index];
  if (!im || !IMAGE_FILE.test(im.file) || !IMAGE_TYPES[im.mediaType]) return null;
  const path = join(imagesDir(root), im.file);
  return existsSync(path) ? { path, mediaType: im.mediaType } : null;
}

// ---- 落盘 ----
const threadFile = (root = DATA) => join(root, "assistant", "thread.jsonl");
const archivedFile = (root = DATA) => join(root, "assistant", "archived.json");
export function readArchivedThreads(root = DATA): Record<string, string> {
  const f = archivedFile(root);
  if (!existsSync(f)) return {};
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof k === "string" && k && typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch { return {}; }
}
export function setThreadArchived(threadId: string, archived = true, root = DATA): { ok: boolean; threadId: string; archived: boolean; archivedAt?: string; msg: string } {
  const id = String(threadId || "").trim();
  if (!id || !/^[\w.:-]{1,128}$/.test(id)) return { ok: false, threadId: id, archived, msg: "无效的卡片 ID" };
  const map = readArchivedThreads(root);
  let archivedAt: string | undefined;
  if (archived) {
    // 取当前时间与该卡片最新消息时间的较大值，避免时钟轻微偏移导致立刻被判为复活
    const all = readThread(root);
    const { rootOf } = threadParents(all);
    let maxTs = now();
    for (const m of all) {
      if (m.divider) continue;
      const k = m.role === "user" ? m.id : m.replyTo || m.id;
      if (rootOf(k) === id && m.ts && m.ts > maxTs) maxTs = m.ts;
    }
    archivedAt = maxTs;
    map[id] = archivedAt;
    try { clearManualUnread([`as:${id}`], root); } catch { /* ignore unread cleanup failure */ }
  } else {
    delete map[id];
  }
  ensureDir(join(root, "assistant"));
  writeFileSync(archivedFile(root), JSON.stringify(map, null, 2) + "\n", { mode: 0o600 });
  invalidateWorkItemsCache();
  notifyWorkChanged("assistant");
  return { ok: true, threadId: id, archived, ...(archivedAt ? { archivedAt } : {}), msg: archived ? "已归档" : "已恢复到工作中" };
}
export function readThread(root = DATA): AssistantMsg[] {
  const f = threadFile(root);
  if (!existsSync(f)) return [];
  try { return parseThread(readFileSync(f, "utf8")); } catch { return []; }
}
function append(m: AssistantMsg, root = DATA): AssistantMsg {
  ensureDir(join(root, "assistant"));
  appendFileSync(threadFile(root), JSON.stringify(m) + "\n", { mode: 0o600 });
  notifyWorkChanged("assistant");   // 看板上的一问 / 派发 / 结论变了：SSE work 节流重推
  return m;
}
/** 供双脑论证内联卡片与 Shift 异常/显式汇报向主助手线程追加通知消息 */
export function appendAssistantNotice(
  text: string,
  root = DATA,
  opts: { error?: boolean; shift?: AssistantShiftMeta } = {},
): AssistantMsg {
  return append({
    id: newId(),
    role: "assistant",
    ts: now(),
    text: String(text || "").trim(),
    ...(opts.error ? { error: true } : {}),
    ...(opts.shift ? { shift: opts.shift } : {}),
  }, root);
}

const ROUTINE_SHIFT_ANNOUNCE_RE = /^###\s*🔔\s*定时播报(?:\s*[·|｜]|\s|$)/;
const ROUTINE_SHIFT_DRAFT_HEAD_RE = /^###\s*📋\s+\S/;
/** 判定历史或存量线程里的常规正常 Shift 播报（含正常报告草稿播报）：
 *  仅在主助手投影侧隐藏（不删除 thread.jsonl 原始记录），保留一切异常/告警/自动暂停卡、显式 main 汇报及用户对话。 */
export function isRoutineShiftNotice(m: AssistantMsg, referencedIds?: ReadonlySet<string>): boolean {
  if (m.role !== "assistant") return false;
  if (m.error || m.divider || m.replyTo || m.threadId || m.dispatch || m.report || m.ask || m.askUser || m.roleProposal) return false;
  if (referencedIds?.has(m.id)) return false;
  if (m.shift) return false;
  const text = String(m.text || "").trim();
  if (!text) return false;
  if (ROUTINE_SHIFT_ANNOUNCE_RE.test(text)) return true;
  if (ROUTINE_SHIFT_DRAFT_HEAD_RE.test(text) && (text.includes("tab=today&draft=") || text.includes("在今日页预览并确认写入"))) {
    return true;
  }
  return false;
}

/** 过滤主助手事项卡视图中无需占位的历史常规定时播报（只读投影过滤，不改写磁盘记录） */
export function filterRoutineShiftNotices(all: readonly AssistantMsg[]): AssistantMsg[] {
  const referenced = new Set<string>();
  for (const m of all) {
    if (m.replyTo) referenced.add(m.replyTo);
    if (m.threadId) referenced.add(m.threadId);
  }
  return all.filter((m) => !isRoutineShiftNotice(m, referenced));
}

const SHIFT_HEADING_PREFIX_RE = /^(?:#{1,6}\s*)?(?:(?:⚠️|⏱️|🔔)\s*)?(?:定时告警|定时异常|定时失败|定时任务已自动暂停|定时任务连续失败（[^）]*）|定时汇报)\s*·\s*(.+)$/;

/** 归一化 Shift 冒泡通知（只读投影，不改写 thread.jsonl）：
 *  1. 历史 status="alert" 记录曾写入 error: true，投影侧剥离 error 避免新老客户端误标红点「出错了」；
 *  2. 若正文首行重复包含「⚠️ 定时告警 · <Shift名>」等前缀标题行，补全缺失的 jobName 并剥离冗余首行。 */
export function normalizeShiftNoticeMessage(m: AssistantMsg): AssistantMsg {
  if (m.role !== "assistant" || !m.shift) return m;
  let next: AssistantMsg | null = null;
  const ensureCopy = () => {
    if (!next) next = { ...m, shift: { ...m.shift! } };
    return next;
  };
  if (m.shift.status === "alert" && m.error) {
    const copy = ensureCopy();
    delete copy.error;
  }
  const raw = String(m.text || "").trim();
  if (raw) {
    const lines = raw.split(/\r?\n/);
    const firstIdx = lines.findIndex((line) => line.trim().length > 0);
    if (firstIdx >= 0) {
      const firstLine = lines[firstIdx]!.trim();
      const match = SHIFT_HEADING_PREFIX_RE.exec(firstLine);
      if (match) {
        const extractedName = match[1]?.trim();
        const rest = lines.slice(firstIdx + 1).join("\n").trim();
        if (extractedName && !m.shift.jobName) {
          ensureCopy().shift!.jobName = extractedName;
        }
        if (rest) {
          ensureCopy().text = rest;
        }
      }
    }
  }
  return next ?? m;
}
const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const now = () => new Date().toISOString();

// ---- 回话送回它来的地方 ----
// 只有带 origin 的那句（飞书私聊来的）才有「回去」这一步；工作台来的看对话记录就够了。origin 由调用方从那句 user 上取，
// 落盘层（append）不碰网络。发送排成一条链、一次一条：选角色卡和它后面的派发卡不能在手机上倒过来；重启补话几十句也不会同时
// 起几十个 lark-cli。失败只记日志、不重试、不阻塞处理链：对话记录里这条已经在了，工作台看得到（规则 10：外发是观测通道，
// 不许为它加重试去和关键路径抢资源）。发什么形状（文字 / 带按钮的卡）由 lark-assistant.ts 决定。
type Outbound = (origin: AssistantOrigin, m: AssistantMsg) => Promise<boolean>;
let outbound: Outbound | null = null;
let outChain: Promise<unknown> = Promise.resolve();
export function useAssistantOutboundForTest(fn: Outbound | null) { outbound = fn; }

/** 为主助手卡片回复 / 提问 / 角色提案 / 结论回报生成直达具体事卡（item=as:<threadId>）的 fyi 通知（不刷屏飞书）。 */
export function buildAssistantCardNotify(m: AssistantMsg, all: readonly AssistantMsg[]): { text: string; opts: NotifyOptions } | null {
  if (m.role !== "assistant" || m.divider) return null;
  if (m.delivery === "withdrawn") return null;
  const { rootOf } = threadParents(all);
  const rawKey = m.replyTo || m.threadId || m.id;
  const threadId = rootOf(rawKey) || rawKey;
  const route = assistantCardRoute(threadId);
  const name = assistantName();
  const snippet = String(m.text || "").replace(/\s+/g, " ").trim().slice(0, 140);
  if (m.askUser) {
    const q = m.askUser.questions?.[0]?.question?.trim() || snippet;
    return {
      text: `❓ ${name} 需要你确认\n${q.slice(0, 140)}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-ask:${m.askUser.id}`, threadId, route },
    };
  }
  if (m.ask) {
    return {
      text: `🧭 ${name} 请你选择角色\n${(m.ask.instruction || snippet).slice(0, 140)}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-ask:${m.id}`, threadId, route },
    };
  }
  if (m.roleProposal) {
    return {
      text: `🧩 ${name} 建议新建角色：${m.roleProposal.name}\n${(m.roleProposal.description || snippet).slice(0, 120)}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-proposal:${m.roleProposal.id}`, threadId, route },
    };
  }
  if (m.report) {
    const icon = m.report.outcome === "done" ? "✅" : "⚠️";
    const who = m.report.roleName || m.report.project || "角色";
    return {
      text: `${icon} ${who} 已回报${snippet ? `\n${snippet}` : ""}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-report:${m.reportFor || m.id}`, threadId, taskId: m.report.taskId, route },
    };
  }
  if (m.shift?.status === "alert") {
    return {
      text: `⚠️ ${m.shift.jobName || name} 定时告警${snippet ? `\n${snippet}` : ""}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-reply:${m.replyTo || m.id}`, threadId, route },
    };
  }
  if (m.error) {
    return {
      text: `⚠️ ${name} 处理异常${snippet ? `\n${snippet}` : ""}`,
      opts: { source: "assistant", level: "fyi", key: `assistant-reply:${m.replyTo || m.id}`, threadId, route },
    };
  }
  if (m.dispatch) return null;
  if (!snippet) return null;
  return {
    text: `💬 ${name} 已回复\n${snippet}`,
    opts: { source: "assistant", level: "fyi", key: `assistant-reply:${m.replyTo || m.id}`, threadId, route },
  };
}

function emitAssistantCardNotify(m: AssistantMsg, root = DATA): void {
  if (root !== DATA || process.env.NODE_ENV === "test") return;
  const payload = buildAssistantCardNotify(m, readThread(root));
  if (!payload) return;
  void import("./notify.ts").then(({ notify }) => notify(payload.text, payload.opts))
    .catch((e) => log(`assistant notify [${m.id}]: ${errText(e)}`));
}

/** 排队发出去；resolve 成「发到了没」。链上前一条失败不影响后一条 */
function sendOut(origin: AssistantOrigin, m: AssistantMsg): Promise<boolean> {
  const p = outChain.then(async () => {
    const send = outbound ?? (await import("./lark-assistant.ts")).deliverToLark;
    return send(origin, m);
  }).catch((e) => { log(`assistant: 回话 ${m.id} 没送回去：${errText(e)}`); return false; });
  outChain = p;
  return p;
}
/** 落盘一条回话，并送回那句 user 来的地方（没有 origin 就只落盘），同时推送可点进对应事卡的通知 */
function reply(m: AssistantMsg, origin: AssistantOrigin | undefined, root = DATA, opts: { silent?: boolean } = {}): AssistantMsg {
  append(m, root);
  if (origin) void sendOut(origin, m);
  if (!opts.silent) emitAssistantCardNotify(m, root);
  return m;
}

/** daemon 启动时调一次：有 origin、却没下文也不在途的那几句——上一代 daemon 重启时丢了在途的处理。
 *  工作台来的 orphan 有「重发」键，手机上没有，所以要发一句回去说清楚（规则 9：每句话都要有下文）。
 *  先发、发到了才记成有下文（下次重启不再重复说）；没发到就原样留着 orphan——工作台上的「重发」键还在，下次重启再试。
 *  工作台来的不管，照旧留着 orphan 让人点重发 */
export async function assistantRecoverOrphans(root = DATA, deps?: CommandDeps): Promise<number> {
  // 还在主会话手里的不是 orphan：先按 bridge 找回来（单测用临时根且不给 deps 时跳过）
  if (deps || root === DATA) { try { await recoverOrgPending(deps ?? await realCommandDeps(root), root); } catch (e) { log(`assistant: 找回主会话在途失败 ${errText(e)}`); } }
  const all = readThread(root);
  let n = 0;
  for (const id of threadState(all, inFlight(root)).orphans) {
    const origin = all.find((m) => m.id === id)?.origin;
    if (!origin) continue;
    const m: AssistantMsg = { id: newId(), role: "assistant", ts: now(), replyTo: id, error: true, text: "Ownward 重启时这句没处理完，请重发一遍。" };
    if (!(await sendOut(origin, m))) { log(`assistant: 重启补话没发到飞书，${id} 留着下次再试`); continue; }
    append(m, root);
    n++;
  }
  return n;
}

// ---- 上下文 ----
export function roleBriefs(): RoleBrief[] {
  return listRoles().filter((r) => r.status === "active" && !r.conflict).map((r) => ({
    id: r.id, name: r.name, type: r.type, origin: (r as any).origin, primaryProject: r.primaryProject,
    projects: ((r as any).projects || []).slice(0, 8), dir: ((r as any).dirs || [])[0],
    description: String((r as any).description || "").replace(/\s+/g, " ").slice(0, 160),
  }));
}
/** 派发已落任务表、但回执尚未落会话的间隙，不能把别的会话的任务当作普通直派。 */
export function simpleTaskFilter(user: AssistantMsg, all: readonly AssistantMsg[], visible: readonly AssistantMsg[]) {
  const visibleTasks = new Set(visible.map(m => m.dispatch?.taskId || m.roleProposal?.taskId));
  const { taskOwner } = threadParents(all);
  return (task: Pick<WorkTask, "id" | "mainRequestId">) =>
    visibleTasks.has(task.id) || (!user.isolated && !user.quote && !task.mainRequestId && !taskOwner.has(task.id));
}

function taskBriefs(allowed: (task: WorkTask) => boolean): TaskBrief[] {
  const repo = new SessionRepository(DATA);
  const cwdAlive = (t: WorkTask) => {
    const cwd = repo.getByTaskId(t.id)?.cwd || t.cwd;
    if (!cwd) return true;
    try { return statSync(cwd).isDirectory(); } catch { return false; }
  };
  return loadTasks()
    .filter((t) => allowed(t) && t.engine && t.kind !== "routine" && t.kind !== "evolve" && t.kind !== "role-main" && t.kind !== "org-main" && !isArchived(t.id, Date.parse(t.endedAt || t.startedAt) || 0) && (t.status === "running" || cwdAlive(t)))
    .slice(-25).reverse().map((t) => ({
      id: t.id, title: String(t.title || t.task || "").split("\n")[0].slice(0, 80), roleId: (t as any).roleId, roleName: (t as any).roleName,
      project: t.project, status: t.status, startedAt: t.startedAt,
    }));
}
function rules(): string {
  try { return readFileSync(join(ROOT, "prompts", "assistant-simple.md"), "utf8"); }
  catch { return "你是分派助手：输出严格 JSON {action, roleId, taskId, instruction, options, reply}。"; }
}

// ---- 处理一句话 ----
const pending = new Set<string>();
// 同一会话的后一句可能依赖前一句的派发。独立会话互不等待，旧客户端继续共用一条队列。
const chains = new Map<string, Promise<void>>();

// 发给了 Ownward 主会话、还没有回话的那几句（按数据根分开，单测用临时根）。handle 发完就返回了，命令还在跑：
// threadState 的 busy 靠它，不然这一轮跑多久，界面就把这句画成 orphan 多久。daemon 重启后由 recoverOrgPending 按 bridge 找回来
const orgPending = new Map<string, Set<string>>();
const orgSet = (root: string) => { let x = orgPending.get(root); if (!x) orgPending.set(root, x = new Set()); return x; };
const orgRecovered = new Set<string>();
/** 在途 = 老路径正在处理的 + 发给了主会话还没下文的 */
const inFlight = (root = DATA) => new Set([...(root === DATA ? pending : []), ...orgSet(root)]);
/** 上一次发给主会话失败的原因；发成功就清掉。assistantState().mode 据此报实际生效的路径 */
let orgFailure: string | null = null;
/** 主助手走主会话吗：配置成 simple 时不走主会话 */
export const sessionModeConfigured = (c: { assistant?: { mode?: unknown } } = cfg) => c.assistant?.mode !== "simple";

/** 正在处理的句数（内存态，不落盘）：看板 tick 的便宜签名用 */
export function assistantPendingCount(): number { return inFlight().size; }

/** 超过这个长度的话算「长材料」：引擎只看节选，指令按原文照转 */
export const LONG_TEXT = 4000;
/** 一句话的硬上限（只防误贴整本文档把线程文件撑爆：thread.jsonl 一行存全文，每次读都整文件解析） */
export const MAX_TEXT = 50_000;
/** 给分派引擎看的那份：长材料只给头尾节选 + 说明，省额度也防引擎把原文改写成另一篇 */
export function plannerView(text: string): string {
  if (text.length <= LONG_TEXT) return text;
  return `${text.slice(0, 2500)}\n……（中间略）……\n${text.slice(-500)}\n\n（以上是节选；原文共 ${text.length} 字，会一字不改完整交给角色。你只需决定交给谁 / 追加到哪个任务，instruction 写「原文照转」即可，不要改写、不要概括。）`;
}
/** 长材料的指令一律用原文：引擎只负责选人，不许替人改稿（也就不算 modelWritten） */
export function verbatimForLong(plan: Plan, text: string): Plan {
  if (text.length <= LONG_TEXT) return plan;
  return plan.kind === "dispatch" || plan.kind === "follow" || plan.kind === "ask" ? { ...plan, instruction: text } : plan;
}

/** 发给界面 / SSE 的消息正文最多这么长：全文留在线程文件和交给角色的指令里，页面上超长的只看开头（评审 W10-S HIGH：别让一句 5 万字把 /api/assistant 与 work 事件撑成几 MB） */
export const PAYLOAD_TEXT = QUOTE_LIMIT;
export function clipPayloadText(text: string): string {
  if (text.length <= PAYLOAD_TEXT) return text;
  return `${text.slice(0, PAYLOAD_TEXT).replace(/[\uD800-\uDBFF]$/, "")}\n…（原文共 ${text.length} 字，已完整交给角色，这里只显示开头）`;
}
export function clipPayload(m: AssistantMsg): AssistantMsg {
  const text = clipPayloadText(m.text);
  const ask = m.ask && m.ask.instruction.length > PAYLOAD_TEXT ? { ...m.ask, instruction: clipPayloadText(m.ask.instruction) } : m.ask;
  return text === m.text && ask === m.ask ? m : { ...m, text, ...(ask ? { ask } : {}) };
}
/** 「重发」要发的是线程里那句的原文，不是界面上截短的那份（clipPayload 之后最多 PAYLOAD_TEXT 字 + 一句说明）。
 *  resendOf = 那句 user 的 id，找得到就用它存下的全文，忽略客户端带来的正文；
 *  老版本 App 不带 resendOf、只会把截短版原样回传：正文恰好等于某句 user 的截短版时换回原文（逐字相等才换，正常输入碰不上） */
export function textForSend(text: string, resendOf?: string, root = DATA): string {
  const t = String(text || "").trim();
  if (!resendOf && t.length <= PAYLOAD_TEXT) return t;   // 绝大多数：不是重发、也不可能是截短版，不读线程
  const users = readThread(root).filter((m) => m.role === "user");
  const own = resendOf ? users.find((m) => m.id === resendOf) : undefined;
  if (own) return own.text;
  if (t.length <= PAYLOAD_TEXT) return t;
  return users.findLast((m) => m.text.length > PAYLOAD_TEXT && clipPayloadText(m.text) === t)?.text ?? t;
}
/** 保留末尾 limit 条消息，并补回窗口内消息通过 replyTo / threadId / reportFor / resolves / answers 引用的更早根锚点，防止老事卡续聊撕裂。 */
export function sliceWindowWithAnchors(visible: readonly AssistantMsg[], limit: number, extraIds?: ReadonlySet<string>): AssistantMsg[] {
  if (limit <= 0 || visible.length <= limit) return [...visible];
  const cut = visible.length - limit;
  const head = visible.slice(0, cut);
  const tail = visible.slice(cut);
  const byId = new Map(head.map((m) => [m.id, m] as const));
  const askOwner = new Map<string, string>();
  for (const m of head) {
    if (m.askUser?.id && !askOwner.has(m.askUser.id)) askOwner.set(m.askUser.id, m.threadId || m.replyTo || m.id);
  }
  const { rootOf } = threadParents(head);
  const wantedRoots = new Set<string>();
  const addRef = (ref: string | undefined) => {
    if (!ref || !byId.has(ref)) return;
    const msg = byId.get(ref)!;
    const key = msg.role === "user" ? msg.id : (msg.replyTo || msg.id);
    wantedRoots.add(rootOf(key));
    wantedRoots.add(ref);
  };
  if (extraIds) for (const id of extraIds) addRef(id);
  for (const m of tail) {
    addRef(m.threadId);
    addRef(m.replyTo);
    addRef(m.reportFor);
    addRef(m.resolves);
    if (m.answers?.askId) addRef(askOwner.get(m.answers.askId));
  }
  if (!wantedRoots.size) return tail;
  const pulled = head.filter((m) => {
    if (m.divider) return false;
    if (wantedRoots.has(m.id)) return true;
    const key = m.role === "user" ? m.id : (m.replyTo || m.id);
    return wantedRoots.has(rootOf(key));
  });
  return [...pulled, ...tail];
}

/** 从全量对话定位话题，不能先截最近 200 条再找。与工作投影共用归并规则，保留原消息顺序。 */
function focusedMessages(visible: AssistantMsg[], threadId: string): AssistantMsg[] {
  const { rootOf } = threadParents(visible);
  const turn = (m: AssistantMsg) => m.role === "user" ? m.id : (m.replyTo || m.id);
  const target = visible.find((m) => !m.divider && m.id === threadId) ?? visible.find(m => m.askUser?.id === threadId);
  if (!target) return [];
  const key = rootOf(turn(target));
  return visible.filter((m) => !m.divider && rootOf(turn(m)) === key);
}

function archiveProjection(all: AssistantMsg[], pending: Set<string>, root: string) {
  // 归档联动需要全部在途 id，不能用当前正看的单一话题代替。
  return reconcileArchivedThreads({
    messages: all, rawArchived: readArchivedThreads(root), busy: [...pending], root,
  });
}

/** 只供历史检索用，响应仅发命中摘要。既不裁掉正文尾部的关键词，也不为每个旧提案重读角色库。 */
export function assistantSearchHistory(root = DATA) {
  const all = readThread(root);
  return {
    messages: filterRoutineShiftNotices(all).map(normalizeShiftNoticeMessage),
    archivedThreads: archiveProjection(all, inFlight(root), root),
  };
}

export function assistantState(limit = 200, root = DATA, threadId?: string,
  retain?: (visible: readonly AssistantMsg[], busy: ReadonlySet<string>) => ReadonlySet<string>) {
  // daemon 刚起、10 秒巡检还没跑过：在途的主会话那几句先找回来，免得头几秒被画成 orphan（找回是异步的，下一次轮询就对了）
  if (root === DATA && !orgRecovered.has(DATA)) void realCommandDeps().then((d) => recoverOrgPending(d)).catch((e) => log(`assistant: 找回主会话在途失败 ${errText(e)}`));
  const all = readThread(root);
  const visible = filterRoutineShiftNotices(all);
  const pending = inFlight(root);
  // 看板按需补早期在办事项，复用这一轮读取和根锚点索引。普通会话列表仍用原窗口。
  const extraIds = !threadId && visible.length > limit ? retain?.(visible, pending) : undefined;
  const s = threadState(threadId ? focusedMessages(visible, threadId) : sliceWindowWithAnchors(visible, limit, extraIds), pending);
  const undelivered = undeliveredMessages(all);
  const messages = withAskAnswers(s.messages, all, undelivered).map((rawMsg) => {
    const m = normalizeShiftNoticeMessage(rawMsg);
    const delivery = m.role === "user" ? undelivered.get(m.id) : undefined;
    // 首屏仍限长。搜索命中的长消息只在用户打开的单话题中下发原文。
    if (!m.roleProposal) {
      const message = delivery ? { ...m, delivery } : m;
      return threadId ? message : clipPayload(message);
    }
    let live: RoleProposalView | undefined;
    try { live = roleProposal(m.roleProposal.id, root); } catch (e) { log(`assistant: 角色建议读不到 ${errText(e)}`); }
    if (live) return clipPayload({ ...m, roleProposal: live, text: roleProposalText(live) });
    return { ...m, roleProposal: undefined, error: true, text: "角色建议暂时读不到，请刷新页面。" };
  });
  const archivedThreads = archiveProjection(all, pending, root);
  return {
    ...s, name: assistantName(), messages,
    ...(Object.keys(archivedThreads).length ? { archivedThreads } : {}),
    /** 实际生效的路径：配置是 session 且主会话这次能用 = session；配置成 simple、或上一句发给主会话失败了 = simple */
    mode: (sessionModeConfigured() && !orgFailure ? "session" : "simple") as "session" | "simple",
    /** 主会话问角色的「了解情况」（consult-ledger.ts），新的在前 */
    activity: [] as any[],
  };
}
/** 已确认没有送达的回答可以重新提交。未知结果仍按原答复去重。 */
function undeliveredMessages(all: readonly AssistantMsg[]): Map<string, NonNullable<AssistantMsg["delivery"]>> {
  const messages = new Map<string, NonNullable<AssistantMsg["delivery"]>>();
  for (const m of all) if (m.role === "assistant" && m.delivery && m.replyTo) messages.set(m.replyTo, m.delivery);
  return messages;
}

// 仅供模型上下文。保留锚点身份，避免过滤后丢失独立会话边界或把后续轮拆成新事项。
// 不把未送达的原话作为后续轮的“历史”重新发出，尤其是换引擎、冷启动与降级时。
export function readAssistantContext(root = DATA): AssistantMsg[] {
  const all = readThread(root);
  const hidden = new Set(undeliveredMessages(all).keys());
  for (const q of new SessionInputQueueStore(root).queuedSoloIds()) {
    if (q.clientMutationId.startsWith("assistant:")) hidden.add(q.clientMutationId.slice("assistant:".length));
  }
  return all.map(m => m.role === "user" && hidden.has(m.id)
    ? { id: m.id, role: m.role, ts: m.ts, text: "", threadId: m.threadId, isolated: m.isolated }
    : m);
}

/** 纯函数：给 ask_user 卡补上「答了什么」——从线程里读第一次有效回答。all 是整条线程（卡在窗口里、答在窗口外也认） */
export function withAskAnswers(msgs: AssistantMsg[], all: AssistantMsg[] = msgs, undelivered = undeliveredMessages(all)): AssistantMsg[] {
  const ans = new Map<string, AssistantMsg>();
  for (const m of all) if (m.role === "user" && m.answers?.askId && !undelivered.has(m.id) && !ans.has(m.answers.askId)) ans.set(m.answers.askId, m);
  if (!ans.size) return msgs;
  return msgs.map((m) => {
    const a = m.askUser ? ans.get(m.askUser.id) : undefined;
    return a ? { ...m, askUser: { ...m.askUser!, answer: { msgId: a.id, ts: a.ts, picks: a.answers!.picks } } } : m;
  });
}
/** 线程里的一句 user（org-main 的工具用：verbatim 原文、附图） */
export function assistantUserMsg(id: string, root = DATA): AssistantMsg | undefined {
  return readThread(root).find((m) => m.id === id && m.role === "user");
}

/** 收一句话：先落盘，再排进处理链。同一个 cid 重试直接回已有的那条，不重复派任务。
 *  origin = 这句从飞书私聊来的（lark-assistant.ts），对它的每条回话都会发回那个私聊 */
/** 「重发」那句原来附的图（重发只带原文 id，图按登记的文件名原样再挂上，不让人再贴一遍） */
export function assistantImagesOf(id: string | undefined, root = DATA): AssistantImage[] {
  if (!id) return [];
  return (readThread(root).find((m) => m.id === id && m.role === "user")?.images ?? []).filter((im) => IMAGE_FILE.test(im.file) && !!IMAGE_TYPES[im.mediaType]);
}
/** 「重发」那句原来附的文件 scope 与清单 */
export function assistantUploadsOf(id: string | undefined, root = DATA): { uploadScope?: string; uploads: AssistantUpload[] } {
  if (!id) return { uploads: [] };
  const m = readThread(root).find((x) => x.id === id && x.role === "user");
  if (!m?.uploadScope) return { uploads: [] };
  try {
    const files = listUploads(m.uploadScope, root);
    if (!files.length) return { uploads: [] };
    return { uploadScope: m.uploadScope, uploads: files.map(({ name, bytes }) => ({ name, bytes })) };
  } catch { return { uploads: [] }; }
}
/** 读回一句话的文件附件目录与清单（给主会话 / 派发 / 追加用） */
export function loadAssistantUploads(m: Pick<AssistantMsg, "uploadScope" | "uploads"> | undefined, root = DATA): { scope: string; dir: string; files: StagedUpload[] } | null {
  if (!m?.uploadScope) return null;
  const dir = uploadScopeDir(m.uploadScope, root);
  const files = listUploads(m.uploadScope, root);
  if (!files.length) return null;
  return { scope: m.uploadScope, dir, files };
}

/** 纯函数：提交的 answers（{ askId, picks }）对上线程里哪张 ask_user 卡。dup = 这张卡已经答过了（回原来那句，不再发）；
 *  卡不存在、题 / 选项对不上回一句原因 */
export function resolveAnswers(all: readonly AssistantMsg[], raw: unknown): { ok: false; msg: string } | { ok: true; dup: AssistantMsg } | { ok: true; answers: NonNullable<AssistantMsg["answers"]>; text: string; threadId?: string } {
  const a = (raw && typeof raw === "object" ? raw : {}) as { askId?: unknown; picks?: unknown }, askId = typeof a.askId === "string" ? a.askId : "";
  const card = askId ? all.find((m) => m.role === "assistant" && m.askUser?.id === askId) : undefined;
  if (!card?.askUser) return { ok: false, msg: "这张卡不存在" };
  const undelivered = undeliveredMessages(all);
  const prev = all.find((m) => m.role === "user" && m.answers?.askId === askId && !undelivered.has(m.id));
  if (prev) return { ok: true, dup: prev };
  const v = validatePicks(card.askUser.questions, a.picks);
  if ("msg" in v) return { ok: false, msg: v.msg };
  const threadId = resolveThreadRoot(all, card.threadId || card.replyTo);
  return { ok: true, answers: { askId, picks: v.picks }, text: askAnswerText(card.askUser.questions, v.picks), ...(threadId ? { threadId } : {}) };
}
/** answers：在回答哪张 ask_user 卡（卡上点「提交」）——{ askId, picks }，题和选项只认卡上有的；这张卡答过了就回原来那句、不再发（幂等） */
/** 一句话是不是「开新对话」的命令（网页 / 飞书在主助手里打 /new 或 /clear） */
export const isNewConversationCommand = (text: unknown) => typeof text === "string" && /^\/(new|clear)$/i.test(text.trim());
const DIVIDER_TEXT = "—— 新对话 ——";
export interface AssistantNewDeps {
  /** 主会话这一轮还在跑 / 有排队：在跑就不重开（打断正在办的事），返回 true */
  orgBusy: () => Promise<boolean>;
  /** 主会话丢上下文重开；没建过主会话就什么都不做 */
  resetOrg: () => Promise<void>;
}
const realNewDeps: AssistantNewDeps = {
  orgBusy: async () => {
    const { createSessionService } = await import("./session-service.ts");
    for (const { task } of assistantSessionBindings()) {
      if (task.orgCardKey?.startsWith("card:")) continue;
      const state = await createSessionService(task.id, [task.cwd]).state(task.id);
      if (state.turn === "running" || state.queued?.length) return true;
    }
    return false;
  },
  resetOrg: async () => {
    const { createSessionService } = await import("./session-service.ts");
    const bindings = assistantSessionBindings();
    const shared = bindings.find(({ task }) => !task.orgCardKey);
    if (shared) {
      const { task } = shared;
      await createSessionService(task.id, [task.cwd]).newSession(task.id);
      updateTask(task.id, { mainMemoryHash: "" });
    }
    // 新对话之后再打开旧事卡时，由卡片历史建立新上下文。
    for (const { task } of bindings) if (task.orgCardKey && !task.orgCardKey.startsWith("card:")) updateTask(task.id, { orgRetired: true });
  },
};
/** 主助手开新对话：主会话丢上下文重开 + 对话记录里插一条分隔线（旧记录不删，界面默认只画分隔线之后的）。
 *  主助手还在处理某句话、或主会话这一轮在跑：不重开，照实说——打断会把正在办的事丢掉 */
const resettingConversations = new Set<string>();
export async function assistantNew(origin?: AssistantOrigin, deps: AssistantNewDeps = realNewDeps, root = DATA): Promise<{ ok: boolean; id?: string; msg: string }> {
  if (resettingConversations.has(root)) return { ok: false, msg: "主助手正在开新对话，请稍后再试" };
  resettingConversations.add(root);
  try {
    if (inFlight(root).size || (sessionModeConfigured() && await deps.orgBusy())) return { ok: false, msg: "主助手这一轮还在处理，等它答完再开新对话" };
    const last = readThread(root).at(-1);
    if (last?.divider) return { ok: true, id: last.id, msg: "已经是新对话了" };
    if (sessionModeConfigured()) {
      await deps.resetOrg();
    }
    const m = reply({ id: newId(), role: "assistant", text: DIVIDER_TEXT, ts: now(), divider: true }, origin, root);
    orgFailure = null;
    return { ok: true, id: m.id, msg: "已开新对话" };
  } catch (e) {
    return { ok: false, msg: `主会话没能重开：${errText(e)}` };
  } finally {
    resettingConversations.delete(root);
  }
}

/** 一次引擎会话里可能混有其他话题的在途或排队输入。单话题页只允许操作本话题的轮次。 */
export function threadControls(controls: AssistantTurnControl[], ids: ReadonlySet<string>): AssistantTurnControl[] {
  return controls.map((c) => ({
    active: c.active?.messageId && ids.has(c.active.messageId) ? c.active : undefined,
    queued: c.queued.filter((q) => ids.has(q.messageId)),
    stalled: c.stalled?.messageId && ids.has(c.stalled.messageId) ? c.stalled : undefined,
  })).filter((c) => c.active || c.queued.length || c.stalled);
}

export async function assistantControlState(ids?: ReadonlySet<string>) {
  const all = await assistantTurnControls();
  const controls = ids ? threadControls(all, ids) : all;
  const control = controls.find(c => c.active) ?? controls[0];
  const breaker = sessionModeConfigured() ? getBreakerIncident() : null;
  return { ...(control && { control }), ...(controls.length > 1 && { controls }), ...(breaker && { breaker }) };
}

/** Resolve the rendered command/queue id against the owning assistant session. */
export async function mutateAssistantTurn(request: AssistantControlRequest) {
  const binding = assistantBindingFor(request);
  const changed = () => ({ ok: false as const, errorCode: "ASSISTANT_TURN_CHANGED", msg: "这条消息的状态已变化，请刷新后查看" });
  if (!binding) return changed();
  const { task, session } = binding;
  const { createSessionService } = await import("./session-service.ts");
  const service = createSessionService(task.id, [task.cwd]);
  if (request.action === "stop") {
    await service.interrupt(task.id, request.target);
    return { ok: true as const, msg: "已请求停止本轮" };
  }

  let messageId: string | undefined;
  let response: string;
  if (request.action === "withdraw") {
    const queued = new SessionInputQueueStore(DATA).list(session.id).find((row) => row.id === request.target);
    messageId = assistantMessageId(queued?.clientMutationId);
    if (!messageId || !(await service.removeQueued(task.id, request.target)).removed) return changed();
    response = "已撤回排队消息";
  } else {
    // Kernel validates terminal evidence before checking age and live ownership. A recent
    // terminal or a Runner going offline after render must not hide a real result.
    const command = assistantControlTarget(DATA, session.id, request.target);
    if (!command) return changed();
    const result = await service.drainUnknown({ sessionId: session.id, commandId: command.commandId, confirm: request.confirm });
    if (result.outcome !== "unknown-outcome") return { ok: true as const, msg: "已同步轮次结果" };
    messageId = assistantMessageId(command.clientMutationId);
    response = "已结束等待，这一轮的结果未知";
  }
  if (messageId) {
    const thread = readThread();
    const user = thread.find((m) => m.role === "user" && m.id === messageId);
    if (user && (request.action === "withdraw" || !thread.some((m) => m.role === "assistant" && m.replyTo === user.id))) {
      reply({ id: newId(), role: "assistant", ts: now(), replyTo: user.id, error: true,
        ...(request.action === "withdraw" && { delivery: "withdrawn" }), text: response }, user.origin);
    }
    orgSet(DATA).delete(messageId);
  }
  return { ok: true as const, msg: response };
}

export function assistantSend(text: string, cid?: string, origin?: AssistantOrigin, images?: unknown, reuse: AssistantImage[] = [], answers?: unknown, resendOf?: string, rawThreadId?: string, engine?: AssistantEngine, rawUploadScope?: string, reuseUploads?: { uploadScope?: string; uploads?: AssistantUpload[] }, newThread = false, rawQuote?: unknown): { ok: boolean; id?: string; msg: string; errorCode?: string } {
  let t = String(text || "").trim();
  const explicitThread = typeof rawThreadId === "string" ? rawThreadId.trim() : "";
  const quote = parseMessageQuote(rawQuote);
  if (rawQuote !== undefined) {
    if (!canReplyWithQuote(t)) return { ok: false, msg: QUOTE_TEXT_REQUIRED };
    if (!quote || !explicitThread || newThread || resendOf || answers != null) return { ok: false, msg: QUOTE_MISMATCH };
  }
  if (newThread && (explicitThread || resendOf || answers != null)) return { ok: false, msg: "新会话不能同时续聊、重发或回答旧问题" };
  const uploadScopeIn = typeof rawUploadScope === "string" ? rawUploadScope.trim() : "";
  const hasRawImages = (Array.isArray(images) && images.length > 0) || reuse.length > 0;
  const hasRawUploads = Boolean(uploadScopeIn) || Boolean(reuseUploads?.uploads?.length);
  if (!t && !answers) {
    if (!explicitThread && !resendOf) {
      if (hasRawImages && !hasRawUploads) return { ok: false, msg: "光有图不知道要办什么：说一句话再发（图会一起转给接手的角色）" };
      if (hasRawUploads) return { ok: false, msg: "光有附件不知道要办什么：说一句话再发（附件会一起转给接手的角色）" };
      return { ok: false, msg: "内容为空" };
    }
    if (!hasRawImages && !hasRawUploads) return { ok: false, msg: "内容为空" };
  }
  if (t.length > MAX_TEXT) return { ok: false, msg: `太长了（${t.length} 字）：一句话最多 ${MAX_TEXT} 字，拆开发` };
  const all = cid || resendOf || answers || explicitThread ? readThread() : [];
  const explicitRoot = explicitThread ? resolveThreadRoot(all, explicitThread) : undefined;
  if (explicitThread && !explicitRoot) return { ok: false, msg: "要续的那张卡片不存在，请刷新后再试" };
  const wrongThread = { ok: false, msg: "这条消息属于另一个会话，请返回原会话操作" };
  if (quote) {
    const source = all.find(m => m.id === quote.messageId && !m.divider);
    if (!source || !matchesQuote(source, quote) || resolveThreadRoot(all, source.id) !== explicitRoot) {
      return { ok: false, msg: QUOTE_MISMATCH };
    }
  }
  const mutationId = cid?.slice(0, 80);
  const dup = mutationId ? all.find((m) => m.role === "user" && m.cid === mutationId) : undefined;
  if (dup) {
    if (newThread !== !!(dup.isolated && !dup.threadId)) return wrongThread;
    if (!resendOf && (quote || dup.quote) && (t !== dup.text || JSON.stringify(quote) !== JSON.stringify(dup.quote))) {
      return { ok: false, msg: "消息重试与原内容不一致" };
    }
    if (explicitRoot && explicitRoot !== resolveThreadRoot(all, dup.id)) return wrongThread;
    return { ok: true, id: dup.id, msg: "已收到" };
  }
  if (resettingConversations.has(DATA)) return { ok: false, msg: "主助手正在开新对话，请稍后再发" };
  let sourceTurn = resendOf ? all.find((m) => m.id === resendOf && m.role === "user") : undefined;
  if (sourceTurn && explicitRoot && explicitRoot !== resolveThreadRoot(all, sourceTurn.id)) return wrongThread;
  const replies = sourceTurn ? all.filter((m) => m.role === "assistant" && m.replyTo === sourceTurn.id) : [];
  const rejected = replies.some((m) => m.delivery === "breaker-rejected" || m.delivery === "engine-rejected");
  const retryOrphan = sourceTurn && explicitThread && !replies.length && !inFlight().has(sourceTurn.id)
    && resolveThreadRoot(all, explicitThread) === resolveThreadRoot(all, sourceTurn.id);
  const failedSource = !answers && !sourceTurn?.answers && (rejected || retryOrphan) ? sourceTurn : undefined;
  if (failedSource) {
    const retry = all.find((m) => m.role === "user" && m.resendOf === failedSource.id);
    if (retry) return { ok: true, id: retry.id, msg: "已收到" };
  }
  let ans: AssistantMsg["answers"];
  let threadId: string | undefined;
  if (answers !== undefined && answers !== null) {
    const r = resolveAnswers(all, answers);
    if ("msg" in r) return { ok: false, msg: r.msg };
    if ("dup" in r) {
      if (explicitRoot && explicitRoot !== resolveThreadRoot(all, r.dup.id)) return wrongThread;
      return { ok: true, id: r.dup.id, msg: "这张卡已经答过了" };
    }
    if (explicitRoot && explicitRoot !== r.threadId) return wrongThread;
    if (sourceTurn && resolveThreadRoot(all, sourceTurn.id) !== r.threadId) return wrongThread;
    const question = all.find((m) => m.askUser?.id === r.answers.askId);
    sourceTurn = all.find((m) => m.role === "user" && m.id === question?.replyTo);
    ans = r.answers;
    threadId = r.threadId;
    t = r.text;   // 正文以 picks 为准，客户端带来的正文不用（评审 L2）
  } else if (explicitRoot) {
    threadId = explicitRoot;
  } else if (sourceTurn && (failedSource || sourceTurn.isolated)) {
    threadId = resolveThreadRoot(all, sourceTurn.id);
  }
  // 明确重发拒收/中断的本轮时，引用取自同一轮已校验的快照。
  const replyQuote = quote ?? failedSource?.quote;
  const isolated = newThread || !!(threadId && all.find((m) => m.id === threadId)?.isolated);
  if (!origin && sessionModeConfigured()) {
    const incident = getBreakerIncident();
    if (incident) return { ok: false, errorCode: "RUNNER_BREAKER_PAUSED", msg: `主会话暂时无法发送：${incident.reason}` };
  }
  let engineScope = sourceTurn?.engine && (sourceTurn.engineScope || sourceTurn.threadId || sourceTurn.id);
  if (sourceTurn) engine = sourceTurn.engine;
  else if (!engine && !origin) ({ engine, engineScope } = defaultTurnBinding(all, threadId, isolated));
  const id = newId(), saved = saveAssistantImages(id, images);
  if ("msg" in saved) return { ok: false, msg: saved.msg };
  const pics = [...reuse, ...saved.images];
  let finalUploadScope: string | undefined;
  let finalUploads: AssistantUpload[] = [];
  if (uploadScopeIn) {
    try {
      const sealed = sealUploadScope(uploadScopeIn);
      if (sealed.files.length) {
        finalUploadScope = sealed.scope;
        finalUploads = sealed.files.map(({ name, bytes }) => ({ name, bytes }));
      }
    } catch (e) {
      return { ok: false, msg: errText(e) };
    }
  } else if (reuseUploads?.uploadScope && reuseUploads.uploads?.length) {
    finalUploadScope = reuseUploads.uploadScope;
    finalUploads = reuseUploads.uploads;
  }
  if (!t && !answers && !pics.length && !finalUploads.length) return { ok: false, msg: "内容为空" };
  const m = append({
    id, role: "user", text: t, ts: now(), ...(mutationId && { cid: mutationId }), ...(origin && { origin }),
    ...(isolated && { isolated: true }), ...(threadId && { threadId }),
    ...(engine && { engine }), ...(engineScope && engineScope !== threadId && { engineScope }),
    ...(pics.length ? { images: pics } : {}),
    ...(finalUploadScope && finalUploads.length ? { uploadScope: finalUploadScope, uploads: finalUploads } : {}),
    ...(replyQuote && { quote: replyQuote }),
    ...(ans && { answers: ans }), ...(failedSource && { resendOf: failedSource.id }),
  });
  pending.add(m.id);
  const key = isolated ? threadId || id : "";
  const chain = (chains.get(key) ?? Promise.resolve()).then(() => handle(m)).catch((e) => {
    // 处理链自己炸了（角色清单读不出来这类）：也要给这句一个下文，不然工作台只见 orphan、手机上一片安静（规则 9）
    log(`assistant: 处理链异常 ${e}`);
    try { reply({ id: newId(), role: "assistant", ts: now(), replyTo: m.id, error: true, text: `这句没处理成：${errText(e)}，请重发一遍。` }, m.origin); }
    catch (e2) { log(`assistant: 连失败回话都没落盘 ${e2}`); }
  }).finally(() => {
    pending.delete(m.id);
    if (chains.get(key) === chain) chains.delete(key);
  });
  chains.set(key, chain);
  return { ok: true, id: m.id, msg: "已收到" };
}

async function handle(user: AssistantMsg): Promise<void> {
  if (sessionModeConfigured()) {
    try { await sendToOrgMain(user); orgFailure = null; return; }
    catch (e) {
      if ((e as { code?: string })?.code === "RUNNER_BREAKER_PAUSED") {
        const reason = getBreakerIncident()?.reason ?? "后台 AI 已暂停";
        reply({ id: newId(), role: "assistant", ts: now(), replyTo: user.id, error: true, delivery: "breaker-rejected",
          text: `这句还没发送：${reason}。恢复后可以重发。` }, user.origin);
        return;
      }
      if (user.engine) {
        reply({ id: newId(), role: "assistant", ts: now(), replyTo: user.id, error: true,
          delivery: "engine-rejected", text: `未能在本卡启动 ${user.engine.provider}：${errText(e)}` }, user.origin);
        return;
      }
      // 规则 9：不吞——这句照常有下文（老路径），回话上标 mode: "simple"，原因进日志和 assistantState().mode
      orgFailure = errText(e);
      log(`assistant: Ownward 主会话这次用不了，${user.id} 走老路径：${orgFailure}`);
    }
  }
  await handleSimple(user, sessionModeConfigured());
}

/** 发进 Ownward 主会话。返回 = 已交给它（发出 / 排队 / 结果未知）；抛 = 没交出去，调用方降级到老路径。
 *  命令身份固定 assistant:<这句 id> + solo：sweepOrgMainTurns 按它判这一轮的终态，consult_role / dispatch_task 按它认这一轮是哪句话 */
async function sendToOrgMain(user: AssistantMsg): Promise<void> {
  const images = loadAssistantImages(user);
  const uploads = loadAssistantUploads(user);
  const OM = await import("./org-main.ts");
  const org = await OM.ensureOrgMain(user);
  const { SessionRepository } = await import("./sessions/repository.ts");
  const session = new SessionRepository(DATA).getByTaskId(org.id);
  if (!session) throw new Error("主会话没有会话记录");
  const { createSessionService } = await import("./session-service.ts");
  const svc = createSessionService(org.id, uploads ? [org.cwd, uploads.dir] : [org.cwd]);
  if (uploads && !(session.extraDirs ?? []).includes(uploads.dir)) {
    await svc.addDirectory(org.id, uploads.dir);
  }
  const st: any = await svc.state(org.id);
  const baseText = user.text.trim()
    ? user.text + (uploads ? uploadTrailer(uploads.files) : "")
    : (uploads ? uploadTrailer(uploads.files).trimStart() : (images.length ? "（用户附了图片，请结合当前卡片上下文处理）" : ""));
  const out = await OM.orgMainOutgoing(org, baseText, { nativeRef: session.nativeRef ?? null, busy: st?.turn === "running" || !!st?.queued?.length }, DATA, undefined, user);
  // 评审 L1：发出去（或结果未知）之后才记在途。先记的话，send 还在和 Runner 同步时巡检按 u.ts 算年龄、查不到命令就判成 cancelled 假失败；
  // 这段时间 pending 里还有这句，界面不会画成 orphan
  try {
    await svc.send(org.id, { text: out.text, images, clientMutationId: `assistant:${user.id}`, solo: true });
    orgSet(DATA).add(user.id);
    // 排队了也记：solo 独占一帧，信封和未读结论跟着这句原样发出，不 commit 下一句会再带一遍
    out.commit();
  } catch (e: any) {
    // 结果未知：可能已经在跑了，不降级（降级等于同一句话办两遍）；巡检按命令终态给下文，查不到命令就按 orphan 让人重发
    if (e?.outcomeUnknown === true) { orgSet(DATA).add(user.id); log(`assistant: 发给主会话结果未知 ${user.id}，等命令终态`); return; }
    throw e;
  }
}

/** 老路径：一次性 llmJson 分派（prompts/assistant-simple.md）。fallback = 主会话用不了才走到这，回话标 mode: "simple" */
async function handleSimple(user: AssistantMsg, fallback = false): Promise<void> {
  const roles = roleBriefs(), all = readAssistantContext();
  const visible = filterRoutineShiftNotices(user.isolated || user.quote ? focusedMessages(all, user.id) : sharedConversationMessages(all));
  const tasks = taskBriefs(simpleTaskFilter(user, all, visible));
  const curSlice = currentConversationSlice(visible).filter((m) => m.id !== user.id);
  const { rootOf } = threadParents(curSlice);
  const rootCards = new Map<string, AssistantMsg>();
  for (const m of curSlice) {
    if (!isThreadAnchorMsg(m)) continue;
    const r = rootOf(m.id);
    if (!rootCards.has(r)) rootCards.set(r, m);
  }
  const cardsSummary = [...rootCards.entries()].slice(-6).map(([tid, u]) => `- threadId=${tid}：${u.text.replace(/\s+/g, " ").trim().slice(0, 100)}`).join("\n");
  const tailHistory = visible.slice(-8).filter((m) => m.id !== user.id);
  const tailIds = new Set(tailHistory.map((m) => m.id));
  const extraThreadMsgs = user.threadId
    ? (() => {
        const { rootOf: allRootOf } = threadParents(all);
        const targetRoot = allRootOf(user.threadId);
        return all.filter((m) => !m.divider && m.id !== user.id && !tailIds.has(m.id) && allRootOf(m.role === "user" ? m.id : (m.replyTo || m.id)) === targetRoot).slice(-4);
      })()
    : [];
  const history = [...extraThreadMsgs, ...tailHistory]
    .map((m) => `${m.role === "user" ? "用户" : m.report ? `${m.report.roleName || "角色"}的结果` : !m.replyTo ? "主助手（主动提醒）" : "主助手"}：${m.text.slice(0, !m.replyTo && m.role === "assistant" ? 1600 : 400)}${m.dispatch ? `（任务 ${m.dispatch.taskId} → ${m.dispatch.roleName || m.dispatch.roleId || ""}）` : ""}`).join("\n");
  const prompt = `${rules()}

你在界面上的名字是「${assistantName()}」（用户可能这样称呼你）。

## 角色（只能从这里选，roleId 原样照抄）
${JSON.stringify(roles)}

## 最近任务（新的在前；follow_up 只能指向这里的 id）
${JSON.stringify(tasks)}

## 当前对话卡片（续聊时 threadId 只能从这里原样照抄；新事项留空）
${cardsSummary || "（无）"}

## 最近几句对话
${history || "（无）"}

${wrapMessageQuote(user.quote)}## 用户这句话${user.threadId ? `（用户在续卡片 threadId=${user.threadId}）` : ""}
${plannerView(user.text)}${user.images?.length ? `\n\n（用户附了 ${user.images.length} 张图：派新任务或追加时会原样转给接手的角色。你看不到图，别猜图里是什么；要用到图就派出去或追加，不要直接回答。）` : ""}${user.uploads?.length ? `\n\n（用户附了 ${user.uploads.length} 个文件：${user.uploads.map((f) => f.name).join("、")}。派新任务或追加时会把文件路径与目录授权一并转给接手的角色。）` : ""}`;
  let raw: RawDecision | null = null;
  try {
    const { llmJson, queryProviderJson } = await import("./llm.ts");
    if (user.engine && isDaemonBackend(user.engine.provider)) {
      const result = await queryProviderJson(user.engine.provider, prompt, { timeoutMs: 120_000, model: user.engine.model, effort: user.engine.effort });
      if (result.value === null) throw new Error(result.error || "模型没有返回有效回复");
      raw = result.value;
    } else raw = await llmJson(prompt, { timeoutMs: 120_000 });
  } catch (e) {
    log(`assistant: 分派引擎调用失败 ${e}`);
    if (user.engine) {
      reply({ id: newId(), role: "assistant", ts: now(), replyTo: user.id, error: true, delivery: "engine-rejected", text: `本次选择的 ${user.engine.provider} 执行失败：${errText(e)}` }, user.origin);
      return;
    }
  }
  const plan = verbatimForLong(planFromDecision(raw, { roles, tasks, userText: user.text, threadIds: new Set(rootCards.keys()) }), user.text);
  await execute(plan, user.id, undefined, fallback);
}

async function execute(plan: Plan, replyTo: string, resolves?: string, fallback = false): Promise<void> {
  const all = readThread(), user = all.find((m) => m.role === "user" && m.id === replyTo);
  const tid = user?.isolated ? user.threadId : user?.threadId || plan.threadId || (plan.kind === "follow" ? threadParents(all).taskOwner.get(plan.task.id) : undefined);
  const normTid = tid && tid !== replyTo ? (resolveThreadRoot(all, tid, replyTo) ?? tid) : undefined;
  const base = { id: newId(), role: "assistant" as const, ts: now(), replyTo, ...(normTid ? { threadId: normTid } : {}), ...(resolves ? { resolves } : {}), ...(fallback ? { mode: "simple" as const } : {}) };
  // 回应的那句 user：原话用来判指令有没有被模型改写，origin 决定回话要不要再送回飞书
  const say = (m: AssistantMsg) => reply(m, user?.origin);
  const modelWritten = plan.kind === "dispatch" || plan.kind === "follow" ? isModelWritten(plan.instruction, user?.text) : false;
  if (plan.kind === "reply") { say({ ...base, text: plan.reply }); return; }
  if (plan.kind === "ask") { say({ ...base, text: plan.reply, ask: { options: plan.options, instruction: plan.instruction } }); return; }
  if (plan.kind === "follow") {
    // 独占一帧才对得上一条命令；用这句话的 id，同一句话重试不会发两遍
    const mutationId = `assistant:${replyTo}`, followed: AssistantDispatch = { taskId: plan.task.id, roleId: plan.task.roleId, roleName: plan.task.roleName, project: plan.task.project, mode: "follow", mutationId };
    // 先打标记再发：哪怕发送结果未知，这个任务也已经收到过模型的话（标记不可撤销）
    if (modelWritten) updateTask(plan.task.id, { modelInput: true });
    try {
      const { createSessionService } = await import("./session-service.ts");
      const { SessionRepository } = await import("./sessions/repository.ts");
      const { PROVIDER_CAPABILITIES } = await import("./kernel/sessions/runner-consumer.ts");
      const roots = cfg.architecture?.allowedRoots ?? [];
      const uploads = loadAssistantUploads(user);
      let uploadRealDir = uploads?.dir;
      if (uploadRealDir) { try { uploadRealDir = realpathSync(uploadRealDir); } catch { /* 兜底原路径 */ } }
      const svc = createSessionService(plan.task.id, uploadRealDir ? [...roots, uploadRealDir] : roots);
      if (uploads && uploadRealDir) {
        const session = new SessionRepository(DATA).getByTaskId(plan.task.id);
        const granted = new Set(session?.extraDirs ?? []);
        const supportsAddDir = !session || PROVIDER_CAPABILITIES[session.providerId].has("add-dir");
        if (supportsAddDir && !granted.has(uploads.dir) && !granted.has(uploadRealDir)) await svc.addDirectory(plan.task.id, uploadRealDir);
      }
      const outText = uploads && !plan.instruction.includes(uploads.dir) ? plan.instruction + uploadTrailer(uploads.files) : plan.instruction;
      const r = await svc.send(plan.task.id, { text: outText, images: loadAssistantImages(user), clientMutationId: mutationId, solo: true });
      say({ ...base, text: plan.reply || `追加到「${plan.task.title}」${r?.queued ? "（它正忙，排在队里，这一轮结束就发出）" : ""}`, dispatch: followed });
    } catch (e: any) {
      // 投递结果未知时不说「没追加进去」：它可能已经在跑了，结论照常带回，也不要让人重发
      if (e?.outcomeUnknown === true) say({ ...base, text: `不确定有没有追加进「${plan.task.title}」，不要重发，结论会照常带回。`, dispatch: followed });
      else say({ ...base, error: true, text: `没追加进去：${errText(e)}` });
    }
    return;
  }
  try {
    const images = loadAssistantImages(user);
    const uploads = loadAssistantUploads(user);
    const promptText = plan.instruction || (uploads ? "请查看附件" : images.length ? "请查看附图" : "");
    const task = await dispatchTask({ dir: plan.role.dir, prompt: promptText, role: plan.role.id, ...dispatchEngine(user?.engine), ordinary: true, ...(images.length ? { images } : {}), ...(uploads ? { uploadScope: uploads.scope } : {}) });
    // t.task 存的是模型写的指令。派发入口过 vertical 的字段白名单，带不进去，只能派完立刻补；收割要等任务结束，赶得上
    if (modelWritten) updateTask(task.id, { modelInput: true });
    say({ ...base, text: plan.reply || `交给 ${plan.role.name} 了`,
      dispatch: { taskId: task.id, roleId: plan.role.id, roleName: plan.role.name, project: task.project, mode: "new" } });
  } catch (e) {
    say({ ...base, error: true, text: `没派出去（${plan.role.name}）：${errText(e)}` });
  }
}
const errText = (e: unknown) => String(e instanceof Error ? e.message : e).replace(/\s+/g, " ").slice(0, 200);

let reportSweeping = false;
let reportSweepDirty = false;
/** 扫一遍派出去还没带回结论的任务（daemon 定时跑 + 任务终态事件驱动）。电平触发：daemon 重启后接着扫，不会漏；一条派发只带回一次。
 *  判定和主会话是同一份（command-report.ts）：看那条命令的终态，不看消息时间戳 */
export async function sweepAssistantReports(injected?: CommandDeps, root = DATA, nowMs = Date.now()): Promise<number> {
  const auto = !injected && root === DATA;
  if (reportSweeping) { if (auto) reportSweepDirty = true; return 0; }
  reportSweeping = true;
  let added = 0;
  try {
    do {
      if (auto) reportSweepDirty = false;
      added += await sweepAssistantReportsOnce(injected, root, auto ? Date.now() : nowMs);
    } while (auto && reportSweepDirty);
  } finally { reportSweeping = false; }
  return added;
}

async function sweepAssistantReportsOnce(injected?: CommandDeps, root = DATA, nowMs = Date.now()): Promise<number> {
  let added = 0;
  let deps = injected;
  const getDeps = async () => (deps ??= await realCommandDeps(root));
  // 主会话的在途：重启后第一次巡检先按 bridge 找回来（测试注入 deps 时不自动找，由用例显式调 recoverOrgPending）
  if (!injected && !orgRecovered.has(root)) await recoverOrgPending(await getDeps(), root, nowMs);
  if (orgSet(root).size) added += await sweepOrgMainTurns(await getDeps(), root, nowMs);
  added += await sweepStrayCards(getDeps, root, nowMs);
  added += await sweepStrayAsks(getDeps, root, nowMs);
  const candidates = await sweepRoleProposals(root, nowMs).catch((e) => { log(`assistant: 核对角色建议失败 ${errText(e)}`); return []; });
  const all = readThread(root);
  const proposalIds = new Set(all.flatMap((m) => m.roleProposal ? [m.roleProposal.id] : []));
  const users = new Map(all.filter((m) => m.role === "user").map((m) => [m.id, m]));
  for (const { proposal, at } of candidates) {
    const user = users.get(proposal.id);
    if (!user || proposalIds.has(proposal.id) || orgSet(root).has(proposal.id)) continue;
    reply(roleProposalMessage(proposal, at), user.origin, root);
    added++;
  }
  const reported = new Set(all.map((m) => m.reportFor).filter(Boolean));
  const open = all.filter((d) => d.dispatch && !reported.has(d.id) && nowMs - (Date.parse(d.ts) || 0) <= REPORT_MAX_AGE_MS);
  if (!open.length) return added;   // 绝大多数时候没有在途的，不用碰会话和 journal
  const byId = new Map(all.map((m) => [m.id, m]));
  // 主会话派的：结论已由 sweepRequests 按命令终态写进台账，这里只投影（一条请求只带回一次）
  const viaLedger = open.filter((d) => d.dispatch!.requestId), direct = open.filter((d) => !d.dispatch!.requestId);
  if (viaLedger.length) {
    const ledger = new Map(readLedger(root).map((r) => [r.id, r]));
    for (const d of viaLedger) {
      const r = ledger.get(d.dispatch!.requestId!);
      if (!r?.outcome) continue;
      const { taskId, roleName, project } = d.dispatch!;
      reply({
        id: newId(), role: "assistant", ts: new Date(nowMs).toISOString(), text: r.report || "", replyTo: d.replyTo, reportFor: d.id,
        report: { taskId, roleName, project, outcome: r.outcome, ...(r.truncated ? { truncated: true } : {}) },
      }, d.replyTo ? byId.get(d.replyTo)?.origin : undefined, root);
      added++;
    }
  }
  if (!direct.length) return added;
  const tasks = (await getDeps()).tasks();
  for (const d of direct) {
    const { taskId, roleName, project, mode, mutationId } = d.dispatch!;
    const t = tasks.find((x) => x.id === taskId);
    // 升级前追加的那句没有记命令身份，对不上是哪一轮：如实说，不拿别的轮次充数
    const id = mutationId ?? (mode === "new" ? `dispatch:${taskId}` : "");
    const r = !t ? { outcome: "failed" as const, report: "这个任务已经不在了，结果带不回来。" }
      : !id ? { outcome: "unknown" as const, report: "这句是升级前追加的，分不清哪一轮是它的结果，去任务里看看。" }
      : await judgeCommand(await getDeps(), t, id, nowMs - (Date.parse(d.ts) || 0));
    if (!r) continue;
    reply({
      id: newId(), role: "assistant", ts: new Date(nowMs).toISOString(), text: r.report, replyTo: d.replyTo, reportFor: d.id,
      report: { taskId, roleName, project, outcome: r.outcome, ...("truncated" in r && r.truncated ? { truncated: true } : {}) },
    }, d.replyTo ? byId.get(d.replyTo)?.origin : undefined, root);
    added++;
  }
  return added;
}

// ---- Ownward 主会话的一轮 → 主对话里的回话 ----
const cardLabel = (c: AssistantDispatch, title?: string) => c.mode === "new" ? `交给 ${c.roleName || c.roleId || "角色"} 了` : `追加到「${title || c.taskId}」`;
/**
 * 纯函数：org-main 这一轮到终态（judgeCommand 的结果）+ 这一轮的派发 / 追加（台账里 userMsgId = 这句的条目）→ 要追加的回话。
 * - 办完：第一条带这一轮最后一句（report 原文）和第一张卡，其余每张卡一条；没派活就一条纯文字
 * - 正常结束但没说话、却派了活：不算失败，用卡兜住（第一条写「交给 X 了」）
 * - 失败 / 被停 / 结果未知：先一条 error 说原因（规则 9），派出去的照样各一张卡（任务是真开出去了的）
 * 派发没开出来的（台账没有 taskId）不出卡：工具当场报错给了主会话，它会自己说
 * - 这一轮调过 ask_user（asks 里 userMsgId = 这句的）：每张卡一条，排在最后；正常结束但没说话、只问了问题也不算失败
 */
export function orgTurnReplies(userId: string, r: { outcome: CommandOutcome; report: string }, requests: readonly MainRequest[], tasks: readonly Pick<WorkTask, "id" | "roleId" | "roleName" | "project" | "title" | "task">[], nowMs: number, asks: readonly Pick<AskRecord, "id" | "userMsgId" | "threadId" | "questions">[] = [], proposal?: RoleProposalView, allMsgs: readonly AssistantMsg[] = []): AssistantMsg[] {
  const ts = new Date(nowMs).toISOString();
  const extracted = r.outcome === "done" ? extractThreadTag(r.report) : { text: r.report };
  const cleanReport = extracted.text || (extracted.threadId ? "收到。" : r.report);
  const u = allMsgs.find((m) => m.role === "user" && m.id === userId);
  const { taskOwner } = allMsgs.length ? threadParents(allMsgs) : { taskOwner: new Map<string, string>() };
  const myReqs = requests.filter((q) => q.userMsgId === userId && q.taskId);
  const myAsks = asks.filter((a) => a.userMsgId === userId);
  const candThread = u?.isolated ? u.threadId : u?.threadId
    || (u?.answers ? resolveThreadRoot(allMsgs, userId) : undefined)
    || myReqs.find((q) => q.threadId)?.threadId
    || myReqs.map((q) => (q.kind === "continue" && q.taskId ? taskOwner.get(q.taskId) : undefined)).find(Boolean)
    || myAsks.find((a) => a.threadId)?.threadId
    || (extracted.threadId ? (allMsgs.length ? resolveCurrentThreadRoot(allMsgs, extracted.threadId, userId) : extracted.threadId) : undefined);
  const normThread = candThread && candThread !== userId
    ? (allMsgs.length ? resolveThreadRoot(allMsgs, candThread, userId) : candThread)
    : undefined;
  const threadExtra = normThread ? { threadId: normThread } : {};
  const cards = myReqs.map((q) => {
    const t = tasks.find((x) => x.id === q.taskId);
    const card: AssistantDispatch = {
      taskId: q.taskId!, ...(q.roleId || t?.roleId ? { roleId: q.roleId || t?.roleId } : {}), ...(t?.roleName ? { roleName: t.roleName } : {}), ...(t?.project ? { project: t.project } : {}),
      mode: q.kind === "start" ? "new" : "follow", ...(q.kind === "continue" && q.mutationId ? { mutationId: q.mutationId } : {}), requestId: q.id,
    };
    return { card, title: String(t?.title || t?.task || "").split("\n")[0].slice(0, 60) };
  });
  const msg = (extra: Partial<AssistantMsg> & { text: string }): AssistantMsg => ({ id: newId(), role: "assistant", ts, replyTo: userId, ...threadExtra, ...extra });
  const asked = myAsks.map((a) => askCardMsg(a, ts, userId, normThread));
  if (proposal?.id === userId) asked.push(roleProposalMessage(proposal, ts, normThread));
  const ok = r.outcome === "done" || (r.outcome === "failed" && r.report === NO_CONCLUSION && (cards.length > 0 || asked.length > 0));
  if (ok) {
    if (!cards.length) return [...(r.outcome === "done" ? [msg({ text: cleanReport })] : []), ...asked];
    return [...cards.map((c, i) => msg({ text: i === 0 && r.outcome === "done" ? cleanReport : cardLabel(c.card, c.title), dispatch: c.card })), ...asked];
  }
  return [msg({ text: r.report, error: true }), ...cards.map((c) => msg({ text: cardLabel(c.card, c.title), dispatch: c.card })), ...asked];
}
function roleProposalMessage(p: RoleProposalView, ts: string, threadId?: string): AssistantMsg {
  return { id: `role-proposal-${p.id}`, role: "assistant", ts, replyTo: p.id, ...(threadId ? { threadId } : {}), text: roleProposalText(p), roleProposal: p };
}
/** 一张 ask_user 卡在主对话里的那条回话：正文是纯文本兜底（移动端 / 飞书照着打字回答），网页按 askUser 画成卡 */
export function askCardMsg(a: Pick<AskRecord, "id" | "questions">, ts: string, replyTo?: string, threadId?: string): AssistantMsg {
  return { id: newId(), role: "assistant", ts, ...(replyTo ? { replyTo } : {}), ...(threadId ? { threadId } : {}), text: askFallbackText(a.questions), askUser: { id: a.id, questions: a.questions, modelInput: true } };
}

/** daemon 重启后：没下文、也不在老路径处理中的那几句，bridge / 队列里有 assistant:<id> 的命令 = 还在主会话手里，记回在途。
 *  查不到命令的照今天的 orphan 处理（界面给重发，飞书来的启动时补一句）。每个数据根只找一次 */
export async function recoverOrgPending(deps: CommandDeps, root = DATA, nowMs = Date.now()): Promise<number> {
  orgRecovered.add(root);   // 先占位（assistantState 每 1.5s 可能并发触发），失败再放开让下次重试（评审 L5）
  try { return await recoverOrgPendingInner(deps, root, nowMs); } catch (e) { orgRecovered.delete(root); throw e; }
}
async function recoverOrgPendingInner(deps: CommandDeps, root: string, nowMs: number): Promise<number> {
  const all = readThread(root), answered = new Set(all.filter((m) => m.role === "assistant" && m.replyTo).map((m) => m.replyTo!)), busy = inFlight(root);
  const cands = all.filter((u) => u.role === "user" && !answered.has(u.id) && !busy.has(u.id) && nowMs - (Date.parse(u.ts) || 0) <= REPORT_MAX_AGE_MS);
  if (!cands.length) return 0;
  const tasks = deps.tasks();
  let n = 0;
  for (const u of cands) {
    const org = orgMainTask(tasks, u), session = org && deps.session(org);
    if (!session) continue;
    const mid = `assistant:${u.id}`;
    if (deps.queued(session.id, mid) || deps.command(session.id, mid)) { orgSet(root).add(u.id); n++; }
  }
  if (n) log(`assistant: 重启后找回 ${n} 句还在主会话手里的话`);
  return n;
}

/** 发给主会话的那几句：命令到终态就把这一轮投影成回话（orgTurnReplies），走 reply 照常送回飞书。
 *  没下发（被撤回 / /new 清掉）或主会话不在了：不再在途，照 orphan 处理——工作台给重发，飞书来的补一句请重发（手机上没有重发键） */
export async function sweepOrgMainTurns(deps: CommandDeps, root = DATA, nowMs = Date.now()): Promise<number> {
  const mine = orgSet(root);
  if (!mine.size) return 0;
  const all = readThread(root), byId = new Map(all.filter((m) => m.role === "user").map((m) => [m.id, m]));
  const answered = new Set(all.filter((m) => m.role === "assistant" && m.replyTo).map((m) => m.replyTo!));
  const tasks = deps.tasks();
  let added = 0, ledger: MainRequest[] | null = null, asks: AskRecord[] | null = null;
  const lost = (u: AssistantMsg | undefined, why: string) => {
    if (!u) return;
    mine.delete(u.id);
    log(`assistant: ${u.id} 在主会话里没有下文（${why}），按 orphan 处理`);
    if (u.origin) { reply({ id: newId(), role: "assistant", ts: new Date(nowMs).toISOString(), replyTo: u.id, error: true, text: `这句没送到 ${assistantName()} 主会话（${why}），请重发一遍。` }, u.origin, root); added++; }
  };
  for (const id of [...mine]) {
    const u = byId.get(id);
    if (!u || answered.has(id)) { mine.delete(id); continue; }
    const org = orgMainTask(tasks, u);
    if (!org) { lost(u, "主会话不在了"); continue; }
    const age = nowMs - (Date.parse(u.ts) || 0);
    let r: Awaited<ReturnType<typeof judgeCommand>>;
    try { r = await judgeCommand(deps, org, `assistant:${id}`, age); }
    catch (e) { log(`assistant: 判主会话这一轮 ${id} 出错 ${errText(e)}，下一轮再看`); continue; }
    if (!r) continue;
    if (r.outcome === "cancelled" || !deps.session(org)) { lost(u, r.outcome === "cancelled" ? "被撤回或会话被重置" : "主会话没有会话记录"); continue; }
    mine.delete(id);
    ledger ??= readLedger(root);
    asks ??= readAsks(root);
    let proposal: RoleProposalView | undefined;
    try { proposal = roleProposal(id, root); } catch (e) { log(`assistant: 角色建议读不到 ${errText(e)}`); }
    const turnMsgs = orgTurnReplies(id, r, ledger.filter((q) => q.mainTaskId === org.id), tasks, nowMs, asks.filter((a) => a.orgTaskId === org.id), proposal, all);
    for (const m of turnMsgs) { reply(m, u.origin, root, { silent: true }); added++; }
    // 单轮可能同时产生正文与 askUser / 提案卡：只挑优先级最高的一条发通知，避免同一轮连弹两张横幅
    const pick = turnMsgs.find((m) => m.askUser || m.ask || m.roleProposal)
      || turnMsgs.find((m) => m.error)
      || turnMsgs.find((m) => !m.dispatch && m.text?.trim());
    if (pick) emitAssistantCardNotify(pick, root);
  }
  return added;
}

/** 主会话在「不是这句 user 的那一轮」里派的活（consult 迟到的答复引出的补充轮、那句话已经投影过之后的轮次、
 *  不是用户的话引起的轮次）：sweepOrgMainTurns 不会再给它们出卡，这里补一张，不然派出去了用户看不见（规则 9）。
 *  这句话还在主会话手里的不碰（这一轮收尾时一起出）。台账没变（mtime）就不重读 */
const strayChecked = new Map<string, number>();
/** 这句话已经成了 orphan、不会再有那一轮的回话：不在途、这个数据根启动后已经找回过一次、发出超过 LOST_AFTER。
 *  补卡时它的「主回合还没投影」就不再等（工作台来的话丢了没有回话，以前会一直等到 7 天窗口过去，卡永远不出——评审 L4） */
const orphaned = (u: AssistantMsg, mine: ReadonlySet<string>, root: string, nowMs: number) =>
  !mine.has(u.id) && orgRecovered.has(root) && nowMs - (Date.parse(u.ts) || 0) > LOST_AFTER_MS;
async function sweepStrayCards(getDeps: () => Promise<CommandDeps>, root: string, nowMs: number): Promise<number> {
  let mtime = 0;
  try { mtime = statSync(join(root, "roles", "main-requests.jsonl")).mtimeMs; } catch { return 0; }
  if (strayChecked.get(root) === mtime) return 0;
  const all = readThread(root), carded = new Set(all.map((m) => m.dispatch?.requestId).filter(Boolean)), mine = orgSet(root);
  const users = new Map(all.filter((m) => m.role === "user").map((m) => [m.id, m]));
  const stray = readLedger(root).filter((q) => q.taskId && !carded.has(q.id) && nowMs - (Date.parse(q.at) || 0) <= REPORT_MAX_AGE_MS);
  if (!stray.length) { strayChecked.set(root, mtime); return 0; }
  const tasks = (await getDeps()).tasks();
  let added = 0, deferred = false;
  for (const q of stray) {
    if (!tasks.some((t) => t.kind === "org-main" && t.id === q.mainTaskId && !t.orgRetired)) continue;
    if (q.userMsgId && mine.has(q.userMsgId)) { deferred = true; continue; }
    const u = q.userMsgId ? users.get(q.userMsgId) : undefined;
    // 这句话的主回合还没投影（重启后还没找回、或刚发出）：等它那一轮一起出卡，不抢在正文前面；已经是 orphan 的不等，卡挂在它下面
    if (u && !all.some((m) => m.role === "assistant" && m.replyTo === u.id) && !orphaned(u, mine, root, nowMs)) { deferred = true; continue; }
    for (const m of orgTurnReplies(q.userMsgId || "", { outcome: "failed", report: NO_CONCLUSION }, [{ ...q, userMsgId: q.userMsgId || "" }], tasks, nowMs, [], undefined, all)) {
      reply({ ...m, ...(u ? {} : { replyTo: undefined }) }, u?.origin, root);
      added++;
    }
  }
  if (!deferred) strayChecked.set(root, mtime);
  return added;
}

/** 主会话在「不是这句 user 的那一轮」里调的 ask_user（迟到答复引出的补充轮、那句话已经投影过之后、不是用户的话引起的轮次）：
 *  sweepOrgMainTurns 不会再出这张卡，这里补（同 sweepStrayCards 的规矩：这句还在主会话手里、或它的主回合还没投影的先等）。台账没变（mtime）就不重读 */
const strayAsksChecked = new Map<string, number>();
async function sweepStrayAsks(getDeps: () => Promise<CommandDeps>, root: string, nowMs: number): Promise<number> {
  let mtime = 0;
  try { mtime = statSync(asksFile(root)).mtimeMs; } catch { return 0; }
  if (strayAsksChecked.get(root) === mtime) return 0;
  const all = readThread(root), carded = new Set(all.map((m) => m.askUser?.id).filter(Boolean)), mine = orgSet(root);
  const stray = readAsks(root).filter((a) => !carded.has(a.id) && nowMs - (Date.parse(a.at) || 0) <= REPORT_MAX_AGE_MS);
  if (!stray.length) { strayAsksChecked.set(root, mtime); return 0; }
  const users = new Map(all.filter((m) => m.role === "user").map((m) => [m.id, m]));
  const tasks = (await getDeps()).tasks();
  let added = 0, deferred = false;
  for (const a of stray) {
    if (!tasks.some((t) => t.kind === "org-main" && t.id === a.orgTaskId && !t.orgRetired)) continue;
    if (a.userMsgId && mine.has(a.userMsgId)) { deferred = true; continue; }
    const u = a.userMsgId ? users.get(a.userMsgId) : undefined;
    if (u && !all.some((m) => m.role === "assistant" && m.replyTo === u.id) && !orphaned(u, mine, root, nowMs)) { deferred = true; continue; }
    reply(askCardMsg(a, new Date(nowMs).toISOString(), u?.id), u?.origin, root);
    added++;
  }
  if (!deferred) strayAsksChecked.set(root, mtime);
  return added;
}

/** 角色时间线里「开新任务」：直接派给这个角色（人自己点的，不过模型）。同一道 allowedRoots 闸、权限逐条审批 */
export async function dispatchToRole(roleId: string, text: string, images?: unknown, engine?: AssistantEngine, rawUploadScope?: string): Promise<{ ok: boolean; msg: string; taskId?: string }> {
  const t = String(text || "").trim();
  const uploadScope = typeof rawUploadScope === "string" ? rawUploadScope.trim() : "";
  const hasImages = Array.isArray(images) && images.length > 0;
  if (!t) {
    if (hasImages && !uploadScope) return { ok: false, msg: "光有图不知道要办什么：说一句话再发" };
    if (uploadScope) return { ok: false, msg: "光有附件不知道要办什么：说一句话再发" };
    return { ok: false, msg: "内容为空" };
  }
  const v = validateImageInputs(images);
  if ("msg" in v) return { ok: false, msg: v.msg };
  if (uploadScope) {
    try { uploadScopeDir(uploadScope); } catch (e) { return { ok: false, msg: errText(e) }; }
  }
  const role = roleBriefs().find((r) => r.id === roleId);
  if (!role) return { ok: false, msg: "这个角色现在不可用（可能已归档）" };
  try {
    const pics = v.images.map((im) => ({ media_type: im.mediaType, data: im.bin.toString("base64") }));
    const task = await dispatchTask({ dir: role.dir, prompt: t, role: role.id, ordinary: true, ...dispatchEngine(engine), ...(pics.length ? { images: pics } : {}), ...(uploadScope ? { uploadScope } : {}) });
    return { ok: true, msg: `已派给 ${role.name}`, taskId: task.id };
  } catch (e) { return { ok: false, msg: `没派出去：${errText(e)}` }; }
}

/** 选角色卡上点了某个角色：用那张卡里存的 instruction 派给它。卡只能被回应一次 */
export async function assistantChoose(askId: string, roleId: string): Promise<{ ok: boolean; msg: string }> {
  const all = readThread();
  const ask = all.find((m) => m.id === askId && m.ask);
  if (!ask?.ask) return { ok: false, msg: "这张卡不存在" };
  if (all.some((m) => m.resolves === askId)) return { ok: false, msg: "这张卡已经处理过了" };
  const role = roleBriefs().find((r) => r.id === roleId);
  if (!role) return { ok: false, msg: "这个角色现在不可用（可能已归档）" };
  await execute({ kind: "dispatch", role, instruction: ask.ask.instruction, reply: "" }, ask.replyTo || ask.id, askId);
  return { ok: true, msg: `交给 ${role.name}` };
}

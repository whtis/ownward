// 飞书私聊 → 指定角色（多机器人模式）：
// 当某个角色绑定了独立的飞书机器人后，本人在飞书私聊该机器人：
//   - 默认续聊该角色最近活跃的未归档 V4 任务（与 RoleChat.tsx 一致）；若无活跃任务则通过 dispatchToRole 新派；
//   - 引用机器人之前发的某条任务卡/结论时，精准续聊那条任务；
//   - 发 `/new` 或 `/new <内容>` 时强制开启新任务会话；
//   - 角色完成该轮后，通过 sweepLarkRoleReplies 按命令终态（command-report.ts judgeCommand）将结论原话以 markdown 发回该角色飞书私聊。
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { isArchived } from "./archived-sessions.ts";
import { dispatchToRole, isNewConversationCommand } from "./assistant.ts";
import { judgeCommand, realCommandDeps, REPORT_MAX_CHARS, type CommandDeps } from "./command-report.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { messageText, postText, senderOpenId } from "./lark-assistant.ts";
import { resolveBotForEvent, type LarkBotBinding } from "./lark-bots.ts";
import { buildNoticeCard, sendCardToChat, sendMarkdownToChat, sendTextToChat, type ChatSendResult } from "./lark-cards.ts";
import { getRole } from "./roles.ts";
import { createSessionService } from "./session-service.ts";
import { cfg, DATA, log, taskLink } from "./util.ts";

export interface RoleLarkPending {
  id: string;
  botId: string;
  profile: string;
  roleId: string;
  roleName: string;
  chatId: string;
  userMessageId: string;
  taskId: string;
  mutationId: string;
  mode: "new" | "follow";
  createdAt: string;
  reportedAt?: string;
}

interface RoleChatState {
  pending: RoleLarkPending[];
  messageTasks: Record<string, string>;
  forceNewChats: Record<string, string>;
  handledMessages: string[];
}

export interface LarkRoleChatDeps {
  dispatch: (roleId: string, text: string) => Promise<{ ok: boolean; msg: string; taskId?: string }>;
  follow: (task: WorkTask, text: string, mutationId: string) => Promise<{ ok: boolean; msg?: string }>;
  tasks: () => WorkTask[];
  roleName: (roleId: string) => string;
  isArchivedTask: (taskId: string) => boolean;
  sendText: (chatId: string, text: string, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  sendMarkdown: (chatId: string, md: string, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  sendCard: (chatId: string, card: object, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  dataRoot: string;
}

const MESSAGE_ID_RE = /^om_[\w-]+$/;
const CHAT_ID_RE = /^oc_[\w-]+$/;
const NEW_PREFIX_RE = /^\/(?:new|clear)(?:\s+([\s\S]*))?$/i;
const MAX_PENDING = 200;
const MAX_HANDLED = 500;
const MAX_MSG_MAP = 300;
const REPORT_MAX_AGE_MS = 24 * 60 * 60_000;
const OUTCOME: Record<string, string> = { done: "✅ ", failed: "❌ ", interrupted: "⏹ ", unknown: "❔ ", cancelled: "🚫 " };

const clip = (v: string, n: number) => (v.length > n ? `${v.slice(0, n - 1)}…` : v);

function stateFile(root: string): string {
  return join(root, "lark", "role-chat.json");
}

function loadState(root: string): RoleChatState {
  const f = stateFile(root);
  if (!existsSync(f)) return { pending: [], messageTasks: {}, forceNewChats: {}, handledMessages: [] };
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    return {
      pending: Array.isArray(parsed?.pending) ? parsed.pending : [],
      messageTasks: parsed?.messageTasks && typeof parsed.messageTasks === "object" ? parsed.messageTasks : {},
      forceNewChats: parsed?.forceNewChats && typeof parsed.forceNewChats === "object" ? parsed.forceNewChats : {},
      handledMessages: Array.isArray(parsed?.handledMessages) ? parsed.handledMessages : [],
    };
  } catch {
    return { pending: [], messageTasks: {}, forceNewChats: {}, handledMessages: [] };
  }
}

function saveState(root: string, state: RoleChatState): void {
  const f = stateFile(root);
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  const trimmedPending = state.pending.slice(-MAX_PENDING);
  const trimmedHandled = state.handledMessages.slice(-MAX_HANDLED);
  const msgEntries = Object.entries(state.messageTasks).slice(-MAX_MSG_MAP);
  writeFileAtomic(f, JSON.stringify({
    pending: trimmedPending,
    messageTasks: Object.fromEntries(msgEntries),
    forceNewChats: state.forceNewChats,
    handledMessages: trimmedHandled,
  }, null, 2) + "\n", { mode: 0o600 });
}

function defaultDeps(root = DATA): LarkRoleChatDeps {
  return {
    dispatch: (roleId, text) => dispatchToRole(roleId, text),
    follow: async (task, text, mutationId) => {
      try {
        const svc = createSessionService(task.id, [task.cwd, ...(task.extraDirs ?? [])]);
        await svc.send(task.id, { text, clientMutationId: mutationId, solo: true });
        return { ok: true };
      } catch (e) {
        return { ok: false, msg: e instanceof Error ? e.message : String(e) };
      }
    },
    tasks: () => loadTasks(),
    roleName: (roleId) => getRole(roleId)?.name || roleId,
    isArchivedTask: (taskId) => {
      const task = loadTasks().find((t) => t.id === taskId);
      const lastAt = task ? Date.parse(task.endedAt || task.startedAt || "") || 0 : 0;
      return isArchived(taskId, lastAt, root);
    },
    sendText: sendTextToChat,
    sendMarkdown: sendMarkdownToChat,
    sendCard: sendCardToChat,
    dataRoot: root,
  };
}

let customDeps: Partial<LarkRoleChatDeps> | null = null;
export function useLarkRoleChatForTest(patch: Partial<LarkRoleChatDeps> | null): void {
  customDeps = patch;
}

function getDeps(override?: Partial<LarkRoleChatDeps>): LarkRoleChatDeps {
  const root = override?.dataRoot ?? customDeps?.dataRoot ?? DATA;
  return { ...defaultDeps(root), ...(customDeps ?? {}), ...(override ?? {}), dataRoot: root };
}

/** 找到某个角色适合续聊的最近一个未归档 V4 任务（与 RoleChat.tsx 选法对齐：优先运行中，否则最近活动时间）。 */
export function pickContinuableRoleTask(
  roleId: string,
  tasks: readonly WorkTask[],
  isArchivedTask: (taskId: string) => boolean,
): WorkTask | null {
  const candidates = tasks.filter((t) =>
    t.roleId === roleId
    && t.kind !== "role-main"
    && t.kind !== "org-main"
    && !t.roomId
    && !isArchivedTask(t.id),
  );
  if (!candidates.length) return null;
  const running = candidates.filter((t) => t.status === "running");
  const pool = running.length ? running : candidates;
  const timeOf = (t: WorkTask) => Date.parse(t.endedAt || t.startedAt || "") || 0;
  return [...pool].sort((a, b) => timeOf(b) - timeOf(a))[0] ?? null;
}

/** 判断入站消息是否属于某个绑定到角色的飞书机器人。 */
export function roleBotForMessage(p: any): LarkBotBinding | null {
  if (p?.chat_type !== "p2p") return null;
  const bot = resolveBotForEvent(p);
  if (!bot || !bot.enabled || bot.target.kind !== "role") return null;
  return bot;
}

/** 飞书私聊 → 绑定角色入口。返回 true 表示该事件已归角色机器人处理（含非本人被拒）。 */
export async function handleRoleLarkIntake(p: any, override?: Partial<LarkRoleChatDeps>): Promise<boolean> {
  const bot = roleBotForMessage(p);
  if (!bot || bot.target.kind !== "role") return false;
  const roleId = bot.target.roleId;
  const sender = senderOpenId(p);
  if (!sender || sender !== bot.ownerOpenId) {
    log(`lark-role-chat: rejected message from non-owner (sender=${sender || "missing"}, bot=${bot.id})`);
    return true;
  }
  const messageId = String(p?.message_id || p?.id || "");
  const chatId = String(p?.chat_id || "");
  if (!MESSAGE_ID_RE.test(messageId) || !CHAT_ID_RE.test(chatId)) return true;

  const deps = getDeps(override);
  const state = loadState(deps.dataRoot);
  if (state.handledMessages.includes(messageId)) return true;
  state.handledMessages.push(messageId);

  const msgType = String(p?.message_type || "text");
  if (msgType !== "text" && msgType !== "post") {
    saveState(deps.dataRoot, state);
    void deps.sendText(chatId, "飞书私聊角色目前仅支持文字消息，图片或文件请到工作台发给该角色。", messageId, bot.profile);
    return true;
  }

  const rawText = msgType === "post" ? postText(p.content) : messageText(p.content);
  const trimmed = rawText.trim();
  if (!trimmed) {
    saveState(deps.dataRoot, state);
    void deps.sendText(chatId, "消息内容为空，请发送具体要交代的事。", messageId, bot.profile);
    return true;
  }

  if (isNewConversationCommand(trimmed)) {
    state.forceNewChats[chatId] = new Date().toISOString();
    saveState(deps.dataRoot, state);
    void deps.sendText(chatId, "✅ 下条消息将开启新任务会话（直接发 `/new 你的需求` 也可立刻新开）。", messageId, bot.profile);
    return true;
  }

  let forceNew = Boolean(state.forceNewChats[chatId]);
  let text = trimmed;
  const newMatch = NEW_PREFIX_RE.exec(trimmed);
  if (newMatch) {
    forceNew = true;
    text = String(newMatch[1] || "").trim();
  }
  delete state.forceNewChats[chatId];

  const roleName = deps.roleName(roleId);
  const allTasks = deps.tasks();
  const parentId = String(p?.parent_id || p?.root_id || "").trim();
  const quotedTaskId = !forceNew && parentId ? state.messageTasks[parentId] : undefined;
  const quotedTask = quotedTaskId
    ? allTasks.find((t) => t.id === quotedTaskId && t.roleId === roleId && !deps.isArchivedTask(t.id))
    : undefined;
  const targetTask = forceNew
    ? null
    : (quotedTask ?? pickContinuableRoleTask(roleId, allTasks, deps.isArchivedTask));

  let taskId = "";
  let mutationId = "";
  let mode: "new" | "follow" = "new";

  if (targetTask) {
    mode = "follow";
    taskId = targetTask.id;
    mutationId = `lark-role:${bot.id}:${messageId}`;
    const res = await deps.follow(targetTask, text, mutationId);
    if (!res.ok) {
      saveState(deps.dataRoot, state);
      void deps.sendText(chatId, `⚠️ 没发给 ${roleName}：${res.msg || "发送失败"}`, messageId, bot.profile);
      return true;
    }
  } else {
    mode = "new";
    const res = await deps.dispatch(roleId, text);
    if (!res.ok || !res.taskId) {
      saveState(deps.dataRoot, state);
      void deps.sendText(chatId, `⚠️ 没派给 ${roleName}：${res.msg || "派发失败"}`, messageId, bot.profile);
      return true;
    }
    taskId = res.taskId;
    mutationId = `dispatch:${taskId}`;
  }

  const entry: RoleLarkPending = {
    id: `${bot.id}:${messageId}`,
    botId: bot.id,
    profile: bot.profile,
    roleId,
    roleName,
    chatId,
    userMessageId: messageId,
    taskId,
    mutationId,
    mode,
    createdAt: new Date().toISOString(),
  };
  state.pending.push(entry);
  saveState(deps.dataRoot, state);

  const card = buildNoticeCard({
    text: `${mode === "follow" ? `📨 已追加给 ${roleName}` : `📨 已派给 ${roleName}`}\n${clip(text, 300)}`,
    context: [mode === "follow" ? `续聊任务 ${taskId}` : `新任务 ${taskId}`, "完成后结果会自动回到这里"],
    actions: [{ text: "打开任务", url: taskLink(taskId), primary: true }],
    source: "lark",
  });
  void deps.sendCard(chatId, card, messageId, bot.profile).then((sent) => {
    if (sent.ok && sent.messageId) {
      const latest = loadState(deps.dataRoot);
      latest.messageTasks[sent.messageId] = taskId;
      saveState(deps.dataRoot, latest);
    } else if (!sent.ok) {
      log(`lark-role-chat: receipt card send failed (${bot.id}): ${sent.error}`);
    }
  }).catch(() => {});
  return true;
}

let sweeping = false;
let sweepDirty = false;

/** 将角色完成的飞书私聊轮次结论发回对应角色机器人私聊（挂在 daemon kickReports + 10s 巡检）。 */
export async function sweepLarkRoleReplies(
  injected?: CommandDeps,
  override?: Partial<LarkRoleChatDeps>,
  nowMs = Date.now(),
): Promise<number> {
  if (cfg.prerelease?.enabled === true) return 0;
  if (sweeping) { sweepDirty = true; return 0; }
  sweeping = true;
  let sentCount = 0;
  try {
    do {
      sweepDirty = false;
      sentCount += await sweepLarkRoleRepliesOnce(injected, override, nowMs);
    } while (sweepDirty);
  } finally {
    sweeping = false;
  }
  return sentCount;
}

async function sweepLarkRoleRepliesOnce(
  injected: CommandDeps | undefined,
  override: Partial<LarkRoleChatDeps> | undefined,
  nowMs: number,
): Promise<number> {
  const deps = getDeps(override);
  const state = loadState(deps.dataRoot);
  const open = state.pending.filter((p) => !p.reportedAt && nowMs - (Date.parse(p.createdAt) || 0) <= REPORT_MAX_AGE_MS);
  if (!open.length) return 0;

  const cmdDeps = injected ?? await realCommandDeps(deps.dataRoot);
  const tasks = cmdDeps.tasks();
  let sentCount = 0;
  let dirty = false;

  for (const item of open) {
    const task = tasks.find((t) => t.id === item.taskId);
    const ageMs = nowMs - (Date.parse(item.createdAt) || 0);
    const judged = !task
      ? { outcome: "failed" as const, report: "这个任务已经不在了，结果带不回来。" }
      : await judgeCommand(cmdDeps, task, item.mutationId, ageMs);
    if (!judged) continue;

    const who = [item.roleName || item.roleId, task?.project].filter(Boolean).join(" · ");
    const prefix = judged.outcome === "done" ? "" : (OUTCOME[judged.outcome] ?? "");
    const body = `${prefix}${judged.report}`.trim();
    const md = [
      clip(body, REPORT_MAX_CHARS),
      judged.truncated || body.length > REPORT_MAX_CHARS ? "（结论太长，只带回了开头，完整的在任务里）" : "",
      `—— ${who} · ${taskLink(item.taskId)}`,
    ].filter(Boolean).join("\n");

    const res = await deps.sendMarkdown(item.chatId, md, item.userMessageId, item.profile);
    if (!res.ok) {
      log(`lark-role-chat: report send failed (${item.id}): ${res.error}`);
      continue;
    }
    item.reportedAt = new Date(nowMs).toISOString();
    if (res.messageId) state.messageTasks[res.messageId] = item.taskId;
    dirty = true;
    sentCount++;
  }

  if (dirty) saveState(deps.dataRoot, state);
  return sentCount;
}

// 飞书私聊 → 主助手（2026-11-05）：你私聊机器人说一句话，交给主助手（src/assistant.ts）按 prompts/assistant.md 分派；
// 它的每条回话（派给谁 / 追加到哪个任务 / 选角色卡 / 直接回答 / 失败 / 带回的结论）引用你那句原话发回同一个私聊；
// 结论是整段原文，不裁、不进卡——你要的是结果本身，能直接转发。
//
// 准入是规则不是模型（与排查助手 support.ts 同一条思路，ROADMAP「别让 AI 猜要不要处理」）：
//   · 开着 assistant.lark.enabled + 私聊 + 发送者是你本人（notify.larkUserId）。别人私聊机器人的话不转——主助手会派任务、花额度，只听你的；
//     群里的话也不转：那是 triage 的事（要不要提醒你），不是派活。
//   · 「排查 …」「纠正 …」仍归排查助手：support 先判（isSupportMessage），这里只接它不要的；没开 support 时这两个前缀也归主助手。
//   · 收文字（text）和富文本（post，手机上带格式 / 带图发出来的就是它，只取文字）。纯图片 / 文件主助手接不了（它只分派，不读材料），
//     回一句说清楚，不静默吞掉（规则 9）。
// 接管 = projectOne 不再 touchChat（飞书 tab 不计未读）、triage 不再分流（免得同一句话又推一条通知）。
// 去重靠 assistantSend 的 cid（lark:<message_id>）：durable ingress 重放同一条消息不会派两次。
import type { AssistantMsg, AssistantOrigin } from "./assistant.ts";
import { assistantNew, assistantSend, isNewConversationCommand } from "./assistant.ts";
import { REPORT_MAX_CHARS } from "./command-report.ts";
import { resolveAssistantLarkBot, resolveBotForEvent } from "./lark-bots.ts";
import { buildAssistantAskCard, buildNoticeCard, sendCardToChat, sendMarkdownToChat, sendTextToChat, type ChatSendResult } from "./lark-cards.ts";
import { cfg, log, taskLink } from "./util.ts";

export function senderOpenId(p: any): string {
  return String(p?.sender_open_id || (typeof p?.sender_id === "string" ? p.sender_id : p?.sender?.sender_id?.open_id) || "");
}
export function messageText(content: unknown): string {
  const raw = typeof content === "string" ? content : "";
  try { const j = JSON.parse(raw); if (j && typeof j.text === "string") return j.text.trim(); } catch {}
  return raw.trim();
}

export const larkAssistantEnabled = () => cfg.assistant?.lark?.enabled === true;

/** sendText / sendMarkdown / sendCard 的第三个参数是要引用回复的那条消息（om_），第四个参数为多机器人 profile */
export interface LarkAssistantDeps {
  send: (text: string, cid: string, origin: AssistantOrigin) => { ok: boolean; id?: string; msg: string };
  sendText: (chatId: string, text: string, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  sendMarkdown: (chatId: string, md: string, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  sendCard: (chatId: string, card: object, replyTo?: string, profile?: string) => Promise<ChatSendResult>;
  /** 私聊里打 /new、/clear：主助手开新对话（重放同一条消息时它自己认得「已经是新对话了」） */
  newConversation?: (origin: AssistantOrigin) => Promise<{ ok: boolean; msg: string }>;
}
const prodDeps: LarkAssistantDeps = { send: assistantSend, newConversation: (origin) => assistantNew(origin), sendText: sendTextToChat, sendMarkdown: sendMarkdownToChat, sendCard: sendCardToChat };
let deps: LarkAssistantDeps = prodDeps;
export function useLarkAssistantForTest(patch: Partial<LarkAssistantDeps> | null) { deps = patch ? { ...prodDeps, ...patch } : prodDeps; answered.clear(); }

const MESSAGE_ID = /^om_[\w-]+$/;

/** 这条飞书消息是不是给主助手的：开着 + 私聊 + 你本人 + 不是排查助手的。支持多机器人按绑定目标与各自 ownerOpenId 校验。 */
export function isAssistantMessage(p: any): boolean {
  if (p?.chat_type !== "p2p") return false;
  if (!MESSAGE_ID.test(String(p?.message_id || p?.id || ""))) return false;
  if (p?._botId || p?._profile) {
    const bot = resolveBotForEvent(p);
    if (!bot || !bot.enabled || bot.target.kind !== "assistant") return false;
    return Boolean(bot.ownerOpenId) && senderOpenId(p) === bot.ownerOpenId;
  }
  if (!larkAssistantEnabled()) return false;
  const owner = String(cfg.notify?.larkUserId || "");
  if (!owner || senderOpenId(p) !== owner) return false;
  return true;
}

/** 富文本（post）里的文字：{title, content: [[{tag:"text"|"a"|"at"|"img"…}]]}，老接口还套一层语言键 {zh_cn: {…}}。
 *  段落之间换行，链接取文字，@ 取人名，图片记成 [图片]；不是这个结构就按原文（lark-cli 拍平过的已经是文字） */
export function postText(content: unknown): string {
  const raw = typeof content === "string" ? content : "";
  let p: any;
  try { p = JSON.parse(raw); } catch { return raw.trim(); }
  if (!p || typeof p !== "object") return raw.trim();
  if (!Array.isArray(p.content)) { const inner = Object.values(p).find((v: any) => v && typeof v === "object" && Array.isArray(v.content)); if (inner) p = inner; }
  if (!Array.isArray(p.content)) return typeof p.text === "string" ? p.text.trim() : raw.trim();
  const para = (line: unknown) => (Array.isArray(line) ? line : []).map((el: any) => {
    if (!el || typeof el !== "object") return "";
    if (el.tag === "img") return "[图片]";
    if (el.tag === "at") return `@${el.user_name || ""}`;
    return typeof el.text === "string" ? el.text : "";
  }).join("");
  return [typeof p.title === "string" ? p.title : "", ...p.content.map(para)].map((s) => s.trim()).filter(Boolean).join("\n").trim();
}

/** 入口：projectOne 遇到私聊消息调这里，返回 true = 已接管（含「只收文字」「内容为空」这类当场回话的情况）。
 *  当场回话不等它发完：lark-cli 一次要几秒，卡在这里会拖住后面的事件（审批卡回调也在同一条投影链上） */
export async function handleAssistantIntake(p: any): Promise<boolean> {
  if (!isAssistantMessage(p)) return false;
  const messageId = String(p.message_id || p.id), chatId = String(p.chat_id || "");
  const botId = typeof p._botId === "string" && p._botId ? p._botId : undefined;
  const profile = typeof p._profile === "string" && p._profile ? p._profile : undefined;
  const origin: AssistantOrigin = { kind: "lark", chatId, messageId, ...(botId ? { botId } : {}), ...(profile ? { profile } : {}) };
  const type = String(p.message_type || "text");
  if (type !== "text" && type !== "post") {
    log(`lark-assistant: ${messageId} 是 ${type} 消息，主助手只收文字`);
    sayOnce(messageId, chatId, "主助手只收文字。图片 / 文件请到工作台直接发给角色。", profile);
    return true;
  }
  const said = type === "post" ? postText(p.content) : messageText(p.content);
  if (isNewConversationCommand(said) && deps.newConversation) {
    void deps.newConversation(origin).then((r) => { if (!r.ok) sayOnce(messageId, chatId, r.msg, profile); }).catch((e) => sayOnce(messageId, chatId, `没开成新对话：${String(e?.message ?? e)}`, profile));
    return true;
  }
  try {
    const { handlePluginLarkIntake } = await import("./plugins/loader.ts");
    if (await handlePluginLarkIntake(p, {
      sendText: (cId, txt, replyTo) => deps.sendText(cId, txt, replyTo, profile),
      sendMarkdown: (cId, md, replyTo) => deps.sendMarkdown(cId, md, replyTo, profile),
      sendCard: (cId, card, replyTo) => deps.sendCard(cId, card, replyTo, profile),
    })) {
      return true;
    }
  } catch (e) { log(`lark-assistant plugin hook error: ${String((e as Error)?.message || e)}`); }
  const r = deps.send(said, `lark:${messageId}`, origin);
  if (!r.ok) sayOnce(messageId, chatId, r.msg, profile);   // 「内容为空」「太长了」这类当场拒掉的也要让手机上看到为什么
  return true;
}
/** 当场回话每条消息只说一次（同一条消息被重放 / 重试时不刷屏）；进程内记忆就够——重放主要发生在同一进程里 */
const answered = new Set<string>();
function sayOnce(messageId: string, chatId: string, text: string, profile?: string) {
  if (answered.has(messageId)) return;
  answered.add(messageId);
  if (answered.size > 500) answered.delete(answered.values().next().value!);
  void deps.sendText(chatId, text, messageId, profile).then((r) => { if (!r.ok) log(`lark-assistant: 没发到飞书：${r.error}`); }, (e) => log(`lark-assistant: 没发到飞书：${e}`));
}

// ---- 回话的形状 ----
export type LarkOutbound = { kind: "text"; text: string; markdown?: true } | { kind: "card"; card: object };
const OUTCOME: Record<string, string> = { done: "✅ ", failed: "❌ ", interrupted: "⏹ ", unknown: "❔ ", cancelled: "🚫 " };
const clip = (v: string, n: number) => (v.length > n ? `${v.slice(0, n - 1)}…` : v);

/** 纯函数：主助手的一条回话 → 发回飞书的形状。选角色卡带按钮（点了走 card.action.trigger → assistantChoose）；
 *  派了 / 追加了 → 带「打开任务」按钮的通知卡（手机上点得开；buildNoticeCard 按 notify.appLinks 加 App 深链），
 *  通知卡的首行是固定短文案当卡头（plain_text，放不下模型写的换行 / markdown）、主助手那句话从第二行起进正文
 *  （buildNoticeCard 的 noticeCardContent：首行 ≤40 字当标题，其余是正文）；
 *  带回的结论 → 整段 markdown 文字（不进卡；角色写的标题 / 列表 / 代码块照样渲染）：你要的是结果本身——可以直接转发、复制，
 *  替你转话的 agent 也能原样拿走；办成了就是角色的原话，没办成前面标一个结局，末尾一行落款说是谁办的、任务在哪。
 *  正文按 REPORT_MAX_CHARS 裁（带回来时就是这个上限），落款永远在；直接回答、失败 → 一行文字，像聊天 */
export function outboundFor(m: AssistantMsg): LarkOutbound {
  if (m.ask) return { kind: "card", card: buildAssistantAskCard(m.id, m.text, m.ask.instruction, m.ask.options) };
  if (m.report) {
    const { taskId, roleName, project, outcome, truncated } = m.report;
    const who = [roleName || "角色", project].filter(Boolean).join(" · ");
    const body = `${outcome === "done" ? "" : OUTCOME[outcome] ?? ""}${m.text}`.trim();
    return { kind: "text", markdown: true, text: [
      clip(body, REPORT_MAX_CHARS),
      truncated || body.length > REPORT_MAX_CHARS ? "（结论太长，只带回了开头，完整的在任务里）" : "",
      `—— ${who} · ${taskLink(taskId)}`,
    ].filter(Boolean).join("\n") };
  }
  if (m.dispatch) {
    const { taskId, roleName, project, mode } = m.dispatch;
    const who = [roleName, project].filter(Boolean).join(" · ");
    const title = mode === "follow" ? "📨 已追加到任务" : clip(`📨 已派给 ${roleName || "角色"}`, 40);
    return { kind: "card", card: buildNoticeCard({
      text: `${title}\n${clip(m.text, 600)}`,
      context: [mode === "follow" ? `任务 ${taskId}` : `新任务 ${taskId}`, ...(who ? [who] : [])],
      actions: [{ text: "打开任务", url: taskLink(taskId), primary: true }], source: "assistant",
    }) };
  }
  return { kind: "text", text: m.error ? `⚠️ ${m.text}` : m.text };
}

/** assistant.ts sendOut 调：把一条回话发回它来的那个私聊、引用你那句原话（origin.messageId），回「发到了没」。
 *  开关关着就只记日志（预发布的安全覆盖会关掉它，别从 dev 往真飞书发） */
export async function deliverToLark(origin: AssistantOrigin, m: AssistantMsg): Promise<boolean> {
  if (cfg.prerelease?.enabled === true) { log(`lark-assistant: 预发布模式跳过发回飞书（${m.id}）`); return false; }
  const explicitBot = origin.botId || origin.profile
    ? resolveBotForEvent({ _botId: origin.botId, _profile: origin.profile })
    : resolveAssistantLarkBot();
  const allowed = larkAssistantEnabled() || Boolean(origin.botId && explicitBot?.enabled && explicitBot.target.kind === "assistant");
  if (!allowed) { log(`lark-assistant: assistant.lark 关着，回话 ${m.id} 不发回飞书`); return false; }
  const profile = origin.profile || explicitBot?.profile || undefined;
  const out = outboundFor(m);
  const r = out.kind === "card" ? await deps.sendCard(origin.chatId, out.card, origin.messageId, profile)
    : out.markdown ? await deps.sendMarkdown(origin.chatId, out.text, origin.messageId, profile)
    : await deps.sendText(origin.chatId, out.text, origin.messageId, profile);
  if (!r.ok) log(`lark-assistant: 回话 ${m.id} 没发到飞书：${r.error}`);
  return r.ok;
}

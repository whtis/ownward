// 飞书互动卡片：把最常见的两类决策搬到飞书，离开电脑也能点——
//   ① agent 高危操作审批（批准/拒绝）+ 提问（选项按钮）；② routine 草稿 写入/跳过；③ 排查助手 选角色/判对判错（support.ts）。
// 发卡走 bot 身份的 interactive 消息；点按钮的回调走 card.action.trigger 事件
// （daemon 的 lark 消费循环把这个 key 分流到 handleCardAction）。
// 需在飞书开发者后台「事件与回调 → 回调配置」启用 card.action.trigger，否则收不到点击。
import { DATA, cfg, log, run, workbenchUrl } from "./util.ts";
import { appLink, appLinkForWorkbenchUrl, reportDraftAppLink } from "./app-links.ts";
import { resolveAssistantLarkBot, resolveBotForEvent } from "./lark-bots.ts";

/** 发卡结果：ok = 飞书真的收下了（lark-cli 退出码 0）；messageId 解析不出来也可能 ok。
 *  skipped = 没发（飞书关着 / 没配 larkUserId）——审批的「已通知手机」只认 ok（kernel/approval/service.ts） */
export interface CardSendResult { ok: boolean; messageId: string | null; skipped?: true; error?: string }

/** 可选的多机器人目标（缺省回退到主助手绑定或旧 notify.larkUserId + 默认 profile）。 */
export interface LarkSendTarget {
  profile?: string;
  ownerOpenId?: string;
  /** 仅用于人工点击「发测试卡」：绕过 notify.lark 开关，但预发布模式仍强制跳过 */
  force?: boolean;
}

function profileArgs(profile?: string): string[] {
  const p = typeof profile === "string" ? profile.trim() : "";
  return p ? ["--profile", p] : [];
}

function resolveDefaultCardTarget(target?: LarkSendTarget): { profile?: string; ownerOpenId: string } {
  const fallback = resolveAssistantLarkBot();
  const profile = target?.profile !== undefined ? target.profile.trim() : (fallback?.profile || "");
  const ownerOpenId = (target?.ownerOpenId ?? fallback?.ownerOpenId ?? cfg.notify.larkUserId ?? "").trim();
  return { ...(profile ? { profile } : {}), ownerOpenId };
}

/** 发一张互动卡片给你本人（bot 身份 DM）。 */
async function sendCardResult(cardObj: object, target?: LarkSendTarget): Promise<CardSendResult> {
  if (cfg.prerelease?.enabled === true) return { ok: false, messageId: null, skipped: true };
  if (!target?.force && cfg.notify.lark === false) return { ok: false, messageId: null, skipped: true };
  const resolved = resolveDefaultCardTarget(target);
  if (!resolved.ownerOpenId) return { ok: false, messageId: null, skipped: true };
  const r = await larkRun([
    "lark-cli", ...profileArgs(resolved.profile), "im", "+messages-send", "--as", "bot",
    "--user-id", resolved.ownerOpenId, "--msg-type", "interactive",
    "--content", JSON.stringify(cardObj), "--format", "json",
  ], { timeoutMs: 30_000 });
  if (r.code !== 0) {
    const err = r.stderr.slice(0, 150) || `exit ${r.code}`;
    log(`lark card send failed: ${err}`);
    return { ok: false, messageId: null, error: err };
  }
  try {
    const d = JSON.parse(r.stdout);
    if (d?.ok === false) {
      const err = String(d.error?.message || d.error || "api error").slice(0, 150);
      log(`lark card send failed: ${err}`);
      return { ok: false, messageId: null, error: err };
    }
    return { ok: true, messageId: d.data?.message_id || d.message_id || null };
  } catch { return { ok: true, messageId: null }; }
}
/** 返回 message_id（回写卡片用）或 null。 */
async function sendCard(cardObj: object, target?: LarkSendTarget): Promise<string | null> { return (await sendCardResult(cardObj, target)).messageId; }

type BtnType = "default" | "primary" | "danger";
interface BtnConfirm { title: string; text: string }
function button(text: string, value: object, type: BtnType = "default", confirm?: BtnConfirm) {
  return {
    tag: "button",
    text: { tag: "plain_text", content: text.slice(0, 18) },
    type,
    value,
    ...(confirm ? { confirm: { title: { tag: "plain_text", content: confirm.title }, text: { tag: "plain_text", content: confirm.text } } } : {}),
  };
}
/** 跳转按钮：点了直接开链接，不产生回调事件。 */
function urlButton(text: string, url: string, type: BtnType = "default") {
  return { tag: "button", text: { tag: "plain_text", content: text.slice(0, 18) }, type, url };
}

/** Card 1.0：标题栏 + 一段 markdown + 一行按钮（extraRow 非空时再起一行，如审批卡的「在 App 打开」） */
function card(title: string, template: string, bodyMd: string, actions: object[], extraRow: object[] = []) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: "plain_text", content: title }, template },
    elements: [
      { tag: "div", text: { tag: "lark_md", content: bodyMd.slice(0, 1500) } },
      // 没有按钮时不能留一个空 action 元素——飞书会直接拒掉整张卡
      ...(actions.length ? [{ tag: "action", actions }] : []),
      ...(extraRow.length ? [{ tag: "action", actions: extraRow }] : []),
    ],
  };
}

/** notify.appLinks（默认开）：关掉就不在卡片上放 ownward:// 按钮——没装 App 的桌面飞书点了没反应 */
function appLinksOn(): boolean { return cfg.notify?.appLinks !== false; }

/** 审批 / 提问卡的「在 App 打开」：单独一行放在回调按钮下面——提问卡已经是 4 个选项 + 跳过，
 *  再挤进同一行会把选项按钮压得更窄，回调按钮才是这张卡的主操作 */
function decisionAppRow(taskId: string, requestId: string, opts?: DecisionCardOpts): object[] {
  if (!appLinksOn()) return [];
  // 等了 10 分钟的提醒卡（DESIGN.md §9.8）或非普通任务目标（主助手事卡 / 协作室）：深链指向目标 item
  if (opts?.itemId && opts.itemId !== taskId) return [urlButton("在 App 打开", appLink("item", opts.itemId))];
  const decisionId = opts?.decisionId || `${taskId}:${requestId}`;
  return [urlButton("在 App 打开", opts?.reminder ? appLink("item", taskId) : appLink("decision", decisionId))];
}
/** reminder：pending 超过 10 分钟还没通知到手机时补发的那一张——标题写明在等多久了；itemId 可覆盖深链目标（如 room:<id> 或 as:<threadId>）；decisionId 为新卡直调 ApprovalService.decide 的主键；requestedAt 用于防跨轮次重放；profile/ownerOpenId 用于多机器人定向发送 */
export interface DecisionCardOpts {
  reminder?: boolean;
  itemId?: string;
  decisionId?: string;
  requestedAt?: string;
  actionId?: string;
  profile?: string;
  ownerOpenId?: string;
}
const remindTitle = (title: string, o?: DecisionCardOpts) => o?.reminder ? `⏰ 还在等你 · ${title.replace(/^\S+\s/, "")}` : title;
const sendTargetOf = (o?: DecisionCardOpts): LarkSendTarget | undefined =>
  o && (o.profile !== undefined || o.ownerOpenId !== undefined) ? { profile: o.profile, ownerOpenId: o.ownerOpenId } : undefined;

// ---- 发卡（各决策点调用）----

/** 高危操作审批卡（二元批准）。why = 审批策略为什么要问你（kernel/approval 的 Decision.policy.why） */
export function sendPermCard(taskId: string, requestId: string, brief: string, why?: string, opts?: DecisionCardOpts): Promise<CardSendResult> {
  return sendCardResult(buildPermCard(taskId, requestId, brief, why, opts), sendTargetOf(opts));
}
export function buildPermCard(taskId: string, requestId: string, brief: string, why?: string, opts?: DecisionCardOpts) {
  const decisionId = opts?.decisionId || `${taskId}:${requestId}`;
  return card(remindTitle("🔐 等待审批", opts), "orange", `任务 \`${taskId}\`\n${brief}${why ? `\n**为什么问你**：${why}` : ""}`, [
    button("批准", { t: "perm", decisionId, taskId, requestId, allow: true }, "primary"),
    button("拒绝", { t: "perm", decisionId, taskId, requestId, allow: false }, "danger"),
  ], decisionAppRow(taskId, requestId, opts));
}

/** 任务提问卡（AskUserQuestion，选项各一个按钮 + 跳过） */
export function sendQuestionCard(taskId: string, requestId: string, question: string, options: string[], opts?: DecisionCardOpts): Promise<CardSendResult> {
  return sendCardResult(buildQuestionCard(taskId, requestId, question, options, opts), sendTargetOf(opts));
}
export function buildQuestionCard(taskId: string, requestId: string, question: string, options: string[], opts?: DecisionCardOpts) {
  const decisionId = opts?.decisionId || `${taskId}:${requestId}`;
  const btns = options.slice(0, 4).map((o) => button(o, { t: "perm", decisionId, taskId, requestId, answer: o }));
  btns.push(button("跳过", { t: "perm", decisionId, taskId, requestId, answer: "" }));
  return card(remindTitle("❓ 任务提问", opts), "blue", question, btns, decisionAppRow(taskId, requestId, opts));
}

const SIGNOFF_NEGATIVE_RE = /^(?:暂不发布|取消|搁置|拒绝|放弃|不上线|暂缓)$/;

/** 拍板 / 交付放行卡（kind = signoff）：
 *  - 带 decisionId 且有选项（排除已退役的 evolve:）时，第一行放可直接点击的回调按钮（高影响的「预发布并上线」附飞书原生二次确认弹窗），第二行放「打开工作台 / 在 App 打开」；
 *  - 无 decisionId / 无选项 / 旧 evolve 卡回退为纯跳转链接卡。 */
export function sendSignoffCard(taskId: string, brief: string, reason: string, options: string[], opts?: DecisionCardOpts): Promise<CardSendResult> {
  return sendCardResult(buildSignoffCard(taskId, brief, reason, options, opts), sendTargetOf(opts));
}
export function buildSignoffCard(taskId: string, brief: string, reason: string, options: string[], opts?: DecisionCardOpts) {
  const targetId = opts?.itemId || taskId;
  const decisionId = typeof opts?.decisionId === "string" ? opts.decisionId.trim() : "";
  if (opts?.actionId?.startsWith("lark-work:") && decisionId) {
    const actions = options.map(opt => button(opt, {
      t:"signoff", decisionId, option:opt, requestedAt:opts.requestedAt,
    }, opt === "允许执行" ? "primary" : "default", opt === "允许执行" ?
      {title:"确认派发这条工作请求？",text:"仅批准卡片原文中的本次工作事项，结果只给本人。"} : undefined));
    // 同事的原文只渲染成纯文本，不允许插入链接、@ 或仿冒按钮。
    return {
      config:{wide_screen_mode:true},
      header:{title:{tag:"plain_text",content:brief},template:"orange"},
      elements:[{tag:"div",text:{tag:"plain_text",content:reason}}, {tag:"action",actions}],
    };
  }
  const isDeprecatedEvolve = String(opts?.actionId || "").startsWith("evolve:");
  const interactive = Boolean(decisionId && options.length > 0 && !isDeprecatedEvolve);
  const body = `任务 \`${taskId}\`\n**${brief}**${reason ? `\n为什么问你：${reason}` : ""}${options.length ? `\n选项：${options.join(" / ")}` : ""}`;
  const linkBtns = [
    urlButton("打开工作台", workbenchUrl(`/?tab=work&item=${encodeURIComponent(targetId)}`), interactive ? "default" : "primary"),
    ...(appLinksOn() ? [urlButton("在 App 打开", appLink("item", targetId))] : []),
  ];
  if (!interactive) {
    return card(remindTitle("🗳 等你拍板", opts), "orange", body, linkBtns);
  }
  const actionBtns = options.slice(0, 4).map((opt, idx) => {
    const type: BtnType = idx === 0 && !SIGNOFF_NEGATIVE_RE.test(opt.trim()) ? "primary" : "default";
    const confirm: BtnConfirm | undefined = opt.trim() === "预发布并上线"
      ? {
        title: "确认预发布并上线？",
        text: `将对任务 ${taskId} 执行预发布验证并自动发布上线。`,
      }
      : undefined;
    return button(opt, {
      t: "signoff",
      decisionId,
      option: opt,
      ...(opts?.requestedAt ? { requestedAt: opts.requestedAt } : {}),
    }, type, confirm);
  });
  return card(remindTitle("🗳 等你拍板", opts), "orange", body, actionBtns, linkBtns);
}

/** 手动自测卡（绑定页 / 设置页点击「发测试卡」）：发出一张带 ping 回调按钮的卡，点按钮验证 card.action.trigger 全链路。 */
export function buildPingCard(botLabel?: string) {
  const who = botLabel?.trim() || "Ownward 飞书机器人";
  return card(
    "🧪 飞书卡片连通性测试",
    "blue",
    `来自 **${who}**。\n点击下方按钮验证卡片回调（\`card.action.trigger\`）是否已连通；点击后卡片会原地回写确认结果。`,
    [button("测试卡片回调", { t: "ping" }, "primary")],
  );
}
export function sendPingCard(target: LarkSendTarget & { botLabel?: string }): Promise<CardSendResult> {
  return sendCardResult(buildPingCard(target.botLabel), { ...target, force: true });
}

type NoticeCardInput = {
  text: string; context: string[]; actions: { text: string; url: string; primary?: boolean }[]; source: string;
};

const NOTICE_TITLE_MAX = 40;
// 标题优先在「句子 / 分句边界」断开，分强弱两档：先找破折号、冒号、句末标点，找不到才退到逗号顿号。
// URL 里的「://」不算冒号边界
const TITLE_BREAKS = [/——|：|:(?!\/\/)|。|；|！|？|!|\?/g, /，|,|、/g];

/** 从过长的首行里取一个短标题：在边界处断开，没有合适边界才硬切加省略号（按字符切，不切坏 emoji） */
function shortTitle(line: string): string {
  for (const re of TITLE_BREAKS) {
    for (const m of line.matchAll(re)) {
      const head = line.slice(0, m.index).trim();
      // 边界前不足 4 字（如「OK：…」）当标题读不出事，继续往后找
      const n = Array.from(head).length;   // 按码点数，与 noticeCardContent 的判长同口径（emoji 不算两个字）
      if (n >= 4 && n <= NOTICE_TITLE_MAX) return head;
      if (n > NOTICE_TITLE_MAX) break;
    }
  }
  return Array.from(line).slice(0, NOTICE_TITLE_MAX - 1).join("").trimEnd() + "…";
}

/** 通知文本 → 卡头标题 + 正文（移植自 5d55231）。以前是「首行切 40 字当标题、其余当正文、正文空了回退标题」：
 *  triage 给的通知多是一整行，结果卡头和正文复读同一个半句，40 字后的事实和「你要做什么」全丢了。
 *  现在：首行够短就当标题、其余进正文；首行过长（含单行长消息）另取短标题，正文保留完整原文；
 *  短单行没有可展开的内容时正文只放来源，不再把标题抄一遍。 */
export function noticeCardContent(text: string, context: string[], source: string): { title: string; body: string } {
  const full = text.trim();
  const nl = full.indexOf("\n");
  const first = (nl < 0 ? full : full.slice(0, nl)).trim();
  const rest = nl < 0 ? "" : full.slice(nl + 1).trim();
  const fits = Array.from(first).length <= NOTICE_TITLE_MAX;
  const title = (fits ? first : shortTitle(first)) || source;   // 空文本也别留一条空白卡头
  const lines = [fits ? rest : full, ...context.map((c) => `· ${c}`)].filter(Boolean);
  return { title, body: lines.join("\n") || `来源：${source}` };
}

/** 通知卡：把一条 act 级通知发成「出了什么事 + 当前状态 + 能做什么」。
 *  卡头是短标题，正文是完整消息，context 每行一个事实（项目 / 原因 / 退出码），
 *  按钮是 url 直跳（打开工作台/入会/文档），不走回调——通知卡不该要求人先点一次再想去哪。 */
export function sendNoticeCard(n: NoticeCardInput, target?: LarkSendTarget): Promise<string | null> {
  return sendCard(buildNoticeCard(n), target);
}
/** 指向工作台某件事（session= / item=）或今日页（tab=today）的按钮，紧跟着并排放一个「在 App 打开」；
 *  同一个深链只放一次（两个按钮指向同一件事时不重复） */
export function buildNoticeCard(n: NoticeCardInput) {
  const { title, body } = noticeCardContent(n.text, n.context, n.source);
  // 颜色看全文：「失败」可能在 40 字之后
  const template = /失败|冲突|错误|⚠️|❌|🛑/.test(n.text) ? "red" : "blue";
  const base = workbenchUrl("/");
  const seen = new Set<string>();
  const btns = n.actions.slice(0, 3).flatMap((a) => {
    const own = urlButton(a.text, a.url, a.primary ? "primary" : "default");
    const deep = appLinksOn() ? appLinkForWorkbenchUrl(a.url, base) : null;
    if (!deep || seen.has(deep)) return [own];
    seen.add(deep);
    return [own, urlButton("在 App 打开", deep)];
  });
  return card(title, template, body, btns);
}

// ---- 发到某个会话（主助手回话用，src/lark-assistant.ts）----
// 回的是你私聊机器人的那个会话（--chat-id），不走 notify.lark 开关：那是「人不在电脑前的兜底通知」的开关，
// 这里是你先在飞书开的口，回话理应回到飞书。chat_id 只认飞书的 oc_ 形状，别的不发。
// 带 replyTo（om_ 消息 id）时用 +messages-reply 引用那条消息回：手机上一眼看出回的是哪句、豆包工作这类替你转话的 agent 也能对上。
// 引用失败不退回直接发：lark-cli 超时（30s 被杀）时请求很可能已经到了飞书，再发一遍就是两条一样的结论；
// 失败只记日志，对话记录里这条已经在了（规则 10：外发是观测通道，不重试）。replyTo 形状不对也只记日志、改成直接发。
export interface ChatSendResult { ok: boolean; messageId?: string; error?: string }
const CHAT_ID = /^oc_[\w-]+$/, REPLY_ID = /^om_[\w-]+$/;
/** 传输层硬上限（飞书 text 150KB、post 30KB；按 3 字节 / 字算 post 8000 字 = 24KB）。内容该多长由调用方裁（lark-assistant 按 REPORT_MAX_CHARS），
 *  这里只是兜底，裁到了就在末尾标一个省略号，别无声吞掉 */
const TEXT_MAX_CHARS = 10_000, MARKDOWN_MAX_CHARS = 8_000;
const guard = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
let larkRun: typeof run = run;
export function useLarkRunForTest(fn: typeof run | null) { larkRun = fn ?? run; }
async function larkSend(args: string[], profile?: string): Promise<ChatSendResult> {
  const r = await larkRun(["lark-cli", ...profileArgs(profile), "im", ...args, "--format", "json"], { timeoutMs: 30_000 });
  if (r.code !== 0) return { ok: false, error: r.stderr.slice(0, 200) || `exit ${r.code}` };
  try {
    const d = JSON.parse(r.stdout);
    if (d?.ok === false) return { ok: false, error: String(d.error?.message || d.error || "api error").slice(0, 200) };
    const messageId = d?.data?.message_id || d?.message_id || undefined;
    return { ok: true, ...(messageId ? { messageId } : {}) };
  } catch { /* 退出码 0 就算收下了 */ }
  return { ok: true };
}
async function sendToChat(chatId: string, args: string[], replyTo?: string, profile?: string): Promise<ChatSendResult> {
  if (!CHAT_ID.test(chatId)) return { ok: false, error: `chat_id 形状不对：${chatId.slice(0, 40)}` };
  if (replyTo) {
    if (REPLY_ID.test(replyTo)) return larkSend(["+messages-reply", "--as", "bot", "--message-id", replyTo, ...args], profile);
    log(`lark: 要引用的消息 id 形状不对（${replyTo.slice(0, 40)}），这条不引用、直接发到会话`);
  }
  return larkSend(["+messages-send", "--as", "bot", "--chat-id", chatId, ...args], profile);
}
export function sendTextToChat(chatId: string, text: string, replyTo?: string, profile?: string): Promise<ChatSendResult> { return sendToChat(chatId, ["--text", guard(text, TEXT_MAX_CHARS)], replyTo, profile); }
/** markdown 经 lark-cli 包成 post（单个 md 段，标题 / 粗体 / 列表 / 代码块都渲染，URL 可点）。
 *  注意 lark-cli 会把 markdown 里的图片 URL 拉下来上传，结论里带图片链接时这一步会慢、也可能失败——失败只记日志 */
export function sendMarkdownToChat(chatId: string, md: string, replyTo?: string, profile?: string): Promise<ChatSendResult> { return sendToChat(chatId, ["--markdown", guard(md, MARKDOWN_MAX_CHARS)], replyTo, profile); }
export function sendCardToChat(chatId: string, cardObj: object, replyTo?: string, profile?: string): Promise<ChatSendResult> { return sendToChat(chatId, ["--msg-type", "interactive", "--content", JSON.stringify(cardObj)], replyTo, profile); }

/** 主助手的选角色卡：主助手拿不准交给谁，把候选发到飞书让你点（与网页上那张卡是同一问，同一个 askId，只能被回应一次）。
 *  按钮回调 {t:"assistant", op:"choose", askId, roleId} → assistantChoose，与 POST /api/assistant/choose 同一个入口 */
export function buildAssistantAskCard(askId: string, reply: string, instruction: string, options: { roleId: string; name: string; why?: string }[]) {
  const picks = options.slice(0, 4);
  const body = [reply.trim(), `**要办的事**：${instruction.trim().slice(0, 300)}`, ...picks.filter((o) => o.why).map((o) => `· ${o.name}：${o.why}`)].filter(Boolean).join("\n");
  return card("🧭 这件事交给谁？", "orange", body, picks.map((o) => button(o.name, { t: "assistant", op: "choose", askId, roleId: o.roleId })));
}

/** V4 Shift 报告草稿预览卡（如日会周表草稿）：飞书内直接展示草稿正文预览 + 「在 App 打开」直达 Ownward 客户端审阅写入 */
export interface ReportDraftCardInput {
  jobId: string;
  date: string;
  title: string;
  diffSummary?: string;
  preview: string;
  docUrl?: string;
}

export function buildReportDraftCard(input: ReportDraftCardInput) {
  const parts: string[] = [];
  if (input.diffSummary?.trim()) parts.push(`**差异提示**：${input.diffSummary.trim()}`);
  const bodyText = input.preview.trim();
  if (bodyText) parts.push(bodyText);
  const body = parts.join("\n\n").slice(0, 1500) || "草稿已生成，点击下方按钮打开 Ownward 预览并确认写入。";
  const draftParam = encodeURIComponent(`${input.jobId}:${input.date}`);
  const wbUrl = workbenchUrl(`/?tab=today&draft=${draftParam}`);
  const btns: object[] = [];
  if (appLinksOn()) {
    btns.push(urlButton("在 App 打开", reportDraftAppLink(input.jobId, input.date), "primary"));
    btns.push(urlButton("打开工作台", wbUrl));
  } else {
    btns.push(urlButton("打开工作台", wbUrl, "primary"));
  }
  if (input.docUrl && /^https?:\/\//i.test(input.docUrl)) {
    btns.push(urlButton("查看原文档", input.docUrl));
  }
  return card(`📋 ${input.title}`, "green", body, btns);
}

export function sendReportDraftCard(input: ReportDraftCardInput, target?: LarkSendTarget): Promise<CardSendResult> {
  return sendCardResult(buildReportDraftCard(input), target);
}

// ---- 回调分发（daemon lark 消费循环遇到 card.action.trigger 调这里）----

function settledSummary(outcome: any): string {
  const who = outcome?.by === "human" ? "有人" : outcome?.by === "timeout" ? "超时" : "Kernel";
  if (outcome?.choice === "answer" && outcome?.answer) return `已处理过：${who}已选择「${String(outcome.answer)}」`;
  return `已处理过：${who}${outcome?.choice === "allow" ? "批准了" : outcome?.choice === "answer" ? "回答了" : "拒绝了"}`;
}

/** deps.approvals：测试注入的审批入口（默认 DATA 根上的 ApprovalService 单例） */
export async function handleCardAction(
  payload: any,
  deps: { approvals?: Pick<import("./kernel/approval/service.ts").ApprovalService, "decide"> & { get?: (id: string) => import("./kernel/approval/decision.ts").Decision | undefined } } = {},
): Promise<void> {
  // 正向断言操作者是本人（安全评审 MED#4）：支持多机器人按各自应用隔离的 ownerOpenId 校验；
  // 无明确匹配（operator_id 缺失 / 对应机器人未配置 ownerOpenId / 不相等）一律拒。
  const bot = resolveBotForEvent(payload);
  const expectedOwner = bot?.ownerOpenId || (!payload?._botId && !payload?._profile ? cfg.notify.larkUserId : "");
  const profile = bot?.profile || (typeof payload?._profile === "string" ? payload._profile : undefined);
  if (!payload.operator_id || !expectedOwner || payload.operator_id !== expectedOwner) {
    log(`lark card: rejected action (operator=${payload.operator_id || "missing"}, bot=${bot?.id || payload?._botId || "default"})`);
    return;
  }
  let v: any;
  try { v = JSON.parse(payload.action_value || "{}"); } catch { return; }
  const token: string = payload.token || "";
  const opId: string = payload.operator_id;
  try {
    if (v.t === "ping") {
      await updateCard(token, opId, "✅ 卡片回调链路正常——审批与交付放行都能在飞书直接点了", profile);
    } else if (v.t === "perm") {
      const decisionId = typeof v.decisionId === "string" ? v.decisionId.trim() : "";
      if (!decisionId) {
        log(`lark card: ignored legacy perm card without decisionId (taskId=${String(v.taskId || "")})`);
        await updateCard(token, opId, "⚠️ 这张旧版审批卡已失效，请在工作台处理", profile);
        return;
      }
      const isAnswer = v.answer !== undefined;            // 提问：有答案走 answer 通道，空答案（跳过）走 deny
      const approvals = deps.approvals ?? (await import("./kernel/approval/service.ts")).approvalService(DATA);
      // 工作审批只能走下方校验绑定和签发轮次的 signoff。
      if (decisionId.includes(":action:lark-work:") || approvals.get?.(decisionId)?.actionId?.startsWith("lark-work:")) return;
      try {
        const choice = isAnswer ? (v.answer ? "answer" : "deny") : (v.allow ? "allow" : "deny");
        await approvals.decide(decisionId, { choice, ...(isAnswer && v.answer ? { answer: v.answer } : {}) }, "lark");
        await updateCard(token, opId, isAnswer ? `已回答：${v.answer || "跳过"}` : (v.allow ? "✅ 已批准" : "⛔ 已拒绝"), profile);
      } catch (e: any) {
        if (e?.code !== "DECISION_ALREADY_SETTLED") throw e;
        await updateCard(token, opId, settledSummary(e.decision?.outcome), profile);
      }
    } else if (v.t === "signoff") {
      const decisionId = typeof v.decisionId === "string" ? v.decisionId.trim() : "";
      const option = typeof v.option === "string" ? v.option.trim() : "";
      const requestedAt = typeof v.requestedAt === "string" ? v.requestedAt.trim() : "";
      if (!decisionId || !option) {
        await updateCard(token, opId, "⚠️ 这张拍板卡缺少必要参数，请在工作台处理", profile);
        return;
      }
      const approvals = deps.approvals ?? (await import("./kernel/approval/service.ts")).approvalService(DATA);
      const cur = approvals.get?.(decisionId);
      if (approvals.get && !cur) {
        await updateCard(token, opId, "⚠️ 这张拍板卡已失效，请在工作台查看", profile);
        return;
      }
      if (cur?.actionId?.startsWith("lark-work:")) {
        const target = (await import("./lark-work.ts")).workCardTarget(cur.actionId);
        if (!target || payload._botId !== target.id || payload._profile !== target.profile ||
            opId !== target.ownerOpenId || cur.requestedAt !== requestedAt) {
          log("lark-work: 拒绝绑定不匹配或已失效的卡片");
          return;
        }
      }
      if (cur && cur.state !== "pending") {
        await updateCard(token, opId, settledSummary(cur.outcome), profile);
        return;
      }
      if (requestedAt && cur?.requestedAt && cur.requestedAt !== requestedAt) {
        log(`lark card: rejected stale signoff round (decisionId=${decisionId}, card=${requestedAt}, current=${cur.requestedAt})`);
        await updateCard(token, opId, "⚠️ 这是上一轮的旧放行卡（已有新一轮待拍板），请点最新卡片或在工作台处理", profile);
        return;
      }
      try {
        await approvals.decide(decisionId, { choice: "answer", answer: option }, "lark");
        await updateCard(token, opId, `✅ 已选择：${option}`, profile);
      } catch (e: any) {
        if (e?.code !== "DECISION_ALREADY_SETTLED") throw e;
        await updateCard(token, opId, settledSummary(e.decision?.outcome), profile);
      }
    } else if (v.t === "assistant") {
      // 主助手的选角色卡：和网页上点同一个入口（assistantChoose），一张卡只能被回应一次；
      // 派发结果由主助手另发一张带「打开任务」的卡回来（assistant.ts deliver），这里只把按钮换成一行结果
      const { assistantChoose } = await import("./assistant.ts");
      const r = await assistantChoose(String(v.askId || ""), String(v.roleId || ""));
      await updateCard(token, opId, r.ok ? `${r.msg}，任务卡随后到` : `没派出去：${r.msg}`, profile);
    } else if (v.t) {
      log(`lark card: unhandled V3 legacy card action t=${String(v.t)}; preserved without settling`);
      await updateCard(token, opId, `⚠️ 这是 V3 旧工作流卡片（${String(v.t)}），V4 未消费原待办，请切回 V3 处理`, profile);
    }
  } catch (e) {
    await updateCard(token, opId, `处理失败：${String(e instanceof Error ? e.message : e).slice(0, 80)}`, profile);
  }
}

/** 回写卡片：把整张卡换成一行结果文字（token 有效 30min、最多 2 次）。
 *  Card 1.0 更新必须带 open_ids（否则 code 300090）。失败只记日志，不影响决策已生效。 */
async function updateCard(token: string, operatorId: string, result: string, profile?: string): Promise<void> {
  if (!token || token === "[REDACTED]") return;
  const newCard = {
    config: { wide_screen_mode: true },
    open_ids: [operatorId],
    elements: [{ tag: "div", text: { tag: "lark_md", content: result } }],
  };
  const r = await larkRun([
    "lark-cli", ...profileArgs(profile), "api", "POST", "/open-apis/interactive/v1/card/update", "--as", "bot",
    "--data", JSON.stringify({ token, card: newCard }),
  ], { timeoutMs: 20_000 });
  if (r.code !== 0) log(`lark card update failed: ${r.stderr.slice(0, 120)}`);
}

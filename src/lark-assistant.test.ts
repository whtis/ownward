// 飞书私聊 → 主助手：准入是规则（只认你本人的私聊文字、排查助手先挑），接管后一句话交给 assistantSend 并带上来路；
// 回话按形状发回（选角色卡带按钮、派了 / 结论带「打开任务」、直接回答是一行文字）。真调 lark-cli 的那半全部注入。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { deliverToLark, handleAssistantIntake, isAssistantMessage, outboundFor, postText, useLarkAssistantForTest } from "./lark-assistant.ts";
import { normalizeLarkPayload } from "./sources/lark.ts";
import { cfg, taskLink } from "./util.ts";

const OWNER = "ou_owner000000000000000000000000";
const msg = (text: string, over: Record<string, unknown> = {}) =>
  ({ message_id: `om_${Math.random().toString(36).slice(2, 10)}`, chat_id: "oc_dm", chat_type: "p2p", message_type: "text", content: text, sender_open_id: OWNER, ...over });
const base = { id: "a1", role: "assistant" as const, ts: "2026-11-05T00:00:00Z", replyTo: "u1" };
/** 卡片里每个 action 元素一行，每行的按钮 [文字, url?, value?] */
const rows = (c: any): { text: string; url?: string; value?: any }[][] =>
  c.elements.filter((e: any) => e.tag === "action").map((e: any) => e.actions.map((b: any) => ({ text: b.text.content, url: b.url, value: b.value })));
const bodyOf = (c: any): string => c.elements.find((e: any) => e.tag === "div").text.content;

let saved: { assistant: unknown; support: unknown; owner: unknown; appLinks: unknown; prerelease: unknown; connectors: unknown };
let sent: { chatId: string; text?: string; md?: string; card?: any; replyTo?: string }[] = [];
let received: { text: string; cid: string; origin: unknown }[] = [];
let sendReply: { ok: boolean; id?: string; msg: string } = { ok: true, id: "u1", msg: "已收到" };

beforeEach(() => {
  saved = { assistant: cfg.assistant, support: cfg.support, owner: cfg.notify.larkUserId, appLinks: cfg.notify.appLinks, prerelease: cfg.prerelease, connectors: cfg.connectors };
  cfg.prerelease = { enabled: false };
  cfg.connectors = { lark: { enabled: true, bots: [] } };
  cfg.assistant = { lark: { enabled: true } };
  cfg.support = { enabled: true, trigger: "排查", correctionTrigger: "纠正", roles: [] };
  cfg.notify.larkUserId = OWNER;
  cfg.notify.appLinks = false;
  sent = []; received = []; sendReply = { ok: true, id: "u1", msg: "已收到" };
  useLarkAssistantForTest({
    send: (text, cid, origin) => { received.push({ text, cid, origin }); return sendReply; },
    sendText: async (chatId, text, replyTo) => { sent.push({ chatId, text, replyTo }); return { ok: true }; },
    sendMarkdown: async (chatId, md, replyTo) => { sent.push({ chatId, md, replyTo }); return { ok: true }; },
    sendCard: async (chatId, card, replyTo) => { sent.push({ chatId, card, replyTo }); return { ok: true }; },
  });
});
afterEach(() => {
  useLarkAssistantForTest(null);
  cfg.assistant = saved.assistant; cfg.support = saved.support; cfg.notify.larkUserId = saved.owner; cfg.notify.appLinks = saved.appLinks; cfg.prerelease = saved.prerelease; cfg.connectors = saved.connectors;
});

describe("准入（确定性规则）", () => {
  test("只认你本人的私聊；别人、群聊、没开开关、没配 larkUserId、message_id 形状不对都不认", () => {
    expect(isAssistantMessage(msg("帮我看下 voice-bot 的发布"))).toBe(true);
    expect(isAssistantMessage(msg("帮我看下", { sender_open_id: "ou_someone_else" }))).toBe(false);
    expect(isAssistantMessage(msg("帮我看下", { chat_type: "group" }))).toBe(false);
    expect(isAssistantMessage(msg("帮我看下", { message_id: "not-a-message" }))).toBe(false);
    cfg.notify.larkUserId = "";
    expect(isAssistantMessage(msg("帮我看下"))).toBe(false);
    cfg.notify.larkUserId = OWNER;
    cfg.assistant = { lark: { enabled: false } };
    expect(isAssistantMessage(msg("帮我看下"))).toBe(false);
  });
  test("原生信封（event.sender.sender_id.open_id）经 normalizeLarkPayload 也认", () => {
    const native = normalizeLarkPayload("im.message.receive_v1", {
      header: { event_id: "ev1" },
      event: { sender: { sender_id: { open_id: OWNER }, sender_type: "user" }, message: { message_id: "om_native1", chat_id: "oc_dm", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "看下发布" }) } },
    });
    expect(isAssistantMessage(native)).toBe(true);
  });
});

describe("接管", () => {
  test("文字消息：交给 assistantSend，cid = lark:<message_id>，origin 记下回话要发回的会话；当场不回话（回话由 assistant.ts 落盘后送回）", async () => {
    const m = msg(JSON.stringify({ text: "下午盯一下 voice-bot 的发布" }), { message_id: "om_abc123" });
    expect(await handleAssistantIntake(m)).toBe(true);
    expect(received).toEqual([{ text: "下午盯一下 voice-bot 的发布", cid: "lark:om_abc123", origin: { kind: "lark", chatId: "oc_dm", messageId: "om_abc123" } }]);
    expect(sent).toEqual([]);
  });
  test("富文本（post）：只取文字——段落换行、链接取文字、@ 取人名、图片记 [图片]；老接口的语言键壳也认", async () => {
    const post = { title: "今天要办", content: [
      [{ tag: "text", text: "盯一下 " }, { tag: "a", text: "voice-bot 的发布", href: "https://x" }, { tag: "at", user_id: "ou_x", user_name: "张三" }],
      [{ tag: "img", image_key: "img_1" }],
      [{ tag: "text", text: "  完了告诉我  " }],
    ] };
    expect(await handleAssistantIntake(msg(JSON.stringify(post), { message_type: "post", message_id: "om_post1" }))).toBe(true);
    expect(received).toEqual([{ text: "今天要办\n盯一下 voice-bot 的发布@张三\n[图片]\n完了告诉我", cid: "lark:om_post1", origin: { kind: "lark", chatId: "oc_dm", messageId: "om_post1" } }]);
    expect(postText(JSON.stringify({ zh_cn: post }))).toBe("今天要办\n盯一下 voice-bot 的发布@张三\n[图片]\n完了告诉我");
    expect(postText(JSON.stringify({ text: "拍平过的" }))).toBe("拍平过的");
    expect(postText("不是 JSON 的原文 ")).toBe("不是 JSON 的原文");
    expect(sent).toEqual([]);
  });
  test("图片 / 文件：主助手只收文字，回一句说清楚，不进 assistantSend，但算接管（不再 touchChat / triage）；同一条消息重放只说一次", async () => {
    const img = msg(JSON.stringify({ image_key: "img_1" }), { message_type: "image", message_id: "om_img1" });
    expect(await handleAssistantIntake(img)).toBe(true);
    expect(await handleAssistantIntake(img)).toBe(true);
    expect(await handleAssistantIntake(msg(JSON.stringify({ file_key: "f_1" }), { message_type: "file", message_id: "om_file1" }))).toBe(true);
    expect(received).toEqual([]);
    expect(sent).toEqual([
      { chatId: "oc_dm", text: expect.stringContaining("只收文字"), replyTo: "om_img1" },
      { chatId: "oc_dm", text: expect.stringContaining("只收文字"), replyTo: "om_file1" },
    ]);
  });
  test("assistantSend 当场拒掉（内容为空）：把原因发回去，手机上看得到为什么", async () => {
    sendReply = { ok: false, msg: "内容为空" };
    expect(await handleAssistantIntake(msg(JSON.stringify({ text: "   " }), { message_id: "om_empty1" }))).toBe(true);
    expect(sent).toEqual([{ chatId: "oc_dm", text: "内容为空", replyTo: "om_empty1" }]);
  });
  test("不是给它的（别人发的 / 群聊）：不接管、不发任何东西", async () => {
    expect(await handleAssistantIntake(msg("看下", { sender_open_id: "ou_other" }))).toBe(false);
    expect(await handleAssistantIntake(msg("看下", { chat_type: "group" }))).toBe(false);
    expect(received).toEqual([]);
    expect(sent).toEqual([]);
  });
});

describe("回话的形状（outboundFor）", () => {
  test("直接回答是一行文字；失败带 ⚠️", () => {
    expect(outboundFor({ ...base, text: "收到。" })).toEqual({ kind: "text", text: "收到。" });
    expect(outboundFor({ ...base, text: "没派出去（voice-bot Owner）：目录不在授权范围", error: true })).toEqual({ kind: "text", text: "⚠️ 没派出去（voice-bot Owner）：目录不在授权范围" });
  });
  test("派了 / 追加了：通知卡，卡头是固定文案（plain_text 放不下模型写的话），主助手那句话在正文，带「打开任务」按钮指向任务深链", () => {
    const o = outboundFor({ ...base, text: "交给 voice-bot Owner 了", dispatch: { taskId: "20261105-ab12", roleName: "voice-bot Owner", project: "voice-bot", mode: "new" } });
    expect(o.kind).toBe("card");
    const c = (o as any).card;
    expect(c.header.title.content).toBe("📨 已派给 voice-bot Owner");
    expect(bodyOf(c)).toBe("交给 voice-bot Owner 了\n· 新任务 20261105-ab12\n· voice-bot Owner · voice-bot");
    expect(rows(c)).toEqual([[{ text: "打开任务", url: taskLink("20261105-ab12"), value: undefined }]]);
    const f = outboundFor({ ...base, text: "追加到「盯发布」", dispatch: { taskId: "t1", mode: "follow" } }) as any;
    expect(f.card.header.title.content).toBe("📨 已追加到任务");
    expect(bodyOf(f.card)).toBe("追加到「盯发布」\n· 任务 t1");
    expect(rows(f.card)).toEqual([[{ text: "打开任务", url: taskLink("t1"), value: undefined }]]);
  });
  test("选角色卡：每个候选一个按钮，回调值 {t: assistant, op: choose, askId = 这条回话的 id}；理由写进正文", () => {
    const o = outboundFor({ ...base, id: "ask9", text: "这件事交给谁？", ask: { instruction: "把派发弹窗的排序修一下", options: [{ roleId: "owner-internal", name: "ownward Owner", why: "是 Ownward 自己的界面" }, { roleId: "owner-voice-bot", name: "voice-bot Owner" }] } }) as any;
    expect(o.kind).toBe("card");
    expect(o.card.header.title.content).toBe("🧭 这件事交给谁？");
    expect(bodyOf(o.card)).toBe("这件事交给谁？\n**要办的事**：把派发弹窗的排序修一下\n· ownward Owner：是 Ownward 自己的界面");
    expect(rows(o.card)).toEqual([[
      { text: "ownward Owner", url: undefined, value: { t: "assistant", op: "choose", askId: "ask9", roleId: "owner-internal" } },
      { text: "voice-bot Owner", url: undefined, value: { t: "assistant", op: "choose", askId: "ask9", roleId: "owner-voice-bot" } },
    ]]);
  });
  test("带回的结论：整段 markdown 文字、不进卡——办成了就是角色原话 + 落款；没办成前面标结局；截断过的说明一句；超长也裁在落款之前", () => {
    const long = "## 回复建议\n1. 先说明上游接口拉不到工作地点和公司，是因为……\n2. 建议对方……\n".repeat(40);
    const o = outboundFor({ ...base, text: long, reportFor: "d1", report: { taskId: "t1", roleName: "voice-bot Owner", project: "voice-bot", outcome: "done" } });
    expect(o).toEqual({ kind: "text", markdown: true, text: `${long.trim()}\n—— voice-bot Owner · voice-bot · ${taskLink("t1")}` });
    const cut = outboundFor({ ...base, text: "开头", report: { taskId: "t1", roleName: "voice-bot Owner", outcome: "done", truncated: true } }) as any;
    expect(cut.text).toBe(`开头\n（结论太长，只带回了开头，完整的在任务里）\n—— voice-bot Owner · ${taskLink("t1")}`);
    const huge = outboundFor({ ...base, text: "字".repeat(7000), report: { taskId: "t1", roleName: "R", outcome: "done" } }) as any;
    expect(huge.text.endsWith(`…\n（结论太长，只带回了开头，完整的在任务里）\n—— R · ${taskLink("t1")}`)).toBe(true);
    expect(huge.text.length).toBeLessThan(6200);
    const bad = outboundFor({ ...base, text: "这一轮被人停掉了，没有结论。", report: { taskId: "t2", outcome: "interrupted" } }) as any;
    expect(bad.text).toBe(`⏹ 这一轮被人停掉了，没有结论。\n—— 角色 · ${taskLink("t2")}`);
  });
});

describe("deliverToLark", () => {
  const origin = { kind: "lark" as const, chatId: "oc_dm", messageId: "om_1" };
  test("文字走 sendText、卡走 sendCard，都发到那句话来的会话、引用那句原话（replyTo = origin.messageId）；回「发到了没」", async () => {
    expect(await deliverToLark(origin, { ...base, text: "收到。" })).toBe(true);
    expect(await deliverToLark(origin, { ...base, text: "交给它了", dispatch: { taskId: "t1", mode: "new" } })).toBe(true);
    expect(await deliverToLark(origin, { ...base, text: "结论", report: { taskId: "t1", outcome: "done" } })).toBe(true);
    expect(sent.map((s) => [s.chatId, s.text ? "text" : s.md ? "markdown" : "card", s.replyTo])).toEqual([["oc_dm", "text", "om_1"], ["oc_dm", "card", "om_1"], ["oc_dm", "markdown", "om_1"]]);
  });
  test("lark-cli 发失败：回 false（assistant.ts 据此决定重启补话要不要记成有下文），不抛", async () => {
    useLarkAssistantForTest({ sendText: async () => ({ ok: false, error: "rate limited" }) });
    expect(await deliverToLark(origin, { ...base, text: "收到。" })).toBe(false);
  });
  test("开关关着（预发布的安全覆盖）：不发，只记日志，回 false", async () => {
    cfg.assistant = { lark: { enabled: false } };
    expect(await deliverToLark(origin, { ...base, text: "收到。" })).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("私聊里打 /new：开新对话，不当普通话发给主助手", () => {
  test("/new 走 newConversation、不进 send；没开成就把原因回到私聊", async () => {
    const calls: unknown[] = [];
    useLarkAssistantForTest({
      send: (text, cid, origin) => { received.push({ text, cid, origin }); return sendReply; },
      sendText: async (chatId, text, replyTo) => { sent.push({ chatId, text, replyTo }); return { ok: true }; },
      newConversation: async (origin) => { calls.push(origin); return { ok: false, msg: "主助手这一轮还在处理，等它答完再开新对话" }; },
    });
    expect(await handleAssistantIntake(msg("/new"))).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toHaveLength(1); expect(received).toEqual([]);
    expect(sent.map((s) => s.text)).toEqual(["主助手这一轮还在处理，等它答完再开新对话"]);
  });
});

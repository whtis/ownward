import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildAssistantAskCard, buildNoticeCard, buildPermCard, buildQuestionCard, buildSignoffCard, handleCardAction, noticeCardContent, sendCardToChat, sendMarkdownToChat, sendTextToChat, useLarkRunForTest } from "./lark-cards.ts";
import { cfg, taskLink, workbenchUrl } from "./util.ts";

const prev = cfg.notify.appLinks;
afterEach(() => { cfg.notify.appLinks = prev; });

/** 卡片里每个 action 元素一行，每行的按钮 [文字, url?] */
function rows(c: any): { text: string; url?: string; value?: any }[][] {
  return c.elements.filter((e: any) => e.tag === "action")
    .map((e: any) => e.actions.map((b: any) => ({ text: b.text.content, url: b.url, value: b.value })));
}

describe("飞书卡片「在 App 打开」按钮（notify.appLinks）", () => {
  test("审批卡：批准 / 拒绝一行不动，App 按钮单独第二行，指向 ownward://decision/<taskId:requestId>", () => {
    cfg.notify.appLinks = true;
    const r = rows(buildPermCard("t-1", "req:2", "rm -rf build"));
    expect(r.length).toBe(2);
    expect(r[0].map((b) => b.text)).toEqual(["批准", "拒绝"]);
    expect(r[0][0].value).toEqual({ t: "perm", decisionId: "t-1:req:2", taskId: "t-1", requestId: "req:2", allow: true });
    expect(r[1]).toEqual([{ text: "在 App 打开", url: `ownward://decision/${encodeURIComponent("t-1:req:2")}`, value: undefined }]);
  });

  test("提问卡：4 个选项 + 跳过一行不被挤，App 按钮在第二行", () => {
    cfg.notify.appLinks = true;
    const r = rows(buildQuestionCard("任务", "q1", "选哪个？", ["A", "B", "C", "D", "E"]));
    expect(r[0].map((b) => b.text)).toEqual(["A", "B", "C", "D", "跳过"]);
    expect(r[1].map((b) => b.url)).toEqual([`ownward://decision/${encodeURIComponent("任务:q1")}`]);
  });

  test("通知卡：工作台任务按钮旁并排加 item 深链，今日页加 today，其它链接不加、同一件事不重复", () => {
    cfg.notify.appLinks = true;
    const r = rows(buildNoticeCard({
      text: "✅ 待上线：x", context: [], source: "dispatch",
      actions: [
        { text: "打开任务", url: taskLink("t-9"), primary: true },
        { text: "入会", url: "https://meet.example.com/j?session=zz" },
        { text: "再开一次", url: workbenchUrl("/?item=t-9") },
      ],
    }));
    expect(r.length).toBe(1);
    expect(r[0].map((b) => [b.text, b.url])).toEqual([
      ["打开任务", taskLink("t-9")],
      ["在 App 打开", "ownward://item/t-9?view=chat"],
      ["入会", "https://meet.example.com/j?session=zz"],
      ["再开一次", workbenchUrl("/?item=t-9")],
    ]);
    const today = rows(buildNoticeCard({ text: "💓 心跳\nb", context: [], source: "heartbeat",
      actions: [{ text: "打开工作台", url: workbenchUrl("/?tab=today"), primary: true }] }));
    expect(today[0].map((b) => b.url)).toEqual([workbenchUrl("/?tab=today"), "ownward://today"]);
  });

  test("appLinks=false：三种卡都没有 ownward:// 按钮，也不多出空的第二行", () => {
    cfg.notify.appLinks = false;
    const cards = [
      buildPermCard("t-1", "r", "b"),
      buildQuestionCard("t-1", "r", "q", ["A"]),
      buildNoticeCard({ text: "t\nb", context: [], source: "dispatch", actions: [{ text: "打开任务", url: taskLink("t-1") }] }),
    ];
    for (const c of cards) {
      expect(JSON.stringify(c)).not.toContain("ownward://");
      expect(rows(c).length).toBe(1);
    }
  });

  test("协作室 / 主助手事卡审批与拍板卡：支持 itemId 覆写直达对应协作室或事卡", () => {
    cfg.notify.appLinks = true;
    const signoff = rows(buildSignoffCard("t-dev", "方案与验收清单待确认", "请拍板", ["批准"], { itemId: "room:rm-7" }));
    expect(signoff[0]!.map((b) => [b.text, b.url])).toEqual([
      ["打开工作台", workbenchUrl("/?tab=work&item=room%3Arm-7")],
      ["在 App 打开", "ownward://item/room%3Arm-7?view=chat"],
    ]);
    const perm = rows(buildPermCard("t-org", "req-1", "读取文件", "策略要求确认", { itemId: "as:u-card-1" }));
    expect(perm[1]).toEqual([{ text: "在 App 打开", url: "ownward://item/as%3Au-card-1?view=chat", value: undefined }]);
  });

  test("没有按钮的通知卡仍然不发空 action 元素", () => {
    cfg.notify.appLinks = true;
    expect(rows(buildNoticeCard({ text: "t\nb", context: [], source: "x", actions: [] })).length).toBe(0);
  });
});

// W9-3（移植自 5d55231）：卡头短标题 + 正文完整、不复读
const header = (c: any) => c.header.title.content as string;
const bodyOf = (c: any) => c.elements[0].text.content as string;
const notice = (text: string, context: string[] = [], source = "github") => buildNoticeCard({ text, context, source, actions: [] });

describe("通知卡排版：标题短、正文完整、不复读", () => {
  test("单行短消息：卡头即原文，正文只放来源，不再抄一遍", () => {
    const c = notice("PR #42 在等你 review");
    expect(header(c)).toBe("PR #42 在等你 review");
    expect(bodyOf(c)).toBe("来源：github");
  });

  test("单行长消息：卡头在分句边界取短标题，40 字后的事实和行动说明留在正文", () => {
    const text = "ownward 仓库 PR #996（release 分支）CI 失败：e2e 用例 login-flow 超时——需要你看一下是否回滚昨晚合入的鉴权改动";
    const c = notice(text);
    expect(header(c)).toBe("ownward 仓库 PR #996（release 分支）CI 失败");
    expect(bodyOf(c)).toBe(text);
    expect(Array.from(header(c)).length).toBeLessThanOrEqual(40);
  });

  test("没有任何边界的长单行：硬切加省略号，正文仍是全文", () => {
    const text = "一".repeat(80);
    expect(noticeCardContent(text, [], "system")).toEqual({ title: "一".repeat(39) + "…", body: text });
  });

  test("URL 里的「://」不当标题边界", () => {
    const text = "https://github.com/o/r/pull/12345678901234567890 这个 PR 改了发布脚本，等你 review";
    const c = noticeCardContent(text, [], "github");
    expect(c.title).not.toBe("https");
    expect(c.body).toBe(text);
  });

  test("边界前不足 4 字不当标题，继续往后找", () => {
    const text = "OK：ownward 的预发布已经跑完，但 dom-smoke 有一条偶发超时，需要你看一眼要不要重跑一遍";
    expect(noticeCardContent(text, [], "dispatch").title).toBe("OK：ownward 的预发布已经跑完");
  });

  test("多行消息：首行当卡头，其余加上下文进正文（任务失败卡的真实形状）", () => {
    const c = buildNoticeCard({ text: "❌ 编码任务结束 [ownward] 修复截断\n退出码 1，分支 dev", context: ["项目：ownward", "退出码 1"], source: "dispatch", actions: [] });
    expect(header(c)).toBe("❌ 编码任务结束 [ownward] 修复截断");
    expect(bodyOf(c)).toBe("退出码 1，分支 dev\n· 项目：ownward\n· 退出码 1");
    expect(c.header.template).toBe("red");
  });

  test("首行过长的多行消息：正文保留全文（含首行）", () => {
    const first = "飞书群「产品周会」@你：下周一的上线评审要你准备灰度方案、回滚预案以及监控指标，周五前发到群里";
    const c = noticeCardContent(`${first}\n原消息来自 张三`, [], "lark");
    expect(c.title).toBe("飞书群「产品周会」@你");
    expect(c.body).toBe(`${first}\n原消息来自 张三`);
  });

  test("单行短消息 + 上下文：正文是上下文，不是标题", () => {
    expect(noticeCardContent("会议 5 分钟后开始", ["会议：周会", "地点：3F"], "calendar").body).toBe("· 会议：周会\n· 地点：3F");
  });

  test("红色判定看全文：「失败」在 40 字之后、标题里没有，卡也是红的", () => {
    const text = "ownward 仓库的夜间回归任务已经跑完了全部三百多个用例，整体耗时比昨天多了两分钟，其中 e2e 的 login-flow 一条失败";
    const c = notice(text, [], "dispatch");
    expect(header(c)).not.toContain("失败");
    expect(c.header.template).toBe("red");
    expect(notice("PR #42 在等你 review").header.template).toBe("blue");
  });

  test("空文本：卡头退回来源名，不留空白", () => {
    expect(noticeCardContent("  ", [], "system")).toEqual({ title: "system", body: "来源：system" });
  });
});

describe("主助手的选角色卡（飞书私聊 → 主助手）", () => {
  test("候选最多 4 个、每个一个回调按钮（t=assistant / op=choose / askId）；没有 App 行——这张卡的主操作就是选人", () => {
    cfg.notify.appLinks = true;
    const opts = ["a", "b", "c", "d", "e"].map((x) => ({ roleId: `owner-${x}`, name: `${x} Owner`, ...(x === "a" ? { why: "它管这个仓库" } : {}) }));
    const c = buildAssistantAskCard("ask1", "这件事交给谁？", "把排序修一下", opts);
    const r = rows(c);
    expect(r.length).toBe(1);
    expect(r[0].map((b) => b.text)).toEqual(["a Owner", "b Owner", "c Owner", "d Owner"]);
    expect(r[0][0].value).toEqual({ t: "assistant", op: "choose", askId: "ask1", roleId: "owner-a" });
    expect(c.elements[0].text.content).toBe("这件事交给谁？\n**要办的事**：把排序修一下\n· a Owner：它管这个仓库");
    expect(JSON.stringify(c)).not.toContain("ownward://");
  });
});

describe("发到会话 / 引用回复（sendToChat，lark-cli 用假 run 替掉）", () => {
  const calls: string[][] = [];
  let fail = false;
  beforeEach(() => { calls.length = 0; fail = false; useLarkRunForTest(async (cmd: string[]) => { calls.push(cmd); return fail ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "{}", stderr: "" }; }); });
  afterEach(() => useLarkRunForTest(null));
  const argsOf = (c: string[]) => c.slice(0, c.indexOf("--format"));

  test("带 replyTo 走 +messages-reply --message-id；文字 / markdown / 卡各自的参数形状", async () => {
    expect(await sendTextToChat("oc_dm", "收到。", "om_1")).toEqual({ ok: true });
    expect(await sendMarkdownToChat("oc_dm", "## 结论\n好", "om_1")).toEqual({ ok: true });
    expect(await sendCardToChat("oc_dm", { elements: [] }, "om_1")).toEqual({ ok: true });
    expect(calls.map(argsOf)).toEqual([
      ["lark-cli", "im", "+messages-reply", "--as", "bot", "--message-id", "om_1", "--text", "收到。"],
      ["lark-cli", "im", "+messages-reply", "--as", "bot", "--message-id", "om_1", "--markdown", "## 结论\n好"],
      ["lark-cli", "im", "+messages-reply", "--as", "bot", "--message-id", "om_1", "--msg-type", "interactive", "--content", '{"elements":[]}'],
    ]);
  });
  test("没有 replyTo、或 replyTo 形状不对 → +messages-send --chat-id；chat_id 形状不对直接拒", async () => {
    await sendTextToChat("oc_dm", "a");
    await sendTextToChat("oc_dm", "b", "not-a-message-id");
    expect(calls.map(argsOf)).toEqual([
      ["lark-cli", "im", "+messages-send", "--as", "bot", "--chat-id", "oc_dm", "--text", "a"],
      ["lark-cli", "im", "+messages-send", "--as", "bot", "--chat-id", "oc_dm", "--text", "b"],
    ]);
    expect(await sendTextToChat("not-a-chat", "c", "om_1")).toMatchObject({ ok: false });
    expect(calls).toHaveLength(2);
  });
  test("引用回复失败不退回直接发（超时时请求多半已经到了，再发就是两条）：只回 ok=false，一次调用", async () => {
    fail = true;
    expect(await sendTextToChat("oc_dm", "a", "om_1")).toEqual({ ok: false, error: "boom" });
    expect(calls).toHaveLength(1);
  });
  test("传输层兜底：超长正文裁到上限并标省略号（内容该多长由调用方裁，这里只防炸）", async () => {
    await sendTextToChat("oc_dm", "字".repeat(12_000));
    const text = calls[0][calls[0].indexOf("--text") + 1];
    expect(text.length).toBe(10_000);
    expect(text.endsWith("…")).toBe(true);
  });
});

describe("飞书审批卡 decisionId 载荷与新旧回调路径", () => {
  test("显式传入 decisionId 时按钮载荷与 App 深链同步采用该 decisionId", () => {
    cfg.notify.appLinks = true;
    const perm = rows(buildPermCard("t-1", "1", "git push origin main", "保护分支", { decisionId: "t-1:run-2:1" }));
    expect(perm[0][0].value).toEqual({ t: "perm", decisionId: "t-1:run-2:1", taskId: "t-1", requestId: "1", allow: true });
    expect(perm[0][1].value).toEqual({ t: "perm", decisionId: "t-1:run-2:1", taskId: "t-1", requestId: "1", allow: false });
    expect(perm[1][0].url).toBe(`ownward://decision/${encodeURIComponent("t-1:run-2:1")}`);

    const q = rows(buildQuestionCard("t-1", "q1", "选哪个？", ["方案A"], { decisionId: "t-1:run-3:q1" }));
    expect(q[0][0].value).toEqual({ t: "perm", decisionId: "t-1:run-3:q1", taskId: "t-1", requestId: "q1", answer: "方案A" });
    expect(q[0][1].value).toEqual({ t: "perm", decisionId: "t-1:run-3:q1", taskId: "t-1", requestId: "q1", answer: "" });
    expect(q[1][0].url).toBe(`ownward://decision/${encodeURIComponent("t-1:run-3:q1")}`);
  });

  test("handleCardAction：带 decisionId 走 decide，无 decisionId 旧卡忽略不调 decide", async () => {
    const prevUser = cfg.notify.larkUserId;
    cfg.notify.larkUserId = "ou_owner";
    const decideCalls: any[] = [];
    const approvals = {
      decide: async (id: string, raw: any, via: any) => { decideCalls.push({ id, raw, via }); return {} as any; },
    };
    try {
      // 新审批卡（批准 / 提问作答 / 提问跳过）
      await handleCardAction({ operator_id: "ou_owner", token: "", action_value: JSON.stringify({ t: "perm", decisionId: "t-1:run-2:1", taskId: "t-1", requestId: "1", allow: true }) }, { approvals });
      await handleCardAction({ operator_id: "ou_owner", token: "", action_value: JSON.stringify({ t: "perm", decisionId: "t-1:q1", taskId: "t-1", requestId: "q1", answer: "方案A" }) }, { approvals });
      await handleCardAction({ operator_id: "ou_owner", token: "", action_value: JSON.stringify({ t: "perm", decisionId: "t-1:q2", taskId: "t-1", requestId: "q2", answer: "" }) }, { approvals });
      expect(decideCalls).toEqual([
        { id: "t-1:run-2:1", raw: { choice: "allow" }, via: "lark" },
        { id: "t-1:q1", raw: { choice: "answer", answer: "方案A" }, via: "lark" },
        { id: "t-1:q2", raw: { choice: "deny" }, via: "lark" },
      ]);

      // 无 decisionId 的旧卡载荷：直接记日志忽略，不调用 decide
      await handleCardAction({ operator_id: "ou_owner", token: "", action_value: JSON.stringify({ t: "perm", taskId: "t-old", requestId: "req-old", allow: false }) }, { approvals });
      expect(decideCalls).toHaveLength(3);
    } finally {
      cfg.notify.larkUserId = prevUser;
    }
  });
});

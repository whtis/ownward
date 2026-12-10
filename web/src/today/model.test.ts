import { describe, expect, test } from "bun:test";
import type { ActionView, DecisionView, RoutineCard, StewardView } from "../types.ts";
import {
  actionStateBody, activeShiftRows, adoptMessage, cardGlyph, decisionKeyState, decisionTitle, decisionWhy, doneToday, draftCards, familyCount, investigable, isFamilyLatest, isTaskClass,
  itemHeadline, mailRef, meetingPlatform, needsBreakdown, needsSummary, needsYou, nextMeetingIn, overdueCount, personalNeeds, proactiveStats, projectParts, projectRows, prunePicked, routineAct, signoffActionIds, routineDue, routineRef,
  routineStatus, scheduleRows, shelfExpiry, snoozeUntilTomorrowMin, stageBadge, stageOutcome, stageSendPlan, todayActions, tzCity, vetRef, type WorkItemX,
} from "./model.ts";
import { needsYouCount } from "../work/list-model.ts";

const A = (p: Partial<ActionView>): ActionView => ({ id: "x", kind: "reply", source: "lark", title: "t", reason: "r", state: "open", createdAt: "", updatedAt: "", ref: {}, ...p });
const R = (p: Partial<RoutineCard>): RoutineCard => ({ id: "daily", name: "日报", time: "18:00", date: "2026-11-04", isToday: true, overdue: false, nextLabel: "", daysUntil: 0, status: "pending", hasDraft: false, stale: false, ...p });
const S = (p: Partial<StewardView>): StewardView => ({ id: "s", name: "S", icon: "", type: "project", presence: "normal", summary: "", runningTaskCount: 0, openActionCount: 0, ...p });
const W = (p: Partial<WorkItemX>): WorkItemX => ({ id: "20261104-ab", kind: "task", title: "修派发弹窗最近目录排序，按最近打开时间", who: { roleName: "ownward Owner", project: "ownward" }, column: "needs-you", reason: "待批准", pending: 1, nodes: [], conclusion: "", lastAt: 1_000, links: { sessionId: "20261104-ab" }, seen: false, fresh: false, acts: ["open"], ...p });
const D = (p: Partial<DecisionView>): DecisionView => ({ id: "20261104-ab:r1", taskId: "20261104-ab", sessionId: "20261104-ab", requestId: "r1", kind: "bash", subject: { toolName: "Bash", command: "bun test workbench.test.ts", brief: "Bash: bun test" }, policy: { verdict: "ask", why: "低风险，不出 worktree" }, state: "pending", requestedAt: "2026-11-04T10:00:00Z", ...p });

describe("行动项：审批类不进今日", () => {
  test("perm:（会话审批 / 提问）是任务类，去工作页「等你」", () => {
    expect(isTaskClass({ id: "perm:20261104-ab:req1" })).toBe(true);
    expect(isTaskClass({ id: "lark:oc_1" })).toBe(false);
    expect(isTaskClass({ id: "evolve:20261104-ab" })).toBe(false);
  });
  test("只留 open / snoozed、去掉任务类与旧 routine 行动项；approve 排前面，其余保持服务端顺序", () => {
    const list = [
      A({ id: "a1" }), A({ id: "perm:t:1", kind: "approve" }), A({ id: "routine:standup:2026-11-10", kind: "decide" }), A({ id: "a2", state: "resolved" }), A({ id: "a3", state: "snoozed" }),
      A({ id: "evolve:t", kind: "approve" }), A({ id: "a4", state: "dismissed" }), A({ id: "a5" }),
    ];
    expect(todayActions(list).map((a) => a.id)).toEqual(["evolve:t", "a1", "a3", "a5"]);
  });
  test("批处理的请求体：ids 数组 + state + 推迟分钟数（缺省 120）；单卡用 id", () => {
    expect(actionStateBody(["a", "b"], "dismissed")).toEqual({ ids: ["a", "b"], state: "dismissed", snoozeMin: 120 });
    expect(actionStateBody("a", "resolved")).toEqual({ id: "a", state: "resolved", snoozeMin: 120 });
    expect(actionStateBody([...new Set(["a"])], "snoozed", 900)).toEqual({ ids: ["a"], state: "snoozed", snoozeMin: 900 });
  });
  test("「推迟到明天」= 到明天 09:00 的分钟数", () => {
    expect(snoozeUntilTomorrowMin("10:30")).toBe(24 * 60 - 630 + 540);
    expect(snoozeUntilTomorrowMin("00:00")).toBe(24 * 60 + 540);
    expect(snoozeUntilTomorrowMin("")).toBe(24 * 60 + 540);
  });
  test("勾完被别处收掉的不再算选中", () => {
    expect([...prunePicked(new Set(["a", "gone"]), [A({ id: "a" }), A({ id: "b" })])]).toEqual(["a"]);
  });
  test("一键排查的口径同服务端：跟进 / CI / 失败 / crash，货架开的不算", () => {
    expect(investigable(A({ kind: "follow_up" }))).toBe(true);
    expect(investigable(A({ title: "CI 红了" }))).toBe(true);
    expect(investigable(A({ reason: "App crash on boot" }))).toBe(true);
    expect(investigable(A({ source: "assistant", kind: "follow_up" }))).toBe(false);
    expect(investigable(A({ kind: "reply", title: "回复张三" }))).toBe(false);
  });
  test("routine / vet 引用从 id 与 ref 里认", () => {
    expect(routineRef("routine:weekly:2026-11-03")).toEqual({ id: "weekly", date: "2026-11-03" });
    expect(routineRef("routine:weekly")).toBeNull();
    expect(vetRef(A({ id: "vet:v1" }))).toBe("v1");
    expect(vetRef(A({ id: "x", ref: { vet_id: "v2" } }))).toBe("v2");
    expect(vetRef(A({ id: "x" }))).toBe("");
  });
});

describe("需要你：workItems × pendingDecisions × 行动项 合并去重", () => {
  test("headline 缺了退回原话前 24 字；family 缺了当代表条，有了只认 latest===true", () => {
    expect(itemHeadline(W({ headline: "修派发弹窗目录排序" }))).toBe("修派发弹窗目录排序");
    expect(itemHeadline(W({ title: "一二三四五六七八九十一二三四五六七八九十一二三四五六" }))).toBe("一二三四五六七八九十一二三四五六七八九十一二三四…");
    expect(isFamilyLatest(W({}))).toBe(true);
    expect(isFamilyLatest(W({ family: { latest: true, n: 3 } }))).toBe(true);
    expect(isFamilyLatest(W({ family: { latest: false, n: 3 } }))).toBe(false);
    expect(isFamilyLatest(W({ family: {} }))).toBe(false);
    expect(familyCount(W({ family: { latest: true, n: 3 } }))).toBe(3);
    expect(familyCount(W({ family: { latest: true, count: 2 } }))).toBe(2);
    expect(familyCount(W({}))).toBe(1);
  });
  test("同一 sessionId 只一张：有 pending Decision 的画 Decision 卡并吃掉工作项；没对上工作项的 Decision 也画；家族非代表条不画", () => {
    const items = [
      W({}),                                                                                   // ab：有 Decision
      W({ id: "20261104-ab#2", kind: "thread", links: { sessionId: "20261104-ab", threadIndex: 2 } }),   // 同一会话的线程卡：去重
      W({ id: "20261104-cd", reason: "失败", pending: 0, acts: ["open", "seen"], links: { sessionId: "20261104-cd" }, family: { latest: true, n: 3 } }),
      W({ id: "20261104-ce", reason: "失败", pending: 0, acts: ["open", "seen"], links: { sessionId: "20261104-ce" }, family: { latest: false, n: 3 } }),
      W({ id: "pr:o/r#1", kind: "pr", reason: "请你 Review", pending: 0, links: { sessionId: "", url: "https://github.com/o/r/pull/1" }, acts: ["prLink"] }),
      W({ id: "20261104-run", column: "running", reason: "", pending: 0, links: { sessionId: "20261104-run" } }),
      W({ id: "20261104-un", unjudged: true, links: { sessionId: "20261104-un" } }),
    ];
    const decisions = [
      D({ id: "20261104-ab:r2", requestId: "r2", requestedAt: "2026-11-04T10:05:00Z" }),
      D({}),                                                                                   // r1 更早：代表这件事
      D({ id: "20261104-gh:r1", taskId: "20261104-gh", sessionId: "20261104-gh", requestedAt: "2026-11-04T09:00:00Z" }),   // 看板没它
      D({ id: "20261104-old:r1", taskId: "20261104-old", sessionId: "20261104-old", state: "decided" }),
    ];
    const actions = [A({ id: "vet:v1", kind: "decide", source: "vet" }), A({ id: "routine:daily:2026-11-04", kind: "decide" }), A({ id: "memory:goals:2026-W45", kind: "decide" }), A({ id: "lark:oc1" }), A({ id: "perm:t:1", kind: "approve" })];
    const cards = needsYou(items, decisions, actions);
    expect(cards.map((c) => c.key)).toEqual(["d:20261104-gh:r1", "d:20261104-ab:r1", "w:20261104-cd", "a:vet:v1", "a:lark:oc1"]);
    expect(cards.map((c) => c.kind)).toEqual(["decision", "decision", "item", "action", "action"]);
    expect((cards[0] as { item: unknown }).item).toBeNull();
    expect((cards[1] as { item: WorkItemX }).item.id).toBe("20261104-ab");
    expect(needsYou(null, [], [])).toEqual([]);
  });
  test("决策卡已桥成拍板 Decision：只画 Decision 那张，行动卡不重复；已收敛的拍板不挡行动卡", () => {
    const signoff = D({ id: "20261104-ab:action:watchdog:20261104-ab", kind: "signoff", requestId: "action:watchdog:20261104-ab", actionId: "watchdog:20261104-ab", subject: { toolName: "拍板", brief: "任务卡住了：x", question: "推过一把还是没动静", options: [{ label: "中断本轮" }, { label: "再等等" }] }, policy: null });
    const legacy = D({ id: "20261104-cd:action:task-fail:20261104-cd", taskId: "20261104-cd", sessionId: "20261104-cd", kind: "signoff", requestId: "action:task-fail:20261104-cd", policy: null });   // 老 daemon：没有 actionId
    const settled = D({ id: "20261104-ef:action:evolve:20261104-ef", taskId: "20261104-ef", sessionId: "20261104-ef", kind: "signoff", requestId: "action:evolve:20261104-ef", actionId: "evolve:20261104-ef", state: "decided" });
    const actions = [A({ id: "watchdog:20261104-ab", kind: "decide", options: ["中断本轮", "再等等"] }), A({ id: "task-fail:20261104-cd", kind: "decide", options: ["重试", "知道了"] }), A({ id: "evolve:20261104-ef", kind: "decide", options: ["上线", "不上线"] }), A({ id: "lark:oc1" })];
    const cards = needsYou([], [signoff, legacy, settled], actions);
    expect(cards.map((c) => c.key)).toEqual(["d:20261104-ab:action:watchdog:20261104-ab", "d:20261104-cd:action:task-fail:20261104-cd", "a:evolve:20261104-ef", "a:lark:oc1"]);
    expect([...signoffActionIds([signoff, legacy, settled, D({})])]).toEqual(["watchdog:20261104-ab", "task-fail:20261104-cd"]);
  });
  test("Decision 卡的标题 / 理由 / 三个键", () => {
    expect(decisionTitle(D({}), "ownward Owner")).toEqual({ lead: "{0} 想运行", args: ["ownward Owner"], body: "bun test workbench.test.ts" });
    expect(decisionTitle(D({ kind: "tool", subject: { toolName: "Edit", brief: "Edit: src/a.ts" } }), "Owner")).toEqual({ lead: "{0} 想用 {1}", args: ["Owner", "Edit"], body: "src/a.ts" });
    expect(decisionTitle(D({ kind: "question", subject: { toolName: "AskUserQuestion", brief: "", question: "走真实链路吗？" } }), "Owner")).toEqual({ lead: "{0} 在问你：{1}", args: ["Owner", "走真实链路吗？"], body: "" });
    expect(decisionTitle(D({ kind: "signoff", subject: { toolName: "拍板", brief: "要不要上线", question: "检查预发布后决定" } }), "ctask-internal-id")).toEqual({ lead: "需要你拍板：{0}", args: ["要不要上线"], body: "" });
    expect(decisionTitle(D({ kind: "signoff", subject: { brief: "", question: "采用哪个方案？" } }), "ctask-internal-id").args).toEqual(["采用哪个方案？"]);
    const item = W({ headline: "修派发弹窗目录排序", nodes: [{ label: "实现", state: "waiting", n: 2 }] });
    expect(decisionWhy({ ...D({}), rememberLimit: "session" }, item, "等了 2 分钟")).toEqual(["修派发弹窗目录排序", "第 2 轮", "高危", "低风险，不出 worktree", "等了 2 分钟"]);
    expect(decisionWhy(D({ policy: null }), null, "")).toEqual([]);
    expect(decisionKeyState({ ...D({}), rememberLimit: "any" })).toEqual({ allow: true, session: true, sessionWhy: "" });
    expect(decisionKeyState({ ...D({}), rememberLimit: "none" }).session).toBe(false);
    expect(decisionKeyState({ ...D({}), rememberLimit: "none" }).sessionWhy).toContain("记不住");
    expect(decisionKeyState(D({})).session).toBe(false);   // 老 daemon 没给 rememberLimit：当 none
    expect(decisionKeyState(D({ kind: "question" })).allow).toBe(false);
  });
  test("字形：Decision 锁 / 提问 半圆；PR 分叉；行动项按类；工作项按 pending / 失败 / 主助手", () => {
    expect(cardGlyph({ kind: "decision", key: "", d: D({}), item: null })).toBe("lock");
    expect(cardGlyph({ kind: "decision", key: "", d: D({ kind: "question" }), item: null })).toBe("half");
    expect(cardGlyph({ kind: "pr", key: "", item: W({ kind: "pr" }) })).toBe("fork");
    expect(cardGlyph({ kind: "action", key: "", a: A({ kind: "review" }) })).toBe("fork");
    expect(cardGlyph({ kind: "action", key: "", a: A({ kind: "reply" }) })).toBe("half");
    expect(cardGlyph({ kind: "action", key: "", a: A({ kind: "decide", source: "vet" }) })).toBe("diamond");
    expect(cardGlyph({ kind: "item", key: "", item: W({ pending: 0, reason: "失败：cwd 不存在" }) })).toBe("cross");
    expect(cardGlyph({ kind: "item", key: "", item: W({ pending: 0, kind: "ask", reason: "等你处理" }) })).toBe("diamond");
    expect(cardGlyph({ kind: "item", key: "", item: W({ pending: 0, reason: "等你确认" }) })).toBe("open");
  });
});

describe("需要你的计数口径（W8 A3）", () => {
  const NOW = Date.parse("2026-11-04T12:00:00Z"), day = 86_400_000;
  const at = (ms: number) => new Date(ms).toISOString();
  test("n = 画出来的卡；副标题只写非零项；超过 7 天没动的行动项（含论证）折进「更早的行动项」，不算 n", () => {
    const items = [W({}), W({ id: "pr:o/r#1", kind: "pr", reason: "我的 PR：有冲突", pending: 0, links: { sessionId: "" } })];
    const actions = [
      A({ id: "lark:c1", updatedAt: at(NOW - day) }),
      A({ id: "vet:v1", source: "vet", kind: "decide", updatedAt: at(NOW - 2 * day) }),
      A({ id: "connector-projection:x", kind: "decide", source: "connector", updatedAt: "2026-08-24T00:00:00Z" }),
      A({ id: "vet:v0", source: "vet", kind: "decide", updatedAt: "2026-10-20T00:00:00Z" }),
      A({ id: "memory:goals:2026-W34", kind: "decide", source: "dispatch", updatedAt: "2026-08-20T00:00:00Z" }),   // 周目标在「待你审的草稿」，两边都不算
    ];
    const s = needsSummary(items, [], actions, NOW);
    expect(s.cards.map((c) => c.key)).toEqual(["w:20261104-ab", "a:lark:c1", "a:vet:v1"]);
    expect(s.prs.map((x) => x.id)).toEqual(["pr:o/r#1"]);
    expect(s.older.map((a) => a.id)).toEqual(["connector-projection:x", "vet:v0"]);
    expect([s.work, s.actions, s.vets]).toEqual([1, 1, 1]);
    expect(s.work + s.actions + s.vets).toBe(s.cards.length);
    expect(needsBreakdown(s)).toEqual([["工作 {0}", 1], ["行动项 {0}", 1], ["论证 {0}", 1]]);
    expect(needsBreakdown({ work: 3, actions: 0, vets: 0 })).toEqual([["工作 {0}", 3]]);
    // 独立今日总览保留静默折叠的 PR 列表，不混入工作待处理卡
    expect(personalNeeds(s).prs.map((x) => x.id)).toEqual(["pr:o/r#1"]);
  });
  test("「工作 a」= 工作页需要你的数（和轨徽标同一个数）：降到待看的失败、7 天没动静的 PR 都不算；旧 PR 单独给「PR」组", () => {
    const items = [
      W({}),
      W({ id: "f-old", column: "done", reason: "失败", pending: 0, links: { sessionId: "f-old" }, acts: ["open", "seen"] }),
      W({ id: "pr:o/r#2", kind: "pr", column: "done", reason: "我的 PR：有冲突", pending: 0, lastAt: 5, links: { sessionId: "" }, aged: "pr" }),
      W({ id: "pr:o/r#3", kind: "pr", column: "done", reason: "请你 Review", pending: 0, lastAt: 9, links: { sessionId: "" }, aged: "pr" }),
      W({ id: "pr:o/r#4", kind: "pr", column: "done", seen: true, reason: "我的 PR：CI 没过", pending: 0, links: { sessionId: "" } }),
    ];
    const s = needsSummary(items, [], [], NOW);
    expect(s.work).toBe(needsYouCount(items));
    expect(s.work).toBe(1);
    expect(s.prs.map((x) => x.id)).toEqual(["pr:o/r#3", "pr:o/r#2"]);
  });
  test("今天已收口不收 PR 卡（M3）：updatedAt 落在今天的旧 PR、点过不再提醒的都不算", () => {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const items = [
      W({ id: "pr:o/r#7", kind: "pr", column: "done", reason: "我的 PR：CI 没过", pending: 0, lastAt: NOW - 3600e3, links: { sessionId: "" }, aged: "pr" }),
      W({ id: "pr:o/r#8", kind: "pr", column: "done", seen: true, reason: "我的 PR：有冲突", pending: 0, lastAt: NOW - 3600e3, links: { sessionId: "" } }),
      W({ id: "t-done", column: "done", reason: "", pending: 0, lastAt: NOW - 3600e3, links: { sessionId: "t-done" } }),
    ];
    expect(doneToday(items, NOW, day).map((r) => r.id)).toEqual(["t-done"]);
  });
  test("看板上还在的任务：它的 task-fail / runner-uncertain 行动卡不再重复摆（同一个失败不在工作和行动项里各数一次）", () => {
    const items = [W({ id: "20261103-s49e", column: "done", reason: "失败", pending: 0, links: { sessionId: "20261103-s49e" } })];
    const actions = [
      A({ id: "task-fail:20261103-s49e", kind: "decide", source: "dispatch", ref: { task_id: "20261103-s49e" }, updatedAt: at(NOW - day) }),
      A({ id: "task-fail:20261020-gone", kind: "decide", source: "dispatch", ref: { task_id: "20261020-gone" }, updatedAt: at(NOW - day) }),
    ];
    expect(needsSummary(items, [], actions, NOW).cards.map((c) => c.key)).toEqual(["a:task-fail:20261020-gone"]);
  });
});

describe("预制草稿", () => {
  test("徽标：就绪 / 已更新可展开，失败带原因，其余只提示", () => {
    expect(stageBadge(A({ stage: { status: "ready", kind: "reply_draft", attempt: 1, updatedAt: "" } }))).toMatchObject({ toggle: true, tone: "accent" });
    expect(stageBadge(A({ stage: { status: "stale", kind: "reply_draft", attempt: 1, updatedAt: "" } }))).toMatchObject({ toggle: true, tone: "warn" });
    expect(stageBadge(A({ stage: { status: "failed", kind: "reply_draft", attempt: 1, updatedAt: "", error: "budget" } }))?.title).toBe("预制失败：今日预制额度已用完");
    expect(stageBadge(A({}))).toBeNull();
  });
  test("怎么发：review_brief 复制；Gmail 认 mail_id（可带账号）；飞书认 chat_id；缺了不能发", () => {
    expect(stageSendPlan(A({ stage: { status: "ready", kind: "review_brief", attempt: 1, updatedAt: "" } }))).toEqual({ kind: "copy" });
    expect(stageSendPlan(A({ source: "gmail", ref: { mail_id: "me@x.com:abc" } }))).toEqual({ kind: "mail", id: "abc", account: "me@x.com", resolveAfter: true });
    expect(stageSendPlan(A({ source: "gmail", ref: {} }))).toEqual({ kind: "none", why: "缺邮件 id，无法直接发送" });
    expect(stageSendPlan(A({ id: "lark:oc1", ref: { chat_id: "oc1" } }))).toEqual({ kind: "lark", chatId: "oc1", resolveAfter: false });
    expect(stageSendPlan(A({ id: "other:1", ref: { chat_id: "oc1" } }))).toEqual({ kind: "lark", chatId: "oc1", resolveAfter: true });
    expect(mailRef(A({ ref: { mail_id: "abc" } }))).toEqual({ id: "abc" });
  });
  test("原样采用 vs 改过（首尾空白不算改）", () => {
    expect(stageOutcome(" 好的 \n", "好的")).toBe("sent_as_is");
    expect(stageOutcome("好的，明天", "好的")).toBe("edited");
  });
});

describe("货架 / 主动开工", () => {
  const now = Date.parse("2026-11-04T10:00:00Z");
  test("72h 过期倒计时：小时 / 分钟 / 已过期，6 小时内标「快了」", () => {
    expect(shelfExpiry({ expiresAt: "2026-11-05T10:00:00Z" }, now)).toEqual({ text: "{0} 小时后过期", args: [24], soon: false });
    expect(shelfExpiry({ expiresAt: "2026-11-04T13:00:00Z" }, now).soon).toBe(true);
    expect(shelfExpiry({ expiresAt: "2026-11-04T10:20:00Z" }, now)).toEqual({ text: "{0} 分钟后过期", args: [20], soon: true });
    expect(shelfExpiry({ expiresAt: "2026-11-04T09:00:00Z" }, now).text).toBe("已过期");
  });
  test("采纳结果说人话", () => {
    expect(adoptMessage({ ok: true, taskId: "t" })).toBe("已派任务");
    expect(adoptMessage({ ok: true, linked: true })).toBe("这件事已经在待办里了，没另开一条");
    expect(adoptMessage({ ok: false, msg: "建议缺任务描述" })).toBe("建议缺任务描述");
  });
  test("规则的账：采纳率 = 采纳 / 本来会开", () => {
    expect(proactiveStats({ id: "r", role: "x", source: "lark", mode: "observe", stats: { declined: 3, would: 4, adopted: 2, dismissed: 1, auto: 0 } })).toEqual({ judged: 7, would: 4, rate: "2/4", auto: 0 });
    expect(proactiveStats({ id: "r", role: "x", source: "lark", mode: "observe", stats: { declined: 0, would: 0, adopted: 0, dismissed: 0, auto: 0 } }).rate).toBe("—");
  });
});

describe("右栏：项目（只列有动静的）/ 今天已收口", () => {
  test("项目：看板计数 + 管家未提交数；一样都没有的不列；家族非代表条、看过的、PR 只算冲突 / CI / 被要求修改", () => {
    const items = [
      W({}), W({ id: "20261104-cd", links: { sessionId: "20261104-cd" }, family: { latest: false, n: 2 } }),
      W({ id: "20261104-run", column: "running", pending: 0, who: { roleName: "ERP Owner", project: "erp" }, links: { sessionId: "20261104-run" } }),
      W({ id: "pr:o/r#1", kind: "pr", reason: "我的 PR：有冲突", who: { roleName: "", project: "voice-bot" }, links: { sessionId: "" } }),
      W({ id: "pr:o/r#2", kind: "pr", reason: "请你 Review", who: { roleName: "", project: "voice-bot" }, links: { sessionId: "" } }),
      W({ id: "20261104-seen", column: "done", seen: true, pending: 0, who: { roleName: "", project: "seen-only" }, links: { sessionId: "20261104-seen" } }),
      W({ id: "as:1", kind: "ask", who: { roleName: "Ownward", project: "" }, links: { sessionId: "" } }),
    ];
    const stewards = [S({ name: "clawos", gitDirty: true, changes: 3, staleLog: true, daysSinceLog: 2 }), S({ name: "ownward", gitDirty: true, changes: 1 }), S({ name: "quiet" }), S({ name: "lead", type: "lead", gitDirty: true })];
    const { rows, total } = projectRows(items, stewards);
    expect(rows.map((r) => [r.name, r.needsYou, r.running, r.prTrouble, r.changes])).toEqual([["ownward", 1, 0, 0, 1], ["erp", 0, 1, 0, 0], ["voice-bot", 0, 0, 1, 0], ["clawos", 0, 0, 0, 3]]);
    expect(total).toBe(5);
    expect(projectParts(rows[3])).toEqual([["{0} 处未提交改动", 3], ["{0} 天没写日志", 2]]);
    expect(projectParts(rows[0])).toEqual([["{0} 件需要你", 1], ["{0} 处未提交改动", 1]]);
    expect(projectRows(null, []).rows).toEqual([]);
  });
  test("今天已收口：当天（按 daemon 时区的日期）done 的代表条，按时间正序；主助手 / 线程写「已答」，已上线照服务端 reason", () => {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    const now = Date.parse("2026-11-04T12:00:00Z"), t9 = Date.parse("2026-11-04T09:41:00Z"), t11 = Date.parse("2026-11-04T11:02:00Z"), yesterday = Date.parse("2026-11-03T20:00:00Z");
    const items = [
      W({ id: "20261104-b", column: "done", lastAt: t11, pending: 0, kind: "thread", title: "本机号池监听端口与 LaunchAgent", who: { roleName: "本机 Owner", project: "本机" }, reason: "", links: { sessionId: "20261104-b" } }),
      W({ id: "20261104-a", column: "done", lastAt: t9, pending: 0, headline: "派发弹窗最近目录动态排序", reason: "已上线", links: { sessionId: "20261104-a" } }),
      W({ id: "20261104-a2", column: "done", lastAt: t9 + 1, pending: 0, family: { latest: false, n: 2 }, links: { sessionId: "20261104-a2" } }),
      W({ id: "20261104-y", column: "done", lastAt: yesterday, pending: 0, links: { sessionId: "20261104-y" } }),
      W({ id: "as:1", kind: "ask", column: "done", lastAt: t9 + 2, pending: 0, title: "go.mod 的 module 名", who: { roleName: "Ownward", project: "" }, reason: "", links: { sessionId: "" } }),
      W({ id: "20261104-un", column: "done", lastAt: t9, unjudged: true, links: { sessionId: "20261104-un" } }),
      W({ id: "20261104-nz", column: "done", lastAt: 0, links: { sessionId: "20261104-nz" } }),
    ];
    const rows = doneToday(items, now, day);
    expect(rows.map((r) => [r.id, r.title, r.project, r.note])).toEqual([
      ["20261104-a", "派发弹窗最近目录动态排序", "ownward", "已上线"],
      ["as:1", "go.mod 的 module 名", "Ownward", "已答"],
      ["20261104-b", "本机号池监听端口与 LaunchAgent", "本机", "已答"],
    ]);
  });
});

describe("Routine 与日程", () => {
  test("要动手的：逾期 / 失败 / 今天未写完", () => {
    expect(routineDue(R({ status: "pending" }))).toBe(true);
    expect(routineDue(R({ status: "written" }))).toBe(false);
    expect(routineDue(R({ isToday: false, status: "upcoming", nextLabel: "明天" }))).toBe(false);
    expect(routineDue(R({ isToday: false, overdue: true, status: "draft" }))).toBe(true);
    expect(overdueCount([R({ overdue: true, status: "draft" }), R({ overdue: true, status: "writing" }), R({ status: "failed" })])).toBe(2);
  });
  test("待你审的草稿：同一 routine 只留最新一张，folded 记提醒了几期", () => {
    const cards = draftCards([
      R({ date: "2026-11-02", isToday: false, overdue: true, status: "draft" }), R({ date: "2026-11-04", status: "draft" }), R({ date: "2026-11-03", isToday: false, overdue: true, status: "pending" }),
      R({ id: "weekly", name: "周报", date: "2026-11-06", isToday: false, status: "upcoming", nextLabel: "周五" }), R({ id: "monthly", name: "月报", status: "failed", isToday: false }),
    ]);
    expect(cards.map((c) => [c.r.id, c.r.date, c.folded])).toEqual([["daily", "2026-11-04", 3], ["monthly", "2026-11-04", 1]]);
  });
  test("状态标签与该给的按钮", () => {
    expect(routineStatus(R({ overdue: true, date: "2026-11-02" }))).toEqual({ label: "逾期·{0}", args: ["11-02"], tone: "bad" });
    expect(routineStatus(R({ status: "draft" })).tone).toBe("warn");
    expect(routineAct(R({ status: "pending" }))).toBe("generate");
    expect(routineAct(R({ status: "draft" }))).toBe("review");
    expect(routineAct(R({ status: "writing", taskId: "t" }))).toBe("task");
    expect(routineAct(R({ isToday: false, status: "upcoming" }))).toBe("");
  });
  const hm = (iso: string) => iso.slice(11, 16), safe = (u: unknown) => (/^https?:\/\//.test(String(u || "")) ? String(u) : "");
  test("日程：只有今天的；按时刻排；已过的标 ended；链接只放行 http(s)；入会平台认得出飞书", () => {
    const rows = scheduleRows(
      [
        { id: "m", title: "周会", start: "2026-11-04T15:00:00+08:00", end: "2026-11-04T16:00:00+08:00", organizer: "", meetingUrl: "javascript:alert(1)", appLink: "https://x/e" },
        { id: "s", title: "站会", start: "2026-11-04T10:30:00+08:00", end: "2026-11-04T10:45:00+08:00", organizer: "", meetingUrl: "https://vc.feishu.cn/j/1", appLink: "" },
      ],
      [R({ id: "w", name: "周报", isToday: false, nextLabel: "周五", daysUntil: 2, status: "upcoming", time: "17:00", docUrl: "https://doc" }), R({ id: "d", name: "日报", status: "written", time: "09:00" })],
      hm, safe, "12:00");
    expect(rows.map((r) => [r.title, r.ended])).toEqual([["日报", true], ["站会", true], ["周会", false]]);
    expect(rows[1]).toMatchObject({ kind: "meeting", joinUrl: "https://vc.feishu.cn/j/1", platform: "飞书" });
    expect(rows[2]).toMatchObject({ kind: "meeting", joinUrl: "", docUrl: "https://x/e", when: "15:00", platform: "" });
    expect(rows[0]).toMatchObject({ kind: "routine", written: true });
    expect(meetingPlatform("https://zoom.us/j/1")).toBe("Zoom");
    expect(meetingPlatform("")).toBe("");
  });
  test("页头：距下一场会取还没开始的最早一场；时区城市中文认得的翻译，其余照 IANA", () => {
    const now = Date.parse("2026-11-04T03:52:00Z");
    const m = [
      { id: "a", title: "站会", start: "2026-11-04T02:30:00Z", end: "", organizer: "", meetingUrl: "", appLink: "" },
      { id: "b", title: "复盘", start: "2026-11-04T04:30:00Z", end: "", organizer: "", meetingUrl: "", appLink: "" },
      { id: "c", title: "周会", start: "2026-11-04T09:30:00Z", end: "", organizer: "", meetingUrl: "", appLink: "" },
    ];
    expect(nextMeetingIn(m, now)).toEqual({ ms: 38 * 60_000, title: "复盘" });
    expect(nextMeetingIn([m[0]], now)).toBeNull();
    expect(tzCity("Asia/Shanghai", true)).toBe("上海");
    expect(tzCity("Asia/Shanghai", false)).toBe("Shanghai");
    expect(tzCity("America/Los_Angeles", false)).toBe("Los Angeles");
    expect(tzCity("Europe/Kyiv", true)).toBe("Kyiv");
    expect(tzCity(undefined, true)).toBe("");
  });
});

describe("今日 · 生效定时任务（activeShiftRows）", () => {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const now = Date.parse("2026-12-04T10:00:00Z");

  test("只保留 enabled=true 的 Shift，过滤已停用项；给出完成状态与可点击 taskId", () => {
    const rows = activeShiftRows([
      {
        id: "disabled-1", name: "停用任务", enabled: false, schedule: { kind: "cron", expr: "0 9 * * *" }, prompt: "",
        sessionTarget: "isolated", delivery: "announce", state: { nextRunAtMs: null, lastRunAtMs: now - 3600_000, lastStatus: "ok", consecutiveErrors: 0 },
        recentRuns: [{ runAt: "2026-12-04T09:00:00Z", scheduledFor: "2026-12-04T09:00:00Z", taskId: "t-disabled", status: "ok", summary: "不应出现" }],
      },
      {
        id: "done-today", name: "工作整理员", enabled: true, roleId: "curator", roleName: "记忆整理员",
        schedule: { kind: "cron", expr: "0 2 * * *" }, prompt: "", sessionTarget: "isolated", delivery: "announce",
        state: { nextRunAtMs: now + 3600_000, lastRunAtMs: Date.parse("2026-12-04T02:05:00Z"), lastStatus: "ok", consecutiveErrors: 0 },
        recentRuns: [{ runAt: "2026-12-04T02:00:00Z", scheduledFor: "2026-12-04T02:00:00Z", endedAt: "2026-12-04T02:05:00Z", taskId: "t-today", status: "ok", summary: "### 完成今日归档" }],
        latestDraft: { jobId: "done-today", date: "2026-12-03", title: "日会周表草稿 · 2026-12-03", status: "skipped" },
      },
      {
        id: "running-1", name: "前沿跟踪", enabled: true, roleName: "教员",
        schedule: { kind: "cron", expr: "0 9 * * 1-5" }, prompt: "", sessionTarget: "isolated", delivery: "silent",
        state: { nextRunAtMs: null, runningAtMs: now - 60_000, runningTaskId: "t-run", consecutiveErrors: 0 },
        recentRuns: [],
      },
      {
        id: "err-1", name: "异常巡检", enabled: true,
        schedule: { kind: "every", everyMs: 1_800_000 }, prompt: "", sessionTarget: "isolated", delivery: "announce",
        state: { nextRunAtMs: now + 1800_000, lastRunAtMs: Date.parse("2026-12-03T18:00:00Z"), lastStatus: "error", lastError: "API 超时", consecutiveErrors: 1 },
        recentRuns: [{ runAt: "2026-12-03T18:00:00Z", scheduledFor: "2026-12-03T18:00:00Z", taskId: "t-err", status: "error", error: "API 超时" }],
      },
    ], now, day, hm);

    expect(rows.map((r) => [r.id, r.status, r.taskId])).toEqual([
      ["running-1", "running", "t-run"],
      ["err-1", "error", "t-err"],
      ["done-today", "done-today", "t-today"],
    ]);
    expect(rows[2]?.summary).toBe("完成今日归档");
    expect(rows[2]?.scheduleLabel).toBe("每天 {0}");
    expect(rows[2]?.scheduleArgs).toEqual(["02:00"]);
    expect(rows[2]?.latestDraft?.date).toBe("2026-12-03");
  });
});

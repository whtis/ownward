// 主助手分块：用例对齐 src/work-items.test.ts 的 ASSISTANT 夹具（同一份语义，服务端投影 ask 卡、这里画对话）
import { describe, expect, test } from "bun:test";
import type { AssistantActivity, AssistantMsg, AssistantState } from "../types.ts";
import { OTHER_WINDOW_MS, activityByThread, asCounts, asFiltered, asIsNew, asIsUnreadNew, asThreads, asThreadState, askKeyOf, canContinueThread, consultElapsed, consultAnswerIsMd, consultRoles, consultStatus, consultTally, currentConversation, dispatchCardStatus, elapsedText, isRealErrorMsg, isShiftAlertMsg, isThreadArchived, questionHead, reportFold, runningRoles, askWaiting, shiftMessageBody, splitBentoThreads, stabilizeBentoOrder, threadBriefTitle, threadDispatches, threadFollowUpPrompt, threadPrimaryRole, threadRoles, threadShiftTaskId, threadSummaryText, threadTaskIds, turnAutoFoldable, turnFoldSummary } from "./model.ts";

const H = 3600_000, NOW = Date.parse("2026-11-04T12:00:00Z"), iso = (ms: number) => new Date(ms).toISOString();
const m = (id: string, role: "user" | "assistant", ts: number, o: Partial<AssistantMsg> = {}): AssistantMsg => ({ id, role, text: id, ts: iso(ts), ...o });
const ST: AssistantState = { busy: ["u3"], orphans: ["u5"], resolvedAsks: [], messages: [
  m("u1", "user", NOW - 1.5 * H), m("a1", "assistant", NOW - 1.4 * H, { replyTo: "u1", dispatch: { taskId: "run1", roleName: "ERP", mode: "new" } }),
  m("u2", "user", NOW - 2 * H), m("a2", "assistant", NOW - 2 * H + 60_000, { replyTo: "u2" }),
  m("u3", "user", NOW - 0.1 * H),
  m("u4", "user", NOW - 0.5 * H), m("a4", "assistant", NOW - 0.5 * H + 1000, { replyTo: "u4", ask: { instruction: "改日报编号", options: [{ roleId: "erp", name: "ERP" }] } }),
  m("u5", "user", NOW - 3 * H),
  m("a6", "assistant", NOW - 4 * H, { replyTo: "gone", dispatch: { taskId: "t6", mode: "new" } }),
  m("r6", "assistant", NOW - 0.2 * H, { replyTo: "gone", reportFor: "a6", report: { taskId: "t6", outcome: "done" } }),
] };

describe("asThreads（旧 web/tasks.js）", () => {
  test("一问一块：回复按 replyTo 收进那一问；问题不在窗口里的单独成块；按最近动静排", () => {
    const th = asThreads(ST);
    expect(th.map((g) => g.key)).toEqual(["u5", "u2", "u1", "u4", "gone", "u3"]);
    expect(th.find((g) => g.key === "u1")!.items.map((x) => x.id)).toEqual(["a1"]);
    const gone = th.find((g) => g.key === "gone")!;
    expect(gone.user).toBeNull();
    expect(gone.items.map((x) => x.id)).toEqual(["a6", "r6"]);
    expect(gone.lastTs).toBe(iso(NOW - 0.2 * H));
    expect(asThreads(null)).toEqual([]);
  });

  test("每块的状态：正在安排 > 没处理完 > 等你选角色 > 派出去等批准 > 在跑 > 结论", () => {
    const by = Object.fromEntries(asThreads(ST).map((g) => [g.key, asThreadState(g, ST, (id) => (id === "run1" ? "running" : ""))]));
    expect(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.key + ":" + v.label]))).toEqual({
      u3: "run:正在安排", u5: "bad:没处理完", u4: "ask:等你选角色", u1: "run:在跑", u2: "done:已回复", gone: "done:有结论",
    });
    const g1 = asThreads(ST).find((g) => g.key === "u1")!;
    expect(asThreadState(g1, ST, () => "pending")).toEqual({ key: "ask", label: "等你处理" });
    // 选过角色的卡不再算等你
    const g4 = asThreads(ST).find((g) => g.key === "u4")!;
    expect(asThreadState(g4, { ...ST, resolvedAsks: ["a4"] }).key).toBe("done");
    // 结论不是 done：照 outcome 说
    const bad = { key: "x", user: null, lastTs: "", items: [m("d", "assistant", NOW, { dispatch: { taskId: "t", mode: "new" } }), m("r", "assistant", NOW, { reportFor: "d", report: { taskId: "t", outcome: "interrupted" } })] };
    expect(asThreadState(bad, ST)).toEqual({ key: "bad", label: "被停掉了" });
    expect(asThreadState({ ...bad, items: [m("e", "assistant", NOW, { error: true })] }, ST)).toEqual({ key: "bad", label: "出错了" });
  });

  test("独立模型的两张卡同时运行时，各自显示本卡轮次", () => {
    const controls = [
      { active: { commandId: "first", messageId: "u1", waiting: false }, queued: [] },
      { active: { commandId: "second", messageId: "u2", waiting: true }, queued: [] },
    ];
    const st = { ...ST, controls, control: controls[0] };
    const threads = asThreads(st);
    expect(asThreadState(threads.find(t => t.key === "u1")!, st).label).toBe("本轮正在处理");
    expect(asThreadState(threads.find(t => t.key === "u2")!, st).label).toBe("本轮等待你决定");
  });

  test("新结论、状态条计数与筛选", () => {
    const th = asThreads(ST), seen = iso(NOW - H);
    expect(th.filter((g) => asIsNew(g, seen)).map((g) => g.key)).toEqual(["gone"]);
    expect(th.some((g) => asIsNew(g, ""))).toBe(false);   // 从没打开过：不标新
    expect(asCounts(th, ST, seen)).toEqual({ all: 6, run: 2, ask: 1, new: 1 });
    expect(asFiltered(th, ST, "run", seen).map((g) => g.key)).toEqual(["u1", "u3"]);
    expect(asFiltered(th, ST, "new", seen).map((g) => g.key)).toEqual(["gone"]);
    expect(asFiltered(th, ST, "all", seen)).toHaveLength(6);
  });

  test("结论折叠：只露第一段；ask 卡 id → 块 key", () => {
    expect(reportFold("第一段\n\n第二段")).toEqual({ short: "第一段", folded: true });
    expect(reportFold("只有一段")).toEqual({ short: "只有一段", folded: false });
    expect(reportFold("x".repeat(500)).short).toHaveLength(401);
    expect(askKeyOf("as:u4")).toBe("u4");
    expect(askKeyOf("20261104-abcd")).toBe("");
  });
});

test("role proposal states remain actionable until confirmed; preparing and unknown stay explicit", () => {
  const cases = { pending: "ask:等你确认角色", preparing: "run:正在准备角色", retry: "ask:等你重试交办", unknown: "bad:派发结果未知", created: "done:已回复", dispatched: "done:已回复", dismissed: "done:已回复" };
  for (const [status, expected] of Object.entries(cases)) {
    const st: AssistantState = { messages: [m("u", "user", NOW), m("p", "assistant", NOW + 1000, { replyTo: "u", roleProposal: {
      id: "p", kind: "domain", name: "素材", description: "整理素材", scopes: ["work", "private"], dispatch: true, status: status as NonNullable<AssistantMsg["roleProposal"]>["status"],
    } })] };
    const groups = asThreads(st), got = asThreadState(groups[0], st);
    expect(`${got.key}:${got.label}`).toBe(expected);
    expect(asFiltered(groups, st, "ask", "").length).toBe(status === "pending" || status === "retry" ? 1 : 0);
  }
});

// 多角色编排阶段 1：「正在了解情况」。三端共享表（规则 12）：移动端照抄下面三张表——ACT 夹具 + 挂哪块、状态字、计时文字
const act = (id: string, replyTo: string, startMin: number, o: Partial<AssistantActivity> = {}): AssistantActivity =>
  ({ id, kind: "consult", roleId: id.toLowerCase(), roleName: id, question: `问 ${id}`, state: "answered", startedAt: iso(NOW + startMin * 60_000), replyTo, ...o });
const ACT: AssistantActivity[] = [   // 服务端给的顺序：新的在前
  act("late", "u1", 30, { state: "timeout", late: true, outcome: "done" }),
  act("orphan", "", 20, { state: "running" }),          // replyTo 解不出 → 「其他了解情况」块（不借 busy 的 u3）
  act("ERP2", "u1", 10, { state: "timeout" }),
  act("gone2", "nope", 5, { state: "failed" }),         // 那一问不在窗口里、也没有回话 → 「其他了解情况」块，失败的也照画
  act("ERP", "u1", 0, { state: "answered" }),
  act("old", "gone", -60),                              // 问题不在窗口里但块在（回话挂着）→ 挂那一块
];

describe("了解情况（activity）", () => {
  test("挂哪块：replyTo = 块 key；空串和对不上的进「其他了解情况」；都按 startedAt 正序", () => {
    const { byThread, other } = activityByThread({ ...ST, activity: ACT }, NOW);
    expect(Object.fromEntries([...byThread].map(([k, l]) => [k, l.map((a) => a.id)]))).toEqual({ u1: ["ERP", "ERP2", "late"], gone: ["old"] });
    expect(other.map((a) => a.id)).toEqual(["gone2", "orphan"]);
    // 和 busy 无关：那句忙完了（busy 清空），replyTo 空的照样在「其他」里，不会消失
    expect(activityByThread({ ...ST, busy: [], activity: ACT }, NOW).other.map((a) => a.id)).toEqual(["gone2", "orphan"]);
    expect(activityByThread({ ...ST, busy: ["u4", "u3"], activity: [act("x", "", 0, { state: "running" })] }, NOW).byThread.size).toBe(0);
    // 老 daemon：没有 activity 字段 / 不是数组 → 空
    for (const st of [ST, { ...ST, activity: "x" as unknown as AssistantActivity[] }, null]) {
      const r = activityByThread(st, NOW);
      expect([r.byThread.size, r.other.length]).toEqual([0, 0]);
    }
  });

  test("「其他了解情况」限时间窗（= 服务端 LATE_GIVE_UP_MS 2 小时）：在跑的不管多久都收；已结束的按 endedAt（没有就 startedAt）算；按块挂上的不受影响", () => {
    expect(OTHER_WINDOW_MS).toBe(2 * H);
    const list: AssistantActivity[] = [
      act("fresh", "", -100, { state: "answered", endedAt: iso(NOW - 1.5 * H) }),        // 2 小时内结束 → 收
      act("edge", "nope", -200, { state: "failed", endedAt: iso(NOW - 2 * H) }),         // 正好 2 小时 → 收
      act("stale", "", -200, { state: "answered", endedAt: iso(NOW - 2 * H - 60_000) }), // 超 2 小时且已结束 → 不收
      act("staleStart", "nope", -180, { state: "timeout" }),                              // 没 endedAt，按 startedAt（3 小时前）→ 不收
      act("lateDone", "", -300, { state: "timeout", late: true, outcome: "done", endedAt: iso(NOW - 4 * H), lateAt: iso(NOW - 3 * H) }), // 迟到答复也早过了窗口 → 不收
      act("lateFresh", "", -240, { state: "timeout", late: true, outcome: "done", endedAt: iso(NOW - 3.9 * H), lateAt: iso(NOW - 1.9 * H) }), // 超时 3.9 小时前，答复 1.9 小时前才到 → 按 lateAt 收
      act("longRun", "", -600, { state: "running" }),                                    // 在跑，10 小时前开始 → 照收
      act("oldThread", "u1", -600, { state: "answered", endedAt: iso(NOW - 9 * H) }),    // 对得上块 → 挂块，不看时间
    ];
    const { byThread, other } = activityByThread({ ...ST, activity: list }, NOW);
    expect(other.map((a) => a.id)).toEqual(["longRun", "lateFresh", "edge", "fresh"]);   // 照旧按 startedAt 正序
    expect(byThread.get("u1")?.map((a) => a.id)).toEqual(["oldThread"]);
    // 同一批数据，晚 3 小时再看：结束的都掉出去，在跑的还在
    expect(activityByThread({ ...ST, activity: list }, NOW + 3 * H).other.map((a) => a.id)).toEqual(["longRun"]);
  });

  test("状态字：running 前缀 + 计时；失败 / 没等到是 bad（危险色），超时不用暖色；按 outcome 分", () => {
    const table: [Partial<AssistantActivity>, string, string][] = [
      [{ state: "running" }, "run", "正在问"],
      [{ state: "answered" }, "done", "已答"],
      [{ state: "answered", late: true }, "done", "超时后已答"],
      [{ state: "answered", late: true, outcome: "done" }, "done", "超时后已答"],
      [{ state: "timeout" }, "done", "超时，答复会稍后送到"],
      [{ state: "timeout", late: true, outcome: "done" }, "done", "超时后已答"],
      [{ state: "timeout", late: true, outcome: "failed" }, "bad", "没等到"],        // 含「等太久不再等了」（gaveUp）
      [{ state: "timeout", late: true, outcome: "interrupted" }, "bad", "没等到"],
      [{ state: "timeout", late: true }, "bad", "没等到"],                           // 没判出 outcome 的不当成答上了
      [{ state: "failed" }, "bad", "失败"],
      [{ state: "failed", late: true, outcome: "failed" }, "bad", "失败"],
    ];
    for (const [a, tone, label] of table) expect(consultStatus(a as AssistantActivity)).toEqual({ tone: tone as "run", label });
    // 答复按 markdown 画：答上了的、超时后迟到的；其余是一句原因（纯文本）
    const md: [Partial<AssistantActivity>, boolean][] = [
      [{ state: "answered" }, true], [{ state: "timeout", late: true, outcome: "done" }, true], [{ state: "timeout", late: true, outcome: "failed" }, true],
      [{ state: "timeout" }, false], [{ state: "failed" }, false], [{ state: "running" }, false],
    ];
    for (const [a, yes] of md) expect(consultAnswerIsMd(a as AssistantActivity)).toBe(yes);
    // 折起来那一行的计数：没等到算进失败，迟到已答不再算超时
    expect(consultTally([{ state: "failed" }, { state: "timeout", late: true, outcome: "failed" }, { state: "timeout" }, { state: "timeout", late: true, outcome: "done" }, { state: "answered" }])).toEqual({ bad: 2, timeout: 1 });
  });

  test("计时：running 用 now - startedAt；结束的用 endedAt - startedAt；解析不出给 0", () => {
    const s = iso(NOW);
    expect(consultElapsed({ state: "running", startedAt: s }, NOW + 80_000)).toBe(80_000);
    expect(consultElapsed({ state: "answered", startedAt: s, endedAt: iso(NOW + 5000) }, NOW + 999_999)).toBe(5000);
    expect(consultElapsed({ state: "failed", startedAt: s }, NOW)).toBe(0);
    expect(consultElapsed({ state: "running", startedAt: "坏" }, NOW)).toBe(0);
    expect(consultElapsed({ state: "running", startedAt: iso(NOW + 5000) }, NOW)).toBe(0);   // 时钟漂移：不出负数
    const table: [number, string][] = [[0, "0 秒"], [59_999, "59 秒"], [60_000, "1 分 0 秒"], [80_000, "1 分 20 秒"], [3_599_000, "59 分 59 秒"], [3_600_000, "1 小时 0 分"], [3_900_000, "1 小时 5 分"]];
    for (const [ms, text] of table) expect(elapsedText(ms)).toBe(text);
  });

  test("问题前一子句、角色名去重、输入框上方「正在问」", () => {
    expect(questionHead("客户 A 的合同到哪一步了，顺便看下回款")).toBe("客户 A 的合同到哪一步了");
    expect(questionHead("web-portal 的登录页谁在改?还有别的吗")).toBe("web-portal 的登录页谁在改");
    expect(questionHead("问 ERP：合同状态")).toBe("问 ERP：合同状态");   // 冒号不切
    expect(questionHead("，开头就是标点")).toBe("，开头就是标点");
    expect(consultRoles([{ roleName: "ERP", roleId: "erp" }, { roleName: "web-portal", roleId: "w" }, { roleName: "ERP", roleId: "erp" }, { roleName: "", roleId: "x" }])).toEqual(["ERP", "web-portal", "x"]);
    const run = [act("B", "u1", 5, { state: "running" }), act("A", "u1", 0, { state: "running" }), act("C", "u1", 1, { state: "answered" })];
    expect(runningRoles({ activity: run })).toEqual(["A", "B"]);   // 先问的在前
    expect(runningRoles({})).toEqual([]);
  });
});

describe("ask_user 卡还在不在等你（src/work-items.ts askWaiting 同口径）", () => {
  const card = { id: "ask-1", modelInput: true as const, questions: [{ id: "q1", question: "范围？", options: [{ label: "a", description: "x" }, { label: "b", description: "y" }] }] };
  const st = (extra: AssistantMsg[] = []): AssistantState => ({ messages: [m("u7", "user", NOW - H), m("a7", "assistant", NOW - H + 5000, { replyTo: "u7", askUser: card }), ...extra] });
  test("没答、之后也没再说话 = 等你回答；卡上提交过、或之后直接打字回了 = 不再等", () => {
    const g = () => asThreads(st()).find((x) => x.key === "u7")!;
    expect(askWaiting(st().messages[1], st().messages)).toBe(true);
    expect(asThreadState(g(), st())).toEqual({ key: "ask", label: "等你回答" });
    const typed = st([m("u8", "user", NOW - 0.5 * H)]);
    expect(askWaiting(typed.messages[1], typed.messages)).toBe(false);
    for (const delivery of ["withdrawn", "breaker-rejected", "engine-rejected"] as const) {
      const unsent = st([m("u8", "user", NOW - 0.5 * H, { delivery })]);
      expect(asThreadState(g(), unsent)).toEqual({ key: "ask", label: "等你回答" });
    }
    const answered = { messages: st().messages.map((x) => x.askUser ? { ...x, askUser: { ...card, answer: { msgId: "u8", ts: iso(NOW), picks: [] } } } : x) };
    expect(asThreadState(asThreads(answered).find((x) => x.key === "u7")!, answered)).toEqual({ key: "done", label: "已回复" });
    // 并行在另一张卡片上点「接着说」（带显式 threadId 指向别卡）：不把这张 ask_user 卡顶掉
    const otherCardMsg = st([m("u-other", "user", NOW - 0.5 * H, { threadId: "u1" })]);
    expect(askWaiting(otherCardMsg.messages[1], otherCardMsg.messages)).toBe(true);
    expect(askWaiting(m("a0", "assistant", NOW), [])).toBe(false);
  });
});

// 三端共享表（Web model.test.ts ↔ Android AssistantModelTest.kt ↔ iOS AssistantModelTests.swift）：
// 多事并行时「一件事一张卡」——显式 threadId、主会话识别 threadId、ask_user 作答、follow_task 同 taskId 全部归入原卡片根，且子轮 consult 挂回根卡
describe("一件事一张卡（多轮续聊归并与折叠）", () => {
  const askCard = { id: "ask-src", modelInput: true as const, questions: [{ id: "q1", question: "来源？", options: [{ label: "本地库", description: "x" }, { label: "远端库", description: "y" }] }] };
  const MULTI: AssistantState = {
    busy: [], orphans: [], resolvedAsks: [],
    messages: [
      // 事项 1（二级折叠）：先问方案 → 图标插队 → 续聊拍板派工
      m("m1", "user", NOW - 3 * H, { text: "手头事项放侧边栏加二级分类更丝滑？" }),
      m("a1", "assistant", NOW - 2.9 * H, { replyTo: "m1", text: "轻量二级折叠方案，对味说一声就改" }),
      // 事项 2（图标）：派工并先回结论，之后追问选方案 A（follow_task 同 taskId 自动归并）
      m("m2", "user", NOW - 2.5 * H, { text: "绘制新版图标" }),
      m("a2", "assistant", NOW - 2.4 * H, { replyTo: "m2", dispatch: { taskId: "t-icon", roleName: "ownward Owner", mode: "new" } }),
      m("r2", "assistant", NOW - 1.5 * H, { replyTo: "m2", reportFor: "a2", report: { taskId: "t-icon", outcome: "done" } }),
      // 事项 3（ask_user）：答卡后派工（answers.askId 自动归并）
      m("m3", "user", NOW - 2 * H, { text: "群消息问答页" }),
      m("a3", "assistant", NOW - 1.9 * H, { replyTo: "m3", askUser: askCard, text: "请选择来源" }),
      m("m3-ans", "user", NOW - 1.8 * H, { text: "我的选择：本地库", answers: { askId: "ask-src", picks: [{ id: "q1", labels: ["本地库"] }] } }),
      m("a3-go", "assistant", NOW - 1.7 * H, { replyTo: "m3-ans", dispatch: { taskId: "t-src", roleName: "工具链", mode: "new" } }),
      // 续事项 1（显式 threadId=m1）：拍板开工 → 沉到后面
      m("m1-go", "user", NOW - 0.8 * H, { text: "可以开始改", threadId: "m1" }),
      m("a1-go", "assistant", NOW - 0.7 * H, { replyTo: "m1-go", threadId: "m1", dispatch: { taskId: "t-fold", roleName: "ownward Owner", mode: "new" } }),
      // 续事项 2（未带 threadId，靠 follow_task 同 taskId=t-icon 自动归并到 m2）
      m("m2-pick", "user", NOW - 0.4 * H, { text: "选方案 A 落四端" }),
      m("a2-pick", "assistant", NOW - 0.3 * H, { replyTo: "m2-pick", dispatch: { taskId: "t-icon", roleName: "ownward Owner", mode: "follow" } }),
    ],
    activity: [act("cons-sub", "m1-go", -45, { state: "answered" })],
  };

  test("三件事各自聚成一张卡、按最新动静排序；首问保留原题，子轮与了解情况全部归位", () => {
    const th = asThreads(MULTI);
    expect(th.map((g) => g.key)).toEqual(["m3", "m1", "m2"]);
    const g1 = th.find((g) => g.key === "m1")!;
    expect(g1.user?.text).toBe("手头事项放侧边栏加二级分类更丝滑？");
    expect(g1.turns.map((t) => t.key)).toEqual(["m1", "m1-go"]);
    expect(g1.items.map((x) => x.id)).toEqual(["a1", "a1-go"]);
    expect(asThreadState(g1, MULTI, (id) => (id === "t-fold" ? "running" : ""))).toEqual({ key: "run", label: "在跑" });

    const g2 = th.find((g) => g.key === "m2")!;
    expect(g2.turns.map((t) => t.key)).toEqual(["m2", "m2-pick"]);
    expect(asThreadState(g2, MULTI, (id) => (id === "t-icon" ? "running" : ""))).toEqual({ key: "run", label: "在跑" });

    const g3 = th.find((g) => g.key === "m3")!;
    expect(g3.turns.map((t) => t.key)).toEqual(["m3", "m3-ans"]);
    expect(activityByThread(MULTI, NOW).byThread.get("m1")?.map((a) => a.id)).toEqual(["cons-sub"]);
    expect(activityByThread(MULTI, NOW).other).toEqual([]);
  });

  test("多轮状态与前序折叠：子轮出错不许被旧结论盖住，前序失败轮不自动折叠（规则 12）", () => {
    const errFollow: AssistantState = {
      messages: [
        m("u1", "user", NOW - 2 * H),
        m("d1", "assistant", NOW - 1.9 * H, { replyTo: "u1", dispatch: { taskId: "t1", mode: "new" } }),
        m("r1", "assistant", NOW - 1.5 * H, { replyTo: "u1", reportFor: "d1", report: { taskId: "t1", outcome: "done" } }),
        m("u2", "user", NOW - 0.5 * H, { threadId: "u1" }),
        m("e2", "assistant", NOW - 0.4 * H, { replyTo: "u2", threadId: "u1", error: true, text: "没追加进去" }),
      ],
    };
    const [g] = asThreads(errFollow);
    expect(asThreadState(g, errFollow)).toEqual({ key: "bad", label: "出错了" });
    expect(turnAutoFoldable(g.turns[0], errFollow, true)).toBe(true);
    expect(turnFoldSummary(g.turns[0])).toMatchObject({ status: "有结论" });
    expect(turnAutoFoldable(g.turns[1], errFollow, false)).toBe(false);

    // 若第 1 轮出错、第 2 轮重试成功：整卡恢复 done，但第 1 轮因为带 error 不自动折没
    const recovered: AssistantState = {
      messages: [
        m("u1", "user", NOW - 2 * H),
        m("e1", "assistant", NOW - 1.9 * H, { replyTo: "u1", error: true, text: "Runner 忙" }),
        m("u2", "user", NOW - 0.5 * H, { threadId: "u1" }),
        m("a2", "assistant", NOW - 0.4 * H, { replyTo: "u2", threadId: "u1", text: "已处理好" }),
      ],
    };
    const [gr] = asThreads(recovered);
    expect(asThreadState(gr, recovered)).toEqual({ key: "done", label: "已回复" });
    expect(turnAutoFoldable(gr.turns[0], recovered, true)).toBe(false);
  });

  test("currentConversation：分隔线后回来的结论若挂在多轮卡片的第 2 轮上，整张旧卡（含初问）一起带入", () => {
    const msgs: AssistantMsg[] = [
      m("o-other", "user", NOW - 5 * H),
      m("o-other-a", "assistant", NOW - 4.9 * H, { replyTo: "o-other" }),
      m("o1", "user", NOW - 4 * H, { text: "初问方案" }),
      m("oa1", "assistant", NOW - 3.9 * H, { replyTo: "o1", text: "方案详情" }),
      m("o2", "user", NOW - 3.5 * H, { text: "可以开始改", threadId: "o1" }),
      m("oa2", "assistant", NOW - 3.4 * H, { replyTo: "o2", threadId: "o1", dispatch: { taskId: "t-pre", mode: "new" } }),
      m("dv", "assistant", NOW - 2 * H, { divider: true, text: "—— 新对话 ——" }),
      m("or2", "assistant", NOW - H, { replyTo: "o2", reportFor: "oa2", report: { taskId: "t-pre", outcome: "done" } }),
    ];
    const conv = currentConversation(msgs);
    const th = asThreads({ messages: conv.messages });
    expect(th.map((x) => x.key)).toEqual(["o1"]);
    expect(th[0].user?.text).toBe("初问方案");
    expect(th[0].turns.map((t) => t.key)).toEqual(["o1", "o2"]);
    expect(conv.earlier).toBe(2);
  });

  test("方案 B Bento 排序与摘要提取：待拍板 > 异常 > 进行中 > 新结论 > 未收口，手动收口进已收口且有新回复自动复活", () => {
    const th = asThreads(ST);
    const seen = iso(NOW - H);
    // 未手动收口时，已回复（u2）仍在案头活跃区末尾；手动收口后进入 settled，且不再计入未读新结论
    const unarchived = splitBentoThreads(th, ST, seen, (id) => (id === "run1" ? "running" : ""));
    expect(unarchived.active.map((g) => g.key)).toEqual(["u4", "u5", "u3", "u1", "gone", "u2"]);
    expect(unarchived.settled).toEqual([]);

    const stArch: AssistantState = { ...ST, archivedThreads: { u2: iso(NOW), gone: iso(NOW) } };
    const { active, settled } = splitBentoThreads(th, stArch, seen, (id) => (id === "run1" ? "running" : ""));
    expect(active.map((g) => g.key)).toEqual(["u4", "u5", "u3", "u1"]);
    expect(settled.map((g) => g.key)).toEqual(["gone", "u2"]);
    expect(isThreadArchived(th.find((g) => g.key === "u2")!, stArch)).toBe(true);
    expect(asIsUnreadNew(th.find((g) => g.key === "gone")!, seen, undefined, stArch)).toBe(false);

    // 归档时间早于最新消息（之后有新回复/新结论）→ 自动复活回案头
    const stRevived: AssistantState = { ...ST, archivedThreads: { gone: iso(NOW - H) } };
    expect(isThreadArchived(th.find((g) => g.key === "gone")!, stRevived)).toBe(false);
    expect(splitBentoThreads(th, stRevived, seen, (id) => (id === "run1" ? "running" : "")).active.some((g) => g.key === "gone")).toBe(true);

    const g1 = th.find((g) => g.key === "u1")!;
    expect(threadPrimaryRole(g1)).toEqual({ name: "ERP", project: "" });
    expect(threadTaskIds(g1)).toEqual(["run1"]);
    const g4 = th.find((g) => g.key === "u4")!;
    expect(threadSummaryText(g4)).toBe("改日报编号");
  });

  test("Shift 定时异常卡（bad/定时任务执行出错）与业务告警卡（warn/定时任务报告异常）区分状态、去重标题正文且置顶可收口", () => {
    const shiftErr = m("sh-err-1", "assistant", NOW - 0.1 * H, {
      error: true,
      text: "⚠️ 定时异常 · 记忆整理员（工作）\nCLI 连接超时",
      shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "20261205-sh9", status: "error" },
    });
    const shiftAlertLegacy = m("sh-alert-1", "assistant", NOW - 0.05 * H, {
      error: true, // 兼容历史带 error: true 的 status="alert" 记录
      text: "⚠️ 定时告警 · 记忆整理员（工作）｜每日归档与日会周表草稿\n飞书授权已过期，无法拉取昨日会议纪要。",
      shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）｜每日归档与日会周表草稿", taskId: "20261208-jaew", status: "alert" },
    });
    const shiftAlertNew = m("sh-alert-2", "assistant", NOW - 0.02 * H, {
      text: "盘后监控发现持仓触发阈值。",
      shift: { jobId: "ownup-scan", jobName: "Ownup 尾盘扫描", taskId: "20261208-up1", status: "alert" },
    });
    const st: AssistantState = { ...ST, messages: [...ST.messages, shiftErr, shiftAlertLegacy, shiftAlertNew] };
    const th = asThreads(st);
    const errCard = th.find((g) => g.key === "sh-err-1")!;
    const alertLegacyCard = th.find((g) => g.key === "sh-alert-1")!;
    const alertNewCard = th.find((g) => g.key === "sh-alert-2")!;

    expect(errCard.user).toBeNull();
    expect(isRealErrorMsg(shiftErr)).toBe(true);
    expect(isShiftAlertMsg(shiftErr)).toBe(false);
    expect(asThreadState(errCard, st)).toEqual({ key: "bad", label: "定时任务执行出错" });
    expect(threadBriefTitle(errCard)).toBe("记忆整理员（工作）");
    expect(shiftMessageBody(shiftErr)).toBe("CLI 连接超时");
    expect(threadSummaryText(errCard)).toBe("CLI 连接超时");
    expect(threadShiftTaskId(errCard)).toBe("20261205-sh9");
    expect(threadTaskIds(errCard)).toEqual([]);

    expect(isShiftAlertMsg(shiftAlertLegacy)).toBe(true);
    expect(isRealErrorMsg(shiftAlertLegacy)).toBe(false);
    expect(asThreadState(alertLegacyCard, st)).toEqual({ key: "warn", label: "定时任务报告异常" });
    expect(threadBriefTitle(alertLegacyCard)).toBe("记忆整理员（工作）｜每日归档与日会周表草稿");
    expect(shiftMessageBody(shiftAlertLegacy)).toBe("飞书授权已过期，无法拉取昨日会议纪要。");
    expect(threadSummaryText(alertLegacyCard)).toBe("飞书授权已过期，无法拉取昨日会议纪要。");
    expect(threadShiftTaskId(alertLegacyCard)).toBe("20261208-jaew");

    expect(isShiftAlertMsg(shiftAlertNew)).toBe(true);
    expect(isRealErrorMsg(shiftAlertNew)).toBe(false);
    expect(asThreadState(alertNewCard, st)).toEqual({ key: "warn", label: "定时任务报告异常" });
    expect(threadBriefTitle(alertNewCard)).toBe("Ownup 尾盘扫描");
    expect(threadSummaryText(alertNewCard)).toBe("盘后监控发现持仓触发阈值。");

    // 待拍板(u4) > 异常/告警按最新活跃倒序(sh-alert-2, sh-alert-1, sh-err-1) > 进行中
    const split = splitBentoThreads(th, st, iso(NOW - H), (id) => (id === "run1" ? "running" : ""), new Set(["20261205-sh9", "20261208-jaew"]));
    expect(split.active.slice(0, 4).map((g) => g.key)).toEqual(["u4", "sh-alert-2", "sh-alert-1", "sh-err-1"]);
    expect(asIsUnreadNew(errCard, iso(NOW - H), new Set(["20261205-sh9"]), st)).toBe(false);
    expect(asIsUnreadNew(alertLegacyCard, iso(NOW - H), new Set(["20261208-jaew"]), st)).toBe(false);
    // 手动收口告警卡后落入 settled
    const stArch: AssistantState = { ...st, archivedThreads: { "sh-alert-1": iso(NOW) } };
    const splitArch = splitBentoThreads(th, stArch, iso(NOW - H), (id) => (id === "run1" ? "running" : ""));
    expect(splitArch.settled.some((g) => g.key === "sh-alert-1")).toBe(true);
  });

  // 三端共享表（Web model.test.ts ↔ Android AssistantModelTest.kt ↔ iOS AssistantModelTests.swift）：
  // 停留期间卡片顺序锁定（stabilizeBentoOrder）——避免标已读、状态变更、后台轮询把正在阅读/点击的卡片原地踢走
  test("stabilizeBentoOrder：首次按最新排；标已读或状态漂移原地不动并标 orderDrifted；新卡置顶；归档/复活正常迁移", () => {
    const t = (key: string, min: number) => ({
      key,
      user: m(key, "user", NOW + min * 60_000),
      items: [],
      turns: [{ key, user: m(key, "user", NOW + min * 60_000), items: [], lastTs: iso(NOW + min * 60_000) }],
      lastTs: iso(NOW + min * 60_000),
    });
    const a = t("a", 1), b = t("b", 2), c = t("c", 3), d = t("d", 4), s1 = t("s1", -10);

    // 1. 首次进入（prev 为空）：完全采用 fresh 顺序，不算漂移
    const r0 = stabilizeBentoOrder({ active: [a, b, c], settled: [s1] }, [], []);
    expect(r0.activeOrder).toEqual(["a", "b", "c"]);
    expect(r0.settledOrder).toEqual(["s1"]);
    expect(r0.orderDrifted).toBe(false);

    // 2. 仍在活跃区的卡片因「标已读」或后台状态变化在 fresh 中重排（a 降到末尾、c 升到首位）→ 原地保持 [a, b, c] 并提示 orderDrifted
    const r1 = stabilizeBentoOrder({ active: [c, b, a], settled: [s1] }, r0.activeOrder, r0.settledOrder);
    expect(r1.active.map((x) => x.key)).toEqual(["a", "b", "c"]);
    expect(r1.orderDrifted).toBe(true);

    // 3. 真正的新卡 d 出现 → 排在既有卡片之前（[d, a, b, c]），既有顺序不被打散
    const r2 = stabilizeBentoOrder({ active: [d, c, b, a], settled: [s1] }, r1.activeOrder, r1.settledOrder);
    expect(r2.active.map((x) => x.key)).toEqual(["d", "a", "b", "c"]);
    expect(r2.orderDrifted).toBe(true);

    // 4. 用户显式把 b 归档（从 active 迁入 settled）→ b 离开活跃区进入 settled 头部，剩余活跃卡仍保持 [d, a, c]
    const r3 = stabilizeBentoOrder({ active: [d, c, a], settled: [b, s1] }, r2.activeOrder, r2.settledOrder);
    expect(r3.active.map((x) => x.key)).toEqual(["d", "a", "c"]);
    expect(r3.settled.map((x) => x.key)).toEqual(["b", "s1"]);

    // 5. 已收口的 s1 收到新回复复活回 active → 按新进入活跃区放到头部，原活跃卡 [d, a, c] 相对顺序不变
    const r4 = stabilizeBentoOrder({ active: [s1, d, a, c], settled: [b] }, r3.activeOrder, r3.settledOrder);
    expect(r4.active.map((x) => x.key)).toEqual(["s1", "d", "a", "c"]);
    expect(r4.settled.map((x) => x.key)).toEqual(["b"]);
    expect(r4.orderDrifted).toBe(false);
  });

  test("dispatchCardStatus：返回简短状态标签，绝不把长 conclusion 正文塞进状态位导致竖排折行", () => {
    expect(dispatchCardStatus({ column: "done", pending: 0, failed: false, seen: false, reason: "", kind: "task" })).toEqual({ tone: "done", text: "有结论" });
    expect(dispatchCardStatus({ column: "done", pending: 0, failed: false, seen: true, unjudged: true, reason: "", kind: "task" })).toEqual({ tone: "done", text: "—" });
    expect(dispatchCardStatus({ column: "running", pending: 0, failed: false, seen: false, reason: "正在跑单测", kind: "task" })).toEqual({ tone: "run", text: "进行中" });
    expect(dispatchCardStatus({ column: "needs-you", pending: 1, failed: false, seen: false, reason: "待答复", kind: "task" })).toEqual({ tone: "wait", text: "待回复" });
    expect(dispatchCardStatus({ column: "needs-you", pending: 1, failed: false, seen: false, reason: "可交付放行", kind: "task" })).toEqual({ tone: "wait", text: "待放行" });
    expect(dispatchCardStatus({ column: "needs-you", pending: 1, failed: false, seen: false, reason: "等你拍板", kind: "ask" })).toEqual({ tone: "wait", text: "待拍板" });
    expect(dispatchCardStatus({ column: "needs-you", pending: 1, failed: false, seen: false, reason: "待批准", kind: "task" })).toEqual({ tone: "wait", text: "待确认" });
    expect(dispatchCardStatus({ column: "done", pending: 0, failed: true, seen: false, reason: "执行出错", kind: "task" })).toEqual({ tone: "bad", text: "出错" });
  });

  // 三端共享表（Web model.test.ts ↔ Android AssistantModelTest.kt ↔ iOS AssistantModelTests.swift）：
  // 主动提醒卡（无 user 首问、无 replyTo）支持续聊，首行去 Markdown # 前缀；仅残余孤立 replyTo 隐藏续聊
  test("canContinueThread & 主动提醒卡：Git 清理提醒 / Shift 告警可续聊、去 # 标题前缀且前序折叠摘要非空；孤立 replyTo 不可续聊", () => {
    const gitMsg = m("git-1", "assistant", NOW - 0.5 * H, {
      text: "### 🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree\n- repo-a",
    });
    const shiftAlert = m("sh-alert-1", "assistant", NOW - 0.4 * H, {
      text: "飞书授权已过期",
      shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "t-sh1", status: "alert" },
    });
    const st: AssistantState = {
      ...ST,
      messages: [
        ...ST.messages,
        gitMsg,
        shiftAlert,
        m("u-git-follow", "user", NOW - 0.2 * H, { threadId: "git-1", text: "帮我清理已合分支" }),
        m("a-git-follow", "assistant", NOW - 0.1 * H, { replyTo: "u-git-follow", threadId: "git-1", text: "已派角色清理" }),
      ],
    };
    const th = asThreads(st);
    const u1 = th.find((g) => g.key === "u1")!;
    const gone = th.find((g) => g.key === "gone")!;
    const gitCard = th.find((g) => g.key === "git-1")!;
    const alertCard = th.find((g) => g.key === "sh-alert-1")!;

    expect(canContinueThread(u1)).toBe(true);
    expect(canContinueThread(gitCard)).toBe(true);
    expect(canContinueThread(alertCard)).toBe(true);
    expect(canContinueThread(gone)).toBe(false);

    expect(gitCard.user).toBeNull();
    expect(gitCard.turns).toHaveLength(2);
    expect(threadBriefTitle(gitCard)).toBe("🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree");
    expect(threadFollowUpPrompt(gitCard)).toBe("帮我清理已合分支");
    expect(threadFollowUpPrompt(u1)).toBe("");
    expect(turnFoldSummary(gitCard.turns[0]!)).toEqual({
      prompt: "🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree",
      status: "已回复",
    });

    // 同一轮并行派发 4 个任务：threadRoles 与 threadDispatches 完整保序返回全部 4 个角色与派发卡
    const multiSt: AssistantState = {
      messages: [
        gitMsg,
        m("u-4repo", "user", NOW - 0.2 * H, { threadId: "git-1", text: "看下四个仓库未提交代码都是啥" }),
        m("d-ca", "assistant", NOW - 0.19 * H, { replyTo: "u-4repo", threadId: "git-1", dispatch: { taskId: "t-1", roleName: "ERP Owner", project: "erp", mode: "new" } }),
        m("d-in", "assistant", NOW - 0.19 * H, { replyTo: "u-4repo", threadId: "git-1", dispatch: { taskId: "t-2", roleName: "ownward Owner", project: "internal", mode: "new" } }),
        m("d-st", "assistant", NOW - 0.19 * H, { replyTo: "u-4repo", threadId: "git-1", dispatch: { taskId: "t-3", roleName: "Billing Owner", project: "billing", mode: "new" } }),
        m("d-ap", "assistant", NOW - 0.19 * H, { replyTo: "u-4repo", threadId: "git-1", dispatch: { taskId: "t-4", roleName: "Portal Owner", project: "portal", mode: "new" } }),
      ],
    };
    const multiCard = asThreads(multiSt)[0]!;
    expect(threadRoles(multiCard).map((r) => r.project)).toEqual(["erp", "internal", "billing", "portal"]);
    expect(threadDispatches(multiCard).map((d) => d.taskId)).toEqual(["t-1", "t-2", "t-3", "t-4"]);
  });
});

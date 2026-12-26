// W6 组件冒烟（happy-dom）：今日页「需要你」三种卡的动作行（Decision 三个键 + 打开这件事 / 拍板 看推演并拍板 + 推迟到明天 / 可发布 看改动 · 开 PR · 标记已上线）、
// 同一会话只一张、家族非代表条不画、perm: 行动项不画；点「允许一次」只打 POST /api/decisions/:id；分区头「批量」→ 全选 → 推迟到明天 打 ids；
// 待你审的草稿按 routine 归并、周目标卡；右栏 日程 / 项目 / 今天已收口；⌘K 面板输入「设置」筛出页面项、Enter 跳到那一节。
// 往 globalThis 装整套 DOM：verify.sh 里在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

// 钉死「现在」在当天正午：夹具里的站会（now − 3h）/ 周会（now + 1h）要落在同一天里，不然 bun test 的 UTC 0–3 点之间站会绕到前一天、
// 日程按 HH:mm 排就反了（2026-11-04 两次偶发红）。组件读的也是 Date.now，所以一起钉
const realNow = Date.now;
const NOON = (() => { const d = new Date(2026, 11, 4); d.setHours(12, 0, 0, 0); return d.getTime(); })();
Date.now = () => NOON;
const nowMs = Date.now(), now = new Date(nowMs).toISOString(), twoMinAgo = new Date(nowMs - 120_000).toISOString();
const ACTIONS = [
  { id: "vet:v1", kind: "decide", source: "vet", title: "方案论证待拍板: 测试要不要走真实链路", reason: "第 1 轮推演完成 · 分歧在成本与污染风险", state: "open", createdAt: now, updatedAt: now, ref: { vet_id: "v1" } },
  { id: "lark:oc1", kind: "reply", source: "lark", title: "回复 张三", reason: "私聊最后一条来自对方：周五能交吗", state: "open", createdAt: now, updatedAt: now, ref: { chat_id: "oc1" } },
  { id: "perm:20261104-ab:r1", kind: "approve", source: "dispatch", title: "任务想执行高危操作", reason: "git push", state: "open", createdAt: now, updatedAt: now, ref: { task_id: "20261104-ab" } },
  { id: "gh:pr:1", kind: "review", source: "github", title: "Review owner/repo#1", reason: "有人请你 review", state: "open", createdAt: now, updatedAt: now, ref: { url: "https://github.com/owner/repo/pull/1" } },
  { id: "routine:daily:2026-11-04", kind: "decide", source: "dispatch", title: "日报——草稿已备好", reason: "18:00 截止", state: "open", createdAt: now, updatedAt: now, ref: {} },
  { id: "memory:goals:2026-W45", kind: "decide", source: "dispatch", title: "新的一周：确认本周目标", reason: "沿用上周目标作基线，周会定了就改这里", state: "open", createdAt: now, updatedAt: now, ref: { note: "/vault/memory/goals.md" } },
];
const item = (p: Record<string, unknown>) => ({ kind: "task", who: { roleName: "ownward Owner", project: "ownward" }, column: "needs-you", reason: "待批准", pending: 0, nodes: [], conclusion: "", lastAt: nowMs, seen: false, fresh: false, acts: ["open"], ...p });
const ITEMS = [
  item({ id: "20261104-ab", title: "修派发弹窗最近目录排序，按最近打开时间排", pending: 1, nodes: [{ label: "实现", state: "waiting", n: 2 }], links: { sessionId: "20261104-ab" } }),
  item({ id: "20261104-cd", title: "sum.ts 加 multiply 并补测试", reason: "失败", acts: ["open", "seen"], links: { sessionId: "20261104-cd" }, family: { latest: true, n: 3 } }),
  item({ id: "20261104-ce", title: "sum.ts 加 multiply 并补测试", reason: "失败", acts: ["open", "seen"], links: { sessionId: "20261104-ce" }, family: { latest: false, n: 3 } }),
  item({ id: "20261104-zz", title: "导出按钮挪到右上角", who: { roleName: "ERP Owner", project: "erp" }, column: "running", reason: "", links: { sessionId: "20261104-zz" }, acts: [] }),
  item({ id: "20261104-dd", kind: "thread", title: "本机号池监听端口与 LaunchAgent", who: { roleName: "本机 Owner", project: "本机" }, column: "done", reason: "", links: { sessionId: "20261104-dd" }, acts: ["seen"] }),
];
const DECISIONS = [{ id: "20261104-ab:r1", taskId: "20261104-ab", sessionId: "20261104-ab", requestId: "r1", kind: "bash", subject: { toolName: "Bash", command: "bun test workbench.test.ts", brief: "Bash: bun test" }, policy: { verdict: "ask", why: "低风险，不出 worktree" }, state: "pending", requestedAt: twoMinAgo, rememberLimit: "any" }];
const reply = (url: string): [number, unknown] => {
  const p = url.split("?")[0];
  if (p === "/api/today/goals") return [200, { ok: true, week: "2026-W45", version: "v1", text: "- 备课" }];
  if (p === "/api/memory/goals/confirm") return [200, { ok: false, msg: "版本冲突" }];
  if (p === "/api/system/session-command") return [200, { ok: true, commandId: "cmd-1", outcome: "unknown-outcome", terminal: true }];
  if (p === "/api/actions") return [200, ACTIONS];
  if (p === "/api/work/items") return [200, { items: ITEMS, columns: { "needs-you": 3, running: 1, done: 1 }, generatedAt: "" }];
  if (p === "/api/decisions") return [200, DECISIONS];
  if (p.startsWith("/api/decisions/")) return [200, { ok: true, msg: "已允许", decision: { ...DECISIONS[0], state: "decided", outcome: { by: "human", choice: "allow", at: now, via: "web" } } }];
  if (p === "/api/calendar/today") return [200, [
    { id: "m0", title: "每日站会", start: new Date(nowMs - 3 * 3_600_000).toISOString(), end: new Date(nowMs - 2.75 * 3_600_000).toISOString(), organizer: "", meetingUrl: "https://vc.feishu.cn/j/0", appLink: "" },
    { id: "m1", title: "周会", start: new Date(nowMs + 3_600_000).toISOString(), end: new Date(nowMs + 2 * 3_600_000).toISOString(), organizer: "", meetingUrl: "https://meet.example/1", appLink: "" },
  ]];
  if (p === "/api/actions/state") return [200, { ok: true, msg: "已处理 3 条" }];
  if (p === "/api/roles/stewards") return [200, { ok: true, stewards: [{ id: "ownward", name: "ownward", icon: "", type: "project", presence: "attention", summary: "", runningTaskCount: 0, openActionCount: 0, gitDirty: true, changes: 3 }, { id: "q", name: "quiet", icon: "", type: "project", presence: "normal", summary: "", runningTaskCount: 0, openActionCount: 0 }] }];
  if (p === "/api/shifts") return [200, {
    ok: true,
    shifts: [
      {
        id: "work-daily-curator",
        name: "记忆整理员（工作）｜每日归档与日会周表草稿",
        enabled: true,
        schedule: { kind: "cron", expr: "0 2 * * *", tz: "Asia/Shanghai" },
        prompt: "p",
        roleId: "memory-curator-work",
        roleName: "记忆整理员（工作）",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: nowMs + 14 * 3_600_000, lastRunAtMs: nowMs - 2 * 3_600_000, lastStatus: "ok", consecutiveErrors: 0 },
        recentRuns: [{ runAt: new Date(nowMs - 2 * 3_600_000).toISOString(), scheduledFor: new Date(nowMs - 2 * 3_600_000).toISOString(), endedAt: new Date(nowMs - 2 * 3_600_000 + 60_000).toISOString(), taskId: "20261204-vgmq", status: "ok", summary: "已完成昨日日报归档并落盘周表草稿" }],
        latestDraft: { jobId: "work-daily-curator", date: "2026-12-03", title: "日会周表草稿 · 2026-12-03", status: "pending" },
      },
      {
        id: "disabled-shift",
        name: "已停用的尾盘扫描",
        enabled: false,
        schedule: { kind: "cron", expr: "45 14 * * 1-5", tz: "Asia/Shanghai" },
        prompt: "p",
        roleId: "market-watch",
        roleName: "行情观察员",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: null, lastRunAtMs: nowMs - 3_600_000, lastStatus: "ok", consecutiveErrors: 0 },
        recentRuns: [{ runAt: now, scheduledFor: now, taskId: "20261204-fw43", status: "ok", summary: "停用任务不应显示" }],
      },
    ],
  }];
  if (p === "/api/report-drafts") return [200, {
    ok: true,
    drafts: [
      {
        id: "work-daily-curator:2026-12-03",
        jobId: "work-daily-curator",
        date: "2026-12-03",
        title: "日会周表草稿 · 2026-12-03",
        roleId: "memory-curator-work",
        roleName: "记忆整理员（工作）",
        status: "pending",
        diffSummary: "2 处空栏待填",
        preview: "### 2026-12-03 结果\n1. 完成示例模块接口改造。",
        docUrl: "https://example.feishu.cn/wiki/DEMO1234567890",
        sourceTaskId: "20261204-vgmq",
        updatedAt: now,
      },
      {
        id: "work-daily-curator:2026-12-02",
        jobId: "work-daily-curator",
        date: "2026-12-02",
        title: "日会周表草稿 · 2026-12-02",
        roleId: "memory-curator-work",
        roleName: "记忆整理员（工作）",
        status: "pending",
        diffSummary: "1 处潜在冲突",
        preview: "### 2026-12-02 结果\n1. 跟进数据迁移。",
        docUrl: "https://example.feishu.cn/wiki/DEMO1234567890",
        sourceTaskId: "20261203-src1",
        writeTaskId: "20261203-err1",
        lastError: "在线目标栏已有冲突手填内容",
        updatedAt: now,
      },
    ],
  }];
  if (p === "/api/report-drafts/work-daily-curator/2026-12-03") return [200, {
    ok: true,
    draft: {
      id: "work-daily-curator:2026-12-03",
      jobId: "work-daily-curator",
      date: "2026-12-03",
      title: "日会周表草稿 · 2026-12-03",
      status: "pending",
      diffSummary: "2 处空栏待填",
      preview: "### 2026-12-03 结果\n1. 完成示例模块接口改造。",
      content: "## 二、待确认草稿正文\n\n### 2026-12-03 结果\n1. 完成示例模块接口改造。",
      filePath: "/tmp/draft.md",
      docUrl: "https://example.feishu.cn/wiki/DEMO1234567890",
      sourceTaskId: "20261204-vgmq",
      updatedAt: now,
    },
  }];
  if (p === "/api/report-drafts/work-daily-curator/2026-12-03/approve") return [200, { ok: true, taskId: "20261204-wr01", msg: "已开始写入飞书，完成后自动收口" }];
  if (p === "/api/report-drafts/work-daily-curator/2026-12-02/approve") return [200, { ok: true, taskId: "20261204-wr02", msg: "已开始写入飞书，完成后自动收口" }];
  if (p === "/api/report-drafts/work-daily-curator/2026-12-03/skip") return [200, { ok: true, msg: "已跳过本次草稿" }];
  if (p === "/api/search" || p === "/api/vault/search") return [200, { ok: true, hits: [] }];
  return [200, []];
};
const { h, render, act, mount, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=today",
  fetch: ({ url }) => {
    const [status, body] = reply(url);
    return jsonRes(body, status);
  },
  teardown: () => { Date.now = realNow; },
});
const btn = (root: Element, text: string, scope = "") => [...root.querySelectorAll(`${scope} button`)].find((b) => b.textContent?.trim() === text) as HTMLElement | undefined;
// 动作行：Decision 卡的三个键包在 DecisionKeys 的 .nx-keys 里（和请求坞同一个组件），所以多收一层
const acts = (card: Element) => [...card.querySelectorAll(".nx-td-acts > button, .nx-td-acts > a, .nx-td-acts > .nx-keys > button")].map((b) => b.textContent?.trim());

test("今日总览与工作/定时排期去重：主栏只画个人行动项，工作待处理收进顶部直达条；NeedsYou 完整态仍支持 Decision/可发布卡并只打 /api/decisions/:id", async () => {
  const { TodayPage } = await import("./TodayPage.tsx");
  const { NeedsYou } = await import("./NeedsYou.tsx");
  const { needsSummary } = await import("./model.ts");
  const root = await mount(h(TodayPage, {}));
  await act(async () => { await sleep(80); });
  // 独立今日总览：只画非工作类个人行动项，不和工作页重复画 Decision / 可发布卡
  const todayCards = [...root.querySelectorAll("#nx-td-needs .nx-td-card")];
  expect(todayCards.map((c) => (c as HTMLElement).dataset.kind)).toEqual(["action", "action", "action"]);
  expect(root.querySelector("#nx-td-needs-t .nx-td-h2-n")?.textContent).toBe("3");
  expect(todayCards[0].querySelector(".nx-td-ti")?.textContent).toBe("方案论证待拍板: 测试要不要走真实链路");
  expect(acts(todayCards[0])).toEqual(["关闭提醒", "推迟到明天"]);
  expect(todayCards[0].querySelector(".nx-td-g")?.getAttribute("data-glyph")).toBe("diamond");
  expect(todayCards[1].querySelector(".nx-td-why")?.textContent).toContain("私聊最后一条来自对方：周五能交吗 · lark");
  expect(acts(todayCards[1])).toEqual(["关闭提醒", "推迟到明天"]);
  expect(root.querySelector("#nx-td-needs")!.textContent).not.toContain("任务想执行高危操作");
  expect(root.querySelector("#nx-td-needs")!.textContent).not.toContain("草稿已备好");
  expect(root.querySelector("#nx-td-needs")!.textContent).not.toContain("确认本周目标");
  // 顶部直达条提示工作待处理件数，点击进入会话看板；不重复铺「角色今日安排」大列表和「项目」列表
  const workPill = root.querySelector('.nx-td-pill[data-link="work"]') as HTMLElement | null;
  expect(workPill?.textContent).toContain("2 件需要你");
  expect(workPill?.textContent).toContain("1 件在跑");
  expect(root.querySelector(".nx-today-automations")).toBeNull();
  expect(root.querySelector("#nx-td-projects")).toBeNull();
  await act(() => workPill!.click());
  expect(root.querySelector("#nx-td-board")).not.toBeNull();
  expect(location.search).toBe("?tab=today&todayView=board");
  await act(() => root.querySelector<HTMLButtonElement>('[data-view="todos"]')!.click());
  expect(location.search).toBe("?tab=today");
  render(null, root);

  // NeedsYou 完整汇总（供管家今日复用）：仍画 Decision + 事项 + 个人行动项，「允许一次」只打 POST /api/decisions/:id
  const full = needsSummary(ITEMS as any, DECISIONS as any, ACTIONS as any, Date.now());
  const fullRoot = await mount(h(NeedsYou, { summary: full, loading: false, error: false, boardError: "" }));
  const cards = [...fullRoot.querySelectorAll("#nx-td-needs .nx-td-card")];
  expect(cards.map((c) => (c as HTMLElement).dataset.kind)).toEqual(["decision", "item", "action", "action", "action"]);
  expect(fullRoot.querySelector("#nx-td-needs-t .nx-td-h2-n")?.textContent).toBe("5");
  expect(cards[0].querySelector(".nx-td-ti")?.textContent).toBe("ownward Owner 想运行 bun test workbench.test.ts");
  expect(cards[0].querySelector(".nx-td-why")?.textContent).toMatch(/^修派发弹窗最近目录排序，按最近打开时间排 · 第 2 轮 · 低风险，不出 worktree · 等了 /);
  expect(acts(cards[0])).toEqual(["允许一次", "本任务都允许", "拒绝", "打开这件事 →"]);
  expect(cards[0].querySelector(".nx-td-g")?.getAttribute("data-glyph")).toBe("lock");
  expect(cards[1].querySelector(".nx-td-ti")?.textContent).toBe("sum.ts 加 multiply 并补测试×3");
  expect(acts(cards[1])).toEqual(["打开这件事 →", "标记已读"]);
  calls.length = 0;
  await act(async () => { btn(cards[0], "允许一次")!.click(); await sleep(40); });
  const dec = calls.find((c) => c.url.startsWith("/api/decisions/"));
  expect(dec?.url).toBe("/api/decisions/20261104-ab%3Ar1");
  expect(dec?.body).toMatchObject({ choice: "allow", remember: null, via: "web" });
  expect(typeof dec?.body.clientMutationId).toBe("string");
  expect(calls.some((c) => c.url === "/api/dev/decision")).toBe(false);
  expect(fullRoot.querySelector("#nx-td-needs .nx-td-card[data-kind='decision'] .nx-td-settled")?.textContent).toMatch(/^已允许 · 你 · /);
  render(null, fullRoot);
});

test("批量入口：分区头「批量」→ 勾选框只在行动项上 → 全选 → 推迟到明天 打 ids（到明天 09:00）", async () => {
  const { TodayPage } = await import("./TodayPage.tsx");
  const root = await mount(h(TodayPage, {}));
  await act(async () => { await sleep(80); });
  expect(root.querySelector(".nx-td-pickbar")).toBeNull();
  await act(async () => { btn(root, "批量", "#nx-td-needs-t")!.click(); await sleep(10); });
  expect(root.querySelectorAll("#nx-td-needs .nx-td-pick").length).toBe(3);   // vet / lark / gh
  await act(async () => { btn(root, "全选", ".nx-td-pickbar")!.click(); await sleep(10); });
  calls.length = 0;
  await act(async () => { btn(root, "推迟到明天", ".nx-td-pickbar")!.click(); await sleep(40); });
  const body = calls.find((c) => c.url === "/api/actions/state")?.body;
  expect(body).toMatchObject({ ids: ["vet:v1", "lark:oc1", "gh:pr:1"], state: "snoozed" });
  expect(body.snoozeMin).toBeGreaterThan(9 * 60);
  expect(body.snoozeMin).toBeLessThanOrEqual(33 * 60);
  expect(calls.some((c) => c.url === "/api/actions")).toBe(true);   // 做完重新拉
  await act(async () => { btn(root, "退出批量", "#nx-td-needs-t")!.click(); await sleep(10); });
  expect(root.querySelector(".nx-td-pickbar")).toBeNull();
  render(null, root);
});

test("待你审的周目标卡；右栏 日程（已结束整行 tertiary）/ 今天已收口；Projects 独立组件", async () => {
  const { TodayPage, Projects } = await import("./TodayPage.tsx");
  const root = await mount(h(TodayPage, {}));
  await act(async () => { await sleep(80); });
  const drafts = [...root.querySelectorAll("#nx-td-drafts .nx-td-card")];
  expect(drafts.map((c) => c.querySelector(".nx-td-ti")?.textContent)).toEqual(["日会周表草稿 · 2026-12-03", "日会周表草稿 · 2026-12-02", "新的一周：确认本周目标"]);
  expect(acts(drafts[2])).toEqual(["确认本周目标", "打开笔记", "本周不提醒"]);
  // 旧草稿须先预览，卡上保留错误原因和「查看写入任务」。
  expect(drafts[1].querySelector(".nx-td-err")?.textContent).toBe("在线目标栏已有冲突手填内容");
  expect(drafts[1].textContent).toContain("旧草稿");
  expect(btn(drafts[1], "重试写入飞书")).toBeUndefined();
  expect(btn(drafts[1], "预览 / 编辑")).toBeTruthy();
  expect(btn(drafts[1], "查看写入任务")).toBeTruthy();
  // 右栏「定时任务」：只显示生效的 Shift，已停用的不出现；展示完成状态且点击进入最近任务
  const shiftTitle = root.querySelector("#nx-td-routines-t .nx-td-h2-name")?.textContent;
  expect(shiftTitle).toBe("定时任务");
  const shiftRows = [...root.querySelectorAll("#nx-td-routines .nx-td-ev")];
  expect(shiftRows.length).toBe(1);
  expect(shiftRows[0].textContent).toContain("记忆整理员（工作）｜每日归档与日会周表草稿");
  expect(shiftRows[0].textContent).toContain("今日已完成");
  expect(shiftRows[0].textContent).not.toContain("已停用的尾盘扫描");
  // 点「写入飞书」直接派发写入且不跳会话、不再弹二次确认
  history.replaceState(null, "", "/?tab=today");
  calls.length = 0;
  expect(btn(drafts[0], "写入飞书")).toBeTruthy();
  await act(async () => { btn(drafts[0], "写入飞书")!.click(); await sleep(40); });
  expect(calls.some((c) => c.url === "/api/report-drafts/work-daily-curator/2026-12-03/approve")).toBe(true);
  expect(location.search).toBe("?tab=today");
  // 点「预览 / 编辑」弹出草稿预览框，支持切编辑，弹窗内点「写入飞书」也直接触发且不跳会话
  await act(async () => { btn(drafts[0], "预览 / 编辑")!.click(); await sleep(30); });
  expect(root.querySelector(".nx-td-draft-preview")?.textContent).toContain("完成示例模块接口改造");
  calls.length = 0;
  await act(async () => { btn(root, "写入飞书", ".nx-td-draft")!.click(); await sleep(40); });
  expect(calls.some((c) => c.url === "/api/report-drafts/work-daily-curator/2026-12-03/approve")).toBe(true);
  expect(location.search).toBe("?tab=today");
  // 定时任务行附带「看草稿」按钮也可直达草稿预览
  expect(btn(shiftRows[0], "看草稿")).toBeTruthy();
  await act(async () => { btn(shiftRows[0], "看草稿")!.click(); await sleep(30); });
  expect(root.querySelector(".nx-td-draft-preview")?.textContent).toContain("完成示例模块接口改造");
  await act(async () => { btn(root, "关闭", ".nx-td-draft")!.click(); await sleep(10); });
  // 日程：站会已结束（整行 tertiary，不给入会）；周会给入会且标为 data-next
  const evs = [...root.querySelectorAll("#nx-td-schedule .nx-td-ev")];
  expect(evs.map((e) => [e.querySelector(".nx-td-ev-ti")?.textContent, (e as HTMLElement).dataset.ended || ""])).toEqual([["每日站会", "true"], ["周会", ""]]);
  expect(evs[0].textContent).toContain("已结束 · 飞书");
  expect(evs[0].querySelector("a")).toBeNull();
  expect(evs[1].querySelector("a")?.textContent).toBe("入会");
  expect((evs[1] as HTMLElement).dataset.next).toBe("true");
  // 今天已收口：当天 done 的那条
  const done = [...root.querySelectorAll("#nx-td-done .nx-td-ev")];
  expect(done.map((d) => d.querySelector(".nx-td-ev-ti")?.textContent)).toEqual(["本机号池监听端口与 LaunchAgent"]);
  expect(done[0].querySelector(".nx-td-ev-me")?.textContent).toBe("本机 · 已答");
  // 页头：没有问候语、没有 action item 胶囊
  expect(root.querySelector(".nx-td-head")!.textContent).not.toMatch(/早上好|下午好|晚上好|action item/);
  expect(btn(root, "随手记")).toBeTruthy();
  render(null, root);
  // Projects 组件仍可供管家今日等处复用：ownward 2 件需要你 + 3 处未提交；erp 1 件在跑；quiet 没动静不列
  const projRoot = await mount(h(Projects, {}));
  const projs = [...projRoot.querySelectorAll("#nx-td-projects .nx-td-ev")];
  expect(projs.map((p) => p.querySelector(".nx-td-ev-ti")?.textContent)).toEqual(["ownward", "erp"]);
  expect(projs[0].querySelector(".nx-td-ev-me")?.textContent).toBe("2 件需要你 · 3 处未提交改动");
  expect(projs[0].querySelector(".nx-td-ev-r")?.textContent).toBe("3 未提交");
  expect(projRoot.querySelector("#nx-td-proj-t .nx-td-h2-n")?.textContent).toBe("2 / 3 有动静");
  render(null, projRoot);
});

test("⌘K：Ctrl+K 打开；输入「设置」筛出页面项；Enter 跳到那一节；一件事能直达", async () => {
  const { paletteOpen, bindPaletteHotkey } = await import("../palette/hotkey.ts");
  const { refreshWork } = await import("../state/work.ts");
  await refreshWork();
  bindPaletteHotkey();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })); });
  expect(paletteOpen.value).toBe(true);
  const { Palette } = await import("../palette/Palette.tsx");
  const root = await mount(h(Palette, {}));
  const input = root.querySelector(".nx-pal-input") as HTMLInputElement;
  await act(async () => { input.value = "设置"; input.dispatchEvent(new Event("input", { bubbles: true })); await sleep(10); });
  const groups = [...root.querySelectorAll(".nx-pal-item")].map((x) => (x as HTMLElement).dataset.group);
  expect(groups.length).toBeGreaterThan(5);
  expect(new Set(groups)).toEqual(new Set(["page"]));
  expect(root.querySelector(".nx-pal-item mark")?.textContent).toBe("设置");
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); await sleep(5); });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(10); });
  expect(location.search).toBe("?tab=settings&item=general");
  expect(paletteOpen.value).toBe(false);
  // 一件事：按标题筛到，Enter 进工作页那件事
  paletteOpen.value = true;
  await act(async () => { input.value = "导出"; input.dispatchEvent(new Event("input", { bubbles: true })); await sleep(10); });
  expect([...root.querySelectorAll(".nx-pal-item")].map((x) => (x as HTMLElement).dataset.group)).toEqual(["item"]);
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(10); });
  expect(location.search).toBe("?tab=work&item=20261104-zz");
  render(null, root);
});

test("周目标卡与行动卡点「打开笔记」：按 vaultRoot 剥成相对 path 进笔记页，不写进 item", async () => {
  const { daemonState } = await import("../state.ts");
  const { TodayPage } = await import("./TodayPage.tsx");
  const { ActionCard } = await import("./ActionCard.tsx");
  const router = await import("../router.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/vault" };
  history.replaceState(null, "", "/?tab=today");
  router.resetRouteForTests();
  const root = await mount(h(TodayPage, {}));
  await act(async () => { await sleep(80); });
  const goalCard = root.querySelector("#nx-td-drafts .nx-td-card[data-kind='goals']")!;
  await act(async () => { btn(goalCard, "打开笔记")!.click(); await sleep(10); });
  expect(location.search).toBe("?tab=notes&path=memory%2Fgoals.md");
  expect(router.route.value).toMatchObject({ tab: "notes", path: "memory/goals.md", item: null });
  await act(() => render(null, root));

  history.replaceState(null, "", "/?tab=today");
  router.resetRouteForTests();
  const candAction = { id: "memory:candidates", kind: "decide" as const, source: "dispatch", title: "记忆候选待确认", reason: "合并进正式记忆", state: "open" as const, createdAt: now, updatedAt: now, ref: { note: "/vault/work/memory/_candidates/2026-11-11.md" } };
  const cardRoot = await mount(h(ActionCard, { a: candAction, glyph: "doc", multi: false, picked: false, onPick: () => {} }));
  await act(async () => { btn(cardRoot, "打开笔记")!.click(); await sleep(10); });
  expect(location.search).toBe("?tab=notes&path=work%2Fmemory%2F_candidates%2F2026-11-11.md");
  expect(router.route.value).toMatchObject({ tab: "notes", path: "work/memory/_candidates/2026-11-11.md", item: null });
  await act(() => render(null, cardRoot));
});

test("周目标内联修改带版本，冲突时保留修改供重新核对；新卡关闭后不回退上周", async () => {
  const { Drafts } = await import("./TodayPage.tsx");
  const { today } = await import("./store.ts");
  const goal = today.value.actions.find(a => a.id.startsWith("memory:goals:"))!;
  today.value = { ...today.value, actions: [{ ...goal, id: "memory:goals:2026-W44" }, goal] };
  const root = await mount(h(Drafts, {}));
  await act(async () => { await sleep(20); });
  expect(root.querySelectorAll('[data-kind="goals"]')).toHaveLength(1);
  const area = root.querySelector("textarea")!;
  expect(area.value).toBe("- 备课");
  await act(async () => { area.value = "- 写稿"; area.dispatchEvent(new Event("input", { bubbles: true })); });
  calls.length = 0;
  await act(async () => { btn(root, "保存并确认")!.click(); await sleep(15); });
  expect(calls.at(-1)?.body).toEqual({ week: "2026-W45", version: "v1", text: "- 写稿" });
  expect(root.textContent).toContain("版本冲突");
  expect(area.value).toBe("- 写稿");
  expect(btn(root, "保存并确认")!.hasAttribute("disabled")).toBe(false);
  await act(async () => { today.value = { ...today.value, actions: [today.value.actions[0]!, { ...goal, state: "dismissed" }] }; });
  expect(root.querySelector('[data-kind="goals"]')).toBeNull();
  render(null, root);
});

test("未知结果只核对原命令，查看不会重试，报警与 PR 跟进先预览", async () => {
  const { NeedsYou } = await import("./NeedsYou.tsx");
  const { needsSummary, personalNeeds } = await import("./model.ts");
  const { today } = await import("./store.ts");
  const a = { ...today.value.actions[0]!, id: "runner-uncertain:t", ref: { task_id: "t", note: "command:cmd-1" } };
  const it = { ...ITEMS[0], kind: "ask", column: "needs-you", id: "as:shift", shiftAlert: true, conclusion: "需核对报告", acts: ["seen"] };
  const pr = { ...it, kind: "pr", prState: "ci-fail", id: "pr:owner/repo#1", column: "done", seen: false, shiftAlert: false, reason: "我的 PR：CI 没过" };
  const summary = personalNeeds(needsSummary([it, pr] as any, [], [a], nowMs));
  const root = await mount(h(NeedsYou, { summary, loading: false, error: false, boardError: "" }));
  calls.length = 0;
  expect(root.textContent).toContain("需核对报告");
  expect(btn(root, "打开笔记")).toBeUndefined();
  expect(btn(root, "批量")).toBeUndefined();
  await act(async () => { btn(root, "核查本轮")!.click(); await sleep(10); });
  expect(root.textContent).toContain("避免重复执行");
  expect(calls.map(c => c.url)).toEqual(["/api/system/session-command?id=cmd-1"]);
  await act(async () => { btn(root, "已核对，关闭提醒")!.click(); btn(root, "派任务跟进")!.click(); });
  expect(root.textContent).toContain("不重跑任务");
  expect(btn(root, "确认发给主助手")).toBeTruthy();
  await act(async () => { (root.querySelector('[data-fold="pr"] button') as HTMLElement).click(); });
  await act(async () => { btn(root, "派任务修复")!.click(); });
  expect(root.querySelector<HTMLTextAreaElement>('[data-kind="pr"] textarea')?.value).toContain("https://github.com/owner/repo/pull/1");
  expect(calls.some(c => c.method === "POST")).toBe(false);
  render(null, root);
});

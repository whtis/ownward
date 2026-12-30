// 「一件事」的服务端投影（src/work-items.ts）。前三组是 旧 web/board.test.ts 原来那张用例表整体搬过来的（同一张预期表，规则 12）：
// 哪件事进哪一列、卡上画什么节点、「看过」与 3 天窗口、PR 卡。列名从 wait / run / done 换成 needs-you / running / done，
// summary 换成 conclusion，其余预期一字不改。后面是 V3 新加的：线程切分、标题规则、老会话不切、看过的清理、SSE 节流。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  askText, assistantGroups, assistantGroupState, assistantIndex, assistantThreadOrigin, buildAssistantOriginContext, classifyTaskAssistantOrigin, clearManualUnread, computeDeskActiveCount, countUnreadConvoTurns, countUnreadRoomEvents, createThrottle, loadSeenStore, markSeen, markSeenAll, markUnread, projectRoomCard, projectWorkItems, saveSeenStore, splitThreads, withRoleColors, workColumns, workItemTitle,
  selectWorkRows, workAssistantAnchors, type ConvoMsg, type WorkAssistantMsg, type WorkSourceRow,
} from "./work-items.ts";

const NOW = Date.parse("2026-11-03T12:00:00Z");
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const row = (o: any): WorkSourceRow => ({ project: "erp", roleName: "ERP", mode: "claude-bg", status: "running", runnerState: { pending: [], turn: "idle" }, msgs: 3, last: "", startedAt: iso(NOW - 5 * H), ...o });
const RECENT = [
  row({ id: "run1", title: "Add paging", lastAt: NOW - 1 * H, runnerState: { pending: [], turn: "running" } }),
  row({ id: "ask1", title: "Needs approval", lastAt: NOW - 2 * H, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }),
  row({ id: "fail1", title: "Broken", lastAt: NOW - 5 * H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } }),
  row({ id: "do1", title: "Report", lastAt: NOW - 6 * H, last: "507 条要关单。\n\n依据……" }),
  row({ id: "plain1", title: "Plain idle", lastAt: NOW - 7 * H, last: "做完了" }),
  row({ id: "old1", title: "Old done", lastAt: NOW - 100 * H, last: "很早的结论" }),
  row({ id: "main1", title: "ERP 主会话", kind: "role-main", lastAt: NOW - 1 * H }),
];
const ASSISTANT = { busy: ["u3"], orphans: [], resolvedAsks: [], messages: [
  { id: "u1", role: "user", text: "给客户列表加分页，前端也要改", ts: iso(NOW - 1.5 * H) },
  { id: "a1", role: "assistant", replyTo: "u1", text: "交给 ERP", ts: iso(NOW - 1.4 * H), dispatch: { taskId: "run1", roleName: "ERP" } },
  { id: "u2", role: "user", text: "go.mod 的 go 版本是多少", ts: iso(NOW - 2 * H) },
  { id: "a2", role: "assistant", replyTo: "u2", text: "go 1.23.0，上一条结果里已经有了。", ts: iso(NOW - 2 * H + 60000) },
  { id: "u3", role: "user", text: "查一下周末的巡检", ts: iso(NOW - 0.1 * H) },
  { id: "u4", role: "user", text: "改一下日报编号", ts: iso(NOW - 0.5 * H) },
  { id: "a4", role: "assistant", replyTo: "u4", text: "派给谁？", ts: iso(NOW - 0.5 * H + 1000), ask: { instruction: "改日报编号", options: [{ roleId: "erp", name: "ERP" }] } },
] };
const fmtNodes = (x: any) => x.nodes.map((n: any) => n.label + ":" + n.state).join(",");

describe("跨日在办与待处理", () => {
  const old = NOW - 100 * H;
  const waiting = { pending: [{ toolName: "AskUserQuestion" }], turn: "idle" };
  const running = { pending: [], turn: "running" };
  const signoffs = ["先发哪个", "是否保留旧版"].map((brief, i) => ({ id: "sign" + i, taskId: "sign", requestedAt: iso(old + i), brief }));

  test("PR 等待跨日保留，不改时间和待答计数，新问题优先且无证据时退出跟进", () => {
    const ci = { repo: "o/r", number: "7", state: "ci" as const, checkedAt: NOW, staleAt: NOW + 600_000 };
    const c = row({ id: "c", lastAt: old, prTracking: [ci], last: "已提交" });
    const store = { since: 0, seen: { c: old } };
    const list = Array.from({ length: 100 }, (_, i) => row({ id: String(i), lastAt: old }));
    expect(selectWorkRows([...list, c], store, NOW, [])).toContain(c);
    const project = (patch: Partial<WorkSourceRow>, now = NOW) => projectWorkItems([{ ...c, ...patch }], null, [], store, now)[0];
    expect(project({})).toMatchObject({ column: "done", seen: true, pending: 0, conclusion: "已提交", lastAt: old });
    expect(project({}).reason).toMatch(/^等 CI · o\/r#7 · \d\d-\d\d \d\d:\d\d 已检查$/);
    expect(project({}, NOW + 601_000).reason).toContain("刷新");
    expect(project({ prTracking: [{ ...ci, state: "review" }] }).reason).toContain("等评审");
    expect(project({ runnerState: running })).toMatchObject({ column: "running", reason: "" });
    expect(project({ runnerState: waiting })).toMatchObject({ column: "needs-you", pending: 1 });
    expect(project({ runnerState: waiting }).reason).not.toContain("等 CI");
    expect(project({ prTracking: [{ ...ci, state: "untracked" }] })).toBeUndefined();
    expect(project({ kind: "role-main", runnerState: waiting }).prTracking).toBeUndefined();
  });

  test("多派发子任务失败只记在子行，父行保留聚合提醒；独立失败或缺子行时不漏报", () => {
    for (const hours of [2, 30]) {
      const lastAt = NOW - hours * H, ts = iso(lastAt);
      const messages = [
        { id: "p", role: "user", text: "并行检查", ts },
        { id: "d1", role: "assistant", replyTo: "p", dispatch: { taskId: "a" }, text: "派给甲", ts },
        { id: "d2", role: "assistant", replyTo: "p", dispatch: { taskId: "b" }, text: "派给乙", ts },
        { id: "report", role: "assistant", replyTo: "p", reportFor: "d1", report: { taskId: "a", outcome: "failed" }, text: "甲检查失败", ts },
      ];
      const rows = [row({ id: "a", lastAt, status: "exited", exitCode: 1 }), row({ id: "b", lastAt, status: "done" })];
      const store = { since: 0, seen: {} };
      const cards = projectWorkItems(rows, { messages }, [], store, NOW);
      const parent = cards.find(c => c.id === "as:p")!;
      expect(parent.collaboration).toMatchObject({ ownFailed: false, ownColumn: "done", needsAttention: hours < 24 ? 1 : 0 });
      expect(parent.nodes[0]?.state).toBe("done");
      expect(parent.conclusion).not.toBe("甲检查失败");
      expect(cards.find(c => c.id === "a")?.failed).toBe(true);
      const lost = projectWorkItems(rows.slice(1), { messages }, [], store, NOW);
      expect(lost.find(c => c.id === "as:p")?.collaboration?.ownFailed).toBe(true);
      const ownError = { id: "e", role: "assistant", text: "编排出错", replyTo: "p", error: true, ts };
      const both = projectWorkItems(rows, { messages: [...messages, ownError] }, [], store, NOW);
      expect(both.find(c => c.id === "as:p")?.collaboration?.ownFailed).toBe(true);
    }
  });

  test("单任务和同轮独立问题各有入口，提交答案后只保留任务", () => {
    const messages = [
      { id: "one", role: "user", isolated: true as const, text: "先查甲，再定乙", ts: iso(old) },
      { id: "d", role: "assistant", replyTo: "one", dispatch: { taskId: "a" }, text: "甲", ts: iso(old) },
      { id: "q", role: "assistant", replyTo: "one", askUser: { id: "b" }, text: "选乙", ts: iso(old) },
      { id: "two", role: "user", isolated: true as const, text: "聊点别的", ts: iso(old + 1) },
    ];
    const rows = [row({ id: "a", lastAt: old, runnerState: running })];
    const store = { since: 0, seen: { "as:one": old } };
    const cards = projectWorkItems(rows, { messages }, [], store, NOW);
    expect(cards.map(c => [c.id, c.column])).toEqual([["a", "running"], ["as:one", "needs-you"]]);
    const answered = [...messages, { id: "reply", role: "user", threadId: "one", text: "乙", ts: iso(old + 2) }];
    expect(projectWorkItems(rows, { messages: answered }, [], store, NOW).map(c => c.id)).toEqual(["a"]);
  });

  test("第 100 条以后只补有状态的任务，拍板与审批看过仍在，旧的 idle 和普通结果不扩窗", () => {
    const recent = Array.from({ length: 100 }, (_, i) => row({ id: "recent" + i, title: "近况" + i, lastAt: NOW - i }));
    const all = [...recent,
      row({ id: "idle", lastAt: NOW - H, status: "running" }),
      row({ id: "failed", lastAt: NOW - 26 * H, status: "exited", exitCode: 1 }),
      row({ id: "unknown", lastAt: NOW - 28 * H, uncertain: true }),
      row({ id: "ancient", lastAt: old, status: "exited", exitCode: 1 }),
      row({ id: "run", lastAt: old, runnerState: running }),
      row({ id: "question", lastAt: old, runnerState: waiting }),
      row({ id: "approve", lastAt: old, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }),
      row({ id: "sign", lastAt: old, status: "done" }),
      row({ id: "manual", lastAt: old, status: "done" }),
    ];
    const store = { since: 0, seen: {}, unread: { manual: NOW, recent1: NOW } };
    const selected = selectWorkRows(all, store, NOW, signoffs);
    expect(selected.slice(0, 100)).toEqual(recent);
    expect(selected.slice(100).map(r => r.id)).toEqual(["failed", "unknown", "run", "question", "approve", "sign", "manual"]);
    const cards = projectWorkItems(selected, null, [], store, NOW, signoffs);
    expect(cards.find(c => c.id === "failed")).toMatchObject({ failed: true, aged: "failure" });
    expect(cards.find(c => c.id === "manual")).toMatchObject({ manualUnread: true });
    const read = markSeen(store, cards, ["run", "approve", "sign", "question", "failed"], NOW).store;
    const next = projectWorkItems(selectWorkRows(all, read, NOW, signoffs), null, [], read, NOW, signoffs);
    expect(next.find(c => c.id === "run")).toMatchObject({ column: "running" });
    expect(next.find(c => c.id === "approve")).toMatchObject({ column: "needs-you", reason: "待批准", pending: 1 });
    expect(next.find(c => c.id === "question")).toMatchObject({ column: "needs-you", reason: "待答复" });
    expect(next.find(c => c.id === "sign")).toMatchObject({ column: "needs-you", pending: 2, decisionIds: ["sign0", "sign1"], seen: false });
    expect(next.find(c => c.id === "failed")?.nodes[1]?.state).toBe("failed");
    expect(projectWorkItems(selected, null, [], read, NOW).some(c => c.id === "sign")).toBe(false);
  });

  test("早于 200 条的旧事项可独立打开，单派发扁平，多派发保留父行；另开会话不会结束待答", async () => {
    const { assistantState } = await import("./assistant.ts");
    const root = mkdtempSync(join(tmpdir(), "work-cross-day-"));
    try {
      mkdirSync(join(root, "assistant"));
      const messages = [
        { id: "multi", role: "user", text: "并行排查", ts: iso(old) },
        { id: "d1", role: "assistant", replyTo: "multi", dispatch: { taskId: "run" }, text: "甲", ts: iso(old) },
        { id: "d2", role: "assistant", replyTo: "multi", dispatch: { taskId: "sign" }, text: "乙", ts: iso(old) },
        { id: "single", role: "user", text: "单独排查", ts: iso(old) },
        { id: "d3", role: "assistant", replyTo: "single", dispatch: { taskId: "question" }, text: "丙", ts: iso(old) },
        { id: "ask", role: "user", isolated: true, text: "需要确认", ts: iso(old) },
        { id: "q", role: "assistant", replyTo: "ask", askUser: { id: "wait" }, text: "选哪个", ts: iso(old) },
        ...Array.from({ length: 106 }, (_, i) => [
          { id: "u" + i, role: "user", isolated: true, text: "其他事", ts: iso(old + i + 1) },
          { id: "a" + i, role: "assistant", replyTo: "u" + i, text: "结束", ts: iso(old + i + 1) },
        ]).flat(),
      ];
      writeFileSync(join(root, "assistant", "thread.jsonl"), messages.map(m => JSON.stringify(m)).join("\n"));
      const rows = [row({ id: "run", runnerState: running, lastAt: old }), row({ id: "sign", lastAt: old }), row({ id: "question", runnerState: waiting, lastAt: old })];
      const store = { since: 0, seen: { "as:multi": old, "as:ask": old } };
      expect(assistantState(200, root).messages).toHaveLength(200);
      expect(assistantState(200, root, "multi").messages.map(m => m.id)).toEqual(["multi", "d1", "d2"]);
      const st = assistantState(200, root, undefined, (all, busy) => workAssistantAnchors(all, busy, rows, store, NOW));
      expect(st.messages).toHaveLength(207);
      const cards = projectWorkItems(rows, st, [], store, NOW, signoffs);
      expect(cards.map(c => c.id).sort()).toEqual(["as:ask", "as:multi", "question", "run", "sign"]);
      expect(cards.find(c => c.id === "as:ask")).toMatchObject({ column: "needs-you", reason: "等你回答" });
      expect(cards.find(c => c.id === "as:multi")?.collaboration).toMatchObject({ total: 3, running: 1, needsAttention: 1 });
      expect(cards.find(c => c.id === "run")?.collaboration?.rootTaskId).toBe("as:multi");
      expect(cards.find(c => c.id === "sign")?.family).toBeUndefined();
      expect(workColumns(cards)).toEqual({ "needs-you": 3, running: 0, done: 0 });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("搬自 旧 web/board.test.ts 的用例表", () => {
  test("每件事进对的列；角色主会话和 3 天前的结论不上看板；原话替换英文标题", () => {
    const items = projectWorkItems(RECENT, ASSISTANT, null, { since: NOW - 10 * H, seen: {} }, NOW);
    const by = Object.fromEntries(items.map((x) => [x.id, x]));
    expect(Object.keys(by).sort()).toEqual(["as:u2", "as:u3", "as:u4", "ask1", "do1", "fail1", "plain1", "run1"].sort());
    expect(Object.fromEntries(items.map((x) => [x.id, x.column]))).toEqual({ "as:u3": "running", run1: "running", "as:u4": "needs-you", "as:u2": "done", ask1: "needs-you", fail1: "needs-you", do1: "done", plain1: "done" });
    expect(by.run1.title).toBe("给客户列表加分页，前端也要改");          // 主助手派的：用原话
    expect(fmtNodes(by.run1)).toBe("判断:done,办理:running");
    expect(fmtNodes(by.do1)).toBe("判断:done,办理:done");
    expect(fmtNodes(by.plain1)).toBe("判断:done,办理:done");
    expect(by.do1.conclusion).toBe("507 条要关单。");                       // 结论只露第一段
    expect(by["as:u2"]).toMatchObject({ column: "done", conclusion: "go 1.23.0，上一条结果里已经有了。", fresh: true });
    // 搬过来顺带钉住的：待批准的计数、等你选角色的动作
    expect(by.ask1).toMatchObject({ reason: "待批准", pending: 1, acts: ["open"] });
    expect(by["as:u4"]).toMatchObject({ kind: "ask", reason: "等你选角色", acts: ["choose"] });
  });
  test("看过：失败的「知道了」挪进有结论并收起；三列计数（等你：待批准、选角色）", () => {
    const items = projectWorkItems(RECENT, ASSISTANT, null, { since: NOW - 10 * H, seen: { fail1: NOW - 5 * H, plain1: NOW - 7 * H } }, NOW);
    expect(items.find((x) => x.id === "fail1")).toMatchObject({ column: "done", seen: true });
    expect(items.find((x) => x.id === "plain1")).toMatchObject({ column: "done", seen: true });
    expect(workColumns(items)["needs-you"]).toBe(2);
    expect(items.filter((x) => x.column === "done" && x.seen).length).toBe(2);
  });
  test("PR：全部移出「需要你」，统一落 done 且未忽略时标 aged=pr（供今日页安静展示）；等待中的不上", () => {
    const prs = [
      { repo: "o/r", number: 207, title: "Allow CORS", author: "xwl", updatedAt: iso(NOW - H), bucket: "review", ignored: false },
      { repo: "o/r", number: 8, title: "Mine red", updatedAt: iso(NOW - H), bucket: "mine", state: "ci-fail" },
      { repo: "o/r", number: 11, title: "Mine ready", updatedAt: iso(NOW - H), bucket: "mine", state: "ready" },
      { repo: "o/r", number: 9, title: "Mine waiting", updatedAt: iso(NOW - H), bucket: "mine", state: "waiting" },
      { repo: "o/r", number: 10, title: "Ignored", updatedAt: iso(NOW - H), bucket: "review", ignored: true },
    ];
    const items = projectWorkItems(RECENT, null, prs, { since: 0, seen: {} }, NOW).filter((x) => x.kind === "pr");
    expect(items.map((x) => ({ id: x.id, col: x.column, aged: x.aged ?? "", reason: x.reason }))).toEqual([
      { id: "pr:o/r#207", col: "done", aged: "pr", reason: "请你 Review · xwl" },
      { id: "pr:o/r#8", col: "done", aged: "pr", reason: "我的 PR：CI 没过" },
      { id: "pr:o/r#11", col: "done", aged: "pr", reason: "我的 PR：可以合了" },
    ]);
    expect(items[0].links).toEqual({ sessionId: "", url: "https://github.com/o/r/pull/207" });
  });
});

describe("role proposal board projection", () => {
  test.each([
    ["pending", true, "needs-you", "等你确认角色"],
    ["retry", true, "needs-you", "等你重试交办"],
    ["retry", false, "needs-you", "等你重试创建"],
    ["preparing", true, "running", "正在准备角色"],
    ["unknown", true, "needs-you", "派发结果未知"],
    ["created", false, "done", ""],
    ["dismissed", true, "done", ""],
  ] as const)("%s proposal (dispatch=%s) remains in %s", (status, dispatch, column, reason) => {
    const state = { messages: [
      { id: "proposal-user", role: "user", text: "排查设备故障", ts: iso(NOW - H) },
      { id: "proposal-card", role: "assistant", replyTo: "proposal-user", text: "角色建议：设备运维", ts: iso(NOW - H + 1000), roleProposal: { status, dispatch } },
      // Unlike ask_user, a later chat message cannot confirm a role proposal.
      { id: "later-user", role: "user", text: "还有别的事", ts: iso(NOW - H + 2000) },
    ] };
    const item = projectWorkItems([], state, null, { since: 0, seen: {} }, NOW).find((x) => x.id === "as:proposal-user");
    expect(item).toMatchObject({ column, reason, title: "排查设备故障" });
    expect(workColumns(item ? [item] : [])[column]).toBe(1);
    if (status === "unknown") expect(item?.failed).toBe(true);
  });
});

// ---- W8 A2：「需要你」老化（用户拍板的口径） ----
describe("需要你的老化", () => {
  test("失败 / 状态待确认：24h 内没看过 → 需要你；超过 24h → done 列（前端「待看」），reason 与「标记已读」都留着；看过照旧进已完成", () => {
    const items = projectWorkItems([
      row({ id: "f-new", title: "新失败", lastAt: NOW - 23 * H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } }),
      row({ id: "f-old", title: "演练失败", lastAt: NOW - 50 * H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } }),
      row({ id: "u-old", title: "不确定", lastAt: NOW - 30 * H, status: "running", uncertain: true, runnerState: { pending: [], turn: "" } }),
      row({ id: "f-seen", title: "看过的", lastAt: NOW - 2 * H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } }),
    ], null, null, { since: 0, seen: { "f-seen": NOW - 2 * H } }, NOW);
    const by = Object.fromEntries(items.map((x) => [x.id, x]));
    expect(by["f-new"]).toMatchObject({ column: "needs-you", reason: "失败", acts: ["open", "seen"], seen: false });
    expect(by["f-old"]).toMatchObject({ column: "done", reason: "失败", acts: ["open", "seen"], seen: false });
    expect(by["u-old"]).toMatchObject({ column: "done", reason: "状态待确认", seen: false });
    expect(by["f-seen"]).toMatchObject({ column: "done", seen: true });
    expect(workColumns(items)).toEqual({ "needs-you": 1, running: 0, done: 2 });
  });
  test("主助手出错的问同样按 24h 老化；Shift status=alert 判为 warn/定时任务报告异常而非出错了", () => {
    const st = (h: number) => ({ messages: [{ id: "u", role: "user", text: "查巡检", ts: iso(NOW - h * H) }, { id: "a", role: "assistant", replyTo: "u", text: "出错了", error: true, ts: iso(NOW - h * H) }] });
    expect(projectWorkItems([], st(2), null, { since: 0, seen: {} }, NOW)[0]).toMatchObject({ kind: "ask", column: "needs-you" });
    expect(projectWorkItems([], st(30), null, { since: 0, seen: {} }, NOW)[0]).toMatchObject({ kind: "ask", column: "done", seen: false });
    const shiftSt = {
      messages: [
        { id: "sh-alert", role: "assistant", text: "运营日报提示异常", error: true, shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "t-sh1", status: "alert" as const }, ts: iso(NOW - H) },
        { id: "sh-err", role: "assistant", text: "CLI 超时", error: true, shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "t-sh2", status: "error" as const }, ts: iso(NOW - H) },
        { id: "sh-paused", role: "assistant", text: "连续失败", error: true, shift: { jobId: "work-daily-curator", status: "auto_paused" as const }, ts: iso(NOW) },
      ],
    };
    const groups = assistantGroups(shiftSt);
    expect(assistantGroupState(groups.find((g) => g.key === "sh-alert")!, shiftSt, [])).toEqual({ key: "warn", label: "定时任务报告异常" });
    expect(assistantGroupState(groups.find((g) => g.key === "sh-err")!, shiftSt, [])).toEqual({ key: "bad", label: "定时任务执行出错" });
    expect(assistantGroupState(groups.find((g) => g.key === "sh-paused")!, shiftSt, [])).toEqual({ key: "bad", label: "定时任务已自动暂停" });

    // 主动发出的提醒/告警卡（无 user 首问、无 replyTo）正常投影进看板侧栏，并剥离 Markdown # 前缀；孤立 replyTo 仍跳过
    const proactiveSt = {
      messages: [
        { id: "git-1", role: "assistant", text: "### 🧹 Git 清理提醒：3 个仓库未提交\n- repo-a", ts: iso(NOW - 0.5 * H) },
        { id: "sh-alert", role: "assistant", text: "运营日报提示异常", error: true, shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "t-sh1", status: "alert" as const }, ts: iso(NOW - H) },
        { id: "a-orphan", role: "assistant", replyTo: "u-gone", text: "首问滚出窗口的残余回复", ts: iso(NOW - 0.2 * H) },
      ],
    };
    const projected = projectWorkItems([], proactiveSt, null, { since: 0, seen: {} }, NOW);
    const byId = Object.fromEntries(projected.map((x) => [x.id, x]));
    expect(Object.keys(byId).sort()).toEqual(["as:git-1", "as:sh-alert"]);
    expect(byId["as:git-1"]).toMatchObject({ kind: "ask", column: "done", title: "🧹 Git 清理提醒：3 个仓库未提交" });
    expect(byId["as:sh-alert"]).toMatchObject({ kind: "ask", column: "needs-you", reason: "定时任务报告异常", shiftAlert: true, conclusion: "运营日报提示异常", title: "记忆整理员（工作）" });
  });
  test("PR：无论新旧均不进需要你，全部落 done 且 aged=pr（不算待看与需要你计数、不被 3 天窗口裁掉）", () => {
    const prs = [
      { repo: "o/r", number: 1, title: "fresh", updatedAt: iso(NOW - 6 * 24 * H), bucket: "mine", state: "conflict" },
      { repo: "o/r", number: 2, title: "ten days", updatedAt: iso(NOW - 10 * 24 * H), bucket: "mine", state: "conflict" },
      { repo: "o/r", number: 3, title: "Enhance error handling", author: "DeeWooo", updatedAt: iso(NOW - 315 * 24 * H), bucket: "review" },
    ];
    const items = projectWorkItems([], null, prs, { since: 0, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.column, x.seen, x.aged ?? ""])).toEqual([["pr:o/r#1", "done", false, "pr"], ["pr:o/r#2", "done", false, "pr"], ["pr:o/r#3", "done", false, "pr"]]);
    expect(items.every((x) => x.acts.includes("seen") && x.acts.includes("prLink") && !x.fresh && !x.failed)).toBe(true);
    expect(workColumns(items)).toEqual({ "needs-you": 0, running: 0, done: 0 });
  });
  test("「不再提醒」（M5）：记 { at, reason }，只有理由变了才重新冒出来（回到 PR 静态组，不进需要你）；CI 重跑 / 评论 / push 理由没变不冒", () => {
    const pr = (o: any = {}) => [{ repo: "o/r", number: 2, title: "ten days", updatedAt: iso(NOW - 10 * 24 * H), bucket: "mine", state: "ci-fail", ...o }];
    const items = projectWorkItems([], null, pr(), { since: 0, seen: {} }, NOW);
    const r = markSeen({ since: 0, seen: {} }, items, ["pr:o/r#2"], NOW);
    expect(r).toMatchObject({ marked: ["pr:o/r#2"], store: { seen: {}, dismissed: { "pr:o/r#2": { at: NOW, reason: "我的 PR：CI 没过" } } } });
    const at = (o: any) => projectWorkItems([], null, pr(o), r.store, NOW)[0];
    expect(at({})).toMatchObject({ column: "done", seen: true });
    expect(at({ updatedAt: iso(NOW - H) })).toMatchObject({ column: "done", seen: true });               // 有新动静、理由没变：不冒
    expect(at({ updatedAt: iso(NOW - H), state: "conflict" })).toMatchObject({ column: "done", seen: false, aged: "pr", reason: "我的 PR：有冲突" });   // 理由变了：回 PR 组，不进需要你
    expect(at({ state: "conflict" })).toMatchObject({ column: "done", seen: false, aged: "pr" });       // 理由变了但 7 天没动静：回 PR 组
  });
  test("H3：PR 缓存为空（daemon 刚重启）时别的卡「标记已读」，不会把 PR 的不再提醒 GC 掉", () => {
    const store = { since: 0, seen: {}, dismissed: { "pr:o/r#7": { at: NOW - 10 * 24 * H, reason: "我的 PR：有冲突" } } };
    const r = markSeen(store, [], ["t-other"], NOW);
    expect(r.store.dismissed).toEqual(store.dismissed);
    const prs = [{ repo: "o/r", number: 7, title: "old", updatedAt: iso(NOW - 10 * 24 * H), bucket: "mine", state: "conflict" }];
    expect(projectWorkItems([], null, prs, r.store, NOW)[0]).toMatchObject({ column: "done", seen: true });
  });
  test("H1：失败带显式 failed / aged，不靠 reason 文案——主助手「没办成」30h 后也一样", () => {
    const st = { messages: [{ id: "u", role: "user", text: "查巡检", ts: iso(NOW - 30 * H) }, { id: "a", role: "assistant", replyTo: "u", text: "出错了", error: true, ts: iso(NOW - 30 * H) }] };
    const ask = projectWorkItems([], st, null, { since: 0, seen: {} }, NOW)[0];
    expect(ask).toMatchObject({ kind: "ask", column: "done", failed: true, aged: "failure" });
    expect(/失败|没过|待确认/.test(ask.reason)).toBe(false);   // 「没办成 / 出错了」这类文案以前被正则漏掉
    const fresh = projectWorkItems([row({ id: "f", lastAt: NOW - H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } })], null, null, { since: 0, seen: {} }, NOW)[0];
    expect(fresh).toMatchObject({ column: "needs-you", failed: true });
    expect(fresh.aged).toBeUndefined();
  });
});

// ---- 线程 ----
let ord = 0;
const m = (role: string, text: string, atH: number): ConvoMsg => ({ ord: ord++, role, text, ts: iso(NOW - atH * H) });
function convoOf(msgs: ConvoMsg[]) { return { asks: msgs.filter((x) => x.role === "user"), msgs: msgs.filter((x) => x.role === "user" || x.role === "assistant") }; }

describe("线程切分", () => {
  test("角色主会话里人问了几件事：一问一张卡；标题取那一问，结论取那一问的最终答复；只有最后一条跟会话状态走", () => {
    ord = 0;
    const msgs = [
      m("user", "查一下 3 号的订单", 5), m("assistant", "我先看看", 4.9),
      m("user", "（看门狗）你已经 10 分钟没有任何动作", 4.6), m("assistant", "3 号有 12 单。\n\n明细……", 4.5), // 看门狗不算一问，之后的答复照样算
      m("user", "/compact", 4.2), m("assistant", "已压缩", 4.1),                         // 斜杠命令不算一问，它的回执也不当结论
      m("user", "那退款的呢", 3), m("assistant", "退款 2 单。", 2.9),
      m("user", "📎×1 把截图里的报错修掉", 1), m("assistant", "在改", 0.9),
    ];
    const s = row({ id: "t1", kind: "role-main", title: "Order stats", task: "ERP 主会话", startedAt: iso(NOW - 6 * H), lastAt: NOW - 0.5 * H, userMsgs: 5, runnerState: { pending: [], turn: "running" }, convo: convoOf(msgs) });
    const items = projectWorkItems([s], null, null, { since: NOW - 10 * H, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.kind, x.column, x.title, x.conclusion])).toEqual([
      ["t1#3", "thread", "running", "把截图里的报错修掉", "在改"],
      ["t1#2", "thread", "done", "那退款的呢", "退款 2 单。"],
      ["t1#1", "thread", "done", "查一下 3 号的订单", "3 号有 12 单。"],
    ]);
    const last = items[0], first = items[2];
    expect(last).toMatchObject({ links: { sessionId: "t1", threadIndex: 3 }, lastAt: NOW - 0.5 * H, startedAt: iso(NOW - 1 * H) });
    expect(first).toMatchObject({ lastAt: NOW - 4.1 * H, fresh: true, acts: ["seen"] });       // 更早的线程：最后一条消息的时间
    expect(fmtNodes(first)).toBe("判断:done,办理:done");
  });
  test("最后一条线程待批准：只有它进「等你」、带 pending；更早的不带", () => {
    ord = 0;
    const msgs = [m("user", "第一件", 3), m("assistant", "好了", 2.9), m("user", "第二件", 1)];
    const s = row({ id: "t2", kind: "role-main", task: "主会话", lastAt: NOW - 0.9 * H, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" }, convo: convoOf(msgs) });
    const items = projectWorkItems([s], null, null, { since: 0, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.column, x.pending])).toEqual([["t2#2", "needs-you", 1], ["t2#1", "done", 0]]);
  });
  test("派出去的任务被追问 / 纠正几轮：还是一张 task 卡——标题留派发原话，结论取最后一问的答复，跟会话状态走（2026-11-06 用户定）", () => {
    ord = 0;
    const msgs = [
      m("user", "看下巡检项目下面有没有未提交的工作区", 5), m("assistant", "有一个 relift 分支。", 4.9),
      m("user", "chore/relift-20261104 对，就是基于这个来做", 3), m("assistant", "review 完了，结论是 X。", 2.9),
      m("user", "这个结论不太对，忽略这个 feature", 1), m("assistant", "你说得对，我上一轮把来源说反了。\n\n细节", 0.9),
      m("user", "B，我们从现在开始不再迭代 voice-bot 的巡检代码", 0.2),
    ];
    const s = row({ id: "t6", title: "Check inspection", task: "看下巡检项目下面有没有未提交的工作区", lastAt: NOW - 0.1 * H, runnerState: { pending: [], turn: "running" }, convo: convoOf(msgs) });
    const items = projectWorkItems([s], null, null, { since: NOW - 10 * H, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.kind, x.column, x.title])).toEqual([["t6", "task", "running", "看下巡检项目下面有没有未提交的工作区"]]);
    expect(items[0].links).toEqual({ sessionId: "t6" });
    // 最后一问还没答：结论照旧（不拿上一问的答复冒充）；答了就取它
    expect(items[0].conclusion).not.toContain("你说得对");
    const answered = projectWorkItems([{ ...s, convo: convoOf([...msgs, m("assistant", "好，停掉 voice-bot 那边。", 0.1)]) }], null, null, { since: NOW - 10 * H, seen: {} }, NOW);
    expect(answered[0].conclusion).toBe("好，停掉 voice-bot 那边。");
    // 待批准：整张卡进「等你」
    const pending = projectWorkItems([{ ...s, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }], null, null, { since: 0, seen: {} }, NOW);
    expect(pending.map((x) => [x.id, x.column, x.pending])).toEqual([["t6", "needs-you", 1]]);
  });
  test("只问过一件事（其余都是斜杠命令 / 系统代发）：不切，还是一张 task 卡", () => {
    ord = 0;
    const msgs = [m("user", "修个 bug", 3), m("assistant", "修好了", 2), m("user", "/compact", 1), m("user", "【PR 上你的新评论】\n改个名", 0.5), m("assistant", "改了", 0.4)];
    const items = projectWorkItems([row({ id: "t3", task: "修个 bug", lastAt: NOW - 0.4 * H, convo: convoOf(msgs) })], null, null, { since: 0, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.kind])).toEqual([["t3", "task"]]);
  });
  test("角色主会话按问切（哪怕只问过一件）；V3 之前的主会话照旧不上看板", () => {
    ord = 0;
    const msgs = [m("user", "【主会话转达】看下线上告警", 2), m("assistant", "告警是磁盘满了", 1.9)];
    const fresh = row({ id: "main2", kind: "role-main", task: "ERP 主会话", title: "ERP 主会话", startedAt: iso(NOW - 5 * H), lastAt: NOW - 1.9 * H, convo: convoOf(msgs) });
    expect(projectWorkItems([fresh], null, null, { since: NOW - 10 * H, seen: {} }, NOW).map((x) => [x.id, x.title, x.conclusion])).toEqual([["main2#1", "看下线上告警", "告警是磁盘满了"]]);
    expect(projectWorkItems([fresh], null, null, { since: NOW - 4 * H, seen: {} }, NOW)).toEqual([]);   // startedAt 早于 since
    expect(projectWorkItems([{ ...fresh, convo: undefined }], null, null, { since: 0, seen: {} }, NOW)).toEqual([]);   // 没读到消息
  });
  test("评审第 11 条：V3 之前 / 没读到消息的角色主会话，待批准和失败照样上「等你」", () => {
    ord = 0;
    const msgs = [m("user", "看下线上告警", 2), m("assistant", "要跑个命令", 1.9)];
    const old = row({ id: "main3", kind: "role-main", task: "ERP 主会话", title: "ERP 主会话", startedAt: iso(NOW - 20 * H), lastAt: NOW - 1 * H, convo: convoOf(msgs) });
    const since = { since: NOW - 10 * H, seen: {} };
    const pending = projectWorkItems([{ ...old, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }], null, null, since, NOW);
    expect(pending.map((x) => [x.id, x.column, x.reason])).toEqual([["main3", "needs-you", "待批准"]]);
    const failed = projectWorkItems([{ ...old, convo: undefined, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "idle" } }], null, null, since, NOW);
    expect(failed.map((x) => [x.id, x.column, x.reason])).toEqual([["main3", "needs-you", "失败"]]);
    // 普通（没卡着）的老主会话照旧不上
    expect(projectWorkItems([old], null, null, since, NOW)).toEqual([]);
  });
  test("V3 之前的多问会话也一样：一会话一卡，标题留派发原话、结论取最后一问的答复", () => {
    ord = 0;
    const msgs = [m("user", "第一问", 3), m("assistant", "一答", 2.9), m("user", "第二问", 2), m("assistant", "二答\n\n细节", 1.9)];
    const s = row({ id: "t5", task: "第一问", title: "First", startedAt: iso(NOW - 20 * H), lastAt: NOW - 1.9 * H, convo: convoOf(msgs) });
    const items = projectWorkItems([s], null, null, { since: NOW - 10 * H, seen: {} }, NOW);
    expect(items.map((x) => [x.id, x.kind, x.title, x.conclusion])).toEqual([["t5", "task", "第一问", "二答"]]);
  });
  test("尾部之外（读消息预算）的更早线程不出卡，编号仍按全部的问算", () => {
    ord = 0;
    const all = [m("user", "很早一问", 30), m("assistant", "早答", 29), m("user", "近一问", 2), m("assistant", "近答", 1.9), m("user", "最新一问", 1)];
    const convo = { asks: all.filter((x) => x.role === "user"), msgs: all.slice(2) };   // 尾部只到「近一问」
    expect(splitThreads(convo).map((t) => [t.n, t.ask, t.last])).toEqual([[2, "近一问", false], [3, "最新一问", true]]);
  });
  test("askText：斜杠命令、/btw 插话、看门狗、PR 评论转发不算一问；附件前缀和主会话转达的前缀剥掉", () => {
    expect(["/compact", "/btw 顺便看下日志", "/model opus", "（看门狗）推一把", "【PR 上你的新评论】\nxx", "  ", "📎×2 "].map(askText)).toEqual([null, null, null, null, null, null, null]);
    expect(askText("📎×1 看这张图")).toBe("看这张图");
    expect(askText("【主会话转达】 帮我查下")).toBe("帮我查下");
    expect(askText("/Users/dev/a.log 为什么是空的")).toBe("/Users/dev/a.log 为什么是空的");   // 路径不是命令
  });
});

describe("标题规则（workItemTitle）", () => {
  test("三级回退：派发原话 > 主助手记录的那一问 > 模型 title；单行、≤ 90 字", () => {
    expect(workItemTitle({ task: "给客户列表\n加分页", title: "Add paging" }, "主助手那一问")).toBe("给客户列表 加分页");
    expect(workItemTitle({ task: "模型改写的指令", title: "Add paging", modelInput: true }, "人说的那句")).toBe("人说的那句");
    expect(workItemTitle({ task: "", title: "Add paging" })).toBe("Add paging");
    expect(workItemTitle({ task: "模型改写的指令", title: "Add paging", modelInput: true })).toBe("Add paging");
    expect(workItemTitle({ task: "x".repeat(200) }).length).toBe(90);
    expect(workItemTitle({ task: "ERP 主会话", title: "ERP 主会话", kind: "role-main" }, undefined)).toBe("ERP 主会话");   // 主会话的 task 不是人说的，落到 title
  });
  test("投影里卡片标题走同一条规则", () => {
    const items = projectWorkItems([row({ id: "x1", title: "English title", task: "人写的派发原话", lastAt: NOW - H })], null, null, { since: 0, seen: {} }, NOW);
    expect(items[0].title).toBe("人写的派发原话");
  });
  test("派发原话带末尾 [附件] 清单时，标题不裸露本机绝对路径，纯附件回退到文件名", () => {
    expect(workItemTitle({
      task: "看看这个文件\n\n[附件]\n- /Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx (434KB)",
    })).toBe("看看这个文件");
    expect(workItemTitle({
      task: "\n\n[附件]\n- /Users/dev/data/uploads/20261207-5puz/安全事件时间线报告.docx (434KB)",
    })).toBe("安全事件时间线报告.docx");
    expect(workItemTitle({
      task: "[附件]\n- /Users/dev/data/uploads/t1/方案.pdf (1.2MB)\n- /Users/dev/data/uploads/t1/数据.xlsx (40KB)",
    })).toBe("方案.pdf (+1)");
  });
});

describe("看过", () => {
  test("标看过记下 lastAt；之后又有动静重新算「新」；对不上的 id 报 missing", () => {
    const store = { since: NOW - 10 * H, seen: {} };
    const items = projectWorkItems(RECENT, ASSISTANT, null, store, NOW);
    const r = markSeen(store, items, ["plain1", "nope"], NOW);
    expect(r).toMatchObject({ marked: ["plain1"], missing: ["nope"] });
    expect(r.store.seen.plain1).toBe(NOW - 7 * H);
    expect(projectWorkItems(RECENT, ASSISTANT, null, r.store, NOW).find((x) => x.id === "plain1")).toMatchObject({ seen: true, fresh: false });
    const moved = RECENT.map((s) => s.id === "plain1" ? { ...s, lastAt: NOW - H } : s);
    expect(projectWorkItems(moved, ASSISTANT, null, r.store, NOW).find((x) => x.id === "plain1")).toMatchObject({ seen: false, fresh: true });
  });
  test("清理：超过 3 天且不在看板上的记录删掉；不在看板上但还没满 3 天的留着（短暂掉出不丢）", () => {
    const store = { since: 0, seen: { gone_old: NOW - 80 * H, gone_recent: NOW - 10 * H, plain1: NOW - 100 * H } };
    const items = projectWorkItems(RECENT, null, null, { since: 0, seen: {} }, NOW);
    const r = markSeen(store, items, ["do1"], NOW);
    expect(Object.keys(r.store.seen).sort()).toEqual(["do1", "gone_recent", "plain1"]);   // plain1 还在看板上，值旧也不删
  });
  test("data/work-items.json：首次读写入 since = 现在；原子写；坏文件重建", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-work-items-"));
    try {
      const a = loadSeenStore(root, 123);
      expect(a).toEqual({ since: 123, seen: {}, dismissed: {} });
      expect(JSON.parse(readFileSync(join(root, "work-items.json"), "utf8"))).toEqual({ since: 123, seen: {} });
      saveSeenStore({ since: 123, seen: { x: 5 }, dismissed: { "pr:o/r#1": { at: 9, reason: "我的 PR：有冲突" } } }, root);
      expect(loadSeenStore(root, 999)).toEqual({ since: 123, seen: { x: 5 }, dismissed: { "pr:o/r#1": { at: 9, reason: "我的 PR：有冲突" } } });   // 已有就不改 since
      expect(JSON.parse(readFileSync(join(root, "work-items.json"), "utf8"))).toEqual({ since: 123, seen: { x: 5 } });   // 不再提醒另存一份
      writeFileSync(join(root, "work-items.json"), "{坏");
      expect(loadSeenStore(root, 777)).toEqual({ since: 777, seen: {}, dismissed: { "pr:o/r#1": { at: 9, reason: "我的 PR：有冲突" } } });   // seen 坏了重建，不再提醒不受牵连
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("SSE work 节流", () => {
  test("空闲时第一下立刻发；1s 内再来的合并成窗口结束时的一次", () => {
    let t = 0; const fired: number[] = [], queue: { at: number; fn: () => void }[] = [];
    const run = (to: number) => { t = to; for (const q of queue.splice(0).sort((a, b) => a.at - b.at)) if (q.at <= to) q.fn(); else queue.push(q); };
    const go = createThrottle(() => fired.push(t), 1000, { now: () => t, set: (fn, ms) => queue.push({ at: t + ms, fn }) });
    go(); expect(fired).toEqual([0]);
    t = 100; go(); t = 500; go(); t = 900; go();
    expect(fired).toEqual([0]);
    run(1000); expect(fired).toEqual([0, 1000]);
    t = 2500; go(); expect(fired).toEqual([0, 1000, 2500]);
  });
});

describe("角色色（withRoleColors）", () => {
  test("先按 roleId、再按角色名；没配 / 不合法的不带 color（前端兜底哈希）；主助手和 PR 卡不染", () => {
    const items = projectWorkItems([...RECENT.slice(0, 2).map((r, i) => ({ ...r, ...(i === 0 ? { roleId: "erp" } : { roleName: "运维" }) }))], ASSISTANT as any, [], { since: 0, seen: {} }, NOW);
    const out = withRoleColors(items, [{ id: "erp", name: "ERP", color: "#AB12CD" }, { id: "ops", name: "运维", color: "#00ff00" }, { id: "x", name: "坏色", color: "red;background:url(x)" }]);
    expect(out.find((x) => x.id === "run1")?.who.color).toBe("#ab12cd");
    expect(out.find((x) => x.id === "ask1")?.who.color).toBe("#00ff00");
    for (const it of out.filter((x) => x.kind === "ask" || x.kind === "pr")) expect(it.who.color).toBeUndefined();
    const plain = withRoleColors(items, [{ id: "x", name: "ERP", color: "red;background:url(x)" }]);
    expect(plain.every((x) => x.who.color === undefined)).toBe(true);
  });
  test("会话列表行（/api/dev/recent 的 roleColor）与看板卡同一算法：同一行在两边拿到同一个色", async () => {
    const { withRowRoleColors } = await import("./work-items.ts");
    const roles = [{ id: "erp", name: "ERP", color: "#AB12CD" }, { id: "ops", name: "运维", color: "#00ff00" }, { id: "x", name: "坏色", color: "red;background:url(x)" }];
    const rows = [{ id: "a", roleId: "erp", roleName: "别名" }, { id: "b", roleName: "运维" }, { id: "c", roleName: "坏色" }, { id: "d" }];
    const out = withRowRoleColors(rows, roles);
    expect(out.map((r) => r.roleColor)).toEqual(["#ab12cd", "#00ff00", undefined, undefined]);
    expect(out.filter((r) => !r.roleColor).every((r) => !("roleColor" in r))).toBe(true);   // 查不到就不带这个键
    // 与看板 who.color 一致
    const cards = withRoleColors(projectWorkItems([{ ...RECENT[0], roleId: "erp", roleName: "别名" }], null, [], { since: 0, seen: {} }, NOW), roles);
    expect(cards[0]?.who.color).toBe(out[0].roleColor);
    expect(withRowRoleColors(rows, [])).toBe(rows);   // 一个色都没有：原样返回
  });
});

afterEach(() => { ord = 0; });

// 评审第 5 条：看板投影成本——便宜签名挡住无变化的 tick、publish 单飞、asks 限条数；顺带量一下 300 个会话的耗时
describe("看板投影成本", () => {
  test("便宜签名：输入文件不动就不变，动了就变；30s 时间桶兜底", async () => {
    const { workInputsSignature } = await import("./work-items.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-work-sig-"));
    try {
      const a = await workInputsSignature(root, NOW), b = await workInputsSignature(root, NOW + 1_000);
      expect(b).toBe(a);
      writeFileSync(join(root, "tasks.json"), "[]");
      const c = await workInputsSignature(root, NOW);
      expect(c).not.toBe(a);
      expect(await workInputsSignature(root, NOW + 31_000)).not.toBe(c);
      writeFileSync(join(root, "session-input-queue.json"), "{}");
      expect(await workInputsSignature(root, NOW)).not.toBe(c);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("publish 单飞：并发十次只算一份 + 期间有变化补算一次；tick 签名没变不重算", async () => {
    const W = await import("./work-items.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-work-tick-"));
    const sent: unknown[] = [];
    W.resetWorkPublishForTest();
    W.workTickEnv.root = root; W.workTickEnv.now = () => NOW;
    W.setWorkBroadcaster((p) => sent.push(p), () => true);
    try {
      await Promise.all(Array.from({ length: 10 }, () => W.__workPublish()));
      expect(W.workPublishStats.maxConcurrent).toBe(1);
      expect(W.workPublishStats.runs).toBeLessThanOrEqual(2);
      expect(sent.length).toBe(1);   // 两次算出来一样：只推一次
      const runs = W.workPublishStats.runs;
      await W.__workTick(); await W.__workTick();
      expect(W.workPublishStats.runs).toBe(runs);   // 签名没变：不重算
      writeFileSync(join(root, "work-items.json"), "{}");
      await W.__workTick();
      expect(W.workPublishStats.runs).toBe(runs + 1);
    } finally { W.setWorkBroadcaster(() => {}, () => false); W.resetWorkPublishForTest(); rmSync(root, { recursive: true, force: true }); }
  });
  test("asks 只取最近 50 条 user 消息，线程编号靠 asksBefore 保持稳定；300 个会话的投影耗时", async () => {
    const { SessionIndexStore, ASKS_LIMIT } = await import("./session-index.ts");
    const { askCount, splitThreads: split } = await import("./work-items.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-work-bench-"));
    const store = new SessionIndexStore(join(root, "sessions.sqlite"));
    try {
      const SESSIONS = 300, PER = 400;   // 每个会话 400 条消息（一半是人的问）
      const t0 = performance.now();
      for (let i = 0; i < SESSIONS; i++) {
        const msgs = Array.from({ length: PER }, (_, j) => ({ role: j % 2 ? "assistant" : "user", text: j % 2 ? `答复 ${j} ${"x".repeat(300)}` : j === 2 ? "/compact" : `第 ${j} 问 ${"y".repeat(300)}`, ts: iso(NOW - (PER - j) * 60_000) }));
        store.upsert({ key: `runner:s${i}`, kind: "runner", sessionId: `s${i}`, taskId: `t${i}`, providerId: "claude", signature: "x", source: "", msgs: PER, userMsgs: PER / 2, lastText: "", lastRole: "assistant", lastAt: NOW, turn: "", pending: [] }, msgs as any);
      }
      const build = performance.now() - t0;
      const c = store.conversation("runner:s0", 200);
      expect(c.asks.length).toBe(ASKS_LIMIT);
      expect(c.asksBefore).toBe(PER / 2 - ASKS_LIMIT - 1);   // 窗口前 150 条 user 里有一条 /compact 不算
      expect(askCount(c)).toBe(PER / 2 - 1);
      const th = split(c);
      expect(th.at(-1)!.n).toBe(PER / 2 - 1);   // 最后一问的编号 = 全部的问数，和不限条数时一样
      const t1 = performance.now();
      for (let i = 0; i < 100; i++) store.conversation(`runner:s${i}`, 200);   // 看板一次最多读 100 个会话
      const convoMs = performance.now() - t1;
      const rows = Array.from({ length: SESSIONS }, (_, i) => row({ id: `t${i}`, title: `任务 ${i}`, lastAt: NOW - i * 1000, kind: i % 10 ? undefined : "role-main", convo: i < 100 ? store.conversation(`runner:s${i}`, 200) : undefined }));
      const t2 = performance.now();
      const items = projectWorkItems(rows, null, null, { since: 0, seen: {} }, NOW);
      const projectMs = performance.now() - t2;
      expect(items.length).toBeGreaterThan(0);
      console.log(`[bench work-items] 300 会话×400 条入库 ${build.toFixed(0)}ms；100 个会话 conversation() ${convoMs.toFixed(1)}ms；projectWorkItems(300 行) ${projectMs.toFixed(1)}ms → ${items.length} 张卡`);
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  }, 60_000);
});

// ---- W6 信息规则：标题行 headline、家族归并 family（web/DESIGN.md 第 10 节） ----
describe("标题行（workHeadline）", () => {
  const one = (o: any, st: any = null) => projectWorkItems([row({ id: "h1", lastAt: NOW - H, ...o })], st, null, { since: 0, seen: {} }, NOW)[0];
  test("task：模型起的 title 存在且不是原话 → 用它；没有模型 title（/api/dev/recent 拿原话截 80 字顶上）→ 原话第一子句", () => {
    expect(one({ title: "客户列表分页", task: "给客户列表加分页，前端也要改" })).toMatchObject({ title: "给客户列表加分页，前端也要改", headline: "客户列表分页" });
    expect(one({ title: "给客户列表加分页，前端也要改", task: "给客户列表加分页，前端也要改" }).headline).toBe("给客户列表加分页");
    const long = "修复登录页在 Safari 下的闪烁问题。" + "背景：".padEnd(100, "细");
    expect(one({ title: long.slice(0, 80), task: long }).headline).toBe("修复登录页在 Safari 下的闪烁问题");   // 80 字前缀 = 原话的截断，不算模型 title
    expect(one({ title: "add paging", task: "Add  paging" }).headline).toBe("Add paging");                   // 只差大小写 / 空白：也是原话本身
    expect(one({ title: "Order stats", task: "" }).headline).toBe("Order stats");                            // 原话空：title 本身就是模型 title
  });
  test("task：主助手派的原话 > 模型 title 判「是不是原话」也按最终 title 比", () => {
    const st = { messages: [{ id: "u", role: "user", text: "改一下日报编号，别的不动", ts: iso(NOW - H) }, { id: "a", role: "assistant", replyTo: "u", text: "交给", ts: iso(NOW - H), dispatch: { taskId: "h1" } }] };
    expect(one({ title: "Renumber digest", task: "模型改写的指令", modelInput: true }, st)).toMatchObject({ title: "改一下日报编号，别的不动", headline: "改一下日报编号" });   // 原话中文、模型 title 英文：标题行跟原话同一种语言
    expect(one({ title: "Renumber digest", task: "renumber the digest ids, nothing else", modelInput: false }, null)).toMatchObject({ headline: "Renumber digest" });   // 原话也是英文才用模型 title
  });
  test("24 字截断（按码点）、结尾标点去掉；半角逗号 / 句号只在句尾或后跟空白时断句；纯拉丁按词截到 ≤ 40 字符", () => {
    const thirty = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";
    expect(one({ title: thirty, task: thirty }).headline).toBe(thirty.slice(0, 24));
    expect(one({ title: "快点改好吧！！！", task: "快点改好吧！！！" }).headline).toBe("快点改好吧");
    expect(one({ title: "Fix bug, then deploy", task: "Fix bug, then deploy" }).headline).toBe("Fix bug");
    expect(one({ title: "v1.2 release notes for 1,000 users", task: "v1.2 release notes for 1,000 users" }).headline).toBe("v1.2 release notes for 1,000 users");   // 拉丁 34 字符 ≤ 40，整句
    expect(one({ title: "Add a multiply function with tests and docs for the sandbox", task: "" }).headline).toBe("Add a multiply function with tests and");   // 拉丁超 40：按词截，不劈开单词
    expect(one({ title: "🚀".repeat(30), task: "🚀".repeat(30) }).headline).toBe("🚀".repeat(24));
    expect(one({ title: "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十", task: "" }).headline).toBe("一二三四五六七八九十一二三四五六七八九十一二三四");   // 模型 title 也截 24
  });
  test("thread：那一问的第一子句；ask：问题第一子句；pr：PR 标题按语言截（中文 24 字 / 拉丁 40 字符按词）", () => {
    ord = 0;
    const msgs = [m("user", "查一下 3 号的订单", 5), m("assistant", "12 单", 4.9), m("user", "那退款的呢，也查一下", 3), m("assistant", "2 单", 2.9)];
    const th = projectWorkItems([row({ id: "t9", kind: "role-main", title: "Order stats", task: "主会话", lastAt: NOW - 0.5 * H, convo: convoOf(msgs) })], null, null, { since: 0, seen: {} }, NOW);
    expect(th.map((x) => [x.id, x.headline])).toEqual([["t9#2", "那退款的呢"], ["t9#1", "查一下 3 号的订单"]]);   // 第一条线程也不用模型 title
    // 派出去的任务被追问过：一张卡，headline 留派发原话
    const one = projectWorkItems([row({ id: "t9b", title: "Order stats", task: "查一下 3 号的订单", lastAt: NOW - 0.5 * H, convo: convoOf(msgs) })], null, null, { since: 0, seen: {} }, NOW);
    expect(one.map((x) => [x.id, x.headline])).toEqual([["t9b", "查一下 3 号的订单"]]);
    const asks = projectWorkItems([], { messages: [{ id: "u9", role: "user", text: "查一下周末的巡检。顺便看日志", ts: iso(NOW - H) }, { id: "a9", role: "assistant", replyTo: "u9", text: "好", ts: iso(NOW - H) }] }, null, { since: 0, seen: {} }, NOW);
    expect(asks[0]).toMatchObject({ kind: "ask", title: "查一下周末的巡检。顺便看日志", headline: "查一下周末的巡检" });
    const prs = projectWorkItems([], null, [{ repo: "o/r", number: 1, title: "Allow CORS for the admin dashboard endpoints", updatedAt: iso(NOW - H), bucket: "review" }], { since: 0, seen: {} }, NOW);
    expect(prs[0]).toMatchObject({ kind: "pr", headline: "Allow CORS for the admin dashboard" });
  });
  test("投影里每张卡都有 headline（必填）", () => {
    for (const it of projectWorkItems(RECENT, ASSISTANT, null, { since: NOW - 10 * H, seen: {} }, NOW)) expect(typeof it.headline).toBe("string");
  });
});

describe("家族归并（withFamilies）", () => {
  const { normalizeAsk, withFamilies, diffWorkItems } = require("./work-items.ts") as typeof import("./work-items.ts");
  const dup = (id: string, startH: number, o: any = {}) => row({ id, title: "加分页", task: "给客户列表加分页", startedAt: iso(NOW - startH * H), lastAt: NOW - startH * H + 10 * 60_000, ...o });
  const famOf = (items: any[]) => Object.fromEntries(items.filter((x) => x.family).map((x) => [x.id, x.family]));
  test("规范化：去空白、全半角统一、小写", () => {
    expect(normalizeAsk("给客户列表 加分页。")).toBe(normalizeAsk("给客户列表加分页."));
    expect(normalizeAsk("Fix，Bug！（urgent）")).toBe("fix,bug!(urgent)");
    expect(normalizeAsk("「A」 vs “a”")).toBe("\"a\"vs\"a\"");
  });
  test("同项目、同原话、startedAt 相差 ≤ 24h 的 task 归一族；超过 24h 另起一族；别的项目不算；单独一条不带 family", () => {
    const items = projectWorkItems([
      dup("a", 1, { task: "给客户列表加分页！" }), dup("b", 5, { task: "给客户列表加分页!" }), dup("c", 20, { task: "给客户列表 加 分 页 ！" }),   // 同族（锚在最早的 c：a、b 都在它 24h 内）
      dup("d", 50, { task: "给客户列表加分页！" }),            // 离 c 30h：单独一条
      dup("e", 2, { project: "other" }),                   // 别的项目
      dup("f", 3, { task: "给客户列表加分页并写测试" }),       // 不同原话
    ], null, null, { since: 0, seen: {} }, NOW);
    const fam = famOf(items);
    expect(Object.keys(fam).sort()).toEqual(["a", "b", "c"]);
    expect(fam.a).toEqual({ key: fam.a.key, count: 3, ids: ["a", "b", "c"], latest: true });   // ids 按 lastAt 倒序；同列（都是 done）取最新的 a 当代表
    expect(fam.b).toEqual({ ...fam.a, latest: false });
    expect(fam.c).toEqual({ ...fam.a, latest: false });
    expect(fam.a.key).toMatch(/^fam:/);
    for (const id of ["d", "e", "f"]) expect("family" in items.find((x) => x.id === id)!).toBe(false);
  });
  test("24h 窗口锚在族首：第一条起 24h 内的都归进来，再往后另起一族（不无限链接）", () => {
    const items = projectWorkItems([dup("a", 60), dup("b", 40), dup("c", 30), dup("d", 10)], null, null, { since: 0, seen: {} }, NOW);
    const fam = famOf(items);
    expect(fam.a.ids).toEqual(["b", "a"]);        // a 起 24h：b（+20h）进、c（+30h）不进——哪怕 c 离 b 只有 10h
    expect(fam.c.ids).toEqual(["d", "c"]);        // c 另起一族，d（+20h）进
    expect(fam.a.key).not.toBe(fam.c.key);
  });
  test("代表条：列优先 needs-you > running > done，再按 lastAt 最新；columns 只数代表条", () => {
    const items = projectWorkItems([
      dup("done-new", 1),                                                                  // done，最新
      dup("run", 3, { runnerState: { pending: [], turn: "running" } }),                     // running
      dup("ask", 6, { runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } }),  // needs-you，最旧
      dup("done-old", 9),
    ], null, null, { since: 0, seen: {} }, NOW);
    const fam = famOf(items);
    expect(Object.entries(fam).filter(([, f]) => (f as any).latest).map(([id]) => id)).toEqual(["ask"]);
    expect(fam.ask.ids).toEqual(["done-new", "run", "ask", "done-old"]);
    expect(workColumns(items)).toEqual({ "needs-you": 1, running: 0, done: 0 });   // 四张卡只算代表那一张
    // 代表条看过了也不算；非代表条不论看没看过都不算
    expect(workColumns(items.map((x) => x.id === "ask" ? { ...x, seen: true } : x))).toEqual({ "needs-you": 0, running: 0, done: 0 });
    // 没有 needs-you 时 running 当代表
    const items2 = projectWorkItems([dup("done-new", 1), dup("run", 3, { runnerState: { pending: [], turn: "running" } })], null, null, { since: 0, seen: {} }, NOW);
    expect(famOf(items2).run.latest).toBe(true);
    expect(workColumns(items2)).toEqual({ "needs-you": 0, running: 1, done: 0 });
  });
  test("只有 task 归并：thread / ask / pr 同文也不归；没有 startedAt 的 task 不参与", () => {
    ord = 0;
    const msgs = [m("user", "加分页", 5), m("assistant", "好", 4.9), m("user", "加分页", 3), m("assistant", "好", 2.9)];
    const th = projectWorkItems([row({ id: "t", kind: "role-main", title: "x", task: "主会话", lastAt: NOW - H, convo: convoOf(msgs) })], null, null, { since: 0, seen: {} }, NOW);
    expect(th.map((x) => x.kind)).toEqual(["thread", "thread"]);
    expect(th.some((x) => x.family)).toBe(false);
    const asks = projectWorkItems([], { messages: [
      { id: "u1", role: "user", text: "巡检", ts: iso(NOW - H) }, { id: "a1", role: "assistant", replyTo: "u1", text: "好", ts: iso(NOW - H) },
      { id: "u2", role: "user", text: "巡检", ts: iso(NOW - 2 * H) }, { id: "a2", role: "assistant", replyTo: "u2", text: "好", ts: iso(NOW - 2 * H) }] }, null, { since: 0, seen: {} }, NOW);
    expect(asks.length).toBe(2); expect(asks.some((x) => x.family)).toBe(false);
    const prs = projectWorkItems([], null, [1, 2].map((n) => ({ repo: "o/r", number: n, title: "Same", updatedAt: iso(NOW - H), bucket: "review" })), { since: 0, seen: {} }, NOW);
    expect(prs.some((x) => x.family)).toBe(false);
    expect(withFamilies([dup("a", 1), dup("b", 2)].map((r) => ({ ...projectWorkItems([r], null, null, { since: 0, seen: {} }, NOW)[0], startedAt: undefined }))).some((x) => x.family)).toBe(false);
  });
  test("增量一致：族里新来一条，老成员的 family 变了（ids / count / latest）就一起重发；掉出窗口时留下的也重发", () => {
    const first = projectWorkItems([dup("a", 5)], null, null, { since: 0, seen: {} }, NOW);
    expect("family" in first[0]).toBe(false);
    const second = projectWorkItems([dup("a", 5), dup("b", 1)], null, null, { since: 0, seen: {} }, NOW);
    expect(diffWorkItems(first, second).changed.map((x) => x.id).sort()).toEqual(["a", "b"]);   // a 不是新卡，但 family 变了：重发
    const third = projectWorkItems([dup("a", 5), dup("b", 1), dup("c", 2, { runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } })], null, null, { since: 0, seen: {} }, NOW);
    const d = diffWorkItems(second, third);
    expect(d.changed.map((x) => x.id).sort()).toEqual(["a", "b", "c"]);   // 代表从 b 换成 c：b 的 latest 变了，a 的 ids 变了
    expect(d.changed.find((x) => x.id === "b")!.family!.latest).toBe(false);
    const back = diffWorkItems(third, second);
    expect(back).toMatchObject({ removed: ["c"] });
    expect(back.changed.map((x) => x.id).sort()).toEqual(["a", "b"]);   // c 走了：a、b 的 family 回到两条，重发
    // 族没变就不重发
    expect(diffWorkItems(third, third)).toEqual({ changed: [], removed: [] });
  });
  test("automated 来源标记原样透传：定时任务带 automated: true，人工派发不带（即使标题含巡检也不误判）", () => {
    const items = projectWorkItems([
      row({ id: "human-1", title: "定位Offer巡检失败", task: "排查这条生产错误原因", lastAt: NOW - H }),
      row({ id: "auto-1", title: "整理每日记忆", task: "【定时职责】每日增量整理", automated: true, lastAt: NOW - 2 * H }),
    ], null, null, { since: 0, seen: {} }, NOW);
    expect(items.find((x) => x.id === "human-1")?.automated).toBeUndefined();
    expect(items.find((x) => x.id === "auto-1")?.automated).toBe(true);
  });

  test("TIS.ME 未派工事卡：archivedThreads 移出活跃看板（与任务归档同口径）；control.active 透出在跑；已派工卡在原卡追问处于在途/待答时补出 as: 卡不漏报", () => {
    const state = {
      archivedThreads: { uDone: iso(NOW - H + 5_000) },
      control: { active: { messageId: "uRun", waiting: false }, queued: [] },
      messages: [
        { id: "uDone", role: "user", text: "先讨论下方案边界", ts: iso(NOW - H) },
        { id: "aDone", role: "assistant", replyTo: "uDone", text: "建议走双栏专注模式", ts: iso(NOW - H + 1_000) },
        { id: "uRun", role: "user", text: "帮我摸底各角色现状", ts: iso(NOW - 10 * 60_000) },
        { id: "uDispatched", role: "user", text: "重构侧栏", ts: iso(NOW - 2 * H) },
        { id: "aDispatched", role: "assistant", replyTo: "uDispatched", text: "已派工", ts: iso(NOW - 2 * H + 1_000), dispatch: { taskId: "t-done", mode: "new" as const } },
        { id: "uFollowAsk", role: "user", threadId: "uDispatched", text: "再补个细节怎么定？", ts: iso(NOW - 5 * 60_000) },
        { id: "aFollowAsk", role: "assistant", replyTo: "uFollowAsk", threadId: "uDispatched", text: "请确认", ts: iso(NOW - 4 * 60_000), askUser: { id: "ask-2" } },
      ],
    };
    const items = projectWorkItems([row({ id: "t-done", title: "重构侧栏", lastAt: NOW - 2 * H + 10_000 })], state, null, { since: 0, seen: {} }, NOW);
    const byId = Object.fromEntries(items.map((x) => [x.id, x]));
    expect(byId["as:uDone"]).toBeUndefined();
    expect(byId["as:uRun"]).toMatchObject({ column: "running", reason: "本轮正在处理", fromAssistant: true });
    expect(byId["as:uDispatched"]).toMatchObject({ column: "needs-you", reason: "等你回答", fromAssistant: true });
    expect(byId["t-done"]?.fromAssistant).toBe(true);
  });

  test("fromAssistant 精准识别：仅命中 TIS.ME 事卡与派发/关联任务，严格排除角色直聊、外部接管、协作子任务与自动例行任务", () => {
    const originCtx = buildAssistantOriginContext({
      assistant: {
        messages: [
          { id: "u1", role: "user", text: "改一下登录", ts: iso(NOW - H) },
          { id: "a1", role: "assistant", replyTo: "u1", text: "已交给角色", ts: iso(NOW - H), dispatch: { taskId: "t-simple", mode: "new" } },
          { id: "u2", role: "user", text: "建新角色并交办", ts: iso(NOW - H) },
          { id: "a2", role: "assistant", replyTo: "u2", text: "已交办", ts: iso(NOW - H), roleProposal: { status: "dispatched", dispatch: true, taskId: "t-proposal" } },
          { id: "a3", role: "assistant", replyTo: "u1", text: "追加", ts: iso(NOW - H), dispatch: { taskId: "t-adopted", mode: "follow" } },
        ],
      },
      ledger: [
        { id: "mreq-org-1", mainTaskId: "org-main-1", kind: "start", userMsgId: "u-org" } as any,
        { id: "mreq-role-legacy", mainTaskId: "role-main-legacy", taskId: "t-v3-role", kind: "start" } as any,
        { id: "del-sub-1", mainTaskId: "t-simple", taskId: "t-delegated", delegationPurpose: "work" } as any,
      ],
      orgTaskIds: new Set(["org-main-1"]),
    });

    expect(classifyTaskAssistantOrigin({ id: "t-org-inflight", mainRequestId: "mreq-org-1" }, {}, originCtx)).toEqual({ fromAssistant: true, excluded: false });
    expect(classifyTaskAssistantOrigin({ id: "t-simple" }, {}, originCtx)).toEqual({ fromAssistant: true, excluded: false });
    expect(classifyTaskAssistantOrigin({ id: "t-proposal" }, {}, originCtx)).toEqual({ fromAssistant: true, excluded: false });

    // 明确排除：普通人工直派、历史 role-main 派发、role-main 自身、外部接管会话、分叉会话、协作子任务、自动例行任务
    expect(classifyTaskAssistantOrigin({ id: "t-direct-modal" }, {}, originCtx)).toEqual({ fromAssistant: false, excluded: false });
    expect(classifyTaskAssistantOrigin({ id: "t-v3-role", mainRequestId: "mreq-role-legacy" }, {}, originCtx)).toEqual({ fromAssistant: false, excluded: false });
    expect(classifyTaskAssistantOrigin({ id: "role-main-legacy", kind: "role-main" }, {}, originCtx)).toEqual({ fromAssistant: false, excluded: true });
    expect(classifyTaskAssistantOrigin({ id: "t-adopted", kind: "adopted" }, { sessionSource: "adopted" }, originCtx)).toEqual({ fromAssistant: false, excluded: true });
    expect(classifyTaskAssistantOrigin({ id: "t-adopted-cc", task: "接管会话：修复线上问题" }, { sessionSource: "adopted" }, originCtx)).toEqual({ fromAssistant: false, excluded: true });
    expect(classifyTaskAssistantOrigin({ id: "t-fork", kind: "forked" }, { sessionFork: { originSessionId: "s0" } }, originCtx)).toEqual({ fromAssistant: false, excluded: true });
    expect(classifyTaskAssistantOrigin({ id: "t-delegated", mainRequestId: "del-sub-1", delegation: { parentTaskId: "t-simple" } }, {}, originCtx)).toEqual({ fromAssistant: false, excluded: true });
    expect(classifyTaskAssistantOrigin({ id: "t-auto", mainRequestId: "mreq-org-1" }, { automated: true }, originCtx)).toEqual({ fromAssistant: false, excluded: true });

    // projectWorkItems 投影一致性校验
    const projected = projectWorkItems(
      [
        row({ id: "t-from-tis", title: "阿柴跟进任务", fromAssistant: true, lastAt: NOW - H }),
        row({ id: "t-direct", title: "直派角色任务", lastAt: NOW - H }),
        row({ id: "t-adopted", title: "接管外部会话", task: "接管 agy：排查问题", nonAssistant: true, lastAt: NOW - H }),
        row({ id: "t-auto", title: "每日巡检", automated: true, lastAt: NOW - H }),
      ],
      {
        messages: [
          { id: "u-ask", role: "user", text: "帮我盯一下发布节奏", ts: iso(NOW - H) },
          { id: "a-ask", role: "assistant", replyTo: "u-ask", text: "好的", ts: iso(NOW - H) },
          { id: "u-adopt", role: "user", text: "给接管会话补一句", ts: iso(NOW - H) },
          { id: "a-try-adopt", role: "assistant", replyTo: "u-adopt", text: "追加", ts: iso(NOW - H), dispatch: { taskId: "t-adopted", mode: "follow" } },
        ],
      },
      [{ repo: "o/r", number: 1, title: "PR 1", updatedAt: iso(NOW - H), bucket: "review" }],
      { since: 0, seen: {} },
      NOW,
    );
    const pById = Object.fromEntries(projected.map((x) => [x.id, x]));
    expect(pById["as:u-ask"]?.fromAssistant).toBe(true);
    expect(pById["t-from-tis"]?.fromAssistant).toBe(true);
    expect(pById["t-direct"]?.fromAssistant).toBeUndefined();
    expect(pById["t-adopted"]?.fromAssistant).toBeUndefined();
    expect(pById["t-auto"]?.fromAssistant).toBeUndefined();
    expect(pById["pr:o/r#1"]?.fromAssistant).toBeUndefined();
  });

  test("协作室投影：waiting_human 归入活跃待看（column=done, seen=false）不再抢占暖色审批位；ready_to_deliver / halted 保持 needs-you", () => {
    const baseRoom = {
      id: "rm-20261206-fbc818",
      title: "ownward主动提示更新",
      goal: "出自动更新方案",
      scope: "private" as const,
      project: "internal",
      repoDir: "/tmp/internal",
      stage: "dev" as const,
      status: "waiting_human" as const,
      deliveryPolicy: "gated" as const,
      autoShipAfterQa: false,
      participants: [{ seat: "dev" as const, roleId: "owner-internal", roleName: "ownward Owner", mode: "rw" as const, taskId: "20261206-lj1h", status: "done" as const }],
      activeSeat: null,
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" as const }],
      createdAt: "2026-12-06T10:03:33.827Z",
      updatedAt: "2026-12-06T10:08:11.860Z",
      createdBy: "human" as const,
      summary: "已输出设计方案",
    };

    const unread = projectRoomCard(baseRoom, [], 0);
    expect(unread.column).toBe("done");
    expect(unread.seen).toBe(false);
    expect(unread.fresh).toBe(true);
    expect(unread.reason).toBe("等待你继续指示");
    expect(unread.nodes.find((n) => n.stage === "dev")?.state).toBe("waiting");

    const read = projectRoomCard(baseRoom, [], Date.parse("2026-12-06T10:09:00.000Z"));
    expect(read.column).toBe("done");
    expect(read.seen).toBe(true);
    expect(read.fresh).toBe(false);

    // ready_to_deliver / halted 即使 seenAt 更新也保持 needs-you（硬阻塞不可仅靠已读消掉）
    const deliver = projectRoomCard({ ...baseRoom, stage: "deliver", status: "ready_to_deliver" }, [], Date.parse("2026-12-06T12:00:00.000Z"));
    expect(deliver.column).toBe("needs-you");
    expect(deliver.seen).toBe(false);
    expect(deliver.nodes.find((n) => n.stage === "deliver")?.state).toBe("waiting");

    const halted = projectRoomCard({ ...baseRoom, status: "halted", lastError: "连续打回触发熔断" }, [], Date.parse("2026-12-06T12:00:00.000Z"));
    expect(halted.column).toBe("needs-you");
    expect(halted.failed).toBe(true);
    expect(halted.seen).toBe(false);
  });

  test("手动标为未读、真实未读计数、/compact 不误触发未读与一键全部已读安全边界", async () => {
    const { summarizeMessages } = await import("./session-index.ts");
    const { withCollaboration } = await import("./collaboration-view.ts");
    const root = mkdtempSync(join(tmpdir(), "ownward-unread-store-"));
    try {
      // 1) /compact 维护轮不推进 lastAt，也不增加 countUnreadConvoTurns
      const t1 = NOW - 4 * H, t2 = NOW - 3 * H, t3 = NOW - 2 * H, tCompact = NOW - 10 * 60_000;
      const summary = summarizeMessages([
        { role: "user", text: "第一问", ts: iso(t1) },
        { role: "assistant", text: "第一答", ts: iso(t2) },
        { role: "system", name: "compact", text: "系统自动压缩上下文", ts: iso(tCompact) },
      ]);
      expect(summary.lastAt).toBe(t2);

      const multiConvo = convoOf([
        { ord: 0, role: "user", text: "第一问", ts: iso(t1) },
        { ord: 1, role: "assistant", text: "第一答", ts: iso(t1 + 60_000) },
        { ord: 2, role: "user", text: "第二问", ts: iso(t2) },
        { ord: 3, role: "assistant", text: "第二答", ts: iso(t2 + 60_000) },
        { ord: 4, role: "user", text: "第三问", ts: iso(t3) },
        { ord: 5, role: "assistant", text: "第三答", ts: iso(t3 + 60_000) },
        { ord: 6, role: "user", text: "/compact", ts: iso(tCompact - 1_000) },
        { ord: 7, role: "assistant", text: "已压缩", ts: iso(tCompact) },
      ]);
      // 之前读到第一答，后续有 2 轮实质回复 + 1 轮 /compact → 真实未读计数为 2（不含 /compact）
      expect(countUnreadConvoTurns(multiConvo, t1 + 60_000)).toBe(2);
      // 已读到第三答，后续只有 /compact → 真实未读计数为 undefined（不误触发未读）
      expect(countUnreadConvoTurns(multiConvo, t3 + 60_000)).toBeUndefined();

      // 2) 多轮任务带真实 unreadCount；单轮任务不伪造 unreadCount；手动标未读保留历史水位且不伪造旧轮计数
      const oldTask = row({ id: "old-5d", title: "五天前任务", lastAt: NOW - 5 * 24 * H });
      const multiTask = row({ id: "multi-1", title: "多轮任务", lastAt: t3 + 60_000, userMsgs: 3, convo: multiConvo });
      const singleTask = row({ id: "single-1", title: "单轮任务", lastAt: NOW - H });
      const needTask = row({ id: "need-1", title: "待批准任务", lastAt: NOW - H, runnerState: { pending: [{ toolName: "Bash" }], turn: "running" } });
      const failFresh = row({ id: "fail-1", title: "刚失败任务", lastAt: NOW - H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } });
      const failAged = row({ id: "fail-old", title: "昨天失败任务", lastAt: NOW - 30 * H, status: "exited", exitCode: 1, runnerState: { pending: [], turn: "" } });
      const autoTask = row({ id: "auto-1", title: "每日例行", automated: true, lastAt: NOW - H });

      const initStore = { since: NOW - 10 * 24 * H, seen: { "multi-1": t1 + 60_000, "old-5d": NOW - 5 * 24 * H } };
      const initial = projectWorkItems([oldTask, multiTask, singleTask, needTask, failFresh, failAged, autoTask], null, null, initStore, NOW);
      const initById = Object.fromEntries(initial.map((x) => [x.id, x]));
      expect(initById["old-5d"]).toBeUndefined(); // 超 3 天已读不在看板窗口
      expect(initById["multi-1"]).toMatchObject({ seen: false, unreadCount: 2 });
      expect(initById["single-1"]?.seen).toBe(false);
      expect(initById["single-1"]?.unreadCount).toBeUndefined(); // 单轮不伪造数字

      // 3) 手动标为未读：持久化落盘 + 超过 3 天历史任务重新浮现且不伪造 unreadCount
      const unreadRes = markUnread(initStore, new Set(["old-5d", "multi-1"]), ["old-5d", "multi-1", "missing-id"], NOW);
      expect(unreadRes.marked).toEqual(["old-5d", "multi-1"]);
      expect(unreadRes.missing).toEqual(["missing-id"]);
      saveSeenStore(unreadRes.store, root);
      const reloaded = loadSeenStore(root, NOW);
      expect(reloaded.unread).toEqual({ "old-5d": NOW, "multi-1": NOW });
      expect(reloaded.seen["multi-1"]).toBe(t1 + 60_000); // 保留原 seen 水位

      const afterManual = projectWorkItems([oldTask, multiTask, singleTask, needTask, failFresh, failAged, autoTask], null, null, reloaded, NOW);
      const manualById = Object.fromEntries(afterManual.map((x) => [x.id, x]));
      expect(manualById["old-5d"]).toMatchObject({ seen: false, fresh: true, manualUnread: true });
      expect(manualById["old-5d"]?.unreadCount).toBeUndefined();
      expect(manualById["multi-1"]).toMatchObject({ seen: false, manualUnread: true });
      expect(manualById["multi-1"]?.unreadCount).toBeUndefined(); // 手动标未读后 watermark=NOW，不把旧轮次当新未读数

      // 协作任务同样尊重 store.unread
      const collabOut = withCollaboration(
        [manualById["old-5d"]!],
        [{ id: "old-5d", title: "父", task: "父", project: "p", projectDir: "/p", branch: "b", startedAt: iso(NOW - 5 * 24 * H), endedAt: iso(NOW - 5 * 24 * H), status: "exited", exitCode: 0 } as any,
          { id: "sub-1", title: "子", task: "子", project: "p", projectDir: "/p", branch: "b", startedAt: iso(NOW - 5 * 24 * H), endedAt: iso(NOW - 5 * 24 * H), status: "exited", exitCode: 0, delegation: { parentTaskId: "old-5d", rootTaskId: "old-5d", purpose: "work" } } as any],
        [],
        reloaded,
      );
      expect(collabOut[0]).toMatchObject({ seen: false, manualUnread: true });

      // 4) 一键「全部已读」：只清普通未读与手动未读，严格保留 needs-you、新鲜失败、老化失败与后台成功自动例行
      const allRes = markSeenAll(reloaded, afterManual, NOW);
      expect(allRes.marked.sort()).toEqual(["multi-1", "old-5d", "single-1"]);
      expect(allRes.preservedActionCount).toBe(3); // need-1 + fail-1 + fail-old
      const afterAll = projectWorkItems([oldTask, multiTask, singleTask, needTask, failFresh, failAged, autoTask], null, null, allRes.store, NOW);
      const afterById = Object.fromEntries(afterAll.map((x) => [x.id, x]));
      expect(afterById["single-1"]?.seen).toBe(true);
      expect(afterById["multi-1"]?.seen).toBe(true);
      expect(afterById["multi-1"]?.manualUnread).toBeUndefined();
      expect(afterById["need-1"]).toMatchObject({ column: "needs-you", seen: false });
      expect(afterById["fail-1"]).toMatchObject({ column: "needs-you", failed: true, seen: false });
      expect(afterById["fail-old"]).toMatchObject({ column: "done", failed: true, aged: "failure", seen: false });
      expect(afterById["auto-1"]?.seen).toBe(false); // 后台成功自动例行不受影响

      // 5) 协作室真实未读条数统计与手动未读清除
      expect(countUnreadRoomEvents([
        { id: "e1", ts: iso(t1), roomId: "r1", type: "human", actor: { kind: "human", name: "我" }, text: "开始" },
        { id: "e2", ts: iso(t2), roomId: "r1", type: "role_reply", actor: { kind: "role", name: "Dev" }, text: "方案 1" },
        { id: "e3", ts: iso(t3), roomId: "r1", type: "artifact_update", actor: { kind: "role", name: "QA" }, text: "验收完成" },
      ] as any, t1)).toBe(2);
      expect(clearManualUnread(["old-5d"], root)).toBe(true);
      expect(loadSeenStore(root, NOW).unread?.["old-5d"]).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("主动提醒事卡续聊并行派发多任务（≥2）：继承续聊轮用户原话、以 as:<key> 为父行折叠子任务、单任务维持扁平、顶栏事卡计数按归并", () => {
    const prompt = "看下四个仓库的未提交代码和未推提交都是啥，看看是不是已经过时了";
    const st = {
      messages: [
        { id: "mxkjlpvh-kze7h", role: "assistant", ts: iso(NOW - 20 * H), text: "### 🧹 Git 清理提醒：4 个仓库未提交/未推送 · 1 个残留 Worktree" },
        { id: "u-follow", role: "user", ts: iso(NOW - 0.5 * H), threadId: "mxkjlpvh-kze7h", text: prompt },
        { id: "d-1", role: "assistant", ts: iso(NOW - 0.49 * H), replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "已派发 4 个项目核查", dispatch: { taskId: "t-ui3e", mode: "new" as const } },
        { id: "d-2", role: "assistant", ts: iso(NOW - 0.49 * H), replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "交给 ownward Owner 了", dispatch: { taskId: "t-jfws", mode: "new" as const } },
        { id: "d-3", role: "assistant", ts: iso(NOW - 0.49 * H), replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "交给 Billing Owner 了", dispatch: { taskId: "t-adaw", mode: "new" as const } },
        { id: "d-4", role: "assistant", ts: iso(NOW - 0.49 * H), replyTo: "u-follow", threadId: "mxkjlpvh-kze7h", text: "交给 Portal Owner 了", dispatch: { taskId: "t-6jt4", mode: "new" as const } },
        { id: "u-single", role: "user", ts: iso(NOW - 0.3 * H), text: "单独改一下配置" },
        { id: "d-single", role: "assistant", ts: iso(NOW - 0.29 * H), replyTo: "u-single", text: "已交给角色", dispatch: { taskId: "t-single", mode: "new" as const } },
      ],
    };
    const idx = assistantIndex(st);
    for (const id of ["t-ui3e", "t-jfws", "t-adaw", "t-6jt4"]) {
      expect(idx.get(id)?.ask).toBe(prompt);
    }

    const rows: WorkSourceRow[] = [
      row({ id: "t-ui3e", project: "erp", roleName: "ERP Owner", title: "核查本地改动与分支", task: "只读核查仓库1", modelInput: true, status: "exited", exitCode: 0, lastAt: NOW - 0.4 * H }),
      row({ id: "t-jfws", project: "internal", roleName: "ownward Owner", title: "核查仓库遗留状态", task: "只读核查仓库2", modelInput: true, status: "exited", exitCode: 0, lastAt: NOW - 0.42 * H }),
      row({ id: "t-adaw", project: "internal", roleName: "Billing Owner", title: "核查分支与文件清理条件", task: "只读核查仓库3", modelInput: true, status: "running", runnerState: { pending: [], turn: "running" }, lastAt: NOW - 0.38 * H }),
      row({ id: "t-6jt4", project: "portal", roleName: "Portal Owner", title: "排查未提交改动与工作树", task: "只读核查仓库4", modelInput: true, status: "exited", exitCode: 0, lastAt: NOW - 0.41 * H }),
      row({ id: "t-single", project: "internal", roleName: "ownward Owner", title: "改配置", task: "单独改一下配置", modelInput: true, status: "exited", exitCode: 0, lastAt: NOW - 0.2 * H }),
    ];

    const items = projectWorkItems(rows, st, null, { since: 0, seen: {} }, NOW);
    const byId = Object.fromEntries(items.map((x) => [x.id, x]));

    // 多派发（4 任务）生成 as:mxkjlpvh-kze7h 父行，4 个子任务挂载 rootTaskId="as:mxkjlpvh-kze7h" 且不被误归并成重复家族
    expect(byId["as:mxkjlpvh-kze7h"]).toMatchObject({
      kind: "ask",
      fromAssistant: true,
      column: "running",
      reason: "等待 1 项协作回报",
      collaboration: { rootTaskId: "as:mxkjlpvh-kze7h", total: 5, running: 1, reported: 3, ownColumn: "done" },
    });
    for (const id of ["t-ui3e", "t-jfws", "t-adaw", "t-6jt4"]) {
      expect(byId[id]?.title).toBe(prompt);
      expect(byId[id]?.collaboration?.rootTaskId).toBe("as:mxkjlpvh-kze7h");
      expect(byId[id]?.family).toBeUndefined();
    }
    // 单任务派发仍维持扁平，不生成多余 as:u-single 父行
    expect(byId["as:u-single"]).toBeUndefined();
    expect(byId["t-single"]?.collaboration).toBeUndefined();

    // 顶栏事卡计数按归并：4 任务树算 1 张事卡 + 单任务卡 1 张 = 2 张（而非 5 张）
    expect(computeDeskActiveCount(items, st, rows)).toBe(2);
    // 三列计数同样按父行去重：1 项在跑（多派发树）+ 1 项待看（t-single）
    expect(workColumns(items)).toEqual({ "needs-you": 0, running: 1, done: 1 });

    // 任务详情反查所属主对话事卡及同轮兄弟任务
    const origin = assistantThreadOrigin("t-jfws", st, rows, items);
    expect(origin).toMatchObject({
      id: "as:mxkjlpvh-kze7h",
      threadId: "mxkjlpvh-kze7h",
    });
    expect(origin?.siblings.map((s) => s.taskId)).toEqual(["t-ui3e", "t-jfws", "t-adaw", "t-6jt4"]);
  });
});

test("单项执行衔接发起前文，排除后续排队、撤回、操作卡、其他话题与重复的原话", () => {
  const ts = new Date(NOW).toISOString();
  const messages: WorkAssistantMsg[] = [
    { id: "a", role: "user", text: "要不要改", ts },
    { id: "b", role: "assistant", replyTo: "a", text: "先看现状", ts },
    { id: "x", role: "user", text: "无关", ts },
    { id: "d", role: "user", threadId: "a", delivery: "withdrawn", text: "已撤回", ts },
    { id: "e", role: "assistant", replyTo: "a", text: "操作", ts, askUser: { id: "ask" } },
    { id: "f", role: "user", threadId: "a", text: "改吧", ts },
    { id: "g", role: "user", threadId: "a", text: "后续排队", ts },
    { id: "h", role: "assistant", replyTo: "f", text: "已派发", dispatch: { mode: "new", taskId: "t" }, ts },
  ];
  const history = (task: string) => assistantThreadOrigin("t", { messages }, [{ id: "t", task }], [])?.history;
  expect(history("落实方案")?.map(m => m.text)).toEqual(["要不要改", "先看现状", "改吧"]);
  expect(history("改吧")?.map(m => m.text)).toEqual(["要不要改", "先看现状"]);
  expect(Object.keys(history("落实方案")![0]!).sort()).toEqual(["role", "text", "ts"]);
  messages[7]!.dispatch!.mode = "follow";
  expect(history("落实方案")).toBeUndefined();
  messages[7]!.dispatch!.mode = "new";
  messages.push({ ...messages[7]!, id: "h2", dispatch: { mode: "new", taskId: "t2" } });
  expect(history("落实方案")).toBeUndefined();
});

test("工作列表按话题给出真实排队条数，运行与排队同时出现时不漏掉排队", () => {
  const ts = new Date(NOW).toISOString();
  const messages = ["a", "b", "c", "x"].map(id => ({ id, role: "user", text: id, ts, ...(["b", "c"].includes(id) ? { threadId: "a" } : {}) }));
  const st = { messages, busy: ["a", "b", "c", "x"], control: { active: { messageId: "a" }, queued: ["b", "c", "x"].map(messageId => ({ messageId })) } };
  const cards = projectWorkItems([], st, null, { since: 0, seen: {} }, NOW);
  expect(cards.find(c => c.id === "as:a")).toMatchObject({ column: "running", queuedCount: 2 });
  expect(cards.find(c => c.id === "as:x")).toMatchObject({ column: "running", queuedCount: 1 });
});

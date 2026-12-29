// fix2 工作区冒烟（happy-dom）：旧 web 有、新前端补上的九个接口——每个都断言请求路径与 body；
// 破坏性操作先页内确认（确认前一个请求都不发）；服务端拒绝（409 / 503 / 404）照实摆 msg（规则 9）。
// 这个文件往 globalThis 装了一整套 DOM，所以单独一个 bun 进程跑（文件名以 dom-smoke.test.ts 结尾）。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

/** 按路径给回包；没登记的回空 ok */
const replies: Record<string, { status: number; body: unknown }> = {
  "/api/providers/catalog": {
    status: 200,
    body: {
      claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
      codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
      codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" } } },
      pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: false },
    },
  },
};

const { h, render, act, click: rawClick, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=work",
  defaultReply: { ok: true, msg: "好了", items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" },
  fetch: ({ path }) => {
    const r = replies[path];
    return r ? jsonRes(r.body, r.status) : undefined;
  },
});

const flush = () => sleep(30);
const click = (el: Element | null) => rawClick(el, 30);
const posts = (path: string) => calls.filter((c) => c.url === path);
const item = (id: string, column: string, o: Record<string, unknown> = {}) => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "api-gateway Owner", project: "p" }, column, reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: Date.now() - 60_000, links: { sessionId: id }, seen: true, fresh: false, acts: [], ...o,
});
const mount = () => { const root = document.createElement("div"); document.body.appendChild(root); return root; };

test("抽屉任务页：飞行记录 POST /api/flight/open；PR 订阅退订先确认再 POST /api/tasks/unsubscribe {id,key}；链接走 safeUrl", async () => {
  const { tasks } = await import("../state.ts");
  const { TaskExtras } = await import("./gaps.tsx");
  tasks.value = [{ id: "t2", mode: "claude-bg", status: "running", flightState: "written" }];
  replies["/api/flight/open"] = { status: 404, body: { ok: false, msg: "还没有飞行记录（任务结束后自动生成）" } };
  const dev = { messages: [], turn: "idle", cwd: "/ws/p", extraDirs: ["/ws/extra"], threads: { keys: ["github:o/r#12"], inbox: 2 } };
  const root = mount();
  await act(() => render(h(TaskExtras, { dev, sessionId: "t2" }), root));
  expect(root.querySelector(".nx-threads a")?.getAttribute("href")).toBe("https://github.com/o/r/pull/12");
  expect(root.textContent).toContain("攒了 2 条 PR 动静");
  expect(root.textContent).toContain("+ /ws/extra");
  calls.length = 0;
  await click(root.querySelector('[data-key="flight"]'));
  expect(posts("/api/flight/open").map((c) => c.body)).toEqual([{ id: "t2" }]);
  await click(root.querySelector('[data-act="unsub"]'));
  expect(posts("/api/tasks/unsubscribe").length).toBe(0);
  await click(root.querySelector('[data-act="unsub-confirm"]'));
  expect(posts("/api/tasks/unsubscribe").map((c) => c.body)).toEqual([{ id: "t2", key: "github:o/r#12" }]);
  expect(root.querySelector('[role="status"]')?.textContent).toBe("好了");
  render(null, root);
});

test("「追加目录…」：DirPicker 选目录 → POST /api/dev/add-dir {id,dir}；503（没有 Runner）照实摆 msg", async () => {
  const { TaskExtras } = await import("./gaps.tsx");
  replies["/api/fs/dirs"] = { status: 200, body: { ok: true, path: "/ws/p", parent: null, entries: [{ name: "sub", path: "/ws/p/sub" }] } };
  replies["/api/dev/add-dir"] = { status: 503, body: { ok: false, msg: "Runner 不可用，请使用原 commandId 查询结果", errorCode: "RUNNER_UNAVAILABLE" } };
  const root = mount();
  await act(() => render(h(TaskExtras, { dev: { messages: [], turn: "idle", cwd: "/ws/p" }, sessionId: "t2" }), root));
  await click(root.querySelector('[data-act="add-dir"]'));
  await act(flush);
  expect(calls.some((c) => c.url.startsWith("/api/fs/dirs?path=%2Fws%2Fp"))).toBe(true);
  calls.length = 0;
  await click(root.querySelector(".nx-dp-row .nx-btn"));
  expect(posts("/api/dev/add-dir").map((c) => c.body)).toEqual([{ id: "t2", dir: "/ws/p/sub" }]);
  expect(root.querySelector(".nx-decision-err")?.textContent).toBe("Runner 不可用，请使用原 commandId 查询结果");
  expect(root.querySelector(".nx-dirpicker")).toBeNull();
  render(null, root);
});

test("面板任务页（Codex）：沙箱开关，切无沙箱先页内确认 → POST /api/dev/set-access {id,full:true}；409 摆服务端 msg；改动页「在编辑器打开」", async () => {
  const { navigate } = await import("../router.ts");
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { Drawer } = await import("./Drawer.tsx");
  replies["/api/dev/set-access"] = { status: 409, body: { ok: false, msg: "会话正在运行", errorCode: "SESSION_CONTROL_BUSY" } };
  replies["/api/approvals"] = { status: 200, body: [] };
  replies["/api/decisions"] = { status: 200, body: [] };
  const dev = { messages: [], turn: "idle", backend: "codex", providerId: "codex", fullAccess: false, cwd: "/ws/p" };
  const model = conversationModel({ messages: [], turn: "idle", pendingCount: 0, thread: null });
  navigate({ tab: "work", item: "t3", drawer: "task" });
  const root = mount();
  await act(() => render(h(Drawer, { item: item("t3", "running"), model, dev, task: null, sessionId: "t3" }), root));
  calls.length = 0;
  await click(root.querySelector('[data-act="no-sandbox"]'));
  expect(root.querySelector(".nx-sandbox .nx-confirm")?.textContent).toContain("可写整个磁盘");
  expect(posts("/api/dev/set-access").length).toBe(0);
  await click(root.querySelector('[data-act="confirm-no-sandbox"]'));
  expect(posts("/api/dev/set-access").map((c) => c.body)).toEqual([{ id: "t3", full: true }]);
  expect(root.querySelector(".nx-sandbox .nx-decision-err")?.textContent).toBe("没切成：会话正在运行");
  // 改动页（旧仓库页）
  replies["/api/dev/repo"] = { status: 200, body: { branch: "main", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "", isWorktree: false } };
  replies["/api/dev/repo/open"] = { status: 200, body: { ok: true, msg: "已在 VSCode 打开" } };
  await act(async () => { navigate({ drawer: "changes" }); await flush(); });
  await act(flush);
  calls.length = 0;
  await click(root.querySelector('[data-act="repo-open"]'));
  expect(posts("/api/dev/repo/open").map((c) => c.body)).toEqual([{ id: "t3" }]);
  render(null, root);
  navigate({ item: null, drawer: null });
});

test("面板任务页（非 Codex）：就地切换当前会话审批档位，不跳转设置页", async () => {
  const { navigate } = await import("../router.ts");
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { Drawer } = await import("./Drawer.tsx");
  replies["/api/dev/approval-mode"] = { status: 200, body: { ok: true, msg: "已切到「逐条判断（策略能答的自动答）」" } };
  const dev = { messages: [], turn: "idle", backend: "agy", providerId: "agy", fullAccess: true, approvalMode: "all-access" as const, operability: "active", cwd: "/ws/p" };
  const model = conversationModel({ messages: [], turn: "idle", pendingCount: 0, thread: null });
  navigate({ tab: "work", item: "t-agy", drawer: "task" });
  const root = mount();
  await act(() => render(h(Drawer, { item: item("t-agy", "running"), model, dev, task: null, sessionId: "t-agy" }), root));
  calls.length = 0;
  await click(root.querySelector('.nx-mode-seg [data-mode="ask"]'));
  expect(posts("/api/dev/approval-mode").map((c) => c.body)).toEqual([{ id: "t-agy", mode: "ask" }]);
  expect(location.search).not.toContain("tab=settings");
  render(null, root);
  navigate({ item: null, drawer: null });
});

test("输入框底栏审批芯片：点击就地展开浮层切当前会话档位，不跳转设置页", async () => {
  const { navigate } = await import("../router.ts");
  const { Composer } = await import("./Composer.tsx");
  replies["/api/dev/approval-mode"] = { status: 200, body: { ok: true, msg: "已切到全部问我" } };
  const dev = { messages: [], turn: "idle", backend: "agy", providerId: "agy", fullAccess: true, approvalMode: "all-access" as const, operability: "active", cwd: "/ws/p" };
  navigate({ tab: "work", item: "t-agy" });
  const root = mount();
  await act(() => render(h(Composer, { item: item("t-agy", "running"), target: { kind: "session", sessionId: "t-agy" }, dev }), root));
  const chip = root.querySelector('.nx-composer-bar button.nx-chip[data-mode="all-access"]');
  expect(chip?.textContent).toContain("全部放行");
  expect(root.querySelector(".nx-approval-pop")).toBeNull();
  await click(chip);
  expect(root.querySelector(".nx-approval-pop")).toBeTruthy();
  expect(location.search).not.toContain("tab=settings");
  calls.length = 0;
  await click(root.querySelector('.nx-approval-pop .nx-mode-seg [data-mode="never"]'));
  expect(posts("/api/dev/approval-mode").map((c) => c.body)).toEqual([{ id: "t-agy", mode: "never" }]);
  expect(root.querySelector(".nx-approval-pop")).toBeNull();
  expect(location.search).not.toContain("tab=settings");
  render(null, root);
  navigate({ item: null, drawer: null });
});

test("窄屏任务列表：置顶组独立且不重复；取消置顶 POST /api/sessions/pin {kind,ref,pin:false}", async () => {
  const { workItems } = await import("../state/work.ts");
  const { SidebarGroups } = await import("./SidebarGroups.tsx");
  const { pinned, loadListAux } = await import("./task-actions.ts");
  replies["/api/sessions/pinned"] = { status: 200, body: { ok: true, pinned: [{ kind: "task", ref: "b", pinnedAt: 1 }] } };
  replies["/api/projects/dismissed"] = { status: 200, body: { ok: true, dismissed: {} } };
  // 置顶 / 取消置顶后会 refreshWork：让 /api/work/items 回同一份，免得列表被空回包冲掉
  const board = { items: [item("a", "running", { lastAt: Date.now() - 1000, seen: false }), item("b", "running", { lastAt: Date.now() - 5000, seen: false })], columns: { "needs-you": 0, running: 2, done: 0 }, generatedAt: "" };
  replies["/api/work/items"] = { status: 200, body: board };
  workItems.value = board as any;
  const root = mount();
  await act(async () => { render(h(SidebarGroups, { item: null, selected: null, onItem: () => {} }), root); await flush(); });
  await act(() => loadListAux(true));   // 前面的用例已经拉过一次（5 秒内不重拉），这里强制拿本用例的回包
  expect(pinned.value.map((p) => p.ref)).toEqual(["b"]);
  const rows = [...root.querySelectorAll('.nx-row[data-col="running"]')];
  expect(rows.map((r) => r.querySelector(".nx-row-title")?.textContent)).toEqual(["标题 b", "标题 a"]);
  expect(rows[0].closest(".nx-grp")?.getAttribute("data-key")).toBe("pinned");
  await click(rows[0].querySelector(".nx-more-btn"));
  expect(location.search).toBe("?tab=work");   // 点「…」不冒到行上
  expect(rows[0].querySelector('[data-key="pin"]')?.textContent).toBe("取消置顶");
  calls.length = 0;
  replies["/api/sessions/pinned"].body = { ok: true, pinned: [] };
  await click(rows[0].querySelector('[data-key="pin"]'));
  expect(posts("/api/sessions/pin").map((c) => c.body)).toEqual([{ kind: "task", ref: "b", project: "p", title: "标题 b", pin: false }]);
  expect(calls.some((c) => c.url === "/api/sessions/pinned")).toBe(true);   // 做完重拉
  render(null, root);
});

test("按项目分组：隐藏先确认，项目可恢复，后续新活动自动重新显示", async () => {
  const { workItems, setGroupMode } = await import("../state/work.ts");
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const { loadListAux } = await import("./task-actions.ts");
  const now = Date.now();
  const board = { items: [
    item("a", "done", { who: { roleName: "R", project: "alpha" }, lastAt: now - 60_000 }),
    item("b", "done", { who: { roleName: "R", project: "beta" }, lastAt: now - 120_000 }),
  ], columns: { "needs-you": 0, running: 0, done: 2 }, generatedAt: "" };
  replies["/api/dev/recent"] = { status: 200, body: [] };
  replies["/api/work/items"] = { status: 200, body: board };
  replies["/api/projects/dismissed"] = { status: 200, body: { ok: true, dismissed: {} } };
  workItems.value = board as any;
  setGroupMode("project");
  const root = mount();
  const projects = () => [...root.querySelectorAll(".nx-sb-group")].map((x) => x.getAttribute("data-group"));
  await act(async () => { render(h(SidebarMatters, {}), root); await flush(); });
  expect(projects()).toEqual(["project:alpha", "project:beta"]);
  const alpha = root.querySelector('[data-group="project:alpha"]')!;
  await click(alpha.querySelector(".nx-more-btn"));
  calls.length = 0;
  await click(alpha.querySelector('[data-key="dismiss"]'));
  expect(alpha.querySelector(".nx-confirm")?.textContent).toContain("隐藏项目「alpha」");
  expect(posts("/api/projects/dismiss")).toHaveLength(0);
  replies["/api/projects/dismissed"].body = { ok: true, dismissed: { alpha: now } };
  await click(alpha.querySelector('[data-act="confirm"]'));
  expect(posts("/api/projects/dismiss").map((c) => c.body)).toEqual([{ project: "alpha" }]);
  expect(projects()).toEqual(["project:beta"]);
  calls.length = 0;
  replies["/api/projects/dismissed"].body = { ok: true, dismissed: {} };
  await click(root.querySelector(".nx-sb-hidden-projects summary"));
  await click(root.querySelector('[data-restore-project="alpha"]'));
  expect(posts("/api/projects/dismiss").map((c) => c.body)).toEqual([{ project: "alpha", restore: true }]);
  expect(projects()).toEqual(["project:alpha", "project:beta"]);

  // 刷新时全被隐藏仍留有恢复入口，有后续活动则整组回来。
  replies["/api/projects/dismissed"].body = { ok: true, dismissed: { alpha: now, beta: now } };
  await act(() => loadListAux(true));
  expect(projects()).toEqual([]);
  expect(root.textContent).not.toContain("暂无工作中会话");
  expect(root.querySelectorAll("[data-restore-project]")).toHaveLength(2);
  await act(() => { workItems.value = { ...board, items: [{ ...board.items[0], lastAt: now + 1 }, board.items[1]] } as any; });
  expect(projects()).toEqual(["project:alpha"]);
  expect(root.querySelector('[data-restore-project="alpha"]')).toBeNull();
  render(null, root);
  setGroupMode("status");
});

test("任务卡切模型只重配当前会话，保留侧栏的默认档位", async () => {
  const { ActiveEnginePill } = await import("../ActiveEnginePill.tsx");
  const { daemonState } = await import("../state.ts");
  const { Composer } = await import("./Composer.tsx");
  const globalEngine = { provider: "codex", model: "gpt-5.6-sol", effort: "medium" };
  daemonState.value = { now: "", pid: 1, queue: 0, activeEngine: globalEngine };
  const dev = { messages: [], turn: "idle", backend: "claude", model: "sonnet", effort: "high" };
  const root = mount();
  await act(() => render(h("div", {}, h(ActiveEnginePill, {}), h(Composer, {
    item: item("one-card", "done"), target: { kind: "session", sessionId: "one-card" }, dev,
  })), root));
  await act(async () => { await flush(); });
  const title = root.querySelector(".nx-sb-engine")?.getAttribute("title");
  calls.length = 0;
  await click(root.querySelector(".nx-eng-chip"));
  await click([...root.querySelectorAll(".nx-etp-model")].find(b => b.textContent?.includes("opus"))!);
  expect(posts("/api/dev/reconfigure").map(c => c.body)).toEqual([{ id: "one-card", model: "opus" }]);
  expect(calls.some(c => c.url === "/api/engine/active" && c.body)).toBe(false);
  expect(root.querySelector(".nx-sb-engine")?.getAttribute("title")).toBe(title);
  expect(daemonState.value.activeEngine).toEqual(globalEngine);
  render(null, root);
});

test("手机多选不打开会话，局部已读不碰待处理，归档用安全模式，一起问只填摘要草稿", async () => {
  const { workItems } = await import("../state/work.ts");
  const { SidebarGroups } = await import("./SidebarGroups.tsx");
  const { getDraft } = await import("./drafts.ts");
  const { route, navigate } = await import("../router.ts");
  navigate({ tab: "work", item: null });
  const board = {
    items: [
      item("batch-active", "running"),
      item("batch-wait", "needs-you", { pending: 1, seen: false }),
      ...["first", "other", "skip"].map(id => item(id, "done", {
        seen: false, fresh: true, acts: ["seen"], conclusion: "摘要" + id + "。".repeat(400) + "不应带入",
      })),
    ], columns: { "needs-you": 1, running: 1, done: 3 }, generatedAt: "",
  };
  replies["/api/work/items"] = { status: 200, body: board };
  replies["/api/work/items/seen-all"] = { status: 200, body: { ok: true, marked: ["first"] } };
  replies["/api/sessions/archive-batch"] = { status: 409, body: { ok: false, msg: "稍后重试" } };
  workItems.value = board as any;
  const root = mount();
  const opened: string[] = [];
  const btn = (name: string) => root.querySelector<HTMLButtonElement>(`[data-act="${name}"]`)!;
  const row = (id: string) => root.querySelector<HTMLElement>(`.nx-row[data-id="${id}"]`)!;
  await act(() => render(h(SidebarGroups, { item: null, selected: null, onItem: (it: any) => opened.push(it.id) }), root));
  calls.length = 0;
  await click(btn("consult-select"));
  await click(row("batch-active"));
  expect(btn("consult-ask").disabled).toBe(true);
  await click(row("batch-wait"));
  expect(btn("sb-batch-read").disabled).toBe(true);
  await click(row("first"));
  expect(row("first").querySelector('[data-act="seen"]')).toBeNull();
  await click(btn("sb-batch-archive"));
  expect(posts("/api/sessions/archive-batch").map(c => c.body)).toEqual([{ ids: ["first"], skipActive: true }]);
  expect(row("first").getAttribute("aria-pressed")).toBe("true");
  await click(btn("sb-batch-read"));
  expect(posts("/api/work/items/seen-all").map(c => c.body)).toEqual([{ ids: ["first"] }]);
  expect(root.querySelector(".nx-sb-batch")).toBeNull();
  await click(btn("consult-select"));
  await click(row("other"));
  await click(row("first"));
  calls.length = 0;
  await click(btn("consult-ask"));
  expect(opened).toEqual([]);
  expect(route.value.item).toStartWith("new:consult:");
  const draft = getDraft(route.value.item!);
  expect(draft).toContain("摘要first");
  expect(draft).toContain("摘要other");
  expect(draft).not.toContain("不应带入");
  expect(draft).not.toContain("摘要skip");
  expect(calls.filter(c => c.body)).toHaveLength(0);
  render(null, root);
  navigate({ tab: "work", item: null });
});

test("手机列表归档协作室后，旧看板、当前项和置顶快照都不能让它重新出现", async () => {
  const { daemonState } = await import("../state.ts");
  const { workItems } = await import("../state/work.ts");
  const { pinned } = await import("./task-actions.ts");
  const { archivedRooms } = await import("../role-workspace/store.ts");
  const { SidebarGroups } = await import("./SidebarGroups.tsx");
  const before = [daemonState.value, workItems.value, pinned.value, archivedRooms.value] as const;
  const room = item("room:r1", "done", { room: { id: "r1", status: "delivered" }, seen: false });
  const root = mount();
  try {
    daemonState.value = { labs: { rooms: true } } as any;
    pinned.value = [{ kind: "room", ref: "r1", title: "测试", pinnedAt: 1 }];
    workItems.value = { items: [room] } as any;
    await act(() => render(h(SidebarGroups, { item: room, selected: room.id, onItem: () => {} }), root));
    expect(root.querySelector('[data-id="room:r1"]')).not.toBeNull();
    await act(() => { archivedRooms.value = { r1: Date.now() }; });
    expect(root.querySelector('[data-id="room:r1"]')).toBeNull();
  } finally {
    render(null, root);
    [daemonState.value, workItems.value, pinned.value, archivedRooms.value] = before;
  }
});

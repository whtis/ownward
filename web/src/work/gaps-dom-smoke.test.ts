// fix2 工作区冒烟（happy-dom）：旧 web 有、新前端补上的九个接口——每个都断言请求路径与 body；
// 破坏性操作先页内确认（确认前一个请求都不发）；服务端拒绝（409 / 503 / 404）照实摆 msg（规则 9）。
// 这个文件往 globalThis 装了一整套 DOM，所以单独一个 bun 进程跑（文件名以 dom-smoke.test.ts 结尾）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Range", "getSelection"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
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
let h: any, render: any, act: any;

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    const path = String(url).split("?")[0], r = replies[path];
    if (r) return new Response(JSON.stringify(r.body), { status: r.status });
    return new Response(JSON.stringify({ ok: true, msg: "好了", items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const flush = () => new Promise((r) => setTimeout(r, 30));
const click = async (el: Element | null) => { expect(el).not.toBeNull(); await act(async () => { (el as HTMLElement).click(); await flush(); }); };
const posts = (path: string) => calls.filter((c) => c.url === path);
const item = (id: string, column: string, o: Record<string, unknown> = {}) => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "api-gateway Owner", project: "p" }, column, reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: Date.now() - 60_000, links: { sessionId: id }, seen: true, fresh: false, acts: [], ...o,
});
const mount = () => { const root = document.createElement("div"); document.body.appendChild(root); return root; };

test("头部「…」：terminal 任务「结束并收割」先页内确认，确认后 POST /api/task/done {id}；toast 服务端 msg", async () => {
  const { tasks } = await import("../state.ts");
  const { toastNow } = await import("../state/toast.ts");
  const { ItemMenu } = await import("./gaps.tsx");
  tasks.value = [{ id: "t1", mode: "terminal", status: "running" }];
  replies["/api/task/done"] = { status: 200, body: { ok: true, msg: "已结束并收割（Terminal 窗口请自行关闭）" } };
  const root = mount();
  await act(() => render(h(ItemMenu, { item: item("t1", "running"), sessionId: "t1" }), root));
  await click(root.querySelector(".nx-more-btn"));
  expect([...root.querySelectorAll(".nx-more-item")].map((b) => b.getAttribute("data-key"))).toEqual(["pin", "done", "adopt"]);
  calls.length = 0;
  await click(root.querySelector('[data-key="done"]'));
  expect(root.querySelector(".nx-confirm")?.textContent).toContain("不会杀 Terminal 里的进程");
  expect(posts("/api/task/done").length).toBe(0);   // 确认之前一个请求都不发
  await click(root.querySelector('[data-act="confirm"]'));
  expect(posts("/api/task/done").map((c) => c.body)).toEqual([{ id: "t1" }]);
  expect(toastNow.value).toMatchObject({ text: "已结束并收割（Terminal 窗口请自行关闭）", tone: "info" });
  render(null, root);
});

test("「接管到引擎」：409（Terminal 里还在跑）照实摆服务端 msg 和状态码，不跳走", async () => {
  const { toastNow } = await import("../state/toast.ts");
  const { ItemMenu } = await import("./gaps.tsx");
  replies["/api/task/adopt-terminal"] = { status: 409, body: { ok: false, msg: "Terminal 会话仍在运行，请先在 Terminal 里结束/关闭它再接管" } };
  const root = mount();
  await act(() => render(h(ItemMenu, { item: item("t1", "running"), sessionId: "t1" }), root));
  await click(root.querySelector(".nx-more-btn"));
  await click(root.querySelector('[data-key="adopt"]'));
  calls.length = 0;
  const before = location.search;
  await click(root.querySelector('[data-act="confirm"]'));
  expect(posts("/api/task/adopt-terminal").map((c) => c.body)).toEqual([{ id: "t1" }]);
  expect(toastNow.value?.tone).toBe("bad");
  expect(toastNow.value?.text).toContain("Terminal 会话仍在运行");
  expect(toastNow.value?.text).toContain("409");
  expect(location.search).toBe(before);
  render(null, root);
});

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
  replies["/api/dev/set-access"] = { status: 409, body: { ok: false, msg: "Runner 命令尚未收敛，暂不能切回旧链写入", errorCode: "SESSION_RUNNER_DRAIN_REQUIRED" } };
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
  expect(root.querySelector(".nx-sandbox .nx-decision-err")?.textContent).toBe("没切成：Runner 命令尚未收敛，暂不能切回旧链写入");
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
  await act(() => render(h(Composer, { item: item("t-agy", "running"), target: { kind: "session", sessionId: "t-agy" }, dev, task: null }), root));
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

test("收件箱行「…」：置顶的行标图钉、顺序不变；取消置顶 POST /api/sessions/pin {kind,ref,pin:false}", async () => {
  const { workItems } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  const { pinned, loadListAux } = await import("./task-actions.ts");
  replies["/api/sessions/pinned"] = { status: 200, body: { ok: true, pinned: [{ kind: "task", ref: "b", pinnedAt: 1 }] } };
  replies["/api/projects/dismissed"] = { status: 200, body: { ok: true, dismissed: {} } };
  // 置顶 / 取消置顶后会 refreshWork：让 /api/work/items 回同一份，免得列表被空回包冲掉
  const board = { items: [item("a", "running", { lastAt: Date.now() - 1000, seen: false }), item("b", "running", { lastAt: Date.now() - 5000, seen: false })], columns: { "needs-you": 0, running: 2, done: 0 }, generatedAt: "" };
  replies["/api/work/items"] = { status: 200, body: board };
  workItems.value = board as any;
  const root = mount();
  await act(async () => { render(h(List, {}), root); await flush(); });
  await act(() => loadListAux(true));   // 前面的用例已经拉过一次（5 秒内不重拉），这里强制拿本用例的回包
  expect(pinned.value.map((p) => p.ref)).toEqual(["b"]);
  const rows = [...root.querySelectorAll('.nx-row[data-col="running"]')];
  expect(rows.map((r) => r.querySelector(".nx-row-title")?.textContent)).toEqual(["标题 a", "标题 b"]);   // 不改排序
  expect(rows.map((r) => !!r.querySelector(".nx-pin"))).toEqual([false, true]);
  await click(rows[1].querySelector(".nx-more-btn"));
  expect(location.search).toBe("?tab=work");   // 点「…」不冒到行上
  expect(rows[1].querySelector('[data-key="pin"]')?.textContent).toBe("取消置顶");
  calls.length = 0;
  await click(rows[1].querySelector('[data-key="pin"]'));
  expect(posts("/api/sessions/pin").map((c) => c.body)).toEqual([{ kind: "task", ref: "b", project: "p", title: "标题 b", pin: false }]);
  expect(calls.some((c) => c.url === "/api/sessions/pinned")).toBe(true);   // 做完重拉
  render(null, root);
});

test("按项目分组：组头「…」隐藏项目先确认 → POST /api/projects/dismiss {project}；隐藏的项目不显示，底部「恢复」带 restore", async () => {
  const { workItems, setFilter } = await import("../state/work.ts");
  const { setGroupMode } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  const { dismissed } = await import("./task-actions.ts");
  const now = Date.now();
  const board = { items: [
    item("a", "done", { who: { roleName: "R", project: "alpha" }, lastAt: now - 60_000 }),
    item("b", "done", { who: { roleName: "R", project: "beta" }, lastAt: now - 120_000 }),
  ], columns: { "needs-you": 0, running: 0, done: 2 }, generatedAt: "" };
  replies["/api/work/items"] = { status: 200, body: board };
  workItems.value = board as any;
  setFilter({ mode: "all", query: "", role: "" });
  setGroupMode("project");
  const root = mount();
  await act(async () => { render(h(List, {}), root); await flush(); });
  dismissed.value = {};
  await act(flush);
  expect([...root.querySelectorAll(".nx-grp[data-project]")].map((x) => x.getAttribute("data-project"))).toEqual(["alpha", "beta"]);
  const alpha = root.querySelector('.nx-grp[data-project="alpha"]')!;
  await click(alpha.querySelector(".nx-more-btn"));
  calls.length = 0;
  await click(alpha.querySelector('[data-key="dismiss"]'));
  expect(alpha.querySelector(".nx-confirm")?.textContent).toContain("隐藏项目「alpha」");
  expect(posts("/api/projects/dismiss").length).toBe(0);
  replies["/api/projects/dismissed"] = { status: 200, body: { ok: true, dismissed: { alpha: Date.now() + 60_000 } } };
  await click(alpha.querySelector('[data-act="confirm"]'));
  expect(posts("/api/projects/dismiss").map((c) => c.body)).toEqual([{ project: "alpha" }]);
  expect([...root.querySelectorAll(".nx-grp[data-project]")].map((x) => x.getAttribute("data-project"))).toEqual(["beta"]);
  expect(root.querySelector(".nx-hidden-projects")?.textContent).toContain("已隐藏 1 个项目");
  calls.length = 0;
  await click(root.querySelector('.nx-hidden-projects [data-key="restore"]'));
  expect(posts("/api/projects/dismiss").map((c) => c.body)).toEqual([{ project: "alpha", restore: true }]);
  setGroupMode("status");
  render(null, root);
  setFilter({ mode: "inbox" });
});

test("旁观会话（W8-F1）：默认不进主列表，收在底部「旁观的外部会话」区（最新 20 条）；展开存 localStorage；搜索时自动展开且不设上限", async () => {
  const { workItems, setFilter } = await import("../state/work.ts");
  const { ccSessions } = await import("../observe/store.ts");
  const { List } = await import("./List.tsx");
  localStorage.removeItem("ownward-next-sections-open");
  const now = Date.now();
  const sessions = Array.from({ length: 25 }, (_, i) => ({ id: `h/s${i}`, cwd: "/ws/x", project: "x", title: `旁观 ${i}`, mtime: now - 1_000 - i, active: i === 3 }));
  replies["/api/cc/sessions"] = { status: 200, body: sessions };
  const board = { items: [item("a", "done", { lastAt: now - 600_000 })], columns: { "needs-you": 0, running: 0, done: 1 }, generatedAt: "" };
  replies["/api/work/items"] = { status: 200, body: board };
  workItems.value = board as any;
  ccSessions.value = sessions as any;
  setFilter({ mode: "inbox", query: "", role: "", project: "" });
  const root = mount();
  await act(async () => { render(h(List, {}), root); await flush(); });
  const grp = root.querySelector('.nx-grp[data-key="sec:observe"]')!;
  expect(grp.querySelector(".nx-grp-name")?.textContent).toBe("旁观的外部会话");
  expect(grp.querySelector(".nx-grp-count")?.textContent).toBe("20");   // 只留最新 20 条（含正在写入的那条）
  expect(grp.textContent).toContain("只显示最近 20 条");
  expect(root.querySelectorAll('.nx-row[data-kind="cc"]').length).toBe(0);   // 默认折起，主列表里没有旁观行
  await click(grp.querySelector(".nx-grp-toggle"));
  expect(root.querySelectorAll('.nx-grp[data-key="sec:observe"] .nx-row').length).toBe(20);
  expect(JSON.parse(localStorage.getItem("ownward-next-sections-open") || "{}")).toMatchObject({ observe: true });
  // 搜索：自动展开、也不设上限——第 21 条以后的也搜得到
  await act(async () => { setFilter({ query: "旁观 2" }); await flush(); });
  expect([...root.querySelectorAll('.nx-grp[data-key="sec:observe"] .nx-row .nx-row-title')].map((x) => x.textContent)).toEqual(["旁观 2", "旁观 12", "旁观 20", "旁观 21", "旁观 22", "旁观 23", "旁观 24"]);
  render(null, root);
  setFilter({ mode: "inbox", query: "" }); ccSessions.value = null; delete replies["/api/cc/sessions"];
  localStorage.removeItem("ownward-next-sections-open");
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
    item: item("one-card", "done"), target: { kind: "session", sessionId: "one-card" }, dev, task: null,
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

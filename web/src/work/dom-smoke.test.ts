// 组件冒烟（happy-dom）：收件箱四桶画得出来、家族 ×n、按项目、peek 三个键与灰档、手机胶囊、点一行地址跟着变；队列条按 queueId 撤；
// 请求坞点「本任务都允许」打 /api/decisions/<id> 且 body 正确、409 显示「已在别处处理」；提问单选即答；全程不打旧的审批接口（LEGACY，grep 新前端源码不该出现它的字面量）。
// 这个文件往 globalThis 装了一整套 DOM，所以在 verify.sh 里单独一个 bun 进程跑（SERIAL_TEST_FILES），不污染别的测试。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
/** 旧的审批接口（移动端还在用）。拼出来而不是写字面量：验收要求 grep 新前端源码找不到它 */
const LEGACY = ["", "api", "dev", "decision"].join("/");
let h: any, render: any, act: any;
const flush = () => new Promise((r) => setTimeout(r, 30));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url).startsWith("/api/decisions/") && String(url).includes("elsewhere")) {
      const decision = { id: "t1:elsewhere", state: "decided", outcome: { by: "human", choice: "deny", at: new Date().toISOString(), via: "lark" } };
      return new Response(JSON.stringify({ ok: false, msg: "这条审批已经答过了", errorCode: "DECISION_ALREADY_SETTLED", decision }), { status: 409 });
    }
    return new Response(JSON.stringify({ ok: true, queued: [], items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const item = (id: string, column: string, o: Record<string, unknown> = {}) => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "api-gateway Owner", project: "api-gateway" }, column, reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: Date.now() - 60_000, links: { sessionId: id }, seen: false, fresh: false, acts: [], ...o,
});

test("收件箱：四桶 + 计数，需要你那行第二行带暖色状态、已完成默认折叠；点一行地址变成 item + 默认视图", async () => {
  const { workItems } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  workItems.value = { items: [item("a", "needs-you", { reason: "待批准", pending: 1 }), item("b", "running"), item("c", "done", { conclusion: "改好了", fresh: true, acts: ["seen"] }), item("d", "done", { seen: true })] as any, columns: { "needs-you": 1, running: 1, done: 2 }, generatedAt: "" };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  expect([...root.querySelectorAll(".nx-grp")].map((x) => x.getAttribute("data-key"))).toEqual(["sec:conv", "needs-you", "running", "review", "done"]);   // 顶上固定一个「对话」区（主助手入口）
  expect([...root.querySelectorAll(".nx-grp-count")].map((x) => x.textContent)).toEqual(["1", "1", "1", "1", "1"]);
  expect(root.querySelector('.nx-row[data-bucket="needs-you"] .nx-row-st')?.getAttribute("data-tone")).toBe("wait");
  expect(root.querySelector('.nx-row[data-bucket="needs-you"] .nx-glyph')?.getAttribute("data-glyph")).toBe("half");
  expect(root.querySelector('.nx-row[data-bucket="running"] .nx-glyph')?.getAttribute("data-glyph")).toBe("dot");
  expect(root.querySelector('.nx-grp[data-key="done"] .nx-grp-body')).toBeNull();            // 已完成默认折叠
  expect(root.querySelector('.nx-grp[data-key="done"] .nx-grp-chev')?.textContent).toBe("展开 ›");
  expect(root.querySelector(".nx-ds")).toBeNull();                                            // 没有 diffstat 就不画
  await act(() => (root.querySelector('.nx-grp[data-key="done"] .nx-grp-toggle') as HTMLElement).click());
  expect(root.querySelector('.nx-grp[data-key="done"] .nx-row')?.getAttribute("data-id")).toBe("d");
  await act(() => (root.querySelector('.nx-row[data-id="c"]') as HTMLElement).click());
  expect(location.search).toBe("?tab=work&item=c");   // W6：地址里不再有 view
  render(null, root);
});

test("待看里的普通结论：行首圆圈就是勾选框，点了只标这一条、不打开这件事；失败的、需要你的圆圈不可点，右边也不再有「看过」按钮", async () => {
  const { workItems } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  workItems.value = { items: [
    item("r1", "done", { reason: "", acts: ["seen"] }),
    item("r2", "done", { reason: "", acts: ["seen"] }),
    item("rf", "done", { failed: true, aged: "failure", reason: "失败", acts: ["open", "seen"] }),
    item("w1", "needs-you", { reason: "待批准", pending: 1 }),
  ] as any, columns: { "needs-you": 1, running: 0, done: 3 }, generatedAt: "" };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  const btn = (id: string) => root.querySelector(`.nx-row[data-id="${id}"] .nx-glyph-btn`) as HTMLElement | null;
  expect(btn("r1")).toBeTruthy(); expect(btn("r2")).toBeTruthy();
  expect(btn("rf")).toBeNull(); expect(btn("w1")).toBeNull();
  expect([...root.querySelectorAll(".nx-row-act")].some((x) => x.textContent === "看过")).toBe(false);
  const before = location.search;
  calls.length = 0;
  await act(async () => { btn("r1")!.click(); await flush(); });
  expect(calls.find((c) => c.url === "/api/work/items/seen")?.body).toEqual({ ids: ["r1"] });
  expect(location.search).toBe(before);   // 点圆圈不打开这件事
  await act(() => render(null, root)); root.remove();   // 别把渲染好的列表留在 body 里：后面 peek 用例按 document.activeElement 断言
});

test("失败的行带「忽略」：点了打 /api/work/items/seen、不打开这件事；没失败 / 没 seen 动作的不画", async () => {
  const { workItems } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  const before = location.search;
  workItems.value = { items: [
    item("f1", "needs-you", { kind: "ask", failed: true, reason: "出错了", acts: ["assistant", "seen"] }),
    item("f2", "done", { failed: true, aged: "failure", reason: "失败", acts: ["open", "seen"] }),
    item("w1", "needs-you", { reason: "待批准", pending: 1 }),
  ] as any, columns: { "needs-you": 2, running: 0, done: 1 }, generatedAt: "" };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  const btn = (id: string) => [...root.querySelectorAll(`.nx-row[data-id="${id}"] .nx-row-act`)].find((x) => x.textContent === "忽略") as HTMLElement | undefined;
  expect(btn("f1")).toBeTruthy();
  expect(btn("f2")).toBeTruthy();                       // 超 24h 降到待看的失败也能忽略（「全部标为看过」不收失败）
  expect(btn("w1")).toBeUndefined();
  calls.length = 0;
  await act(async () => { btn("f1")!.click(); await flush(); });
  expect(calls.find((c) => c.url === "/api/work/items/seen")?.body).toEqual({ ids: ["f1"] });
  expect(location.search).toBe(before);                  // 没打开这件事
  render(null, root);
});

test("家族：收件箱只摆代表条、标题后 ×n；点芯片展开族内其它条；按项目分组时组头是 8px 项目色块", async () => {
  const { workItems, setGroupMode, expandedFamilies } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  const fam = (id: string, latest: boolean, lastAt: number) => item(id, "done", { headline: "加 multiply 并补测试", family: { key: "k1", count: 3, ids: ["f1", "f2", "f3"], latest }, lastAt, who: { roleName: "p2 Owner", project: "p2-sandbox" } });
  workItems.value = { items: [fam("f1", true, 30), fam("f2", false, 20), fam("f3", false, 10), item("x", "needs-you", { pending: 1, diffstat: { add: 8, del: 2 } })] as any, columns: { "needs-you": 1, running: 0, done: 3 }, generatedAt: "" };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  expect([...root.querySelectorAll(".nx-row[data-id]")].map((x) => x.getAttribute("data-id"))).toEqual(["x", "f1"]);
  expect(root.querySelector('.nx-row[data-id="f1"] .nx-row-title')?.textContent).toBe("加 multiply 并补测试");
  expect(root.querySelector('.nx-row[data-id="x"] .nx-ds')?.textContent).toBe("+8 −2");
  const chip = root.querySelector(".nx-fam") as HTMLElement;
  expect(chip.textContent).toBe("×3");
  await act(() => chip.click());
  expect([...root.querySelectorAll('.nx-row[data-sub="true"]')].map((x) => x.getAttribute("data-id"))).toEqual(["f2", "f3"]);
  expect(location.search).not.toContain("item=f");   // 点芯片不打开那件事（地址里也没有 view）
  await act(() => { setGroupMode("project"); });
  expect([...root.querySelectorAll(".nx-grp-name")].map((x) => x.textContent)).toEqual(["对话", "api-gateway", "p2-sandbox"]);
  expect(root.querySelectorAll(".nx-grp-sq").length).toBe(2);
  await act(() => { setGroupMode("status"); expandedFamilies.value = []; });
  render(null, root);
});

const decision = (id: string, o: Record<string, unknown> = {}) => ({
  id, taskId: id.split(":")[0], sessionId: id.split(":")[0], requestId: id.split(":")[1], kind: "bash", subject: { toolName: "Bash", command: "bun test", brief: "Bash: bun test" },
  policy: { verdict: "ask", why: "跑回归测试" }, state: "pending", requestedAt: "2026-11-04T00:00:00Z", ...o,
});

test("peek：等宽原文 + 理由 + 三个键；rememberLimit=none 时「本任务」灰掉；允许一次 / 拒绝各打 /api/decisions/<id>，答完 peek 收起", async () => {
  const { workItems, togglePeek, peekItem } = await import("../state/work.ts");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const { List } = await import("./List.tsx");
  workItems.value = { items: [item("p1", "needs-you", { reason: "待批准", pending: 1 }), item("p2", "needs-you", { reason: "待批准", pending: 1 })] as any, columns: { "needs-you": 2, running: 0, done: 0 }, generatedAt: "" };
  pendingDecisions.value = [decision("p1:r1", { rememberLimit: "none" }), decision("p2:r1", { rememberLimit: "any" })] as any;
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  expect(root.querySelector('.nx-row[data-id="p1"] .nx-row-st')?.textContent).toBe("需要你批准 Bash: bun test");
  await act(() => { togglePeek("p1"); });
  expect(root.querySelector('.nx-rowwrap[data-peek="true"] .nx-row')?.getAttribute("data-id")).toBe("p1");
  expect(root.querySelector(".nx-peek-cmd")?.textContent).toBe("$ bun test");
  expect(root.querySelector(".nx-peek-why")?.textContent).toBe("跑回归测试");
  expect((root.querySelector('.nx-peek [data-act="session"]') as HTMLButtonElement).disabled).toBe(true);
  expect((root.querySelector('.nx-peek [data-act="allow"]') as HTMLButtonElement).disabled).toBe(false);
  expect(document.activeElement).toBe(root.querySelector('.nx-peek [data-act="allow"]'));   // 打开即聚焦「允许一次」，Enter 就是它
  calls.length = 0;
  await act(async () => { (root.querySelector('.nx-peek [data-act="allow"]') as HTMLElement).click(); await flush(); });
  const c = calls.find((x) => x.url.startsWith("/api/decisions/"));
  expect(c?.url).toBe("/api/decisions/p1%3Ar1");
  expect(c?.body).toMatchObject({ choice: "allow", remember: null, via: "web" });
  expect(peekItem.value).toBeNull();
  expect((document.activeElement as HTMLElement | null)?.getAttribute("data-id")).toBe("p1");   // peek 收起，焦点还给这一行
  // 第二件：any → 「本任务」能点，body 带 remember=session；拒绝不带 remember
  await act(() => { togglePeek("p2"); });
  expect((root.querySelector('.nx-peek [data-act="session"]') as HTMLButtonElement).disabled).toBe(false);
  calls.length = 0;
  await act(async () => { (root.querySelector('.nx-peek [data-act="session"]') as HTMLElement).click(); await flush(); });
  expect(calls.find((x) => x.url.startsWith("/api/decisions/"))?.body).toMatchObject({ choice: "allow", remember: "session" });
  expect(calls.some((x) => x.url.includes(LEGACY))).toBe(false);
  pendingDecisions.value = [];
  render(null, root);
});

test("peek：拒绝 body 只有 choice；Decision 没带 rememberLimit 时看当前会话 pending 里同一条的；非 Decision 的需要你只给理由 + 打开", async () => {
  const { workItems, togglePeek } = await import("../state/work.ts");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const { session } = await import("../state/session.ts");
  const { List } = await import("./List.tsx");
  workItems.value = { items: [item("p3", "needs-you", { reason: "待批准", pending: 1 }), item("p4", "needs-you", { reason: "待上线：verify 通过" })] as any, columns: { "needs-you": 2, running: 0, done: 0 }, generatedAt: "" };
  pendingDecisions.value = [decision("p3:r1")] as any;
  session.value = { id: "p3", dev: { messages: [], turn: "idle", pending: [{ requestId: "r1", decisionId: "p3:r1", rememberLimit: "session" }] } as any, error: "", loadedAt: 0 };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  await act(() => { togglePeek("p3"); });
  expect((root.querySelector('.nx-peek [data-act="session"]') as HTMLButtonElement).disabled).toBe(false);
  calls.length = 0;
  await act(async () => { (root.querySelector('.nx-peek [data-act="deny"]') as HTMLElement).click(); await flush(); });
  expect(calls.find((x) => x.url.startsWith("/api/decisions/"))?.body).toEqual({ choice: "deny", via: "web", clientMutationId: expect.any(String) });
  await act(() => { togglePeek("p4"); });
  expect(root.querySelector('.nx-row[data-id="p4"] .nx-glyph')?.getAttribute("data-glyph")).toBe("diamond");
  expect(root.querySelector(".nx-peek")?.getAttribute("data-kind")).toBe("plain");
  expect(root.querySelector(".nx-peek-why")?.textContent).toBe("待上线：verify 通过");
  expect(root.querySelector('.nx-peek [data-act="allow"]')).toBeNull();
  await act(() => (root.querySelector('.nx-peek [data-act="open"]') as HTMLElement).click());
  expect(location.search).toBe("?tab=work&item=p4");
  session.value = null; pendingDecisions.value = [];
  render(null, root);
});

test("手机胶囊：策略判问且非高危 → 允许一次 + 看；拿不到风险信息只给看", async () => {
  const { workItems } = await import("../state/work.ts");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const { Capsule } = await import("./Peek.tsx");
  workItems.value = { items: [item("c1", "needs-you", { reason: "待批准", pending: 1, who: { roleName: "ownward Owner", project: "ownward" } })] as any, columns: { "needs-you": 1, running: 0, done: 0 }, generatedAt: "" };
  pendingDecisions.value = [decision("c1:r1", { rememberLimit: "any" })] as any;
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Capsule, {}), root));
  expect(root.querySelector(".nx-capsule-l1")?.textContent).toBe("ownward Owner 想运行 bun test");
  expect(root.querySelector('[data-act="allow"]')).not.toBeNull();
  calls.length = 0;
  await act(async () => { (root.querySelector('[data-act="allow"]') as HTMLElement).click(); await flush(); });
  expect(calls.find((x) => x.url.startsWith("/api/decisions/"))?.body).toMatchObject({ choice: "allow", remember: null });
  pendingDecisions.value = [decision("c1:r2")] as any;
  await act(() => render(h(Capsule, {}), root));
  expect(root.querySelector('[data-act="allow"]')).toBeNull();
  expect(root.querySelector('[data-act="open"]')).not.toBeNull();
  // 拍板（signoff）：胶囊提示「等你拍板」+ 展示摘要、绝不给一键允许
  pendingDecisions.value = [decision("c1:action:deliver:c1", {
    taskId: "c1", sessionId: "c1", requestId: "action:deliver:c1", kind: "signoff", policy: null, rememberLimit: "none", risky: false,
    subject: { toolName: "拍板", brief: "可交付放行：修故障", question: "分支已就绪，可直接发布", options: [{ label: "预发布并上线" }, { label: "仅放预发布" }] },
  })] as any;
  await act(() => render(h(Capsule, {}), root));
  expect(root.querySelector(".nx-capsule-l1")?.textContent).toBe("ownward Owner 等你拍板 可交付放行：修故障");
  expect(root.querySelector(".nx-capsule-l2")?.textContent).toBe("分支已就绪，可直接发布");
  expect(root.querySelector('[data-act="allow"]')).toBeNull();
  pendingDecisions.value = [];
  render(null, root);
});

test("队列条：✕ 按 queueId 撤（规则 11），没带 id 的不画 ✕；还没判的待批准在坞里显示「正在判定」、不能答，不打旧审批接口", async () => {
  const { Composer } = await import("./Composer.tsx");
  const { Dock } = await import("./Dock.tsx");
  const { session } = await import("../state/session.ts");
  const dev = { messages: [], turn: "running", control: "ownward", backend: "claude", queued: [{ id: "q-1", text: "排队的话" }, { text: "老 daemon 没 id" }], pending: [{ toolName: "Bash", brief: "Bash: rm -rf x", requestId: "r1" }] };
  session.value = { id: "t1", dev: dev as any, error: "", loadedAt: Date.now() };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h("div", {}, h(Composer, { item: item("t1", "running"), target: { kind: "session", sessionId: "t1" }, dev, task: null }), h(Dock, { sessionId: "t1" })), root));
  const xs = root.querySelectorAll(".nx-queue-item button");
  expect(xs.length).toBe(1);
  calls.length = 0;
  await act(async () => { (xs[0] as HTMLElement).click(); await new Promise((r) => setTimeout(r, 20)); });
  const q = calls.find((c) => c.url === "/api/dev/queue");
  expect(q?.body).toEqual({ id: "t1", action: "remove", queueId: "q-1" });
  expect(root.querySelector(".nx-dock")?.getAttribute("data-phase")).toBe("judging");
  expect(root.querySelector(".nx-dock-brief")?.textContent).toBe("Bash: rm -rf x");
  expect(root.querySelector(".nx-dock-note")?.textContent).toContain("正在判定");
  expect(root.querySelector('.nx-dock [data-act="allow"]')).toBeNull();
  expect(root.querySelector(".nx-stop")).not.toBeNull();   // 运行中有 ■ 中断
  expect(calls.some((c) => c.url.includes(LEGACY))).toBe(false);
  render(null, root); session.value = null;
});

/** 把一条 pending 挂到会话上再画坞（坞只认 session 的 pending[]） */
async function mountDock(p: Record<string, unknown>, more: Record<string, unknown>[] = []) {
  const { Dock } = await import("./Dock.tsx");
  const { session } = await import("../state/session.ts");
  session.value = { id: "t1", dev: { messages: [], turn: "waiting", pending: [p, ...more] } as any, error: "", loadedAt: Date.now() };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Dock, { sessionId: "t1" }), root));
  return { root, done: () => { render(null, root); session.value = null; } };
}

test("请求坞：显示为什么问你（策略 + 记住哪类 + 高危限制）、更多里灰掉超出 rememberLimit 的档并写理由；点「本任务都允许」打 /api/decisions/<id>，body 正确，随后变灰态", async () => {
  const p = { requestId: "r1", decisionId: "t1:r1", kind: "bash", toolName: "Bash", brief: "Bash: git push origin master", input: { command: "git push origin master" }, at: new Date(Date.now() - 120_000).toISOString(),
    policy: { verdict: "ask", why: "推到受保护分支 master" }, rememberLimit: "session", remember: { kind: "bash", pattern: "git push", risky: true } };
  const { root, done } = await mountDock(p);
  expect(root.querySelector(".nx-dock-title")?.textContent).toBe("需要你批准：运行命令");
  expect(root.querySelector(".nx-dock-wait")?.textContent).toContain("等待");
  expect(root.querySelector(".nx-dock-chip")?.getAttribute("data-level")).toBe("high");
  expect(root.querySelector(".nx-dock-why")?.textContent).toBe("为什么问你：策略判「问」：推到受保护分支 master；「记住」会记「git push」这类命令；高危命令，只能记到本任务");
  expect(root.querySelector(".nx-dock-cmd")?.textContent).toBe("$ git push origin master");
  expect(root.querySelector(".nx-dock-foot")?.textContent).toContain("高危命令只能记到本任务");
  await act(() => (root.querySelector('[data-act="more"]') as HTMLElement).click());
  const off = [...root.querySelectorAll(".nx-dock-menu-item")].filter((b) => (b as HTMLButtonElement).disabled).map((b) => b.getAttribute("data-act"));
  expect(off).toEqual(["window", "global"]);
  expect(root.querySelector('.nx-dock-menu-item[data-act="global"]')?.getAttribute("title")).toContain("高危命令只能记到本任务");
  calls.length = 0;
  await act(async () => { (root.querySelector('[data-act="session"]') as HTMLElement).click(); await flush(); });
  const c = calls.find((x) => x.url.startsWith("/api/decisions/"));
  expect(c?.url).toBe("/api/decisions/t1%3Ar1");
  expect(c?.body).toMatchObject({ choice: "allow", remember: "session", via: "web" });
  expect(typeof c?.body.clientMutationId).toBe("string");
  expect(root.querySelector(".nx-dock")?.getAttribute("data-phase")).toBe("settled");
  expect(root.querySelector(".nx-dock-done")?.textContent).toContain("已允许 · 你 · 刚刚");
  expect(calls.some((x) => x.url.includes(LEGACY))).toBe(false);
  done();
});

test("请求坞：拒绝；409 DECISION_ALREADY_SETTLED 显示「已在别处处理」，不报错", async () => {
  const p = { requestId: "r2", decisionId: "t1:elsewhere", kind: "bash", toolName: "Bash", input: { command: "git push --force" }, policy: null, rememberLimit: "any" };
  const { root, done } = await mountDock(p);
  expect(root.querySelector(".nx-dock-why")?.textContent).toContain("策略没有判定");   // policy 为 null 也要有一句为什么问你
  calls.length = 0;
  await act(async () => { (root.querySelector('[data-act="deny"]') as HTMLElement).click(); await flush(); });
  expect(calls.find((x) => x.url.startsWith("/api/decisions/"))?.body).toMatchObject({ choice: "deny", via: "web" });
  expect(root.querySelector(".nx-dock-err")).toBeNull();
  expect(root.querySelector(".nx-dock-done")?.textContent).toContain("已在别处处理（飞书）");
  done();
});

test("请求坞 · 提问：选项带说明；单选点一下即答（choice=answer）", async () => {
  const p = { requestId: "q1", decisionId: "t1:q1", kind: "question", toolName: "AskUserQuestion", question: "空号率的分母用哪个？",
    options: [{ label: "全部外呼", description: "含未接通" }, { label: "已接通" }], multiSelect: false, rememberLimit: "none", policy: null };
  const { root, done } = await mountDock(p);
  expect(root.querySelector(".nx-dock")?.getAttribute("data-kind")).toBe("question");
  expect(root.querySelector(".nx-dock-title")?.textContent).toBe("需要你回答");
  expect(root.querySelector(".nx-dock-q")?.textContent).toBe("空号率的分母用哪个？");
  expect(root.querySelector(".nx-dock-opt-d")?.textContent).toBe("含未接通");
  calls.length = 0;
  await act(async () => { (root.querySelector(".nx-dock-opt") as HTMLElement).click(); await flush(); });
  const c = calls.find((x) => x.url.startsWith("/api/decisions/"));
  expect(c?.url).toBe("/api/decisions/t1%3Aq1");
  expect(c?.body).toMatchObject({ choice: "answer", answer: "全部外呼", via: "web" });
  expect(root.querySelector(".nx-dock-done")?.textContent).toContain("已回答");
  done();
});

test("SSE decision：是当前会话的就立刻拉会话（不等轮询）并重拉 pending；别的会话只重拉 pending", async () => {
  const { watchSession } = await import("../state/session.ts");
  const { onDecisionEvent } = await import("../state/decisions.ts");
  watchSession("t1"); await flush();
  calls.length = 0;
  onDecisionEvent({ id: "t1:r1", taskId: "t1", sessionId: "t1", state: "decided" }); await flush();
  expect(calls.some((c) => c.url.startsWith("/api/dev/messages?id=t1"))).toBe(true);
  expect(calls.some((c) => c.url === "/api/decisions?state=pending")).toBe(true);
  calls.length = 0;
  onDecisionEvent({ id: "t9:r1", taskId: "t9", sessionId: "t9", state: "pending" }); await flush();
  expect(calls.some((c) => c.url.startsWith("/api/dev/messages"))).toBe(false);
  expect(calls.some((c) => c.url === "/api/decisions?state=pending")).toBe(true);
  watchSession("");
});

test("窄屏侧栏 SidebarGroups：展示父事项 ↳ N 切换角标与缩进协作子行，支持展开收起并直达子会话", async () => {
  const { workItems } = await import("../state/work.ts");
  const { SidebarGroups } = await import("./SidebarGroups.tsx");
  const collab = { rootTaskId: "p-live", total: 2, running: 0, needsAttention: 0, reported: 1 };
  const histCollab = { rootTaskId: "p-hist", total: 2, running: 0, needsAttention: 0, reported: 1 };
  workItems.value = {
    items: [
      item("p-live", "done", { seen: false, headline: "调研多角色协作方案", collaboration: collab }),
      item("c-live", "done", { seen: false, headline: "设计运行洞察看板方案", who: { roleName: "public Owner", project: "public" }, collaboration: collab }),
      item("p-hist", "done", { seen: true, headline: "历史主事项", collaboration: histCollab }),
      item("c-hist", "done", { seen: true, headline: "历史子事项", collaboration: histCollab }),
    ] as any,
    columns: { "needs-you": 0, running: 0, done: 4 },
    generatedAt: "",
  };
  const opened: string[] = [];
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(SidebarGroups, { item: null, selected: null, onItem: (it: any) => opened.push(it.id) }), root));

  // 待看组里父子均未读：默认展开缩进子行
  const toggle = root.querySelector<HTMLButtonElement>('.nx-row[data-id="p-live"] [data-act="sub-toggle"]')!;
  expect(toggle).not.toBeNull();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toContain("1");
  const childRow = root.querySelector<HTMLElement>('.nx-row-children .nx-row[data-id="c-live"][data-sub="true"]')!;
  expect(childRow).not.toBeNull();

  // 点击子行触发 onItem；点击 ↳ 1 只收起子行不打开父事项
  await act(() => childRow.click());
  expect(opened).toEqual(["c-live"]);
  await act(() => toggle.click());
  expect(root.querySelector('.nx-row[data-id="c-live"]')).toBeNull();
  expect(opened).toEqual(["c-live"]);
  await act(() => toggle.click());
  expect(root.querySelector('.nx-row-children .nx-row[data-id="c-live"]')).not.toBeNull();

  // 展开已完成组：历史全已读子任务默认收起，点 ↳ 1 后露出
  const doneToggle = root.querySelector<HTMLButtonElement>('.nx-grp[data-key="done"] .nx-grp-toggle')!;
  await act(() => doneToggle.click());
  expect(root.querySelector('.nx-row[data-id="c-hist"]')).toBeNull();
  const histSubToggle = root.querySelector<HTMLButtonElement>('.nx-row[data-id="p-hist"] [data-act="sub-toggle"]')!;
  expect(histSubToggle.getAttribute("aria-expanded")).toBe("false");
  await act(() => histSubToggle.click());
  expect(root.querySelector('.nx-row-children .nx-row[data-id="c-hist"]')).not.toBeNull();

  await act(() => render(null, root));
  root.remove();
});

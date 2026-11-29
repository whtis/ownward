// 请求坞冒烟（happy-dom）：坞出现焦点落在「允许一次」；焦点在坞内 Enter = 允许一次、Esc = 拒绝（输入框 / 按钮上不抢）；决定后焦点回输入框；
// 手机形态是底部卡、没有「更多」「总是允许」；队列只报个数；提问在答复框里 Enter 回答；scrollToFirstDecision 把焦点放到坞。
// 往 globalThis 装整套 DOM，verify.sh 在 web/ 下单独一个 bun 进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=t1&view=chat" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url).startsWith("/api/decisions/")) {
      const id = decodeURIComponent(String(url).slice("/api/decisions/".length));
      const b = init?.body ? JSON.parse(String(init.body)) : {};
      return new Response(JSON.stringify({ ok: true, decision: { id, state: "decided", outcome: { by: "human", choice: b.choice, at: new Date().toISOString(), via: "web" } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const bash = (id: string, o: Record<string, unknown> = {}) => ({ requestId: id, decisionId: `t1:${id}`, kind: "bash", toolName: "Bash", brief: `Bash: bun test ${id}`, input: { command: `bun test ${id}` }, at: new Date(Date.now() - 60_000).toISOString(), policy: { verdict: "ask", why: "不在已记住的授权里" }, rememberLimit: "any", remember: { kind: "bash", pattern: "bun test", risky: false }, ...o });
const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); await flush(); });
const decided = () => calls.filter((c) => c.url.startsWith("/api/decisions/")).map((c) => c.body);

/** 坞 + 一个假输入框（C 的 Composer 的 .nx-composer .nx-input），pending 挂在会话上 */
async function mount(pending: Record<string, unknown>[]) {
  const { Dock } = await import("./Dock.tsx");
  const { session } = await import("../state/session.ts");
  session.value = { id: "t1", dev: { messages: [], turn: "waiting", pending } as any, error: "", loadedAt: Date.now() };
  const root = document.createElement("div"); document.body.appendChild(root);
  const paint = () => act(() => render(h("div", {}, h(Dock, { sessionId: "t1" }), h("div", { class: "nx-composer" }, h("textarea", { class: "nx-input" }))), root));
  await paint();
  return {
    root, dock: () => root.querySelector(".nx-dock") as HTMLElement | null,
    setPending: async (p: Record<string, unknown>[]) => { session.value = { ...session.value!, dev: { ...session.value!.dev!, pending: p } as any }; await paint(); },
    done: () => { render(null, root); root.remove(); session.value = null; calls.length = 0; },
  };
}

test("坞出现时焦点在「允许一次」；坞内 Enter = 允许一次（body 只批一次）；决定、坞被收走后焦点回输入框", async () => {
  const m = await mount([bash("a")]);
  expect(document.activeElement).toBe(m.dock()!.querySelector('[data-act="allow"]'));
  // 焦点在坞的容器上（不是按钮 / 输入框）按 Enter：允许一次
  m.dock()!.focus();
  await key(m.dock()!, "Enter");
  expect(decided()).toEqual([expect.objectContaining({ choice: "allow", remember: null, via: "web" })]);
  expect(m.dock()!.getAttribute("data-phase")).toBe("settled");
  // settled 之后再按 Enter / Esc 不再提交
  await key(m.dock()!, "Enter"); await key(m.dock()!, "Escape");
  expect(decided().length).toBe(1);
  // 会话把这条收走：坞消失，焦点回输入框
  await m.setPending([]);
  await flush(10);
  expect(m.dock()).toBeNull();
  expect(document.activeElement).toBe(m.root.querySelector(".nx-composer .nx-input"));
  m.done();
});

test("坞内 Esc = 拒绝；焦点在「本任务」按钮上按 Enter 不抢（让浏览器自己点按），Enter 在按钮外才是允许一次", async () => {
  const m = await mount([bash("b")]);
  const session = m.dock()!.querySelector('[data-act="session"]') as HTMLElement;
  session.focus();
  await key(session, "Enter");
  expect(decided()).toEqual([]);   // 没被当成快捷键
  await key(m.dock()!.querySelector(".nx-dock-cmd")!, "Escape");
  expect(decided()).toEqual([expect.objectContaining({ choice: "deny" })]);
  expect(m.dock()!.querySelector(".nx-dock-done")?.textContent).toContain("已拒绝");
  m.done();
});

test("队列：一次只问一件——按 at 最早的那条画，脚注写「队列里还有 n 个」；rememberLimit=none 时「本任务」灰掉并写为什么", async () => {
  const m = await mount([bash("late", { at: new Date().toISOString() }), bash("early", { at: new Date(Date.now() - 300_000).toISOString(), rememberLimit: "none", remember: undefined, policy: { verdict: "allow", why: "跑测试" } }), bash("mid")]);
  expect(m.dock()!.getAttribute("data-decision-id")).toBe("t1:early");
  expect(m.dock()!.querySelector(".nx-dock-foot")?.textContent).toContain("队列里还有 2 个请求");
  expect(m.dock()!.querySelectorAll(".nx-dock").length).toBe(0);   // 只有一个坞
  const session = m.dock()!.querySelector('[data-act="session"]') as HTMLButtonElement;
  expect(session.disabled).toBe(true);
  expect(session.getAttribute("title")).toContain("记不住");
  expect(m.dock()!.querySelector(".nx-dock-why")?.textContent).toContain("策略本可放行（跑测试）");
  m.done();
});

test("手机（≤640）：底部卡形态——抓手、44 高三键、没有「更多」也没有「总是允许」、脚注写手机上没有总是允许", async () => {
  const { dockMobile } = await import("./Dock.tsx");
  dockMobile.value = true;
  try {
    const m = await mount([bash("m"), bash("m2")]);
    const d = m.dock()!;
    expect(d.getAttribute("data-mobile")).toBe("true");
    expect(d.querySelector(".nx-dock-grip")).not.toBeNull();
    expect(d.querySelector('[data-act="more"]')).toBeNull();
    expect(d.querySelector('[data-act="global"]')).toBeNull();
    expect(d.querySelector('[data-act="window"]')).toBeNull();
    expect([...d.querySelectorAll(".nx-keys .nx-btn")].map((b) => b.textContent)).toEqual(["允许一次", "本任务", "拒绝"]);
    expect(d.querySelector(".nx-kbd")).toBeNull();   // 手机不画 ⏎ / esc 提示
    expect(d.querySelector(".nx-dock-foot")?.textContent).toContain("手机上没有「总是允许」");
    expect(d.querySelector(".nx-dock-foot")?.textContent).toContain("队列里还有 1 个请求");
    expect(d.querySelector(".nx-dock-wait")).toBeNull();
    m.done();
  } finally { dockMobile.value = false; }
});

test("桌面「更多 ▾」：2 小时 / 总是只能点按；点「总是允许」body remember=global", async () => {
  const m = await mount([bash("g")]);
  await act(() => (m.dock()!.querySelector('[data-act="more"]') as HTMLElement).click());
  const items = [...m.dock()!.querySelectorAll(".nx-dock-menu-item")].map((b) => [b.getAttribute("data-act"), (b as HTMLButtonElement).disabled]);
  expect(items).toEqual([["window", false], ["global", false]]);
  await act(async () => { (m.dock()!.querySelector('.nx-dock-menu-item[data-act="global"]') as HTMLElement).click(); await flush(); });
  expect(decided()).toEqual([expect.objectContaining({ choice: "allow", remember: "global" })]);
  expect(m.dock()!.querySelector(".nx-dock-menu")).toBeNull();
  m.done();
});

test("凭据人工门：禁用全部记住档，说明每次确认，不标低风险；仍可允许一次", async () => {
  const m = await mount([bash("credentials", { input: { command: `python3 -c 'from dotenv import dotenv_values; e=dotenv_values(".env")'` }, policy: { verdict: "ask", why: "碰到凭据" }, rememberLimit: "none" })]);
  try {
    expect((m.dock()!.querySelector('[data-act="session"]') as HTMLButtonElement).disabled).toBe(true);
    expect(m.dock()!.querySelector(".nx-dock-why")?.textContent).toContain("策略要求每次确认，已记住的授权不适用");
    expect(m.dock()!.querySelector(".nx-dock-why")?.textContent).not.toContain("「记住」会记");
    expect(m.dock()!.textContent).not.toContain("低风险");
    await act(() => (m.dock()!.querySelector('[data-act="more"]') as HTMLElement).click());
    expect([...m.dock()!.querySelectorAll(".nx-dock-menu-item")].map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true]);
    await act(async () => { (m.dock()!.querySelector('[data-act="allow"]') as HTMLElement).click(); await flush(); });
    expect(decided()).toEqual([expect.objectContaining({ choice: "allow", remember: null })]);
  } finally { m.done(); }
});

test("提问：答复框里 Enter = 回答（不走坞的 Enter = 允许一次）；Esc = 跳过", async () => {
  const q = { requestId: "q", decisionId: "t1:q", kind: "question", toolName: "AskUserQuestion", question: "用哪个分母？", options: [{ label: "全部" }, { label: "已接通" }], multiSelect: true, rememberLimit: "none", policy: null, at: new Date().toISOString() };
  const m = await mount([q]);
  const input = m.dock()!.querySelector(".nx-dock-answer") as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  expect(m.dock()!.querySelector('[data-act="allow"]')).toBeNull();
  await act(async () => { input.value = "按已接通算"; input.dispatchEvent(new Event("input", { bubbles: true })); await flush(5); });
  await key(input, "Enter");
  expect(decided()).toEqual([expect.objectContaining({ choice: "answer", answer: "按已接通算" })]);
  m.done();
  // 多选：勾两项，Esc 跳过
  const m2 = await mount([{ ...q, requestId: "q2", decisionId: "t1:q2" }]);
  const opts = m2.dock()!.querySelectorAll(".nx-dock-opt");
  await act(() => (opts[0] as HTMLElement).click()); await act(() => (opts[1] as HTMLElement).click());
  expect(m2.dock()!.querySelector('[data-act="answer"]')?.textContent).toContain("(2)");
  await key(m2.dock()!.querySelector(".nx-dock-q")!, "Escape");
  expect(decided()).toEqual([expect.objectContaining({ choice: "deny" })]);
  m2.done();
});

test("scrollToFirstDecision：把焦点放到坞的「允许一次」；没有坞返回 false", async () => {
  const { scrollToFirstDecision } = await import("./Dock.tsx");
  expect(scrollToFirstDecision()).toBe(false);
  const m = await mount([bash("s")]);
  (m.root.querySelector(".nx-composer .nx-input") as HTMLElement).focus();
  expect(scrollToFirstDecision()).toBe(true);
  expect(document.activeElement).toBe(m.dock()!.querySelector('[data-act="allow"]'));
  m.done();
});

test("DecisionKeys 单独用（列表 peek / 今日页）：接 DecisionView，sm 尺寸、不画提示；点「允许一次」打同一个接口", async () => {
  const { DecisionKeys } = await import("./DecisionKeys.tsx");
  const d = { id: "t9:r", taskId: "t9", sessionId: "t9", requestId: "r", kind: "bash", subject: { toolName: "Bash", command: "rm -rf x", brief: "Bash: rm -rf x" }, policy: null, state: "pending", requestedAt: new Date().toISOString(), rememberLimit: "session" };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(DecisionKeys, { decision: d, size: "sm" }), root));
  const btns = [...root.querySelectorAll(".nx-btn")];
  expect(btns.map((b) => b.getAttribute("data-act"))).toEqual(["allow", "session", "deny"]);
  expect(btns.every((b) => b.classList.contains("sm"))).toBe(true);
  expect(root.querySelector(".nx-kbd")).toBeNull();
  calls.length = 0;
  await act(async () => { (btns[0] as HTMLElement).click(); await flush(); });
  expect(calls.find((c) => c.url === "/api/decisions/t9%3Ar")?.body).toMatchObject({ choice: "allow", remember: null });
  render(null, root); root.remove();
});

/* ---------------- W7：拍板 / 已通知手机 / 预审 / oneAtATime ---------------- */
const signoffView = (o: Record<string, unknown> = {}) => ({ id: "t1:action:dev:pick", taskId: "t1", sessionId: "t1", requestId: "action:dev:pick", runId: "", kind: "signoff", origin: "action", actionId: "dev:pick", gate: "other",
  subject: { toolName: "拍板", brief: "选一个发布方式", question: "两个方案各有代价", options: [{ label: "灰度" }, { label: "全量" }] }, policy: null, state: "pending", requestedAt: new Date(Date.now() - 120_000).toISOString(), rememberLimit: "none", ...o });

test("拍板进坞：标题「需要你拍板：…」、为什么问你 = 理由、每个选项一个键 +「搁置」、没有记住；点选项打 answer，Esc = 搁置", async () => {
  const { pendingDecisions } = await import("../state/decisions.ts");
  calls.length = 0;
  pendingDecisions.value = [signoffView() as any];
  const m = await mount([]);
  const dock = m.dock()!;
  expect(dock.getAttribute("data-kind")).toBe("signoff");
  expect(dock.querySelector(".nx-dock-title")?.textContent).toBe("需要你拍板：选一个发布方式");
  expect(dock.querySelector(".nx-dock-why")?.textContent).toContain("两个方案各有代价");
  const btns = [...dock.querySelectorAll(".nx-keys .nx-btn")];
  expect(btns.map((b) => b.textContent?.replace(/esc$/, ""))).toEqual(["灰度", "全量", "搁置"]);
  expect(dock.querySelector('[data-act="session"], [data-act="more"]')).toBeNull();
  expect(dock.querySelector(".nx-dock-foot")?.textContent).toContain("拍板没有「记住」");
  // Enter 在坞容器上什么都不做（拍板没有「允许」）
  dock.focus(); await key(dock, "Enter");
  expect(decided()).toEqual([]);
  await act(async () => { (btns[1] as HTMLElement).click(); await flush(); });
  expect(decided()).toEqual([expect.objectContaining({ choice: "answer", answer: "全量", via: "web" })]);
  m.done(); pendingDecisions.value = [];
  pendingDecisions.value = [signoffView({ id: "t1:action:dev:pick2", requestId: "action:dev:pick2" }) as any];
  const m2 = await mount([]);
  await key(m2.dock()!, "Escape");
  expect(decided()).toEqual([expect.objectContaining({ choice: "deny" })]);
  m2.done(); pendingDecisions.value = [];
});

test("evolve 门的拍板：「上线」先变成一句后果 + 确定 / 取消，确定才打 answer；「不上线」直接打", async () => {
  const { pendingDecisions } = await import("../state/decisions.ts");
  calls.length = 0;
  pendingDecisions.value = [signoffView({ id: "t1:action:evolve:e1", requestId: "action:evolve:e1", actionId: "evolve:e1", gate: "evolve",
    subject: { toolName: "拍板", brief: "演进通过验证，上不上线", question: "上线会合并代码并重启 daemon，要你拍板", options: [{ label: "上线" }, { label: "不上线" }] } }) as any];
  const m = await mount([]);
  const dock = m.dock()!;
  const btn = (opt: string) => dock.querySelector(`.nx-keys [data-option="${opt}"]`) as HTMLElement;
  await act(async () => { btn("上线").click(); await flush(); });
  expect(decided()).toEqual([]);
  expect(dock.querySelector(".nx-keys")?.getAttribute("data-confirming")).toBe("上线");
  expect(dock.querySelector(".nx-confirm-q")?.textContent).toContain("重启 daemon");
  await act(async () => { (dock.querySelector('[data-act="cancel"]') as HTMLElement).click(); await flush(); });
  expect(decided()).toEqual([]);
  expect(dock.querySelector(".nx-keys")?.getAttribute("data-confirming")).toBeNull();
  await act(async () => { btn("上线").click(); await flush(); });
  await act(async () => { (dock.querySelector('[data-act="confirm"]') as HTMLElement).click(); await flush(); });
  expect(decided()).toEqual([expect.objectContaining({ choice: "answer", answer: "上线" })]);
  m.done(); pendingDecisions.value = [];
  pendingDecisions.value = [signoffView({ id: "t1:action:evolve:e2", requestId: "action:evolve:e2", actionId: "evolve:e2", gate: "evolve",
    subject: { toolName: "拍板", brief: "演进通过验证，上不上线", question: "x", options: [{ label: "上线" }, { label: "不上线" }] } }) as any];
  const m2 = await mount([]);
  await act(async () => { (m2.dock()!.querySelector('.nx-keys [data-option="不上线"]') as HTMLElement).click(); await flush(); });
  expect(decided()).toEqual([expect.objectContaining({ choice: "answer", answer: "不上线" })]);
  m2.done(); pendingDecisions.value = [];
});

test("已通知手机：脚注「已通知手机 · HH:mm」；预审：头部芯片 + 为什么问你末尾一句；没有这两个字段什么都不画", async () => {
  const at = "2026-11-04T08:07:00.000Z";
  const m = await mount([bash("n", { notified: { phone: at, via: "lark", reminder: true }, precheck: { by: "codex", risk: "high", summary: "推到 main，会绕过评审", at } })]);
  const { formatTime } = await import("../time.ts");
  expect(m.dock()!.querySelector('[data-notified="true"]')?.textContent?.replace(/^·\s*/, "")).toBe(`已通知手机 · ${formatTime(at, "time")}`);
  const chip = m.dock()!.querySelector("[data-precheck]")!;
  expect(chip.textContent).toBe("预审 · 高风险");
  expect(chip.getAttribute("data-level")).toBe("high");
  expect(m.dock()!.querySelector(".nx-dock-why")?.textContent).toContain("Codex 预审：推到 main，会绕过评审");
  m.done();
  const m2 = await mount([bash("o", { precheck: { by: "codex", error: "超过 45 秒没回", at } })]);
  expect(m2.dock()!.querySelector("[data-precheck]")?.textContent).toBe("预审 · 失败");
  expect(m2.dock()!.querySelector(".nx-dock-why")?.textContent).not.toContain("Codex 预审");
  m2.done();
  const m3 = await mount([bash("p")]);
  expect(m3.dock()!.querySelector("[data-precheck], [data-notified]")).toBeNull();
  m3.done();
});

test("approval.oneAtATime=false：这件事所有 pending 叠着画、各自带键；缺省（true）只画一条、脚注报队列", async () => {
  const { daemonState } = await import("../state.ts");
  const m = await mount([bash("q1"), bash("q2")]);
  expect(m.root.querySelectorAll(".nx-dock")).toHaveLength(1);
  expect(m.dock()!.querySelector(".nx-dock-foot")?.textContent).toContain("队列里还有 1 个请求");
  m.done();
  daemonState.value = { now: "", pid: 1, queue: 0, approval: { oneAtATime: false } };
  const m2 = await mount([bash("q1"), bash("q2")]);
  const docks = [...m2.root.querySelectorAll(".nx-dock")];
  expect(docks.map((d) => d.getAttribute("data-decision-id"))).toEqual(["t1:q1", "t1:q2"]);
  expect(docks.every((d) => d.querySelector('[data-act="allow"]'))).toBe(true);
  expect(m2.root.textContent).not.toContain("队列里还有");
  m2.done(); daemonState.value = null;
});

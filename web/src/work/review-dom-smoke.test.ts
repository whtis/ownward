// 评审修复的组件冒烟（happy-dom）：H1 发送失败的草稿只回到它自己那件事；M2 失败重试复用同一个 clientMutationId。
// 往 globalThis 装整套 DOM：verify.sh 按 *dom-smoke.test.ts 单独一个 bun 进程跑。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
/** /api/dev/send 的回包由测试手动放行：模拟网慢 */
let gate: ((r: Response) => void) | null = null;
let h: any, render: any, act: any;
/** 最后一次 /api/dev/send（合跑时别的文件留下的轮询也会打进 fetch 桩，不能只看最后一条） */
const lastSend = () => calls.filter((c) => c.url === "/api/dev/send").at(-1)!;

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (String(url) === "/api/dev/send") return new Promise<Response>((res) => { gate = res; });
    return Promise.resolve(new Response(JSON.stringify({ ok: true, items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }), { status: 200 }));
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const item = (id: string) => ({ id, kind: "task", title: id, who: { roleName: "r", project: "p" }, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 0, links: { sessionId: id }, seen: true, fresh: false, acts: [] });
const dev = { messages: [], turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [] };
const props = (id: string) => ({ item: item(id), target: { kind: "session", sessionId: id }, dev, task: null });
const fail = () => new Response(JSON.stringify({ ok: false, msg: "网络抖了" }), { status: 503 });
async function type(root: HTMLElement, text: string) {
  const ta = root.querySelector("textarea") as HTMLTextAreaElement;
  ta.value = text; ta.dispatchEvent(new Event("input", { bubbles: true }));
  await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await flush(); });
}

for (const keyed of [true, false]) {
  test(`评审 H1：A 发送途中切到 B、A 失败 → B 的输入框是空的，A 的草稿回到 A（${keyed ? "Composer 带 key，换实例" : "不带 key，同一实例换 draftKey"}）`, async () => {
    const { Composer } = await import("./Composer.tsx");
    const { getDraft, setDraft } = await import("./drafts.ts");
    setDraft("A", ""); setDraft("B", "");
    const root = document.createElement("div"); document.body.appendChild(root);
    const el = (id: string) => h(Composer, { ...(keyed ? { key: id } : {}), ...props(id) });
    await act(() => render(el("A"), root));
    await type(root, "给 A 的话");
    expect(lastSend()).toMatchObject({ url: "/api/dev/send", body: { id: "A", text: "给 A 的话" } });
    expect(getDraft("A")).toBe("");   // 发送途中存着的草稿已清：切回 A 不会再看见、再发一遍
    await act(() => render(el("B"), root));
    expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
    await act(async () => { gate!(fail()); await flush(); });
    expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
    expect(getDraft("B")).toBe("");
    expect(getDraft("A")).toBe("给 A 的话");
    // 回到 A：原话在
    await act(() => render(el("A"), root));
    expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("给 A 的话");
    render(null, root);
  });
}

test("评审 H1：没切走时失败，原话放回本框", async () => {
  const { Composer } = await import("./Composer.tsx");
  const { getDraft } = await import("./drafts.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Composer, { key: "C", ...props("C") }), root));
  await type(root, "留在 C");
  await act(async () => { gate!(fail()); await flush(); });
  expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("留在 C");
  expect(getDraft("C")).toBe("留在 C");
  render(null, root);
});

test("评审 M2：没发出去的那条原样重发复用同一个 clientMutationId；改了字换新的；发成功后再发也换新的", async () => {
  const { Composer } = await import("./Composer.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Composer, { key: "M", ...props("M") }), root));
  const ids: string[] = [];
  const once = async (text: string, res: Response) => { await type(root, text); ids.push(lastSend().body.clientMutationId); await act(async () => { gate!(res); await flush(); }); };
  await once("第一句", fail());
  expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("第一句");   // 原文放回
  await once("第一句", fail());
  expect(ids[1]).toBe(ids[0]);
  await once("第一句", new Response(JSON.stringify({ ok: true }), { status: 200 }));
  expect(ids[2]).toBe(ids[0]);
  await once("第一句", fail());
  expect(ids[3]).not.toBe(ids[0]);   // 上一条已经发成功：同样的字是新的一条
  const ta = root.querySelector("textarea") as HTMLTextAreaElement; ta.value = "";
  await once("第一句改了", fail());
  expect(ids[4]).not.toBe(ids[3]);
  expect(new Set(ids.map((x) => typeof x)).size).toBe(1);
  render(null, root);
});

test("评审 M2：请求坞没答上（503）后再点同一答复用 clientMutationId，换个答案换新 id", async () => {
  const { Dock } = await import("./Dock.tsx");
  const { session } = await import("../state/session.ts");
  const prevFetch = g.fetch;
  const seen: any[] = [];
  g.fetch = async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/decisions/")) { seen.push(JSON.parse(String(init?.body))); return new Response("daemon 忙", { status: 503 }); }
    return prevFetch(url, init);
  };
  const p = { requestId: "r9", decisionId: "t1:r9", kind: "bash", toolName: "Bash", input: { command: "ls" }, policy: null, rememberLimit: "any" };
  session.value = { id: "t1", dev: { messages: [], turn: "waiting", pending: [p] } as any, error: "", loadedAt: Date.now() };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Dock, { sessionId: "t1" }), root));
  const click = async (sel: string) => { await act(async () => { (root.querySelector(sel) as HTMLElement).click(); await flush(); }); };
  await click('[data-act="allow"]');
  expect(root.querySelector(".nx-dock-err")).not.toBeNull();
  await click('[data-act="allow"]');
  expect(seen[1].clientMutationId).toBe(seen[0].clientMutationId);
  await click(".nx-dock-err .nx-link");   // 「知道了」回到 idle，重试键留着
  await click('[data-act="allow"]');
  expect(seen[2].clientMutationId).toBe(seen[0].clientMutationId);
  await click('[data-act="deny"]');
  expect(seen[3].choice).toBe("deny");
  expect(seen[3].clientMutationId).not.toBe(seen[0].clientMutationId);
  g.fetch = prevFetch;
  render(null, root); session.value = null;
});

test("评审 L8：卡先被会话收走、POST 后回来的 settled 不留在 cardPhases；SSE 说这条已决定也清掉（提交中的不动）", async () => {
  const { session } = await import("../state/session.ts");
  const { cardPhases, submitDecision, onDecisionEvent } = await import("../state/decisions.ts");
  session.value = { id: "t1", dev: { messages: [], pending: [] } as any, error: "", loadedAt: Date.now() };   // 卡已不在 pending
  const prevFetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => String(url).startsWith("/api/decisions/")
    ? new Response(JSON.stringify({ ok: true, decision: { id: "t1:r8", state: "decided", outcome: { by: "human", choice: "allow", at: new Date().toISOString() } } }), { status: 200 })
    : prevFetch(url, init);
  const ph = await submitDecision("t1:r8", "allow");
  expect(ph.k).toBe("settled");
  expect("t1:r8" in cardPhases.value).toBe(false);
  // SSE：别处答掉了一条，本地留着 error 阶段 → 清掉；提交中的留着
  cardPhases.value = { "t1:e": { k: "error", msg: "x" }, "t1:s": { k: "submitting", choice: "allow" } };
  onDecisionEvent({ id: "t1:e", state: "decided", sessionId: "t1" });
  onDecisionEvent({ id: "t1:s", state: "decided", sessionId: "t1" });
  expect(Object.keys(cardPhases.value)).toEqual(["t1:s"]);
  g.fetch = prevFetch;
  session.value = null;
});

test("评审 L2：已有看板时刷新失败 → 列表顶上「列表可能过期，正在重试」，并自己重拉；成功一次就消失", async () => {
  const { workItems, refreshWork, workStale, setWorkItems } = await import("../state/work.ts");
  const { List } = await import("./List.tsx");
  workItems.value = { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" } as any;
  const prevFetch = g.fetch;
  let n = 0;
  g.fetch = async (url: string, init?: RequestInit) => String(url).startsWith("/api/work/items") ? (n++, new Response("daemon 重启中", { status: 503 })) : prevFetch(url, init);
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(List, {}), root));
  await act(async () => { await refreshWork(); });
  expect(root.querySelector(".nx-list-stale")?.textContent).toContain("列表可能过期，正在重试");
  expect(workStale.value).toContain("503");
  await act(async () => { await new Promise((r) => setTimeout(r, 3_200)); });   // 第一次退避 3s
  expect(n).toBeGreaterThanOrEqual(2);
  g.fetch = prevFetch;
  await act(() => setWorkItems({ items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" }));   // SSE work 推来一份
  expect(root.querySelector(".nx-list-stale")).toBeNull();
  render(null, root);
});

test("功能缺口 3：底栏「模型 · 深度」点开多一项「接力到另一引擎…」，直接打开抽屉任务页同一个接力面板", async () => {
  const { Composer } = await import("./Composer.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Composer, { key: "R", ...props("R") }), root));
  await act(async () => { (root.querySelector(".nx-composer-bar .nx-chip") as HTMLElement).click(); await flush(); });
  expect(root.querySelector('[aria-label="模型与思考深度"]')).not.toBeNull();
  await act(async () => { (root.querySelector('[data-act="relay"]') as HTMLElement).click(); await flush(80); });
  await act(async () => { await flush(80); });
  expect(root.querySelector('[aria-label="模型与思考深度"]')).toBeNull();
  expect(root.querySelector('[aria-label="接力到另一引擎"]')).not.toBeNull();
  render(null, root);
});

// W2 组件冒烟（happy-dom）：＋ 选择器的分组 / 搜索 / Enter 进草稿；角色草稿发送打 /api/assistant/dispatch-role 且选中新卡；
// 派发表单提交打 /api/work 且字段齐（目录 / 描述 / 后台 / 引擎 / worktree / 权限 / 附加目录 / 角色）。
// 和 work/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，verify.sh 里在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;
const ROLES = [
  { id: "erp", name: "ERP Owner", description: "客户管理后台", status: "active", type: "project", origin: "auto", primaryProject: "erp", projects: ["erp"], dirs: ["/ws/erp"] },
  { id: "ops", name: "运维", status: "active", type: "project", origin: "domain", primaryProject: "ops", projects: ["ops"], dirs: ["/ws"] },
  { id: "arch", name: "架构负责人", status: "active", type: "lead", origin: "", projects: ["erp"], dirs: ["/ws/erp", "/ws/web"] },
];
const CATALOG = {
  claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
  codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" } } },
  pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: false },
};
const reply = (url: string): unknown => {
  if (url === "/api/assistant/dispatch-role") return { ok: true, taskId: "20261104-newt", msg: "已派给 ERP Owner" };
  if (url === "/api/roles") return { ok: true, roles: ROLES };
  if (url === "/api/roles/resolve") return { ok: true, projects: [], auto: { roleId: "erp", name: "ERP Owner", willCreate: false, reason: "" }, cross: null };
  if (url === "/api/work") return { ok: true, msg: "已派发 [20261104-wkok]", task: { id: "20261104-wkok" } };
  if (url === "/api/projects") return [{ name: "erp", dir: "/ws/erp" }, { name: "web", dir: "/ws/web" }];
  if (url === "/api/providers/catalog") return CATALOG;
  if (url.startsWith("/api/work/items")) return { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith("/api/uploads?") && init?.method === "POST") {
      const qs = new URLSearchParams(u.split("?")[1] || "");
      const name = qs.get("name") || "upload";
      const scope = qs.get("scope") || "";
      const bytes = init.body instanceof Blob ? init.body.size : String(init.body || "").length;
      calls.push({ url: u, body: { scope, name, bytes } });
      return new Response(JSON.stringify({ ok: true, name, bytes }), { status: 200 });
    }
    if (u.startsWith("/api/uploads?")) {
      calls.push({ url: u, body: null });
      return new Response(JSON.stringify({ ok: true, files: [] }), { status: 200 });
    }
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply(u.split("?")[0] === "/api/work/items" ? "/api/work/items" : u)), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const setVal = (el: Element | null, v: string) => { const x = el as HTMLInputElement; x.value = v; x.dispatchEvent(new Event("input", { bubbles: true })); x.dispatchEvent(new Event("change", { bubbles: true })); };

test("＋ 选择器：主助手 / 项目 Owner / 领域 / 跨项目 / 其他；搜索收窄；Enter 进那个对象的草稿态", async () => {
  const { NewPicker, openPicker } = await import("./NewPicker.tsx");
  const root = await mount(h(NewPicker, {}));
  await act(async () => { openPicker(); await sleep(30); });
  expect([...root.querySelectorAll(".nx-picker-sec")].map((x) => x.textContent?.replace(/\d+$/, ""))).toEqual(["主助手", "项目 Owner", "领域角色", "跨项目角色", "其他"]);
  const q = root.querySelector(".nx-picker .nx-search")!;
  await act(async () => { setVal(q, "客户"); await sleep(10); });
  expect([...root.querySelectorAll(".nx-contact")].map((x) => (x as HTMLElement).dataset.key)).toEqual(["role:erp"]);
  await act(async () => { q.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(10); });
  expect(location.search).toBe("?tab=work&item=new%3Arole%3Aerp");
  expect(root.querySelector(".nx-picker")).toBeNull();
  render(null, root);
});

test("角色草稿：写一句发送 → POST /api/assistant/dispatch-role {roleId, text}，然后选中新卡", async () => {
  const { Draft } = await import("./Draft.tsx");
  const root = await mount(h(Draft, { itemId: "new:role:erp" }));
  expect(root.querySelector(".nx-item-title")?.textContent).toBe("ERP Owner");
  expect(root.querySelector(".nx-item-sub")?.textContent).toBe("新建会话");
  expect(root.querySelector(".nx-draft-body")?.textContent).toContain("直接派给它：发出去就是一个新会话，在右侧单独跟进。");
  calls.length = 0;
  await act(async () => {
    setVal(root.querySelector(".nx-input"), "给客户列表加分页");
    (root.querySelector(".nx-composer .nx-btn.primary") as HTMLElement).click();
    await sleep(40);
  });
  expect(calls.find((c) => c.url === "/api/assistant/dispatch-role")?.body).toEqual({ roleId: "erp", text: "给客户列表加分页" });
  expect(location.search).toBe("?tab=work&item=20261104-newt");
  expect((root.querySelector(".nx-input") as HTMLTextAreaElement | null)?.value || "").toBe("");
  render(null, root);
});

test("角色草稿支持上传任意文件：文件选择器不限 accept，上传后带 uploadScope 派发并清理草稿 scope", async () => {
  const { Draft } = await import("./Draft.tsx");
  const root = await mount(h(Draft, { itemId: "new:role:erp" }));
  const fileInput = root.querySelector('input[type="file"]') as HTMLInputElement;
  expect(fileInput).not.toBeNull();
  expect(fileInput.getAttribute("accept")).toBeNull();
  calls.length = 0;
  const pdf = new File(["pdf-bytes"], "spec.pdf", { type: "application/pdf" });
  Object.defineProperty(fileInput, "files", { value: [pdf], configurable: true });
  await act(async () => {
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(40);
  });
  const uploadCall = calls.find((c) => c.url.startsWith("/api/uploads?"));
  expect(uploadCall?.body.name).toBe("spec.pdf");
  expect(uploadCall?.body.scope).toMatch(/^draft-/);
  expect(root.querySelector(".nx-file-chip")?.textContent).toContain("spec.pdf");
  await act(async () => {
    setVal(root.querySelector(".nx-input"), "按这份 PDF 实现");
    (root.querySelector(".nx-composer .nx-btn.primary") as HTMLElement).click();
    await sleep(40);
  });
  const dispatchCall = calls.find((c) => c.url === "/api/assistant/dispatch-role");
  expect(dispatchCall?.body).toEqual({ roleId: "erp", text: "按这份 PDF 实现", uploadScope: uploadCall!.body.scope });
  render(null, root);
});

test("派发表单：默认值来自 dispatchDefaults；点名角色带出它的目录；派发 → POST /api/work 字段齐，成功后进那个任务", async () => {
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, allowFullAccess: false, dispatchDefaults: { dir: "/ws/erp", provider: "claude", permission: "safe" } };
  const { DispatchForm } = await import("./DispatchForm.tsx");
  const root = await mount(h(DispatchForm, {}));
  await act(async () => { await sleep(30); });
  expect((root.querySelector("#nx-w-dir") as HTMLInputElement).value).toBe("/ws/erp");
  expect([...root.querySelectorAll(".nx-chips .nx-chip")].map((x) => x.textContent).slice(0, 2)).toEqual(["erp", "web"]);   // 最近目录
  expect([...root.querySelectorAll("#nx-w-role optgroup")].map((x) => x.getAttribute("label"))).toEqual(["项目 Owner", "领域角色", "跨项目角色"]);
  expect(root.querySelector('option[value="bypass"]')).toBeNull();   // 没开 allowFullAccess 就不给 bypass
  // 点名跨项目角色：它登记的目录替人填好（第一个主目录、其余附加）
  await act(async () => { setVal(root.querySelector("#nx-w-role"), "arch"); await sleep(10); });
  expect([...root.querySelectorAll(".nx-chip-x")].map((x) => x.getAttribute("title"))).toEqual(["/ws/web"]);
  await act(async () => { setVal(root.querySelector("#nx-w-task"), "把导出按钮挪到右上角"); await sleep(600); });   // 等角色预览（防抖 400ms）
  expect(calls.some((c) => c.url === "/api/roles/resolve" && c.body.dir === "/ws/erp" && c.body.extraDirs[0] === "/ws/web")).toBe(true);
  calls.length = 0;
  await act(async () => { (root.querySelector(".nx-f-acts .nx-btn.primary") as HTMLElement).click(); await sleep(40); });
  expect(calls.find((c) => c.url === "/api/work")?.body).toEqual({ dir: "/ws/erp", task: "把导出按钮挪到右上角", bg: true, provider: "claude", worktree: true, permission: "safe", extraDirs: ["/ws/web"], role: "arch" });
  expect(location.search).toBe("?tab=work&item=20261104-wkok");
  render(null, root);
});

test("派发草稿单独选模型，派出后回到侧栏的活跃模型", async () => {
  const { daemonState } = await import("../state.ts");
  const { DispatchForm } = await import("./DispatchForm.tsx");
  const { ActiveEnginePill } = await import("../ActiveEnginePill.tsx");
  const active = { provider: "claude", model: "opus", effort: "high" };
  daemonState.value = { now: "", pid: 1, queue: 0, activeEngine: active, dispatchDefaults: { dir: "/ws/erp", provider: "agy" } };
  const root = await mount(h("div", {}, h(ActiveEnginePill, {}), h(DispatchForm, {})));
  await act(async () => { await sleep(20); });
  const [provider, model, effort] = root.querySelectorAll<HTMLSelectElement>(".nx-f-grid select");
  const pill = root.querySelector(".nx-sb-engine")!;
  const previousTitle = pill.getAttribute("title");
  expect([provider.value, model.value, effort.value]).toEqual(["claude", "opus", "high"]);

  await act(() => setVal(provider, "codex"));
  // 切到 codex 自动落到目录声明的真实档位 low，且不含笼统「默认」项
  expect(effort.value).toBe("low");
  expect([...effort.options].map((o) => [o.value, o.textContent])).toEqual([
    ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"], ["ultra", "ultra"],
  ]);
  await act(() => setVal(model, "gpt-5.6-sol"));
  await act(() => setVal(effort, "medium"));
  calls.length = 0;
  await act(async () => { setVal(root.querySelector("#nx-w-role"), "none"); await sleep(10); });
  await act(async () => { (root.querySelector('button[type="submit"]') as HTMLElement).click(); await sleep(40); });
  expect(calls.find(c => c.url === "/api/work")?.body).toMatchObject({ provider: "codex", model: "gpt-5.6-sol", effort: "medium" });
  expect([provider.value, model.value, effort.value]).toEqual(["claude", "opus", "high"]);
  expect(daemonState.value.activeEngine).toEqual(active);
  expect(pill.getAttribute("title")).toBe(previousTitle);
  expect(calls.some(c => c.url === "/api/engine/active" && c.body)).toBe(false);
  render(null, root);
});

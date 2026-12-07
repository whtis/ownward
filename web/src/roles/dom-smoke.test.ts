// W4 角色页冒烟（happy-dom）：项目候选晋升是人工门（规则 2）——第一次点只出页内确认、不打晋升接口，点了确认才打；
// 批量丢弃同理；列表页按三组画、含归档开关重拉 ?archived=1。和 new/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，在 web/ 下单独一个进程跑。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work&item=role%3Aerp" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; method: string; body: any }[] = [];
let h: any, render: any, act: any;
const today = new Date().toISOString().slice(0, 10);
const ROLES = [
  { id: "erp", name: "ERP Owner", description: "客户管理后台", status: "active", type: "project", origin: "auto", primaryProject: "erp", projects: ["erp"], dirs: ["/ws/erp"], scope: "", pendingCandidates: 2 },
  { id: "ops", name: "运维", status: "active", type: "project", origin: "domain", primaryProject: "ops", projects: ["ops"], dirs: [], scope: "" },
  { id: "arch", name: "架构负责人", status: "active", type: "lead", origin: "", projects: ["erp"], dirs: [], scope: "" },
];
const DETAIL = {
  ok: true, role: { ...ROLES[0], icon: "code", color: "#4fb391", instructions: "负责 ERP", history: ["erp-old"], updatedAt: new Date().toISOString() },
  candidates: [], org: { parent: null, parentMissing: false, parentMsg: "", children: [] },
  projectCandidates: [
    { id: "pc1", project: "erp", scope: "", text: "导出改成异步任务", evidence: "群里说的", sourceChat: `digest:${today}`, sourceRole: "erp", createdAt: new Date().toISOString(), sourceDate: today, status: "pending" },
    { id: "pc2", project: "erp", scope: "", text: "老账：列表默认按更新时间排", evidence: "", sourceChat: "digest:2026-01-02", sourceRole: "erp", createdAt: new Date().toISOString(), sourceDate: "2026-01-02", status: "pending" },
  ],
  projectCandidatesMsg: "", autoDecisions: [{ id: "a1", text: "用 bun test", source: "2026-11-03 日报", addedAt: new Date().toISOString() }],
};
const CATALOG = {
  claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
  codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" } } },
  pi: { label: "pi", source: "cli-models", models: ["demo/model"], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: true },
};
const reply = (url: string): unknown => {
  const p = url.split("?")[0];
  if (p === "/api/providers/catalog") return CATALOG;
  if (p === "/api/roles") return { ok: true, roles: url.includes("archived=1") ? [...ROLES, { id: "gone", name: "旧角色", status: "archived", type: "lead", scope: "" }] : ROLES, projectTargets: ["README", "decisions", "operations"], targets: ["principles", "decisions", "backlog"] };
  if (p === "/api/roles/erp") return DETAIL;
  if (p === "/api/roles/arch") return { ...DETAIL, role: { ...ROLES[2], icon: "star", color: "#5b8def", instructions: "跨项目", updatedAt: new Date().toISOString() }, projectCandidates: [], autoDecisions: [] };
  if (p === "/api/roles/solo") return { ...DETAIL, role: { id: "solo", name: "无项目顾问", status: "active", type: "lead", origin: "", projects: [], dirs: [], scope: "" }, projectCandidates: [], autoDecisions: [] };
  if (p === "/api/roles/suggestions") return { ok: true, suggestions: [] };
  if (p === "/api/roles/projects") return { ok: true, scope: "", scopesOn: false, projects: ["erp", "ops"] };
  if (p === "/api/dev/recent") return [];
  return { ok: true, msg: "已晋升" };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply(String(url))), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const posts = (frag: string) => calls.filter((c) => c.method === "POST" && c.url.includes(frag));

test("候选晋升：第一次点只出确认、不打接口；确认后才打 promote，带上目标", async () => {
  const { RolesPane } = await import("./RolesPane.tsx");
  const root = await mount(h(RolesPane, { itemId: "role:erp" }));
  await act(async () => { await sleep(30); });
  expect(root.querySelector(".nx-item-title")?.textContent).toBe("ERP Owner");
  expect(root.textContent).toContain("erp-old");                                 // 曾用名
  const card = root.querySelector('[data-cand="pc1"]')!;
  expect(card).not.toBeNull();
  calls.length = 0;
  await act(async () => { (card.querySelector('[data-act="promote"][data-target="decisions"]') as HTMLElement).click(); await sleep(10); });
  expect(posts("/promote")).toEqual([]);                                         // 人工门：没确认不许写
  const yes = card.querySelector('[data-confirm="yes"]') as HTMLElement;
  expect(yes).not.toBeNull();
  expect(card.querySelector(".nx-confirm")?.textContent).toContain("erp/decisions.md");
  // 取消：确认块收起，仍然没打接口
  await act(async () => { (card.querySelector(".nx-confirm .nx-btn.ghost") as HTMLElement).click(); await sleep(10); });
  expect(card.querySelector(".nx-confirm")).toBeNull();
  expect(posts("/promote")).toEqual([]);
  await act(async () => { (card.querySelector('[data-act="promote"][data-target="decisions"]') as HTMLElement).click(); await sleep(10); });
  await act(async () => { (root.querySelector('[data-cand="pc1"] [data-confirm="yes"]') as HTMLElement).click(); await sleep(30); });
  expect(posts("/promote").map((c) => [c.url, c.body])).toEqual([["/api/roles/erp/project-candidates/pc1/promote", { target: "decisions" }]]);
  render(null, root);
});

test("按来源日期筛 + 批量丢弃：只丢当前筛选下勾着的，也要先确认", async () => {
  const { RolesPane } = await import("./RolesPane.tsx");
  const root = await mount(h(RolesPane, { itemId: "role:erp" }));
  await act(async () => { await sleep(30); });
  const sel = root.querySelector('.nx-rl-pcbar select') as HTMLSelectElement;
  await act(async () => { sel.value = "old"; sel.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect([...root.querySelectorAll("[data-cand]")].map((x) => (x as HTMLElement).dataset.cand).filter((x) => x?.startsWith("pc"))).toEqual(["pc2"]);
  const all = root.querySelector(".nx-rl-pcbar input[type=checkbox]") as HTMLInputElement;
  await act(async () => { all.checked = true; all.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  calls.length = 0;
  await act(async () => { (root.querySelector(".nx-rl-pcbar .nx-btn.danger") as HTMLElement).click(); await sleep(10); });
  expect(posts("dismiss-batch")).toEqual([]);
  await act(async () => { (root.querySelector('.nx-confirm [data-confirm="yes"]') as HTMLElement).click(); await sleep(30); });
  expect(posts("dismiss-batch").map((c) => c.body)).toEqual([{ ids: ["pc2"] }]);
  render(null, root);
});

test("列表页：三组、不复读分组名标签、支持分组筛选、含归档开关重拉 ?archived=1", async () => {
  const { RolesPane } = await import("./RolesPane.tsx");
  const root = await mount(h(RolesPane, { itemId: "roles" }));
  await act(async () => { await sleep(30); });
  expect([...root.querySelectorAll(".nx-rl-sec")].map((x) => x.getAttribute("aria-label"))).toEqual(["项目 Owner", "领域角色", "跨项目角色"]);
  expect(root.textContent).toContain("项目候选待审 2 条");
  // 项目 Owner 分组内行标题不再重复贴「项目 Owner」胶囊
  const ownerRow = root.querySelector('.nx-rl-sec[aria-label="项目 Owner"] .nx-rl-row')!;
  expect([...ownerRow.querySelectorAll(".nx-tag")].map((x) => x.textContent)).not.toContain("项目 Owner");
  // 分组筛选切到「领域」只剩领域角色一组，切回「全部」恢复三组
  const domainTab = [...root.querySelectorAll(".nx-rl-bar [role='tab']")].find((x) => x.textContent === "领域") as HTMLElement;
  await act(async () => { domainTab.click(); await sleep(10); });
  expect([...root.querySelectorAll(".nx-rl-sec")].map((x) => x.getAttribute("aria-label"))).toEqual(["领域角色"]);
  const allTab = [...root.querySelectorAll(".nx-rl-bar [role='tab']")].find((x) => x.textContent === "全部") as HTMLElement;
  await act(async () => { allTab.click(); await sleep(10); });
  expect([...root.querySelectorAll(".nx-rl-sec")].map((x) => x.getAttribute("aria-label"))).toEqual(["项目 Owner", "领域角色", "跨项目角色"]);
  calls.length = 0;
  await act(async () => { ([...root.querySelectorAll(".nx-rl-bar .nx-chip")].find((x) => x.textContent === "含归档") as HTMLElement).click(); await sleep(30); });
  expect(calls.some((c) => c.url === "/api/roles?archived=1")).toBe(true);
  expect(root.textContent).toContain("旧角色");
  render(null, root);
});

test("编辑表单：引擎 / 模型 / 思考深度三个控件在；换引擎清掉旧型号，档位跟着换，保存带上三字段", async () => {
  const { RolesPane } = await import("./RolesPane.tsx");
  const root = await mount(h(RolesPane, { itemId: "role:erp" }));
  await act(async () => { await sleep(30); });
  // 名片上先能看到「没配引擎就走默认」这一行
  expect(root.textContent).toContain("默认引擎（没配引擎 / 型号 / 档位）");
  await act(async () => { ([...root.querySelectorAll("button")].find((b) => b.textContent === "编辑") as HTMLElement).click(); await sleep(20); });
  const engine = root.querySelector("#nx-rf-engine") as HTMLSelectElement;
  const model = root.querySelector("#nx-rf-model") as HTMLInputElement;
  const effort = root.querySelector("#nx-rf-effort") as HTMLSelectElement;
  expect([!!engine, !!model, !!effort]).toEqual([true, true, true]);
  // 引擎下拉 = 默认 + 五家（能力表关掉的除外；BUILTIN 默认全开）
  expect([...engine.options].map((o) => o.value)).toEqual(["", "claude", "codex", "codebuddy", "agy", "pi"]);
  // 未配引擎时档位按 claude 的档位给（仅空态占位「未指定」，不提供笼统「默认」）
  expect([...effort.options].map((o) => o.value)).toEqual(["", "low", "medium", "high", "xhigh", "max"]);
  expect(effort.options[0]?.textContent).toBe("未指定");
  // 先按 claude 填一个型号，再切到 codex：型号必须被清掉（否则 codex 继承 sonnet 必炸），档位换成 codex 的真实档位（且不保留「默认」）
  await act(async () => { model.value = "sonnet"; model.dispatchEvent(new Event("input", { bubbles: true })); await sleep(10); });
  await act(async () => { engine.value = "codex"; engine.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect(model.value).toBe("");
  expect(effort.value).toBe("low");
  expect([...effort.options].map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  // 选型号 + 档位后保存：POST body 带中性三字段，不带任何 CLI 参数名
  await act(async () => { model.value = "gpt-5.6-sol"; model.dispatchEvent(new Event("input", { bubbles: true })); effort.value = "high"; effort.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  calls.length = 0;
  await act(async () => { (root.querySelector("form.nx-rl-form button[type=submit]") as HTMLElement).click(); await sleep(30); });
  const body = posts("/update").map((c) => c.body)[0] || {};
  expect([body.engine, body.model, body.effort]).toEqual(["codex", "gpt-5.6-sol", "high"]);
  for (const k of ["--append-system-prompt", "--add-dir", "mcp__ownward__"]) expect(JSON.stringify(body)).not.toContain(k);
  render(null, root);
});

test("按时间线看 ›：留在当前角色的时间线会话页（不跳主对话），内嵌模式直接触发 onTimeline 且角色内跳转带对 tab", async () => {
  const { RolesPane } = await import("./RolesPane.tsx");
  const { RolePage } = await import("./RolePage.tsx");
  const { nextRoleTab } = await import("../role-workspace/store.ts");
  const router = await import("../router.ts");

  // 1. 独立角色资料页（tab=work&item=role:<id>）：点「按时间线看 ›」跳到该角色的 role-chat 会话时间线，绝不跳 assistant
  for (const roleId of ["erp", "arch", "solo"]) {
    nextRoleTab.value = null;
    router.navigate({ tab: "work", item: `role:${roleId}` });
    const root = await mount(h(RolesPane, { itemId: `role:${roleId}` }));
    await act(async () => { await sleep(30); });
    const tlBtn = [...root.querySelectorAll("button")].find((b) => b.textContent === "按时间线看 ›") as HTMLElement;
    await act(async () => { tlBtn.click(); await sleep(15); });
    expect(nextRoleTab.value).toBe("sessions");
    expect(router.route.value).toMatchObject({ tab: "roles", item: `role-chat:${roleId}` });
    render(null, root);
  }

  // 2. 内嵌在角色对话页「记忆与配置」里（tab=roles&item=role-chat:erp）：点「按时间线看 ›」原地回调切回「角色对话」，不跳走
  let timelineClicks = 0;
  router.navigate({ tab: "roles", item: "role-chat:erp" });
  const inlineRoot = await mount(h(RolePage, { id: "erp", onTimeline: () => { timelineClicks += 1; } }));
  await act(async () => { await sleep(30); });
  const inlineTlBtn = [...inlineRoot.querySelectorAll("button")].find((b) => b.textContent === "按时间线看 ›") as HTMLElement;
  await act(async () => { inlineTlBtn.click(); await sleep(15); });
  expect(timelineClicks).toBe(1);
  expect(router.route.value).toMatchObject({ tab: "roles", item: "role-chat:erp" });

  // 内嵌在 tab=roles 里点「派任务给它」与「全部角色」都跳到有效路由，不再留在无效的 tab=roles&item=new:role:...
  const dispatchBtn = [...inlineRoot.querySelectorAll("button")].find((b) => b.textContent === "派任务给它") as HTMLElement;
  await act(async () => { dispatchBtn.click(); await sleep(15); });
  expect(router.route.value).toMatchObject({ tab: "work", item: "new:role:erp" });

  router.navigate({ tab: "roles", item: "role-chat:erp" });
  const allRolesBtn = [...inlineRoot.querySelectorAll("button")].find((b) => b.textContent === "全部角色") as HTMLElement;
  await act(async () => { allRolesBtn.click(); await sleep(15); });
  expect(router.route.value).toMatchObject({ tab: "roles", item: null });
  render(null, inlineRoot);
});

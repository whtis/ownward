import { afterEach, beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const g = globalThis as any;
const calls: { path: string; body: any }[] = [];
const metadata: Array<{ id: string; name: string; status: string; dirs?: string[]; mainSession?: boolean; mainTaskId?: string; engine?: string; model?: string; effort?: string }> = [
  { id: "a", name: "周报助手", status: "active", dirs: ["/ws/a"], mainSession: true, mainTaskId: "main-a", engine: "codex", model: "gpt-5.6-sol", effort: "high" },
  { id: "b", name: "项目 Owner", status: "active", dirs: ["/ws/b"], mainTaskId: "main-b", mainSession: true },
  { id: "old", name: "历史助手", status: "archived" },
];
const card = (id: string, roleId: string | undefined = "a") => ({ id, kind: "task", title: `事项 ${id}`, who: { roleId, roleName: roleId === "b" ? "项目 Owner" : "周报助手" }, column: id === "created-main-a" ? "done" : "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 10, links: { sessionId: id }, seen: true, fresh: false, acts: [] });
const cards = [card("a1"), card("a2"), card("a3"), card("b1", "b"), card("none", "")];
let idle = false;                     // true：看板卡与行都不在跑（归档用例）
let archiveFailure = false;           // true：POST /api/sessions/archive 失败
let narrowCandidates = false;         // true：最近候选只回第一页第一条（验证按 id 补齐更早访问过的任务）
let indexFailure = false;             // true：GET /api/sessions/archived 失败（归档 truth 未知）
let omitListed = new Set<string>();   // 这些任务只出现在看板上、不在 role-sessions 列表里
let archivedTasks = new Set<string>();
const recent = (it: any, archived = false) => ({ id: it.id, roleId: it.who.roleId, roleName: it.who.roleName, project: "", title: it.title, askTitle: "", providerId: "codex", status: idle ? "done" : "running", uncertain: false, runnerState: { pending: [], turn: idle ? "" : "running" }, startedAt: "2026-11-14T00:00:00Z", lastAt: 10, msgs: 1, last: "正在做", archived, ...(historicalMain?.id === it.id ? { kind: "role-main" } : {}) });
let approval = false, approved = false;
let attention: { count: number; taskId: string; requestedAt: string } | undefined;
let mainOpenReply: { ok: boolean; taskId?: string; msg?: string } = { ok: true, taskId: "created-main-a" };
let delayedRole = "", releaseRole: (() => void) | null = null, delayedSignal: AbortSignal | null | undefined;
let delayMain = false, releaseMain: (() => void) | null = null;
let roleStore: typeof import("../roles/store.ts");
let independentSearchTotal: number | null = null;
let historicalMain: { id: string; roleId: string; onFirstPage: boolean } | null = null;
let sessionFailure: "" | "initial" | "refresh" | "append" = "";
let pagedSessions = false;
let activeA: string | null | undefined;
let entryHistory: ReturnType<typeof recent>[] | undefined;
let entryFailure = false;
let catalogFailure: "" | "network" | "shape" = "";
let delayCatalog = false, releaseCatalog: (() => void) | null = null;
let createFailure = false;
let createdRole: { id: string; name: string; status: string } | null = null;
let extraCcSessions: Array<Record<string, unknown>> = [];
function decision() { return { id: "a3:r1", taskId: "a3", sessionId: "a3", requestId: "r1", kind: "bash", subject: { toolName: "Bash", command: "bun test", brief: "Bash" }, policy: { verdict: "ask", why: "运行测试" }, state: "pending", requestedAt: "2026-11-14T00:00:00Z", rememberLimit: "session" }; }
async function response(path: string, init?: RequestInit) {
  const url = new URL(path, "http://localhost"); const body = init?.body ? JSON.parse(String(init.body)) : null;
  calls.push({ path, body });
  let data: unknown = { ok: true };
  if (url.pathname === "/api/roles") {
    if (init?.method === "POST") {
      if (createFailure) return new Response(JSON.stringify({ ok: false, msg: "role save refused" }), { status: 409 });
      createdRole = { id: "created-organizer", name: body.name, status: "active" };
      data = { ok: true, role: createdRole };
    } else {
      if (delayCatalog) await new Promise<void>((resolve) => { releaseCatalog = resolve; });
      if (catalogFailure === "network") return new Response("catalog exploded", { status: 500 });
      data = catalogFailure === "shape" ? { ok: true } : { ok: true, roles: [...metadata, ...(createdRole ? [createdRole] : [])] };
    }
  }
  if (url.pathname === "/api/roles/projects") data = { ok: true, scopesOn: false, projects: [] };
  const profile = [...metadata, ...(createdRole ? [createdRole] : [])].find((role) => url.pathname === `/api/roles/${role.id}`);
  if (profile) data = { ok: true, role: { ...profile, type: "project", scope: "", projects: [] } };
  if (url.pathname === "/api/work/items") data = { items: idle ? cards.map((it) => ({ ...it, column: "done" })) : cards, columns: { "needs-you": 0, running: idle ? 0 : 5, done: idle ? 5 : 0 }, generatedAt: "" };
  if (url.pathname.startsWith("/api/work/items/")) { const id = decodeURIComponent(url.pathname.slice("/api/work/items/".length)); data = { ok: true, card: cards.find((it) => it.id === id) || card(id, historicalMain?.id === id ? historicalMain.roleId : id === "main-b" ? "b" : "a"), item: historicalMain?.id === id ? { ...card(id, historicalMain.roleId), task: "长期背景", roleId: historicalMain.roleId, roleName: "周报助手", kind: "role-main", startedAt: "2026-11-14T00:00:00Z", endedAt: "" } : null }; }
  if (url.pathname === "/api/work/role-sessions") {
    const role = url.searchParams.get("role");
    const cursor = url.searchParams.get("cursor");
    const archived = url.searchParams.get("archived") === "1", q = url.searchParams.get("q") || "";
    if (sessionFailure === "initial") return new Response("sessions exploded", { status: 500 });
    if (sessionFailure === "refresh") return new Response("refresh exploded", { status: 500 });
    if (sessionFailure === "append" && cursor) return new Response("append exploded", { status: 500 });
    const entry = url.searchParams.get("limit") === "5";
    if (entry && entryFailure) return new Response("entry exploded", { status: 500 });
    if (entry && delayedRole && role === delayedRole) await new Promise<void>((resolve) => { delayedSignal = init?.signal; releaseRole = resolve; });
    // 归档栏只回归档记录；未归档栏把归档掉的剔掉（看板卡也会被剔，和真服务端一致）
    const listed = [...cards.filter((it) => !archivedTasks.has(it.id) && !omitListed.has(it.id)), ...(historicalMain?.onFirstPage ? [card(historicalMain.id, historicalMain.roleId)] : [])];
    const pool = entry ? cards : archived ? cards.filter((it) => archivedTasks.has(it.id)) : listed;
    const rows = role ? pool.filter((it) => it.who.roleId === role && (!q || it.title.includes(q))).map((it) => recent(it, archived)) : [];
    const shown = narrowCandidates && url.searchParams.get("limit") === "50" && role === "a" && !q && !archived ? rows.slice(0, 1) : rows;
    data = { ok: true, items: shown, nextCursor: null, total: shown.length, independentTotal: shown.length,
      // 服务端在 archive=1 / q 时只回筛出来的那半边摘要：左栏角标与 mainTaskId 不能被它覆盖
      roles: archived || q ? [] : [{ roleId: "a", roleName: "周报助手", total: 3, running: 3, pending: 0, lastAt: 10, last: "正在整理周报", ...(historicalMain ? { mainTaskId: historicalMain.id } : {}), ...(attention ? { attention } : {}) }, { roleId: "b", roleName: "项目 Owner", total: 1, running: 1, pending: 0, lastAt: 9, last: "查项目" }] };
    if (entry) {
      const payload = data as { items: ReturnType<typeof recent>[]; roles: { roleId: string; activeTaskId?: string }[]; nextCursor: string | null };
      const all = (entryHistory ?? payload.items).filter((row) => row.roleId === role);
      const limit = Number(url.searchParams.get("limit"));
      payload.items = all.slice(0, limit);
      if (all.length > limit) payload.nextCursor = "entry-page-2";
      payload.roles[0]!.activeTaskId = activeA === undefined ? historicalMain?.id || metadata[0]!.mainTaskId : activeA || undefined;
      payload.roles[1]!.activeTaskId = "main-b";
    } else if (cursor === "entry-page-2" && entryHistory) {
      const payload = data as { items: ReturnType<typeof recent>[]; nextCursor: string | null };
      payload.items = entryHistory.filter((row) => row.roleId === role).slice(5);
      payload.nextCursor = null;
    }
    if (independentSearchTotal !== null && q === "matching") data = { ...(data as object), items: Array.from({ length: 30 }, (_, index) => recent(card(`matching-${index}`))), total: independentSearchTotal, independentTotal: independentSearchTotal, nextCursor: "next-page" };
    if (pagedSessions && role === "a" && !q && !archived) data = { ...(data as object), items: [...listed.filter((it) => it.who.roleId === "a").map((it) => recent(it)), ...Array.from({ length: 27 }, (_, index) => recent(card(`page-${index}`)))], total: 65, independentTotal: 65, nextCursor: "next-page" };
  }
  if (url.pathname === "/api/sessions/archived") {
    if (indexFailure) return new Response("index exploded", { status: 500 });
    data = { ok: true, archived: Object.fromEntries([...archivedTasks].map((id) => [id, Date.now()])) };
  }
  if (url.pathname === "/api/sessions/archive") {
    if (archiveFailure) return new Response("archive exploded", { status: 500 });
    const id = String(body?.id || ""), restore = !!body?.restore;
    if (restore) archivedTasks.delete(id); else if (id) archivedTasks.add(id);
    data = { ok: true, msg: restore ? "已恢复到最近会话" : "已归档（会话保留，有新活动会自动回来）" };
  }
  if (url.pathname === "/api/roles/main/open") { const reply = { ...mainOpenReply }; if (delayMain) await new Promise<void>((resolve) => { releaseMain = resolve; }); data = reply; }
  if (url.pathname === "/api/dev/messages") data = { messages: url.searchParams.get("id") === "created-main-a" ? [] : [{ role: "user", text: `原始会话 ${url.searchParams.get("id")}`, ts: "2026-11-14T00:00:00Z" }], turn: "idle", control: "ownward", backend: "codex", providerId: "codex", model: "gpt-6-sol", pending: approval && !approved && url.searchParams.get("id") === "a3" ? [{ requestId: "r1", decisionId: "a3:r1", kind: "bash", toolName: "Bash", brief: "Bash", input: { command: "bun test" }, policy: { verdict: "ask", why: "运行测试" }, rememberLimit: "session" }] : [], queued: [] };
  if (url.pathname === "/api/decisions") data = approval && !approved ? [decision()] : [];
  if (url.pathname === "/api/decisions/a3%3Ar1") { approved = true; data = { ok: true, decision: { ...decision(), state: "decided", choice: "allow" } }; }
  if (url.pathname === "/api/assistant") data = { messages: [] };
  if (url.pathname === "/api/cc/sessions") data = [{ id: "cdx:codex:observe-fixture", kind: "codex", project: "fixture", title: "外部终端会话", mtime: 10 }, ...extraCcSessions];
  if (url.pathname === "/api/cc/session") data = { messages: [{ role: "user", text: "旁观消息原文" }], offset: 19, truncated: false };
  if (url.pathname === "/api/cc/adopt-capability") data = { ok: true, adoptToken: "fixture-capability" };
  if (url.pathname === "/api/cc/adopt") data = { ok: true, task: { id: "adopted-test" } };
  if (url.pathname === "/api/providers/catalog") data = {
    claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
    codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
    agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon", "gemini-4-neon"], efforts: ["low", "medium", "high", "xhigh"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"], "gemini-4-neon": ["low", "medium", "high", "xhigh"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" }, "gemini-4-neon": { displayName: "Gemini 4 Neon", defaultEffort: "high" } } },
    enabled: { claude: true, codex: true, agy: true, codebuddy: false, pi: false },
  };
  if (url.pathname === "/api/engine/active" && (!init?.method || init.method === "GET")) data = { detectedClis: { claude: { installed: true }, codex: { installed: true }, agy: { installed: true }, codebuddy: { installed: false }, pi: { installed: false } } };
  if (url.pathname === "/api/assistant/dispatch-role") data = { ok: true, taskId: "dispatched-new-1", msg: "已派给 周报助手" };
  if (url.pathname === "/api/dev/send") data = { ok: true };
  return new Response(JSON.stringify(data));
}
const { win, h, render, act, until, click, sleep } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=a1",
  fetch: ({ url, init }) => response(url, init),
  setup: async () => {
    roleStore = await import("../roles/store.ts");
    // 真实的焦点层协议与全局快捷键（Escape 优先级、Tab 陷阱都要走生产绑定，不直接调 setMattersOpen）
    const { bindA11y } = await import("../a11y.ts");
    const { bindShortcuts } = await import("../shortcuts.ts");
    const { escBack, peekWorkRow } = await import("../app.tsx");
    const router = await import("../router.ts");
    bindA11y(document);
    bindShortcuts({ go: (tab) => router.navigate({ tab }), back: escBack, peek: peekWorkRow, openNew: () => {}, openSearch: () => {} }, document);
  },
});
beforeEach(async () => {
  const state = await import("../state/work.ts");
  const { roleSessions, roleSummaries, roleRecents, emptySessionListState, resetArchivedIndexForTests } = await import("./store.ts");
  const { resetRecentsForTests } = await import("./recents.ts");
  const { resetRecentCardsForTests } = await import("./recent-cards.ts");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const { detail } = await import("../state/selected.ts");
  // 看板与详情是模块级信号：不重置的话，上一轮的 column=running 会让这一轮 idle 的归档用例一直被判「在跑」
  state.workItems.value = null; state.workError.value = ""; state.recent.value = [];
  detail.value = null;
  // 每个用例从独立的列表状态开始：loaded / items / error 不跨用例残留（首次失败不能被上一轮的 loaded 误判成过期）。
  roleSessions.cancel(); roleSummaries.cancel(); roleRecents.cancel();
  roleSessions.state.value = emptySessionListState();
  roleSummaries.state.value = emptySessionListState();
  roleRecents.state.value = emptySessionListState();
  roleSessions.summaries.value = [];
  resetArchivedIndexForTests();     // 作废在飞请求、清表 / ready / error、节流时间归零（上一个用例的「刚拉过」不能挡住这一轮）
  resetRecentsForTests();
  resetRecentCardsForTests();
  pendingDecisions.value = []; approval = false; approved = false;
  localStorage.removeItem("ownward-role-matters-open");
  localStorage.removeItem("ownward-role-sidebar-collapsed");
  state.mattersOpen.value = false; state.sidebarCollapsed.value = false; state.listOpen.value = false;
  sessionFailure = ""; pagedSessions = false;
  catalogFailure = ""; delayCatalog = false; releaseCatalog = null; createFailure = false; createdRole = null; extraCcSessions = [];
  roleStore.rolesError.value = "";
  roleStore.setRoleCreationPrefill(null);
  idle = false; archiveFailure = false; narrowCandidates = false; indexFailure = false; omitListed = new Set<string>(); archivedTasks = new Set<string>();
  win.happyDOM.setViewport({ width: 1024, height: 768 });
  win.dispatchEvent(new Event("resize"));
});
afterEach(() => { win.happyDOM.setViewport({ width: 1024, height: 768 }); win.dispatchEvent(new Event("resize")); });
let root: HTMLElement;
async function mount(item: string | null = "a1", desktopSidebar = false) {
  if (root) render(null, root);
  const { navigate } = await import("../router.ts"); navigate({ tab: "work", item, drawer: null });
  const { WorkPage } = await import("../work/WorkPage.tsx");
  const { RolesPage } = await import("./RolesPage.tsx");
  const { route } = await import("../router.ts");
  const Shell = () => route.value.tab === "work" ? h(WorkPage, { desktopSidebar }) : route.value.tab === "roles" ? h(RolesPage, {}) : null;
  root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(Shell, {}), root); await sleep(); });
  await until(() => root.querySelector(desktopSidebar ? ".nx-head-bar" : ".nx-rw-role"));
}
async function showRoles() {
  const router = await import("../router.ts");
  await act(() => router.navigate({ tab: "roles", item: null }));
  await until(() => roleButton("周报助手"));
}
const roleButton = (name: string) => [...root.querySelectorAll(".nx-rw-role")].find((node) => node.querySelector("strong")?.textContent === name) || null;
const profileButton = () => root.querySelector('[data-act="role-profile"]');
const longChatButton = () => root.querySelector('[data-act="open-main"]');
async function openRoleProfile() {
  await until(profileButton);
  await click(profileButton());
}
const mattersToggle = () => root.querySelector(".nx-rw-matters-toggle") as HTMLButtonElement | null;
const panel = () => root.querySelector("#nx-role-matters");
const panelRows = () => root.querySelectorAll("#nx-role-matters .nx-rw-session");
const quickTrigger = () => root.querySelector(".nx-rw-quick-trigger") as HTMLButtonElement | null;
const quickMenu = () => root.querySelector(".nx-rw-quick-menu");
const quickItems = () => [...root.querySelectorAll(".nx-rw-quick-menu [role='menuitem']")] as HTMLElement[];
/** 右栏某一行（行按钮 + 「⋯」菜单的外层）：没有这一行时返回 null（不是 undefined），until(... === null) 才等得到 */
const rowFor = (id: string) => (root.querySelector(`#nx-role-matters .nx-rw-session[data-id="${id}"]`)?.closest(".nx-rw-session-row") as HTMLElement | null) ?? null;
async function openQuick() {
  await until(() => quickTrigger());
  if (!quickMenu()) await click(quickTrigger());
  await until(() => quickMenu());
}
async function openMatters() {
  if (!panel()) await click(mattersToggle());
  await until(() => panel());
  await until(() => panel()?.querySelector(".nx-rw-session, .nx-state"));
}
async function closeMatters() {
  if (!panel()) return;
  await click(root.querySelector("#nx-role-matters .nx-rw-aside-close"));
}
/** 头部单行顶栏直接点「过程与改动」切换右侧面板 */
async function openProcessFromMenu() {
  await until(() => root.querySelector(".nx-head-tools [data-act='toggle-drawer']"));
  await click(root.querySelector(".nx-head-tools [data-act='toggle-drawer']"));
}
/** 真实视口变化（happy-dom 的 setViewport 不一定派发 resize；显式补一发，走生产里的 window 监听）。 */
function resizeTo(width: number, height = 900) { win.happyDOM.setViewport({ width, height }); win.dispatchEvent(new Event("resize")); }
/** 按当前 innerWidth 解释 min/max-width，和真实浏览器一致。 */
const dynamicMedia = (query: string) => {
  const min = /\(min-width:\s*(\d+)px\)/.exec(query), max = /\(max-width:\s*(\d+)px\)/.exec(query);
  const matches = (!min || win.innerWidth >= Number(min[1])) && (!max || win.innerWidth <= Number(max[1]));
  return { matches, addEventListener() {}, removeEventListener() {} };
};

test("needs-you first in the Work sidebar, and the right matters column has its own entry", async () => {
  await mount("a2");
  await until(() => mattersToggle());
  expect(panel()).toBeNull();
  expect(mattersToggle()?.getAttribute("aria-expanded")).toBe("false");
  expect(root.querySelector(".nx-role-list .nx-rw-matters")).toBeNull();
  expect(root.querySelector(".nx-role-list .nx-rw-section-head")).toBeNull();
  await until(() => root.querySelector('[data-work-sidebar] [data-key="running"]'));
  const sidebar = root.querySelector("[data-work-sidebar]")!;
  expect([...sidebar.querySelectorAll(".nx-grp")].map((group) => group.getAttribute("data-key"))).toEqual(["needs-you", "running", "review", "done"]);
  expect(sidebar.querySelector(".nx-rw-roles, .nx-rw-sidebar-footer")).toBeNull();
  expect(sidebar.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("会话");
  expect(sidebar.querySelectorAll(".nx-rw-assistant .nx-rw-role")).toHaveLength(1);
  expect(sidebar.querySelector('[data-id="a2"]')?.getAttribute("aria-current")).toBe("true");
  await openMatters();
  expect(root.querySelectorAll("#nx-role-matters .nx-rw-session")).toHaveLength(3);
  expect(root.querySelector(".nx-role-list .nx-rw-matters")).toBeNull();
  await closeMatters();
  expect(panel()).toBeNull();
  // 左侧也收起后，事项入口仍在（中间聊天顶部）
  const state = await import("../state/work.ts");
  const media = g.matchMedia;
  g.matchMedia = (query: string) => ({ matches: query === "(min-width: 1100px)" || query === "(min-width: 1200px)", addEventListener() {}, removeEventListener() {} });
  try {
    state.sidebarCollapsed.value = false;
    await mount("a2");
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(mattersToggle()).not.toBeNull();
    await openMatters();
    expect(panel()).not.toBeNull();
  } finally { render(null, root); g.matchMedia = media; }
});

test("the Work header search opens the global ⌘K palette in-place and legacy work-library URLs normalize to assistant", async () => {
  await mount("a2");
  const router = await import("../router.ts");
  const { paletteOpen } = await import("../palette/hotkey.ts");
  paletteOpen.value = false;
  const search = root.querySelector('[data-work-sidebar] [data-act="open-search"]');
  expect(root.querySelector('[data-work-sidebar] [data-act="work-library"]')).toBeNull();
  await click(search);
  expect(paletteOpen.value).toBe(true);
  expect(router.route.value).toMatchObject({ tab: "work", item: "a2" });
  paletteOpen.value = false;
  await act(async () => { router.navigate({ tab: "work", item: "work-library" }); await sleep(30); });
  expect(router.route.value).toMatchObject({ tab: "work", item: "assistant" });
  render(null, root);
});

const roleSearch = () => root.querySelector<HTMLInputElement>('.nx-roles-directory input[type="search"]')!;
const createRoleButton = () => root.querySelector<HTMLButtonElement>('.nx-roles-directory [data-act="create-role"]');
async function input(element: HTMLInputElement, value: string) {
  await act(async () => { element.value = value; element.dispatchEvent(new Event("input", { bubbles: true })); await sleep(); });
}

test("a search miss opens the existing role form once; only a successful save clears the query and selects the refreshed role", async () => {
  const { route } = await import("../router.ts");
  const { NEW_ROLE_ITEM } = roleStore;
  try {
    await mount("a1");
    await showRoles();
    await input(roleSearch(), "  周报助手  ");
    expect(roleButton("周报助手")).not.toBeNull();
    expect(createRoleButton()).toBeNull();
    await input(roleSearch(), "  素材整理  ");
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")?.textContent).toContain("没有匹配的角色");
    calls.length = 0;
    await click(createRoleButton());
    await until(() => root.querySelector("#nx-rf-name"));
    expect(route.value.item).toBe(NEW_ROLE_ITEM);
    const name = root.querySelector<HTMLInputElement>("#nx-rf-name")!;
    expect(name.value).toBe("素材整理");
    expect(root.querySelector<HTMLInputElement>("#nx-rf-id")!.value).toBe("");
    expect(calls.filter((call) => call.body)).toEqual([]);
    await input(root.querySelector<HTMLInputElement>("#nx-rf-id")!, "organizer");
    await input(name, "整理助手");
    await input(roleSearch(), "另一条搜索");
    expect(name.value).toBe("整理助手"); // 搜索变化和重绘不能覆盖用户已编辑的名字。
    createFailure = true;
    await click(root.querySelector(".nx-rl-form button[type=submit]"));
    await until(() => root.querySelector(".nx-rl-form [role=alert]"));
    expect(root.querySelector(".nx-rl-form [role=alert]")?.textContent).toContain("role save refused");
    expect(route.value.item).toBe(NEW_ROLE_ITEM);
    expect(roleSearch().value).toBe("另一条搜索");
    expect(name.value).toBe("整理助手");
    createFailure = false;
    calls.length = 0;
    await click(root.querySelector(".nx-rl-form button[type=submit]"));
    await until(() => roleButton("整理助手")?.getAttribute("aria-current") === "true");
    expect(route.value).toMatchObject({ tab: "roles", item: "role-chat:created-organizer" });
    expect(roleSearch().value).toBe("");
    expect(calls.filter((call) => call.path === "/api/roles" && call.body).map((call) => [call.body.id, call.body.name])).toEqual([["organizer", "整理助手"]]);
    expect(calls.some((call) => call.path === "/api/roles" && !call.body)).toBe(true);
    expect(calls.filter((call) => call.body).every((call) => call.path === "/api/roles")).toBe(true);
  } finally { render(null, root); }
});

test("cancel keeps the directory query, and a later normal new role form has no stale prefill", async () => {
  const { navigate, route } = await import("../router.ts");
  try {
    await mount("a1");
    await showRoles();
    await input(roleSearch(), "  临时整理  ");
    calls.length = 0;
    await click(createRoleButton());
    await until(() => root.querySelector("#nx-rf-name"));
    expect(root.querySelector<HTMLInputElement>("#nx-rf-name")!.value).toBe("临时整理");
    await click(root.querySelector(".nx-rl-form .nx-f-acts button[type=button]"));
    await until(() => route.value.tab === "roles" && route.value.item === null);
    expect(roleSearch().value).toBe("  临时整理  ");
    expect(calls.filter((call) => call.body)).toEqual([]);
    await act(async () => { navigate({ tab: "work", item: roleStore.NEW_ROLE_ITEM }); await sleep(); });
    await until(() => root.querySelector("#nx-rf-name"));
    expect(root.querySelector<HTMLInputElement>("#nx-rf-name")!.value).toBe("");
  } finally { render(null, root); }
});

test("an unloaded or failed role catalog never claims a search miss; retry enables creation after a successful read", async () => {
  try {
    await mount("a1");
    roleStore.roles.value = null;
    delayCatalog = true;
    const { navigate } = await import("../router.ts");
    await act(() => navigate({ tab: "roles", item: null }));
    await input(roleSearch(), "新助手");
    await until(() => releaseCatalog);
    expect(root.querySelector(".nx-roles-directory .nx-rw-loading")?.textContent).toContain("正在载入角色");
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")).toBeNull();
    expect(createRoleButton()).toBeNull();
    catalogFailure = "network"; delayCatalog = false;
    await act(async () => { releaseCatalog?.(); await sleep(); });
    await until(() => roleStore.rolesError.value);
    expect(root.querySelector(".nx-roles-directory .nx-rw-notice")?.textContent).toContain("角色资料暂未更新");
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")).toBeNull();
    expect(createRoleButton()).toBeNull();
    catalogFailure = "";
    await click(root.querySelector(".nx-roles-directory .nx-rw-notice button"));
    await until(createRoleButton);
    expect(roleStore.rolesError.value).toBe("");
    await input(roleSearch(), "   ");
    expect(createRoleButton()).toBeNull();
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")).toBeNull();
  } finally { delayCatalog = false; releaseCatalog?.(); render(null, root); }
});

test("a stale catalog is kept visible but loading and malformed refreshes cannot offer creation", async () => {
  try {
    await mount("a1");
    await showRoles();
    await input(roleSearch(), "新助手");
    expect(createRoleButton()).not.toBeNull();
    delayCatalog = true;
    let refresh: Promise<void>;
    await act(async () => { refresh = roleStore.loadRoles(); await sleep(); });
    await until(() => releaseCatalog);
    expect(createRoleButton()).toBeNull();
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")).toBeNull();
    catalogFailure = "shape"; delayCatalog = false;
    await act(async () => { releaseCatalog?.(); await refresh!; });
    expect(roleStore.rolesError.value).toBe("角色列表形状不对");
    expect(createRoleButton()).toBeNull();
    expect(root.querySelector(".nx-roles-directory .nx-grp-empty")).toBeNull();
    await input(roleSearch(), "周报助手");
    expect(roleButton("周报助手")).not.toBeNull();
  } finally { delayCatalog = false; releaseCatalog?.(); render(null, root); }
});

test("Space only opens a peek when its matters row is visible", async () => {
  await mount("a1");
  const state = await import("../state/work.ts"), board = state.workItems.value!;
  const pressSpace = async () => {
    const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    await act(async () => { document.body.dispatchEvent(event); await sleep(); });
    return event.defaultPrevented;
  };
  try {
    await act(async () => {
      state.workItems.value = { ...board, items: [{ ...board.items[0]!, column: "needs-you", seen: false }] };
      await sleep();
    });
    const row = root.querySelector<HTMLElement>('[data-work-sidebar] .nx-row[data-bucket="needs-you"]')!;
    row.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.focus();
    expect(await pressSpace()).toBe(true);
    expect(state.peekItem.value).toBe("a1");
    await showRoles();
    expect(state.peekItem.value).toBeNull();
    expect(await pressSpace()).toBe(false);
    expect(state.peekItem.value).toBeNull();
  } finally { state.closePeek(); state.workItems.value = board; render(null, root); }
});

test("leaving the roles tab cancels a pending role entry", async () => {
  delayedRole = "b";
  try {
    await mount("a1");
    await showRoles();
    await click(roleButton("项目 Owner"));
    await until(() => releaseRole);
    const router = await import("../router.ts");
    await act(() => router.navigate({ tab: "today" }));
    await until(() => delayedSignal?.aborted);
    await act(async () => { releaseRole!(); await sleep(); });
    expect(router.route.value.tab).toBe("today");
  } finally {
    delayedRole = "";
    releaseRole?.(); releaseRole = null;
    render(null, root);
  }
});

test("opening the right column remembers across refresh and never rewrites the task, composer or draft", async () => {
  await mount("a2");
  const router = await import("../router.ts"), state = await import("../state/work.ts");
  const original = router.route.value.item, textarea = root.querySelector("textarea") as HTMLTextAreaElement;
  textarea.value = "右侧开合不能丢的草稿"; textarea.dispatchEvent(new Event("input", { bubbles: true }));
  await openMatters();
  expect(localStorage.getItem("ownward-role-matters-open")).toBe("true");
  expect(router.route.value.item).toBe(original);
  expect(root.querySelector("textarea") === textarea).toBe(true);
  expect(textarea.value).toBe("右侧开合不能丢的草稿");
  await closeMatters();
  expect(localStorage.getItem("ownward-role-matters-open")).toBe("false");
  expect(router.route.value.item).toBe(original);
  expect(root.querySelector("textarea") === textarea).toBe(true);
  // 刷新：内存里的信号丢掉，只留 localStorage，挂载后仍按上次开合恢复
  await openMatters();
  render(null, root);
  state.mattersOpen.value = false;
  await mount("a2");
  await until(() => panel());
  await until(() => root.querySelectorAll("#nx-role-matters .nx-rw-session").length === 3);
  expect(router.route.value.item).toBe("a2");
});

test("role names open long chats while explicit work selection preserves exact drafts and native Composer", async () => {
  await mount();
  await openMatters();
  expect(panelRows()).toHaveLength(3);
  expect(root.querySelector(".nx-role-list .nx-row[aria-current='true'] .nx-row-role")?.textContent).toBe("周报助手");
  await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
  await until(() => root.querySelector(".nx-chat")?.textContent?.includes("原始会话 a2"));
  const ta = root.querySelector("textarea") as HTMLTextAreaElement; ta.value = "a2 的独立草稿"; ta.dispatchEvent(new Event("input", { bubbles: true }));
  await showRoles(); await click(roleButton("项目 Owner"));
  await until(() => root.querySelector('[data-act="continue-active"]'));
  await click(root.querySelector('[data-act="continue-active"]'));
  await until(() => root.querySelector(".nx-chat")?.textContent?.includes("原始会话 main-b"));
  await until(() => panelRows().length === 1);
  await showRoles(); await click(roleButton("周报助手"));
  await until(() => root.querySelector('[data-act="continue-active"]'));
  await click(root.querySelector('[data-act="continue-active"]'));
  await until(() => root.querySelector(".nx-chat")?.textContent?.includes("原始会话 main-a"));
  await until(() => panelRows().length === 3);
  await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
  await until(() => root.querySelector(".nx-chat")?.textContent?.includes("原始会话 a2"));
  expect((root.querySelector("textarea") as HTMLTextAreaElement).value).toBe("a2 的独立草稿");
  await act(async () => { root.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(); });
  expect(calls.findLast((call) => call.path === "/api/dev/send")?.body).toMatchObject({ id: "a2", text: "a2 的独立草稿" });
  expect(calls.findLast((call) => call.path === "/api/dev/send")?.body.clientMutationId).toBeTruthy();
  await click(root.querySelector("#nx-role-matters [aria-label='新建会话']"));
  expect((await import("../router.ts")).route.value.item).toBe("new:role:a");
  render(null, root);
});

test("native approval Dock targets the exact task, and a process overlay leaves the right matters list present", async () => {
  approval = true;
  await mount("a3");
  await openMatters();
  await until(() => root.querySelector(".nx-dock [data-act='allow']"));
  expect(root.querySelector(".nx-dock-cmd")?.textContent).toContain("bun test");
  await click(root.querySelector(".nx-dock [data-act='allow']"));
  expect(calls.findLast((call) => call.path === "/api/decisions/a3%3Ar1")?.body).toMatchObject({ choice: "allow", via: "web" });
  // 顶栏「过程与改动」打开面板并与右侧会话栏互斥，⌘J 照旧开合
  expect(root.querySelector(".nx-drawer-toggle")).toBeNull();
  await openProcessFromMenu();
  await until(() => root.querySelector(".nx-drawer"));
  expect(root.querySelector(".nx-drawer")?.getAttribute("data-overlay")).toBe("true");
  expect(panel()).toBeNull();
  const router = await import("../router.ts");
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true })); await sleep(); });
  await until(() => root.querySelector(".nx-drawer") === null);
  expect(router.route.value.drawer).toBe("off");
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true })); await sleep(); });
  await until(() => root.querySelector(".nx-drawer"));
  expect(router.route.value.drawer).toBe("process");
  render(null, root);
});

test("external navigation cancels a pending role switch before its late list can replace the deep link", async () => {
  approval = false; delayedRole = "b";
  await mount("a1");
  await showRoles(); await click(roleButton("项目 Owner"));
  await until(() => releaseRole);
  await act(async () => { (await import("../router.ts")).navigate({ tab: "work", item: "a3" }); await sleep(); });
  delayedRole = ""; releaseRole!(); releaseRole = null;
  for (let i = 0; i < 4; i++) await act(async () => { await sleep(); });
  expect((await import("../router.ts")).route.value.item).toBe("a3");
  expect(root.querySelector(".nx-role-list .nx-row[aria-current='true'] .nx-row-role")?.textContent).toBe("周报助手");
  render(null, root);
});


test("phone Back from a role session restores role search, scroll and focus", async () => {
  const media = g.matchMedia;
  g.matchMedia = (query: string) => ({ matches: query === "(max-width: 640px)", addEventListener() {}, removeEventListener() {} });
  try {
    await mount(null);
    const router = await import("../router.ts");
    expect(router.route.value.item).toBeNull();
    await showRoles();
    const search = root.querySelector<HTMLInputElement>(".nx-roles-page input[type=search]")!;
    await act(async () => { search.value = "周报"; search.dispatchEvent(new Event("input", { bubbles: true })); await sleep(); });
    expect(roleButton("项目 Owner")).toBeNull();
    const list = root.querySelector<HTMLElement>(".nx-roles-page .nx-rw-roles")!;
    list.scrollTop = 80;
    await click(roleButton("周报助手"));
    await until(() => router.route.value.item === "role-chat:a" && root.querySelector('[data-act="continue-active"]'));
    await click(root.querySelector('[data-act="continue-active"]'));
    await until(() => router.route.value.item === "main-a" && root.querySelector("textarea"));
    expect(router.backPlace()).toBe("角色");
    await act(async () => { history.back(); await sleep(120); });
    await until(() => router.route.value.tab === "roles" && router.route.value.item === "role-chat:a");
    await act(async () => { history.back(); await sleep(120); });
    await until(() => router.route.value.tab === "roles" && !router.route.value.item && document.activeElement === roleButton("周报助手"));
    expect(root.querySelector<HTMLInputElement>(".nx-roles-page input[type=search]")?.value).toBe("周报");
    expect(root.querySelector<HTMLElement>(".nx-roles-page .nx-rw-roles")?.scrollTop).toBe(80);
  } finally { render(null, root); g.matchMedia = media; }
});

async function triggerRoleHistoryClose(method: "arrow" | "Escape") {
  const arrow = root.querySelector<HTMLButtonElement>(".nx-roles-page .nx-head .nx-back");
  expect(arrow?.getAttribute("aria-label")).toBe("返回角色");
  if (method === "arrow") await click(arrow);
  else await act(() => arrow!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
}

for (const method of ["arrow", "Escape"] as const) {
  test(`role history close via ${method} replaces a direct bookmark without reopening it on browser Back`, async () => {
    await mount("a1");
    const router = await import("../router.ts");
    try {
      await act(() => {
        history.pushState(null, "", "/?tab=roles&item=role-chat%3Aa");
        router.resetRouteForTests();
      });
      await until(() => root.querySelector("#nx-role-chat-title"));
      const length = history.length;
      await triggerRoleHistoryClose(method);
      await until(() => root.querySelector(".nx-roles-directory") && !root.querySelector("#nx-role-chat-title"));
      expect(location.search).toBe("?tab=roles");
      await act(() => history.back());
      await until(() => router.route.value.tab === "work");
      expect(history.length).toBe(length);
      expect(router.route.value.item).toBe("a1");
    } finally { render(null, root); }
  });

  test(`role history close via ${method} returns to the directory entry and restores its position`, async () => {
    activeA = null;
    try {
      await mount("a1");
      const router = await import("../router.ts");
      await showRoles();
      const search = root.querySelector<HTMLInputElement>(".nx-roles-page input[type=search]")!;
      await act(() => { search.value = "助手"; search.dispatchEvent(new Event("input", { bubbles: true })); });
      const list = root.querySelector<HTMLElement>(".nx-roles-page .nx-rw-roles")!;
      list.scrollTop = 70;
      await click(roleButton("周报助手"));
      await until(() => router.route.value.item === "role-chat:a");
      // On desktop, selecting another idle role changes the selection within the same detail entry.
      await click(roleButton("历史助手"));
      await until(() => router.route.value.item === "role-chat:old");
      await triggerRoleHistoryClose(method);
      await until(() => router.route.value.item === null && document.activeElement === roleButton("周报助手"));
      expect(root.querySelector<HTMLInputElement>(".nx-roles-page input[type=search]")?.value).toBe("助手");
      expect(root.querySelector<HTMLElement>(".nx-roles-page .nx-rw-roles")?.scrollTop).toBe(70);
      await act(() => history.forward());
      await until(() => router.route.value.item === "role-chat:old");
    } finally { activeA = undefined; render(null, root); }
  });
}

test("a cleared desktop selection opens the assistant; leaving work preserves the Today address", async () => {
  await mount("a1");
  const router = await import("../router.ts");
  const { roleSessions } = await import("./store.ts");
  await act(async () => { router.navigate({ item: null }); await sleep(); });
  await act(async () => { await roleSessions.load("role:a"); await sleep(); });
  expect(router.route.value.item).toBe("assistant");
  await act(async () => { router.navigate({ tab: "today" }); await sleep(); });
  await act(async () => { await roleSessions.load("role:a"); await sleep(); });
  expect(router.route.value.tab).toBe("today");
  expect(router.route.value.item).toBeNull();
  render(null, root);
});


test("long conversation and independent matters are separate entry points with one native composer", async () => {
  await mount("a1");
  expect(mattersToggle()?.textContent).toContain("会话");
  await until(() => root.querySelector(".nx-rw-quick-trigger"));
  const quick = root.querySelector(".nx-rw-quick-trigger");
  expect(quick?.textContent).toContain("当前");
  expect(quick?.textContent).toContain("事项 a1");       // 独立事项：当前就是它
  await openMatters();
  expect(panelRows()).toHaveLength(3);
  await showRoles(); await click(roleButton("周报助手"));
  await until(() => root.querySelector('[data-act="continue-active"]'));
  await click(root.querySelector('[data-act="continue-active"]'));
  await until(() => quickTrigger()?.textContent?.includes("角色聊天"));
  expect(root.querySelector(".nx-rw-context")).toBeNull();
  expect((await import("../router.ts")).route.value.item).toBe("main-a");
  expect(root.querySelectorAll("textarea")).toHaveLength(1);
  expect(panelRows()).toHaveLength(3);
  await click(root.querySelector(".nx-rw-quick-new"));
  expect((await import("../router.ts")).route.value.item).toBe("new:role:a");
  render(null, root);
});

test("archived roles disable creating a new session in matters list", async () => {
  const originalStatus = metadata[0]!.status;
  try {
    metadata[0]!.status = "archived";
    await mount("a1");
    await openMatters();
    await until(() => !!(root.querySelector("#nx-role-matters [aria-label='新建会话']") as HTMLButtonElement)?.disabled);
    expect((root.querySelector("#nx-role-matters [aria-label='新建会话']") as HTMLButtonElement).disabled).toBe(true);
    render(null, root);
  } finally { metadata[0]!.status = originalStatus; }
});

test("the role entry stays on the role page and offers an explicit continue action for an active session", async () => {
  activeA = "active-outside-page";
  try {
    await mount("a1");
    const router = await import("../router.ts");
    const postsBefore = calls.filter((call) => call.path === "/api/roles/main/open").length;
    await showRoles(); await click(roleButton("周报助手"));
    await until(() => router.route.value.item === "role-chat:a" && root.querySelector('[data-act="continue-active"]'));
    expect(root.querySelector("#nx-role-chat-title")?.textContent).toBe("周报助手 · 会话");
    await click(root.querySelector('[data-act="continue-active"]'));
    await until(() => router.route.value.item === "active-outside-page");
    expect(calls.filter((call) => call.path === "/api/roles/main/open")).toHaveLength(postsBefore);
  } finally { activeA = undefined; render(null, root); }
});

test("an idle role shows the newest five sessions oldest to newest, with a retry if history could not load", async () => {
  activeA = null;
  entryFailure = true;
  entryHistory = Array.from({ length: 7 }, (_, i) => ({
    ...recent(card(`history-${i}`)), lastAt: Date.parse("2026-11-22T00:00:00Z") - i * 86400000,
    status: "exited", runnerState: { pending: [], turn: "idle" }, archived: i === 4,
  }));
  try {
    await mount("a1");
    const router = await import("../router.ts");
    await showRoles(); await click(roleButton("周报助手"));
    await until(() => root.querySelector("[role='alert']")?.textContent?.includes("entry exploded"));
    entryFailure = false;
    await click(root.querySelector("[role='alert'] button"));
    const rows = () => [...root.querySelectorAll(".nx-rw-center .nx-rw-session")];
    await until(() => rows().length === 5);
    expect(router.route.value).toMatchObject({ tab: "roles", item: "role-chat:a" });
    expect(rows().map((row) => row.getAttribute("data-id"))).toEqual(["history-4", "history-3", "history-2", "history-1", "history-0"]);
    expect(rows()[0]?.textContent).toContain("已归档");
    expect(root.querySelector("#nx-role-chat-title")?.textContent).toBe("周报助手 · 会话");
    const newSessionBtn = root.querySelector<HTMLButtonElement>('[data-act="new-session"]');
    expect(newSessionBtn?.textContent).toContain("新建会话");
    expect(newSessionBtn?.disabled).toBe(false);
    expect(profileButton()?.textContent).toContain("角色资料");
    expect(longChatButton()).toBeNull();
    expect(panel()).toBeNull();
    // 从角色会话页点「新建会话」进入该角色草稿页，返回后焦点回到「新建会话」按钮
    await click(newSessionBtn);
    expect(router.route.value).toMatchObject({ tab: "work", item: "new:role:a" });
    await act(async () => { history.back(); await sleep(120); });
    await until(() => router.route.value.tab === "roles" && router.route.value.item === "role-chat:a" && document.activeElement === root.querySelector('[data-act="new-session"]') && rows().length === 5);
    await click(rows()[2]!);
    expect(router.route.value.item).toBe("history-2");
    expect(router.backPlace()).toBe("角色");
    activeA = "history-2";
    await click(root.querySelector(".nx-head .nx-back"));
    await until(() => router.route.value.item === "role-chat:a" && rows().length === 5);
    // Returning from a running task keeps the history visible. Clicking the role again stays on role page and shows continue banner.
    await showRoles(); await click(roleButton("周报助手"));
    await until(() => router.route.value.item === "role-chat:a" && root.querySelector('[data-act="continue-active"]'));
    await click(root.querySelector('[data-act="continue-active"]'));
    await until(() => router.route.value.item === "history-2");
    const length = history.length;
    expect(history.length).toBe(length);
  } finally { activeA = undefined; entryHistory = undefined; entryFailure = false; render(null, root); }
});

test("attention badge opens the authoritative task outside the page without touching the right panel's open choice", async () => {
  await mount("a2");
  const { roleSessions } = await import("./store.ts");
  const state = await import("../state/work.ts");
  attention = { count: 2, taskId: "outside-page-150", requestedAt: "2026-11-14T08:00:00Z" };
  await act(async () => { await roleSessions.load("role:a"); await sleep(); });
  await showRoles();
  await until(() => root.querySelector(".nx-rw-attention"));
  const badge = root.querySelector(".nx-rw-attention")!;
  expect(badge.textContent).toBe("2");
  expect(badge.getAttribute("aria-label")).toContain("2 件事需要你");
  expect(root.querySelector(".nx-rw-role .nx-rw-attention")).toBeNull();
  // 关着时点角标：只换中间聊天，不擅自打开右栏
  await click(root.querySelector(".nx-rw-attention"));
  await until(() => root.querySelector(".nx-work"));
  expect((await import("../router.ts")).route.value.item).toBe("outside-page-150");
  expect(panel()).toBeNull();
  expect(state.mattersOpen.value).toBe(false);
  await until(() => root.querySelector(".nx-chat")?.textContent?.includes("原始会话 outside-page-150"));
  // 再从角色页点角标，工作区仍按原来偏好打开事项栏。
  await openMatters();
  await showRoles();
  await click(root.querySelector(".nx-rw-attention"));
  await until(() => panel());
  expect(state.mattersOpen.value).toBe(true);
  await until(() => panelRows().length === 4);
  await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a1"]'));
  await showRoles(); await click(roleButton("周报助手"));
  await until(() => root.querySelector('[data-act="continue-active"]'));
  await click(root.querySelector('[data-act="continue-active"]'));
  await until(() => root.querySelector(".nx-work"));
  expect((await import("../router.ts")).route.value.item).toBe("main-a");
  attention = undefined;
  await act(async () => { (await import("../state/decisions.ts")).pendingDecisions.value = []; await sleep(); });
  await showRoles();
  await until(() => !root.querySelector(".nx-rw-attention"));
  render(null, root);
});


test("a historical main without metadata flags is pinned from complete summary even outside page one, never listed as an independent matter", async () => {
  const original = { ...metadata[0]! };
  Reflect.deleteProperty(metadata[0]!, "mainTaskId");
  metadata[0]!.mainSession = false;
  try {
    historicalMain = { id: "unflagged-main", roleId: "a", onFirstPage: false };
    await mount("a1");
    await until(() => !roleStore.roles.value?.[0]?.mainSession);
    await showRoles(); await click(roleButton("周报助手"));
    await until(() => root.querySelector('[data-act="continue-active"]'));
    await click(root.querySelector('[data-act="continue-active"]'));
    expect((await import("../router.ts")).route.value.item).toBe("unflagged-main");
    await until(() => root.querySelector(".nx-rw-quick-trigger")?.textContent?.includes("角色聊天"));
    await openMatters();
    expect(root.querySelector('#nx-role-matters .nx-rw-session[data-id="unflagged-main"]')).toBeNull();
    historicalMain.onFirstPage = true;
    await act(async () => { await (await import("./store.ts")).roleSessions.load("role:a"); await sleep(); });
    expect(root.querySelector('#nx-role-matters .nx-rw-session[data-id="unflagged-main"]')).toBeNull();
    expect(panelRows()).toHaveLength(3);
    render(null, root);
  } finally { historicalMain = null; Object.assign(metadata[0]!, original); }
});


test("the right panel shows the full filtered total beyond page one and keeps the real item count", async () => {
  await mount("a1");
  await openMatters();
  independentSearchTotal = 65;
  try {
    const query = root.querySelector("#nx-role-matters input[type='search']") as HTMLInputElement;
    await act(async () => { query.value = "matching"; query.dispatchEvent(new Event("input", { bubbles: true })); await sleep(); });
    await until(() => root.querySelector("#nx-role-matters .nx-rw-count")?.textContent?.includes("65"));
    expect(panelRows()).toHaveLength(30);
    expect(root.querySelector(".nx-head-bar .nx-rw-crumb-home")?.textContent).toContain("周报助手");
    expect(root.querySelector('#nx-role-matters .nx-rw-session[data-id="main-a"]')).toBeNull();
    expect(mattersToggle()?.textContent).toContain("65");
    render(null, root);
  } finally { independentSearchTotal = null; }
});


test("left Work sidebar and right matters open independently on desktop; switching roles never auto-opens the column", async () => {
  const media = g.matchMedia;
  win.happyDOM.setViewport({ width: 1440, height: 900 }); win.dispatchEvent(new Event("resize"));
  g.matchMedia = (query: string) => ({ matches: query === "(min-width: 1100px)" || query === "(min-width: 1200px)", addEventListener() {}, removeEventListener() {} });
  const state = await import("../state/work.ts");
  try {
    await mount("a2");
    const router = await import("../router.ts");
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-sidebar-collapsed")).toBeFalsy();
    expect(panel()).toBeNull();
    // 换角色不自动打开右栏
    await showRoles(); await click(roleButton("项目 Owner"));
    await until(() => root.querySelector('[data-act="continue-active"]'));
    await click(root.querySelector('[data-act="continue-active"]'));
    await until(() => router.route.value.item === "main-b");
    expect(panel()).toBeNull();
    expect(state.mattersOpen.value).toBe(false);
    // 打开右栏：占一列；再点同一个入口就关掉
    await openMatters();
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("column");
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-open")).toBe("true");
    await click(mattersToggle());
    expect(panel()).toBeNull();
    expect(state.mattersOpen.value).toBe(false);
    await openMatters();
    // 收起左栏：右栏仍开着
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(panel()).not.toBeNull();
    expect(state.mattersOpen.value).toBe(true);
    // 恢复左栏：右栏开合不受影响
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(root.querySelector(".nx-role-layout")?.hasAttribute("data-sidebar-collapsed")).toBe(false);
    expect(panel()).not.toBeNull();
    // 栏里关闭：左栏不动
    await closeMatters();
    expect(panel()).toBeNull();
    expect(root.querySelector(".nx-role-layout")?.hasAttribute("data-sidebar-collapsed")).toBe(false);
    expect(router.route.value.item).toBe("main-b");
    render(null, root);
  } finally { render(null, root); g.matchMedia = media; state.mattersOpen.value = false; state.sidebarCollapsed.value = false; localStorage.removeItem("ownward-role-matters-open"); }
});

test("narrow screens use one overlay at a time: the right sheet closes from its backdrop and the left drawer hides it", async () => {
  const media = g.matchMedia;
  g.matchMedia = (query: string) => ({ matches: query === "(max-width: 640px)", addEventListener() {}, removeEventListener() {} });
  const state = await import("../state/work.ts");
  try {
    await mount("a2");
    await openMatters();
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("overlay");
    expect(root.querySelector(".nx-rw-matters-backdrop")).not.toBeNull();
    // 遮罩关闭，焦点回到入口（卸载帧之后）
    await click(root.querySelector(".nx-rw-matters-backdrop"));
    await until(() => panel() === null);
    await until(() => document.activeElement === mattersToggle());
    expect(state.mattersOpen.value).toBe(false);
    // 打开右栏后再开左栏：只留左栏一个遮罩，右栏开合偏好不动
    await openMatters();
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(state.listOpen.value).toBe(true);
    expect(panel()).toBeNull();
    expect(root.querySelector(".nx-rw-matters-backdrop")).toBeNull();
    expect(root.querySelector(".nx-list-backdrop")).not.toBeNull();
    expect(state.mattersOpen.value).toBe(true);
    // 关掉左栏，右栏按原偏好回来
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(state.listOpen.value).toBe(false);
    await until(() => panel());
    render(null, root);
  } finally { render(null, root); g.matchMedia = media; state.mattersOpen.value = false; state.listOpen.value = false; localStorage.removeItem("ownward-role-matters-open"); }
});

test("phone list keeps the right panel preference but renders no modal; browser Back from an item clears the active sheet", async () => {
  const media = g.matchMedia; g.matchMedia = dynamicMedia;
  const state = await import("../state/work.ts"), router = await import("../router.ts");
  try {
    resizeTo(390, 844);
    localStorage.setItem("ownward-role-matters-open", "true");
    await act(async () => { router.navigate({ tab: "work", item: null }); await sleep(); });
    await mount(null);
    expect(state.mattersOpen.value).toBe(true);
    expect(panel()).toBeNull();
    expect(root.querySelector("[aria-modal='true']")).toBeNull();
    expect(root.querySelector("[data-overlay='true']")).toBeNull();
    await until(() => root.querySelector('[data-work-sidebar] [data-id="a2"]'));
    const row = root.querySelector<HTMLElement>('[data-work-sidebar] [data-id="a2"]')!;
    row.focus(); await click(row);
    await until(() => panel());
    expect(panel()?.getAttribute("aria-modal")).toBe("true");
    // 浏览器后退回列表：活动 modal 消失，偏好保留，键盘仍可用
    await act(async () => { history.back(); await sleep(120); });
    await until(() => router.route.value.item === null);
    await until(() => panel() === null);
    expect(state.mattersOpen.value).toBe(true);
    expect(root.querySelector("[aria-modal='true']")).toBeNull();
    expect(document.activeElement).toBe(row);
  } finally { render(null, root); g.matchMedia = media; state.mattersOpen.value = false; localStorage.removeItem("ownward-role-matters-open"); }
});

test("1200/1280 with a 400px role column picks sheet vs column by real space; resize and collapse keep task, draft and preference", async () => {
  const media = g.matchMedia; g.matchMedia = dynamicMedia;
  const state = await import("../state/work.ts"), router = await import("../router.ts");
  try {
    localStorage.setItem("ownward-next-work-list-w", "400");
    resizeTo(1280);
    await mount("a2");
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("column");
    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "400px 左栏也要保住草稿"; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await openMatters();
    expect(state.mattersOpen.value).toBe(true);
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("column");
    // 桌面占列不伪装 modal
    expect(panel()?.getAttribute("data-overlay")).toBeNull();
    expect(panel()?.getAttribute("aria-modal")).toBeNull();
    // 窗口缩到 1200：占列会让聊天只剩 436，必须改浮层；开合、任务、草稿都不动
    resizeTo(1200);
    await until(() => root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode") === "overlay");
    expect(panel()?.getAttribute("data-overlay")).toBe("true");
    expect(panel()?.getAttribute("aria-modal")).toBe("true");
    expect(state.mattersOpen.value).toBe(true);
    expect(router.route.value.item).toBe("a2");
    expect(root.querySelector("textarea") === textarea).toBe(true);
    expect(textarea.value).toBe("400px 左栏也要保住草稿");
    // 收起左栏：1200 又能占列
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    await until(() => root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode") === "column");
    expect(state.mattersOpen.value).toBe(true);
    expect(router.route.value.item).toBe("a2");
    // 恢复左栏：回到浮层，偏好仍是开
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    await until(() => root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode") === "overlay");
    expect(state.mattersOpen.value).toBe(true);
    expect(localStorage.getItem("ownward-role-matters-open")).toBe("true");
  } finally { render(null, root); g.matchMedia = media; localStorage.removeItem("ownward-next-work-list-w"); state.mattersOpen.value = false; state.sidebarCollapsed.value = false; localStorage.removeItem("ownward-role-matters-open"); localStorage.removeItem("ownward-role-sidebar-collapsed"); }
});

test("narrow sheet owns Escape and focus: closes only itself, restores the entry, never walks back or denies approvals", async () => {
  const media = g.matchMedia; g.matchMedia = dynamicMedia;
  const state = await import("../state/work.ts"), router = await import("../router.ts");
  const { focusables } = await import("../a11y.ts");
  const { escBack } = await import("../app.tsx");
  try {
    resizeTo(390, 844);
    await act(async () => { router.navigate({ tab: "today" }); await sleep(); });
    await mount("a2");
    expect(router.backPlace()).toBe("今日");
    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    textarea.value = "sheet 不能丢的草稿"; textarea.dispatchEvent(new Event("input", { bubbles: true }));
    const decisions = () => calls.filter((call) => call.path.startsWith("/api/decisions")).length;
    const beforeDecisions = decisions();
    await openMatters();
    expect(panel()?.getAttribute("data-overlay")).toBe("true");
    expect(panel()?.getAttribute("aria-modal")).toBe("true");
    await until(() => !!panel()?.contains(document.activeElement));
    await act(async () => { await sleep(30); });   // 让 a11y 的入场聚焦（setTimeout 0）落定
    // Tab 只在 sheet 里循环（不能进背后聊天）
    const items = focusables(panel()!);
    items[items.length - 1]!.focus();
    await act(async () => { items[items.length - 1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); await sleep(); });
    expect(panel()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement === items[0]).toBe(true);
    // 输入框里的 Escape 也先关 sheet；不返回今日、不丢草稿、不动审批
    const search = panel()!.querySelector("input[type='search']") as HTMLInputElement;
    search.focus();
    await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(); });
    await until(() => panel() === null);
    expect(router.route.value.tab).toBe("work");
    expect(router.route.value.item).toBe("a2");
    expect(router.backPlace()).toBe("今日");
    await until(() => document.activeElement === mattersToggle());
    expect(state.mattersOpen.value).toBe(false);
    expect(textarea.value).toBe("sheet 不能丢的草稿");
    expect(decisions()).toBe(beforeDecisions);
    // sheet 开着时再点「过程与改动」：两个右侧抽屉互斥，sheet 自动收起，焦点进入过程面板，Escape 关过程面板不丢草稿不动审批
    await openMatters();
    await until(() => !!panel()?.contains(document.activeElement));
    await openProcessFromMenu();
    await until(() => root.querySelector(".nx-drawer"));
    expect(router.route.value.drawer).toBe("process");
    expect(panel()).toBeNull();
    await until(() => !!root.querySelector(".nx-drawer")?.contains(document.activeElement));
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(); });
    await until(() => root.querySelector(".nx-drawer") === null);
    expect(router.route.value.item).toBe("a2");
    expect(decisions()).toBe(beforeDecisions);
    // escBack 的兜底分支：直接调用也只关 sheet，不返回上一页
    await openMatters();
    await act(async () => { expect(escBack()).toBe(true); await sleep(); });
    await until(() => panel() === null);
    expect(router.route.value.tab).toBe("work");
    expect(router.route.value.item).toBe("a2");
    await until(() => document.activeElement === mattersToggle());
    // 过程面板开着时再开事项 sheet：两者互斥，过程面板关闭且焦点进入 sheet；此时按 ⌘J 切回过程面板并自动收起 sheet
    await openProcessFromMenu();
    await until(() => root.querySelector(".nx-drawer"));
    await openMatters();
    await until(() => root.querySelector(".nx-drawer") === null);
    await until(() => !!panel()?.contains(document.activeElement));
    expect(router.route.value.drawer).toBe("off");
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true })); await sleep(); });
    await until(() => root.querySelector(".nx-drawer"));
    expect(router.route.value.drawer).toBe("process");
    expect(panel()).toBeNull();
  } finally { render(null, root); g.matchMedia = media; state.mattersOpen.value = false; localStorage.removeItem("ownward-role-matters-open"); }
});

test("a failed first load is visible on the closed entry and retry recovers", async () => {
  sessionFailure = "initial";
  await mount("a2");
  await until(() => root.querySelector(".nx-rw-matters-alert"));
  const alert = root.querySelector(".nx-rw-matters-alert") as HTMLButtonElement;
  expect(alert.textContent).toContain("加载失败");
  expect(alert.getAttribute("title")).toContain("sessions exploded");
  expect(mattersToggle()?.querySelector(".nx-rw-matters-count")?.textContent).toBe("—");
  expect(panel()).toBeNull();
  sessionFailure = "";
  await click(alert);
  await until(() => !root.querySelector(".nx-rw-matters-alert"));
  await openMatters();
  await until(() => !root.querySelector("#nx-role-matters .nx-rw-loading"));
  expect(root.querySelector("#nx-role-matters .nx-rw-notice")).toBeNull();
  expect(panelRows()).toHaveLength(3);
  render(null, root);
});

test("a refresh failure keeps the known count and exposes a stale retry while the panel is closed", async () => {
  await mount("a2");
  await openMatters();
  await until(() => panelRows().length === 3);
  await closeMatters();
  await act(async () => { await sleep(350); });   // 让看板到达触发的 300ms 重载先落定，避免它把这次失败冲掉
  const { roleSessions } = await import("./store.ts");
  sessionFailure = "refresh";
  await act(async () => { await roleSessions.load("role:a"); await sleep(); });
  const alert = root.querySelector(".nx-rw-matters-alert") as HTMLButtonElement;
  expect(alert).not.toBeNull();
  expect(alert.textContent).toContain("可能过期");
  expect(alert.getAttribute("title")).toContain("refresh exploded");
  expect(mattersToggle()?.querySelector(".nx-rw-matters-count")?.textContent).toBe("3");
  expect(panel()).toBeNull();
  sessionFailure = "";
  await click(alert);
  await until(() => !root.querySelector(".nx-rw-matters-alert"));
  await openMatters();
  await until(() => !root.querySelector("#nx-role-matters .nx-rw-loading"));
  expect(root.querySelector("#nx-role-matters .nx-rw-notice")).toBeNull();
  expect(panelRows()).toHaveLength(3);
  render(null, root);
});

test("a pagination failure keeps the count and exposes retry after the panel is closed", async () => {
  pagedSessions = true;
  await mount("a2");
  await openMatters();
  await until(() => panelRows().length === 30);
  expect(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]')).not.toBeNull();
  await act(async () => { await sleep(350); });   // 同上：让看板到达触发的重载先落定
  expect(mattersToggle()?.querySelector(".nx-rw-matters-count")?.textContent).toBe("65");
  sessionFailure = "append";
  await click(root.querySelector("#nx-role-matters .nx-rw-load-more"));
  await until(() => root.querySelector(".nx-rw-matters-alert"));
  expect(root.querySelector(".nx-rw-matters-alert")?.textContent).toContain("可能过期");
  await closeMatters();
  expect(panel()).toBeNull();
  expect(root.querySelector(".nx-rw-matters-alert")).not.toBeNull();
  expect(mattersToggle()?.querySelector(".nx-rw-matters-count")?.textContent).toBe("65");
  sessionFailure = "";
  await click(root.querySelector(".nx-rw-matters-alert"));
  await until(() => !root.querySelector(".nx-rw-matters-alert"));
  await openMatters();
  await until(() => !root.querySelector("#nx-role-matters .nx-rw-loading"));
  expect(root.querySelector("#nx-role-matters .nx-rw-notice")).toBeNull();
  expect(panelRows()).toHaveLength(30);
  render(null, root);
});

test("desktop sidebar toggle releases the whole role column without changing task, composer or the right panel", async () => {
  const media = g.matchMedia;
  g.matchMedia = (query: string) => ({ matches: query === "(min-width: 1100px)" || query === "(min-width: 1200px)", addEventListener() {}, removeEventListener() {} });
  const state = await import("../state/work.ts"); state.sidebarCollapsed.value = false;
  try {
    await mount("a2"); const router = await import("../router.ts"), original = router.route.value.item;
    const textarea = root.querySelector("textarea")!;
    await click(root.querySelector(".nx-rw-sidebar-toggle"));
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-sidebar-collapsed")).toBe("true");
    expect(localStorage.getItem("ownward-role-sidebar-collapsed")).toBe("true");
    expect(router.route.value.item).toBe(original); expect(root.querySelector("textarea") === textarea).toBe(true);
    await act(() => state.toggleList());
    expect(root.querySelector(".nx-role-layout")?.hasAttribute("data-sidebar-collapsed")).toBe(false);
    expect(router.route.value.item).toBe(original);
    expect(panel()).toBeNull();
  } finally { render(null, root); g.matchMedia = media; state.sidebarCollapsed.value = false; localStorage.removeItem("ownward-role-sidebar-collapsed"); }
});

test("the pinned assistant ignores old role memory and hides role matters without discarding the preference", async () => {
  localStorage.setItem("ownward-role-workspace-items", JSON.stringify({ "builtin:assistant": "assistant-today" }));
  await mount("a1");
  await openMatters();
  const button = root.querySelector(".nx-rw-role .nx-av.assistant")?.closest("button")!;
  await click(button);
  expect((await import("../router.ts")).route.value).toMatchObject({ tab: "work", item: "assistant" });
  expect(root.querySelector(".nx-rw-pin")).toBeNull();
  expect(root.querySelector(".nx-assistant-today")).toBeNull();
  expect(panel()).toBeNull();
  expect(mattersToggle()).toBeNull();
  expect(localStorage.getItem("ownward-role-matters-open")).toBe("true");
  await click(root.querySelector('[data-work-sidebar] [data-id="a1"]'));
  await until(() => panel());
  render(null, root);
});

test("archived roles without a repository open role profile without long-chat button", async () => {
  const original = { ...metadata[0]! }; Reflect.deleteProperty(metadata[0]!, "mainTaskId"); metadata[0]!.dirs = [];
  try {
    metadata[0]!.status = "archived"; await mount("a1"); await until(() => roleStore.roles.value?.[0]?.status === "archived");
    const count = calls.filter(c => c.path === "/api/roles/main/open").length;
    await showRoles(); await click(roleButton("周报助手"));
    await openRoleProfile();
    await until(() => root.querySelector(".nx-rl-card"));
    expect((await import("../router.ts")).route.value.item).toBe("role:a");
    expect(longChatButton()).toBeNull();
    expect(calls.filter(c => c.path === "/api/roles/main/open").length).toBe(count);
    render(null, root);
  } finally { Object.assign(metadata[0]!, original); }
});


test("the phone Work sidebar opens an external conversation, returns to Observe, and adopts into the engine", async () => {
  const media = g.matchMedia;
  g.matchMedia = dynamicMedia;
  resizeTo(390, 844);
  const { ccSessions } = await import("../observe/store.ts");
  const router = await import("../router.ts");
  const externalRow = () => root.querySelector('#nx-rw-pane-observe [data-kind="cc"]');
  const readOnlyPane = () => root.querySelector(".nx-observe");
  try {
    await mount(null);
    expect(router.route.value.item).toBeNull();
    await click(root.querySelector("#nx-rw-tab-observe"));
    await until(externalRow);
    expect(root.querySelector("#nx-rw-pane-matters")?.hasAttribute("hidden")).toBe(true);
    await click(externalRow());
    await until(() => readOnlyPane()?.textContent?.includes("旁观消息原文"));
    expect(router.route.value.item).toBe("cc:cdx:codex:observe-fixture");
    expect(readOnlyPane()?.querySelector("textarea")).toBeNull();
    expect(quickTrigger()).toBeNull();
    expect(mattersToggle()).toBeNull();
    expect(panel()).toBeNull();
    expect(root.querySelector(".nx-rw-toolbar > span")?.textContent).toBe("旁观");
    await click(readOnlyPane()!.querySelector(".nx-item-head .nx-back"));
    await until(() => router.route.value.item === null);
    expect(root.querySelector('#nx-rw-tab-observe[aria-selected="true"]')).not.toBeNull();
    await click(externalRow());
    await until(readOnlyPane);
    await click(readOnlyPane()!.querySelector(".nx-status-acts button"));
    await until(() => router.route.value.item === "adopted-test");
    expect(root.querySelector('#nx-rw-tab-matters[aria-selected="true"]')).not.toBeNull();
    expect(root.querySelector("#nx-rw-pane-observe")?.hasAttribute("hidden")).toBe(true);
    await until(() => root.querySelector(".nx-composer textarea"));
    expect(calls.filter(({ path }) => path.startsWith("/api/cc/adopt")).slice(-2)).toEqual([
      { path: "/api/cc/adopt-capability", body: { id: "cdx:codex:observe-fixture" } },
      { path: "/api/cc/adopt", body: { id: "cdx:codex:observe-fixture", adoptToken: "fixture-capability" } },
    ]);
  } finally { render(null, root); g.matchMedia = media; ccSessions.value = null; }
});

test("Antigravity App read-only observation renders transcript without takeover button", async () => {
  const media = g.matchMedia;
  g.matchMedia = dynamicMedia;
  resizeTo(1440, 900);
  extraCcSessions = [{
    id: "agy:app:desktop-fixture",
    kind: "agy",
    source: "app",
    readOnly: true,
    readOnlyReason: "Antigravity App 会话目前仅支持只读旁观与收割，暂不支持接管续聊",
    cwd: "",
    project: "antigravity-app",
    title: "复刻坦克大战",
    mtime: 20,
    active: false,
  }];
  const { ccSessions } = await import("../observe/store.ts");
  const readOnlyPane = () => root.querySelector(".nx-observe");
  const callsStart = calls.length;
  try {
    await mount("cc:agy:app:desktop-fixture");
    await until(() => readOnlyPane()?.textContent?.includes("旁观消息原文"));
    const status = readOnlyPane()!.querySelector(".nx-status");
    expect(status?.getAttribute("data-readonly")).toBe("true");
    expect(status?.textContent).toContain("Antigravity App 会话目前仅支持只读旁观与收割，暂不支持接管续聊");
    const buttons = [...readOnlyPane()!.querySelectorAll(".nx-status-acts button")].map((el) => el.textContent?.trim() || "");
    expect(buttons.some((label) => label.includes("接管"))).toBe(false);
    expect(buttons.some((label) => label.includes("收割成日志"))).toBe(true);
    expect(buttons.some((label) => label.includes("置顶"))).toBe(true);
    expect(calls.slice(callsStart).filter(({ path }) => path.startsWith("/api/cc/adopt"))).toEqual([]);
  } finally { render(null, root); g.matchMedia = media; ccSessions.value = null; }
});

test("sidebar tabs keep the current draft and archive filter; QuickSwitch selects Matters without mixing the two lists", async () => {
  const media = g.matchMedia; g.matchMedia = dynamicMedia;
  resizeTo(1440, 900);
  idle = true; archivedTasks = new Set(["a2"]);
  const router = await import("../router.ts"), { recentsOf } = await import("./recents.ts");
  try {
    await mount("a1");
    await until(quickTrigger);
    const area = root.querySelector(".nx-composer textarea") as HTMLTextAreaElement;
    await act(() => { area.value = "切页签保留的草稿"; area.dispatchEvent(new Event("input", { bubbles: true })); });
    await openMatters();
    await click(root.querySelector('#nx-role-matters [role="tab"]:nth-child(2)'));
    const query = root.querySelector('#nx-role-matters input[type="search"]') as HTMLInputElement;
    await act(() => { query.value = "a2"; query.dispatchEvent(new Event("input", { bubbles: true })); });
    await until(() => rowFor("a2"));
    const recentBefore = [...recentsOf("a")];
    const writesBefore = calls.filter(({ body }) => body !== null).length;
    await click(root.querySelector("#nx-rw-tab-observe"));
    await until(() => root.querySelector('#nx-rw-pane-observe [data-kind="cc"]'));
    expect(router.route.value.item).toBe("a1");
    expect(root.querySelector(".nx-composer textarea")).toBe(area);
    expect(area.value).toBe("切页签保留的草稿");
    expect(recentsOf("a")).toEqual(recentBefore);
    expect(calls.filter(({ body }) => body !== null)).toHaveLength(writesBefore);
    expect(root.querySelector('#nx-role-matters [role="tab"][aria-selected="true"]')?.textContent).toBe("已归档");
    expect(query.value).toBe("a2");
    expect(panelRows()).toHaveLength(1);
    expect(root.querySelector('#nx-rw-pane-observe [data-id="a1"]')).toBeNull();
    expect(root.querySelector('#nx-rw-pane-matters [data-kind="cc"]')).toBeNull();
    expect(root.querySelector("#nx-rw-pane-matters")?.hasAttribute("hidden")).toBe(true);
    // 切换菜单仍只展示这个角色的未归档事项，不继承右栏归档搜索或左栏旁观源。
    await openQuick();
    await until(() => quickItems().some((el) => el.textContent?.includes("事项 a3")));
    expect(quickMenu()?.textContent).not.toContain("事项 a2");
    expect(quickMenu()?.textContent).not.toContain("外部终端会话");
    await click(quickItems().find((el) => el.textContent?.includes("事项 a3"))!);
    await until(() => router.route.value.item === "a3");
    expect(root.querySelector('#nx-rw-tab-matters[aria-selected="true"]')).not.toBeNull();
    expect(root.querySelector('#nx-role-matters [role="tab"][aria-selected="true"]')?.textContent).toBe("已归档");
    expect(query.value).toBe("a2");
    await act(() => router.navigate({ item: "a1" }));
    await until(() => (root.querySelector(".nx-composer textarea") as HTMLTextAreaElement)?.value === "切页签保留的草稿");
  } finally { render(null, root); g.matchMedia = media; localStorage.removeItem("ownward-role-matters-open"); }
});

test("a thread keeps its exact address and composer as board updates move its selected row", async () => {
  const state = await import("../state/work.ts"), router = await import("../router.ts");
  await mount("a1");
  const before = state.workItems.value!;
  const thread = { ...before.items[0]!, id: "a1#2", kind: "thread" as const, links: { sessionId: "a1" } };
  const selector = '[data-work-sidebar] [data-id="a1#2"]';
  try {
    await act(() => { state.workItems.value = { ...before, items: [thread, ...before.items] }; });
    await click(root.querySelector(selector));
    await until(() => root.querySelector(".nx-rw-center textarea"));
    const composer = root.querySelector(".nx-rw-center textarea");
    expect(router.route.value.item).toBe("a1#2");
    expect(root.querySelector(selector)?.closest("section")?.getAttribute("data-key")).toBe("running");
    await act(() => { state.workItems.value = { ...before, items: [{ ...thread, column: "done", seen: false }, ...before.items] }; });
    expect(root.querySelector(selector)?.closest("section")?.getAttribute("data-key")).toBe("review");
    expect(root.querySelector(selector)?.getAttribute("aria-current")).toBe("true");
    expect(router.route.value.item).toBe("a1#2");
    expect(root.querySelector(".nx-rw-center textarea")).toBe(composer);
    await click(root.querySelector('[data-work-sidebar] [data-key="review"] button.nx-grp-toggle'));
    expect(root.querySelector(selector)?.getAttribute("aria-current")).toBe("true");
  } finally { await act(() => { state.workItems.value = before; render(null, root); }); }
});

/* ---------------- 输入框上方：当前上下文快捷切换 ---------------- */
test("quick switch shows the current context, role chat plus recent matters, and closes on Esc / outside without navigating", async () => {
  await mount("a2");
  await until(() => quickTrigger());
  expect(quickTrigger()!.textContent).toContain("当前");
  expect(quickTrigger()!.textContent).toContain("事项 a2");
  await openQuick();
  await until(() => quickItems().length === 4);
  const items = quickItems();
  expect(items[0]!.textContent).toContain("角色聊天");
  expect(items).toHaveLength(4);                                   // 角色聊天 + 3 件未归档事项
  expect(items.some((el) => el.textContent?.includes("事项 a1"))).toBe(true);
  expect(quickMenu()!.querySelector('[aria-current="true"]')?.textContent).toContain("事项 a2");
  const router = await import("../router.ts");
  // 键盘：Esc 只关这一层、回焦触发条、不返回上一页、不改任务
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(); });
  await until(() => !quickMenu());
  expect(document.activeElement).toBe(quickTrigger());
  expect(router.route.value.item).toBe("a2");
  // 点外部关闭：菜单本身不碰任务 / 草稿
  await openQuick();
  await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); await sleep(); });
  await until(() => !quickMenu());
  expect(router.route.value.item).toBe("a2");
  // 选中才导航；第一行「角色聊天」打开长期聊天
  await openQuick();
  await click(quickItems()[0]!);
  await until(() => router.route.value.item === "main-a");
  render(null, root);
});

test("the current role's new-matter entry opens only its draft; the Work sidebar stays a status list", async () => {
  await mount("a1");
  await until(() => root.querySelector(".nx-rw-quick-new"));
  expect(root.querySelectorAll("[data-work-sidebar] .nx-rw-role")).toHaveLength(1); // 只有主助手固定行
  const opens = calls.filter((c) => c.path === "/api/roles/main/open").length;
  const dispatches = calls.filter((c) => c.path === "/api/assistant/dispatch-role").length;
  await click(root.querySelector(".nx-rw-quick-new"));
  expect((await import("../router.ts")).route.value.item).toBe("new:role:a");
  expect(calls.filter((c) => c.path === "/api/roles/main/open")).toHaveLength(opens);
  expect(calls.filter((c) => c.path === "/api/assistant/dispatch-role")).toHaveLength(dispatches);
  render(null, root);
  const status = metadata[0]!.status;
  try {
    metadata[0]!.status = "archived";
    await mount("a1");
    await until(() => (root.querySelector(".nx-rw-quick-new") as HTMLButtonElement)?.disabled);
    expect((root.querySelector(".nx-rw-quick-new") as HTMLButtonElement).disabled).toBe(true);
  } finally { metadata[0]!.status = status; render(null, root); }
});

test("recent order follows the user's visits, survives a remount, and ignores background list changes", async () => {
  const router = await import("../router.ts");
  await mount("a1");
  await openMatters();
  await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a3"]'));
  await until(() => router.route.value.item === "a3");
  await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
  await until(() => router.route.value.item === "a2");
  await openQuick();
  await until(() => quickItems().length >= 3);
  const first = quickItems().slice(1).map((el) => el.textContent || "");
  expect(first[0]).toContain("事项 a2");
  expect(first[1]).toContain("事项 a3");
  await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); await sleep(); });
  // 重挂（刷新）后顺序仍是人打开过的顺序，不按 lastAt 重排
  render(null, root);
  await mount("a2");
  await openQuick();
  await until(() => quickItems().length >= 3);
  const again = quickItems().slice(1).map((el) => el.textContent || "");
  expect(again[0]).toContain("事项 a2");
  expect(again[1]).toContain("事项 a3");
  render(null, root);
});

test("a visited matter outside the candidate page is resolved by id and stays reachable", async () => {
  narrowCandidates = true;                       // 候选只回第一条：a3 不在候选页里
  const { visitRecent } = await import("./recents.ts");
  visitRecent("a", "a3");                        // 生产按 raw roleId 记（role:<id> 是左栏 key，不是 recents 的 key）
  await mount("a1");
  await openQuick();
  await until(() => quickMenu()?.textContent?.includes("事项 a3"));
  expect(calls.some((c) => c.path === "/api/work/items/a3")).toBe(true);
  render(null, root);
});

/* ---------------- 右栏：未归档 / 已归档 ---------------- */
test("archiving removes only the confirmed row; a failure keeps it with a reason and retry re-checks the live state", async () => {
  idle = true;                                    // 这一轮没在跑，可以归档
  const { pendingDecisions } = await import("../state/decisions.ts");
  try {
    await mount("a1");
    await openMatters();
    await until(() => panelRows().length === 3);
    await click(rowFor("a2")!.querySelector(".nx-rw-row-more"));
    await click(rowFor("a2")!.querySelector('.nx-rw-row-acts [role="menuitem"]'));
    await until(() => rowFor("a2") === null);
    expect(calls.findLast((c) => c.path === "/api/sessions/archive")?.body).toEqual({ id: "a2" });
    expect(panelRows()).toHaveLength(2);
    expect(rowFor("a1")).not.toBeNull();
    // 失败：行保留、原因可见、可重试
    archiveFailure = true;
    await click(rowFor("a3")!.querySelector(".nx-rw-row-more"));
    await click(rowFor("a3")!.querySelector('.nx-rw-row-acts [role="menuitem"]'));
    await until(() => root.querySelector("#nx-role-matters .nx-rw-notice[role='alert']"));
    expect(root.querySelector("#nx-role-matters .nx-rw-notice[role='alert']")?.textContent).toContain("归档失败");
    expect(rowFor("a3")).not.toBeNull();
    // 重试前出现待处理请求：动作入口复核后拒绝，不再发请求
    pendingDecisions.value = [{ ...decision(), id: "a3:x", taskId: "a3", sessionId: "a3" } as never];
    archiveFailure = false;
    const tried = calls.filter((c) => c.path === "/api/sessions/archive").length;
    await click(root.querySelector("#nx-role-matters .nx-rw-notice[role='alert'] .nx-link"));
    await act(async () => { await sleep(); });
    expect(calls.filter((c) => c.path === "/api/sessions/archive").length).toBe(tried);
    expect(root.querySelector("#nx-role-matters .nx-rw-notice[role='alert']")?.textContent).toContain("先处理再归档");
    expect(rowFor("a3")).not.toBeNull();
  } finally { pendingDecisions.value = []; render(null, root); }
});

test("the archived tab asks for archived=1 only, restores a matter, and never overwrites role summaries", async () => {
  idle = true;
  attention = { count: 2, taskId: "a1", requestedAt: "2026-11-14T08:00:00Z" };
  archivedTasks = new Set(["a2"]);
  try {
    await mount("a1");
    const { roleSummaries } = await import("./store.ts");
    await until(() => roleSummaries.summaries.value.find((r) => r.roleId === "a")?.attention?.count === 2);
    const start = calls.length;
    await openMatters();
    await until(() => panelRows().length === 2);                     // a1 / a3
    const tab = () => [...root.querySelectorAll(".nx-rw-tabs [role='tab']")] as HTMLElement[];
    await click(tab()[1]!);
    await until(() => panelRows().length === 1);                     // a2
    expect(calls.some((c) => c.path.includes("archived=1"))).toBe(true);
    expect(calls.slice(start).some((c) => c.path.includes("includeArchived=1"))).toBe(false);
    // 角色摘要仍来自未归档全量视图；归档筛选不能把待处理计数清掉。
    expect(roleSummaries.summaries.value.find((r) => r.roleId === "a")?.attention?.count).toBe(2);
    // 恢复：确认回包之后才移行
    await click(rowFor("a2")!.querySelector(".nx-rw-row-more"));
    await click(rowFor("a2")!.querySelector('.nx-rw-row-acts [role="menuitem"]'));
    await until(() => panelRows().length === 0);
    expect(calls.findLast((c) => c.path === "/api/sessions/archive")?.body).toEqual({ id: "a2", restore: true });
    await click(tab()[0]!);
    await until(() => panelRows().length === 3);
  } finally { attention = undefined; render(null, root); }
});

test("a role with no main session can still archive its ordinary matters once the list is loaded", async () => {
  idle = true;
  const old = metadata[0]!.mainTaskId;
  Reflect.deleteProperty(metadata[0]!, "mainTaskId");
  try {
    await mount("a1");
    await openMatters();
    await until(() => panelRows().length === 3);
    await click(rowFor("a2")!.querySelector(".nx-rw-row-more"));
    const action = rowFor("a2")!.querySelector('.nx-rw-row-acts [role="menuitem"]') as HTMLButtonElement;
    expect(action.disabled).toBe(false);                 // 合法角色没有主会话 ≠ 信息没到
    await click(action);
    await until(() => rowFor("a2") === null);
    expect(calls.findLast((c) => c.path === "/api/sessions/archive")?.body).toEqual({ id: "a2" });
  } finally { metadata[0]!.mainTaskId = old; render(null, root); }
});

test("a historical role-main resolved by id is never offered as a recent independent matter", async () => {
  narrowCandidates = true;
  historicalMain = { id: "unflagged-main", roleId: "a", onFirstPage: false };
  try {
    const { visitRecent } = await import("./recents.ts");
    visitRecent("a", "unflagged-main");
    await mount("a1");
    await openQuick();
    await until(() => quickItems().length >= 2);
    await act(async () => { await sleep(40); });
    expect(quickMenu()?.textContent || "").not.toContain("unflagged-main");
    expect(calls.some((c) => c.path === "/api/work/items/unflagged-main")).toBe(true);   // 确实补过卡，只是被排除
  } finally { historicalMain = null; render(null, root); }
});

test("an unknown archive truth never re-adds the selected item to the active list; the conversation stays open", async () => {
  omitListed = new Set(["a2"]);
  indexFailure = true;
  await mount("a2");
  await until(() => root.querySelector(".nx-chat"));
  await openMatters();
  await until(() => panelRows().length === 2);          // a1 / a3：a2 不在列表，也不因「当前选中」被注回未归档
  expect(rowFor("a2")).toBeNull();
  expect(root.querySelector(".nx-chat")?.textContent).toContain("原始会话 a2");
  render(null, root);
  // 归档 truth 正常时：当前选中项仍按契约保留在列表里
  indexFailure = false;
  await mount("a2");
  await openMatters();
  await until(() => panelRows().length === 3);
  expect(rowFor("a2")).not.toBeNull();
  render(null, root);
});

test("archiving the matter you are reading keeps it open with an archived notice and restores it", async () => {
  idle = true;
  await mount("a1");
  await openMatters();
  await until(() => panelRows().length === 3);
  await click(rowFor("a1")!.querySelector(".nx-rw-row-more"));
  await click(rowFor("a1")!.querySelector('.nx-rw-row-acts [role="menuitem"]'));
  await until(() => rowFor("a1") === null);
  expect((await import("../router.ts")).route.value.item).toBe("a1");   // 不跳到主会话
  expect(root.querySelector('[data-work-sidebar] [data-id="a1"]')).toBeNull();
  await until(() => root.querySelector(".nx-rw-archived"));
  expect(root.querySelector(".nx-rw-archived")?.textContent).toContain("已归档");
  await click(root.querySelector(".nx-rw-archived .nx-btn"));
  await until(() => !root.querySelector(".nx-rw-archived"));
  await until(() => root.querySelector('[data-work-sidebar] [data-id="a1"]'));
  expect(root.querySelector(".nx-chat")?.textContent).toContain("原始会话 a1");
  render(null, root);
});

/* ---------------- 切事项：草稿 / 待发附件各自跟着那件事 ---------------- */
/** 假的 FileReader：prepareImage 只拿它的 base64，不碰真图片；release 可控就能模拟「准备完人已经切走」 */
function fakeReader(hold = false) {
  let release: (() => void) | null = null;
  class R {
    onload: (() => void) | null = null; onerror: (() => void) | null = null; result = "data:image/png;base64,AAAA";
    readAsDataURL() { const fire = () => this.onload?.(); if (hold) release = fire; else queueMicrotask(fire); }
  }
  return { R, release: () => release?.() };
}
const fakeFile = () => ({ type: "image/png", name: "shot.png", size: 8 }) as unknown as File;
async function dropImage() {
  await act(async () => {
    const box = root.querySelector(".nx-composer-box")!;
    box.dispatchEvent(Object.assign(new Event("drop", { bubbles: true, cancelable: true }), { dataTransfer: { files: [fakeFile()], types: ["Files"] } }));
    await sleep(30);
  });
}
test("each matter keeps its own draft and pending attachment; a sent attachment does not come back", async () => {
  const reader = fakeReader(); const savedReader = g.FileReader; g.FileReader = reader.R;
  try {
    await mount("a2");
    const area = () => root.querySelector("textarea") as HTMLTextAreaElement;
    area().value = "a2 的草稿"; area().dispatchEvent(new Event("input", { bubbles: true }));
    await dropImage();
    await until(() => root.querySelector(".nx-thumb img"));
    await openMatters();
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a3"]'));
    await until(() => area().value === "");
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
    await until(() => area().value === "a2 的草稿");
    await until(() => root.querySelector(".nx-thumb img"));            // 附件跟着 a2 回来
    // 发送成功后附件清掉；切走再回来不能复活
    await act(async () => { area().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(); });
    await until(() => !root.querySelector(".nx-thumb"));
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a3"]'));
    await until(() => area().value === "");
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
    await act(async () => { await sleep(30); });
    expect(root.querySelector(".nx-thumb")).toBeNull();
  } finally { g.FileReader = savedReader; render(null, root); }
});
test("an attachment that finishes preparing after you switch lands on its own matter, not the new one", async () => {
  const reader = fakeReader(true); const savedReader = g.FileReader; g.FileReader = reader.R;
  try {
    await mount("a2");
    await dropImage();                                                  // 停在准备中
    await openMatters();
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a3"]'));
    await until(() => (root.querySelector("textarea") as HTMLTextAreaElement).value === "");
    await act(async () => { reader.release(); await sleep(30); });
    expect(root.querySelector(".nx-thumb")).toBeNull();                 // 不串到 a3
    await click(root.querySelector('#nx-role-matters .nx-rw-session[data-id="a2"]'));
    await until(() => root.querySelector(".nx-thumb img"));             // 回到 a2 才领回
  } finally { g.FileReader = savedReader; render(null, root); }
});

test("Work sidebar rows show last message time across running, needs-you, review and done groups", async () => {
  await mount("a1");
  const state = await import("../state/work.ts");
  const { ageOf } = await import("../work/ListRows.tsx");
  const { formatTime } = await import("../time.ts");
  const board = state.workItems.value!;
  const now = Date.now();
  const runningAt = now - 5 * 60_000;
  const needsAt = now - 2 * 3_600_000;
  const reviewAt = now - 3 * 86_400_000;
  const doneAt = now - 45_000;
  try {
    await act(async () => {
      state.workItems.value = {
        ...board,
        items: [
          { ...card("run-1"), column: "running", seen: false, lastAt: runningAt },
          { ...card("need-1"), column: "needs-you", seen: false, pending: 1, reason: "待批准", lastAt: needsAt },
          { ...card("rev-1"), column: "done", seen: false, conclusion: "有结论", acts: ["seen"], lastAt: reviewAt },
          { ...card("done-1"), column: "done", seen: true, lastAt: doneAt },
          { ...card("notime-1"), column: "running", seen: false, lastAt: 0 },
        ],
      };
      await sleep();
    });
    const sidebar = root.querySelector("[data-work-sidebar]")!;
    // 展开已完成组以核查其时间标注
    await click(sidebar.querySelector('.nx-grp[data-key="done"] .nx-grp-toggle'));
    for (const [id, at] of [["run-1", runningAt], ["need-1", needsAt], ["rev-1", reviewAt], ["done-1", doneAt]] as const) {
      const time = sidebar.querySelector<HTMLElement>(`.nx-row[data-id="${id}"] .nx-row-l1 time.nx-row-time`);
      expect(time?.textContent).toBe(ageOf(at));
      expect(time?.getAttribute("title")).toBe(formatTime(at));
      expect(time?.getAttribute("datetime")).toBe(new Date(at).toISOString());
    }
    expect(sidebar.querySelector('.nx-row[data-id="notime-1"] .nx-row-time')).toBeNull();
    // 非 compact 列表仍将时间放在第二行，不在标题行重复显示
    const { GroupBlock } = await import("../work/ListRows.tsx");
    const { sidebarGroups } = await import("../work/sidebar-groups-model.ts");
    const listBox = document.createElement("div");
    const items = (state.workItems.value?.items || []) as any;
    const revGroup = sidebarGroups(items, null).find((gr) => gr.key === "review")!;
    await act(async () => { render(h(GroupBlock, { g: revGroup, all: items, sel: null }), listBox); await sleep(); });
    const libRow = listBox.querySelector('.nx-row[data-id="rev-1"]')!;
    expect(libRow.querySelector(".nx-row-l1 .nx-row-time")).toBeNull();
    expect(libRow.querySelector(".nx-row-me time.mono")?.textContent).toBe(ageOf(reviewAt));
    render(null, listBox);
  } finally { state.workItems.value = board; render(null, root); }
});

test("RoleChat inline profile '按时间线看 ›' switches back to sessions tab without jumping to assistant, and supports loading earlier sessions", async () => {
  activeA = null;
  entryHistory = Array.from({ length: 7 }, (_, index) => ({
    ...recent(card(`tl-${index}`), false),
    title: `时间线会话 ${index}`,
    lastAt: 70 - index,
  }));
  try {
    await mount("a1");
    const router = await import("../router.ts");
    await showRoles();
    await click(roleButton("周报助手"));
    const rows = () => [...root.querySelectorAll(".nx-rw-center .nx-rw-session")];
    await until(() => rows().length === 5);
    expect(router.route.value).toMatchObject({ tab: "roles", item: "role-chat:a" });

    // 切到「记忆与配置」页签并点「按时间线看 ›」：应原地切回「角色对话」时间线，绝不跳主对话
    const profileTab = [...root.querySelectorAll<HTMLButtonElement>(".nx-rc-tab")].find((b) => b.textContent === "记忆与配置");
    await click(profileTab);
    await until(() => [...root.querySelectorAll("button")].some((b) => b.textContent === "按时间线看 ›"));
    const tlBtn = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "按时间线看 ›");
    await click(tlBtn);
    await until(() => rows().length === 5);
    expect(router.route.value).toMatchObject({ tab: "roles", item: "role-chat:a" });

    // 点「更早的会话」加载并按从旧到新前置到时间线顶部
    const moreBtn = root.querySelector<HTMLButtonElement>('[data-act="load-more-sessions"]');
    expect(moreBtn).not.toBeNull();
    await click(moreBtn);
    await until(() => rows().length === 7);
    expect(rows().map((r) => r.getAttribute("data-id"))).toEqual(["tl-6", "tl-5", "tl-4", "tl-3", "tl-2", "tl-1", "tl-0"]);
    expect(root.querySelector('[data-act="load-more-sessions"]')).toBeNull();
  } finally { activeA = undefined; entryHistory = undefined; render(null, root); }
});

test("opening role management clears stale role breadcrumb in the workspace toolbar", async () => {
  await mount("a1");
  expect(root.querySelector(".nx-head-bar .nx-rw-crumb-home")?.textContent).toContain("周报助手");
  expect(root.querySelector(".nx-rw-toolbar")).toBeNull();
  const router = await import("../router.ts");
  await act(async () => {
    router.navigate({ tab: "work", item: "roles", drawer: null, turn: null });
    await sleep();
  });
  await until(() => root.querySelector(".nx-rw-toolbar")?.getAttribute("data-minimal") === "true");
  expect(root.querySelector(".nx-rw-toolbar > span")?.textContent).toBe("角色");
  expect(root.querySelector(".nx-rw-toolbar > span")?.textContent).not.toContain("周报助手");
  render(null, root);
});

test("single-line session header unites process and matters toggles with mutual exclusion and clickable role breadcrumb", async () => {
  await mount("a2");
  await until(() => root.querySelector(".nx-head-bar"));
  expect(root.querySelector(".nx-rw-toolbar")).toBeNull();
  expect(root.querySelector(".nx-rw-context")).toBeNull();
  const inspectBtn = root.querySelector(".nx-head-tools [data-act='toggle-drawer']");
  expect(inspectBtn).not.toBeNull();
  expect(mattersToggle()).not.toBeNull();
  // 打开会话栏后再开过程面板：两者互斥，会话栏自动收起
  await openMatters();
  expect(panel()).not.toBeNull();
  await openProcessFromMenu();
  await until(() => root.querySelector(".nx-drawer"));
  expect(panel()).toBeNull();
  // 再打开会话栏：过程面板自动收起
  await openMatters();
  await until(() => !root.querySelector(".nx-drawer"));
  expect(panel()).not.toBeNull();
  await closeMatters();
  // 点击面包屑中的角色名直接进入该角色会话主页
  await click(root.querySelector(".nx-head-bar [data-act='crumb-role']"));
  expect((await import("../router.ts")).route.value.item).toBe("role-chat:a");
  render(null, root);
});

test("wide desktop docks both process drawer and matters aside with unified resizable split handles", async () => {
  const panes = await import("../state/panes.ts");
  panes.setRailCollapsed(false);
  panes.resetPaneWidth("rail");
  panes.resetPaneWidth("drawer");
  panes.resetPaneWidth("matters");
  resizeTo(1440, 900);
  try {
    await mount("a2", true);
    await openProcessFromMenu();
    await until(() => root.querySelector(".nx-drawer"));
    expect(root.querySelector(".nx-item-wrap")?.getAttribute("data-drawer-mode")).toBe("column");
    expect(root.querySelector(".nx-drawer")?.getAttribute("data-overlay")).toBeNull();
    expect(root.querySelector(".nx-rw-drawer-backdrop")).toBeNull();
    expect(root.querySelector('.nx-split-handle[data-split-pane="drawer"]')).not.toBeNull();

    // 切到右侧会话栏：同样自然停靠且带分割条
    await openMatters();
    await until(() => panel());
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("column");
    expect(root.querySelector('.nx-split-handle[data-split-pane="matters"]')).not.toBeNull();
    expect(root.querySelector(".nx-drawer")).toBeNull();

    // 缩窄到 1024px（248px 宽栏下舞台 770px < 480 + 320）：两者自动降级为浮层
    resizeTo(1024, 768);
    await act(sleep);
    expect(root.querySelector(".nx-role-layout")?.getAttribute("data-matters-mode")).toBe("overlay");
    await openProcessFromMenu();
    await until(() => root.querySelector(".nx-drawer"));
    expect(root.querySelector(".nx-item-wrap")?.getAttribute("data-drawer-mode")).toBe("overlay");
    expect(root.querySelector(".nx-drawer")?.getAttribute("data-overlay")).toBe("true");
    expect(root.querySelector(".nx-rw-drawer-backdrop")).not.toBeNull();

    // 在 1024px 下手动收起左侧导航栏为 56px 窄轨：舞台释放到 962px，过程面板自动升级回停靠列
    await act(async () => { panes.setRailCollapsed(true); await sleep(); });
    expect(root.querySelector(".nx-item-wrap")?.getAttribute("data-drawer-mode")).toBe("column");
    expect(root.querySelector(".nx-drawer")?.getAttribute("data-overlay")).toBeNull();
  } finally {
    panes.setRailCollapsed(false);
    render(null, root);
  }
});

test("RoleChat 新派模式支持引擎/模型/深度选择并透传后端，未覆盖沿用默认，续聊模式隐藏选择器", async () => {
  const { daemonState } = await import("../state.ts");
  const prevState = daemonState.value;
  activeA = null;
  entryHistory = [
    { ...recent(card("hist-1")), status: "exited", runnerState: { pending: [], turn: "idle" }, archived: false },
  ];
  daemonState.value = { now: "", pid: 1, queue: 0, activeEngine: { provider: "", model: "", effort: "" } };
  try {
    await mount("a1");
    await showRoles();
    await click(roleButton("周报助手"));
    await until(() => root.querySelector(".nx-rc-quick"));

    // 1. 默认处于「续聊」模式：不显示新会话模型选择器，发送走 /api/dev/send 且不带 engine
    expect(root.querySelector('[data-act="role-engine-picker"]')).toBeNull();
    const input = () => root.querySelector<HTMLInputElement>(".nx-rc-quick-in")!;
    const modeBtn = (label: string) => [...root.querySelectorAll<HTMLButtonElement>(".nx-rc-mode-btn")].find((b) => b.textContent === label)!;
    const submitBtn = () => root.querySelector<HTMLButtonElement>(".nx-rc-send-btn")!;

    // 2. 切到「新派」：出现模型芯片，未覆盖时按角色默认（Codex · GPT-5.6-Sol · high）回显
    await click(modeBtn("新派"));
    await until(() => root.querySelector('[data-act="role-engine-picker"]'));
    expect(root.querySelector('[data-act="role-engine-picker"]')?.textContent).toContain("Codex · GPT-5.6-Sol · high");

    // 2a. 当全局 activeEngine 激活时，芯片实时回显全局活跃档位（与服务端 activeEngine > role 优先级一致）
    await act(async () => {
      daemonState.value = { now: "", pid: 1, queue: 0, activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" } };
      await sleep();
    });
    expect(root.querySelector('[data-act="role-engine-picker"]')?.textContent).toContain("AGY · Gemini 4 Carbon · high");

    // 3. 未手动选择模型直接新派：请求体不携带 engine（交给服务端按默认链解析）
    calls.length = 0;
    await act(async () => {
      input().value = "默认引擎跑一版";
      input().dispatchEvent(new Event("input", { bubbles: true }));
      await sleep();
    });
    await click(submitBtn());
    await until(() => calls.some((c) => c.path === "/api/assistant/dispatch-role"));
    expect(calls.find((c) => c.path === "/api/assistant/dispatch-role")?.body).toEqual({
      roleId: "a",
      text: "默认引擎跑一版",
    });

    // 4. 回到角色页，切「新派」并打开选择器，选 Claude / sonnet / low，再切到「续聊」验证浮层关闭且不误传
    await showRoles();
    await click(roleButton("周报助手"));
    await until(() => root.querySelector(".nx-rc-quick"));
    await click(modeBtn("新派"));
    await click(root.querySelector('[data-act="role-engine-picker"]'));
    await until(() => document.body.querySelector(".nx-etp-pop"));
    const pop = () => document.body.querySelector(".nx-etp-pop")!;
    await click([...pop().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "Claude")!);
    await click(pop().querySelector<HTMLButtonElement>('.nx-etp-eff[title="low"]')!);
    await click([...pop().querySelectorAll<HTMLButtonElement>('[role="option"]')].find((b) => b.textContent?.includes("sonnet"))!);
    expect(document.body.querySelector(".nx-etp-pop")).toBeNull();
    expect(root.querySelector('[data-act="role-engine-picker"]')?.textContent).toContain("Claude · sonnet · low");
    expect(root.querySelector('[data-act="role-engine-picker"]')?.getAttribute("data-override")).toBe("true");
    // 不改全局 activeEngine
    expect(daemonState.value?.activeEngine).toEqual({ provider: "agy", model: "gemini-4-carbon", effort: "high" });
    expect(calls.some((c) => c.path === "/api/engine/active" && c.body)).toBe(false);

    // 切回「续聊」：选择器隐藏，若此时发送只走 /api/dev/send 不带 engine
    await click(modeBtn("续聊"));
    expect(root.querySelector('[data-act="role-engine-picker"]')).toBeNull();
    // 再切回「新派」：保留刚才选好的覆盖项，发送时真实透传 engine 三元组
    await click(modeBtn("新派"));
    expect(root.querySelector('[data-act="role-engine-picker"]')?.textContent).toContain("Claude · sonnet · low");
    calls.length = 0;
    await act(async () => {
      input().value = "用 Claude sonnet low 新开任务";
      input().dispatchEvent(new Event("input", { bubbles: true }));
      await sleep();
    });
    await click(submitBtn());
    await until(() => calls.some((c) => c.path === "/api/assistant/dispatch-role"));
    expect(calls.find((c) => c.path === "/api/assistant/dispatch-role")?.body).toEqual({
      roleId: "a",
      text: "用 Claude sonnet low 新开任务",
      engine: { provider: "claude", model: "sonnet", effort: "low" },
    });

    // 5. 无续聊历史时直接进入新派模式，点选「自动」恢复默认回显
    entryHistory = [];
    await showRoles();
    await click(roleButton("周报助手"));
    await until(() => root.querySelector('[data-act="role-engine-picker"]'));
    expect(root.querySelector(".nx-rc-mode")).toBeNull();
    await click(root.querySelector('[data-act="role-engine-picker"]'));
    await until(() => document.body.querySelector(".nx-etp-pop"));
    await click([...pop().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "Claude")!);
    expect(root.querySelector('[data-act="role-engine-picker"]')?.getAttribute("data-override")).toBe("true");
    await click([...pop().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "自动")!);
    expect(document.body.querySelector(".nx-etp-pop")).toBeNull();
    expect(root.querySelector('[data-act="role-engine-picker"]')?.getAttribute("data-override")).toBeNull();
    expect(root.querySelector('[data-act="role-engine-picker"]')?.textContent).toContain("AGY · Gemini 4 Carbon · high");
  } finally {
    activeA = undefined;
    entryHistory = undefined;
    daemonState.value = prevState;
    document.body.querySelectorAll(".nx-etp-pop").forEach((el) => el.remove());
    render(null, root);
  }
});

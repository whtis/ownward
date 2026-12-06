// V4 统一宽侧栏事项区 DOM 冒烟测试（happy-dom）：
// 1) 访问旧地址 ?tab=work&item=work-library 平滑规范化回 ?tab=work&item=assistant，左栏保持 wide（不缩成 slim），且无「事项库」跳页按钮；
// 2) 状态视角：需要你置顶 + >10 条活跃人工项完整展开（不断头）+「已完成·更早」与「自动例行」默认折叠一行（首屏不拉 /api/dev/recent）；
// 3) 点开「已完成·更早」按需请求 /api/dev/recent 合并 3 天前历史并支持分批「展开更多」，点开「自动例行」展示 Shift / 定时任务；
// 4) 点击视角切换「项目」及按 ⌘G 快捷键原地切换二级折叠组，点选任一事项右侧切会话，左栏全程保持 data-rail="wide"；
// 5) 从深链 / ⌘K 跳入默认折叠组内的事项时，自动展开对应组并高亮当前激活行。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=work-library" });
win.happyDOM.setViewport({ width: 1440, height: 900 });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLButtonElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "PopStateEvent", "MutationObserver",
  "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener",
  "dispatchEvent", "DocumentFragment", "SVGElement",
];
const saved: Record<string, unknown> = {};
const calls: string[] = [];
const seenPosts: string[][] = [];
const markedSeen = new Set<string>();
let h: any, render: any, act: any;

const now = Date.now();
const mkBoardItem = (id: string, column: string, over: Record<string, unknown> = {}) => ({
  id,
  kind: "task",
  title: `事项 ${id}`,
  headline: `标题 ${id}`,
  who: { roleId: "owner-internal", roleName: "ownward Owner", project: "internal" },
  column,
  reason: "",
  pending: 0,
  nodes: [],
  conclusion: "",
  lastAt: now - 60_000,
  links: { sessionId: id },
  seen: false,
  fresh: false,
  acts: [],
  ...over,
});

const BOARD_ITEMS = [
  mkBoardItem("need-1", "needs-you", { pending: 1, reason: "待批准", fromAssistant: true, lastAt: now - 10_000 }),
  ...Array.from({ length: 12 }, (_, i) =>
    mkBoardItem(`act-${i + 1}`, i < 5 ? "running" : "done", {
      seen: false,
      acts: i < 5 ? [] : ["seen"],
      ...(i === 0 || i === 5 ? { fromAssistant: true } : {}),
      lastAt: now - (i + 2) * 30_000,
      who: {
        roleId: i % 2 === 0 ? "owner-internal" : "owner-ws",
        roleName: i % 2 === 0 ? "ownward Owner" : "workspace Owner",
        project: i % 2 === 0 ? "internal" : "workspace",
      },
    }),
  ),
  mkBoardItem("done-1", "done", { seen: true, lastAt: now - 3_600_000 }),
  mkBoardItem("done-2", "done", { seen: true, lastAt: now - 7_200_000 }),
  mkBoardItem("auto-1", "done", { automated: true, seen: false, lastAt: now - 1_800_000, headline: "每日巡检" }),
];

const RECENT_ITEMS = [
  ...Array.from({ length: 22 }, (_, i) => ({
    id: `hist-${i + 1}`,
    project: i === 0 ? "archive-proj" : "internal",
    title: `更早人工会话 ${i + 1}`,
    askTitle: `更早人工会话 ${i + 1}`,
    roleName: "ownward Owner",
    roleId: "owner-internal",
    ...(i === 0 ? { fromAssistant: true as const } : {}),
    providerId: "claude",
    status: "exited",
    exitCode: 0,
    uncertain: false,
    runnerState: { pending: [], turn: "idle" },
    startedAt: "2026-11-10T08:00:00Z",
    lastAt: now - (5 + i) * 86_400_000,
    msgs: 6,
    last: "已完成历史任务",
  })),
  {
    id: "auto-hist-1",
    project: "internal",
    title: "上周定时巡检",
    askTitle: "上周定时巡检",
    roleName: "ownward Owner",
    roleId: "owner-internal",
    automated: true,
    providerId: "claude",
    status: "exited",
    exitCode: 0,
    uncertain: false,
    runnerState: { pending: [], turn: "idle" },
    startedAt: "2026-11-12T08:00:00Z",
    lastAt: now - 6 * 86_400_000,
    msgs: 3,
    last: "巡检正常",
  },
];

const sleep = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => unknown) => {
  for (let i = 0; i < 120 && !pred(); i++) await act(async () => { await sleep(20); });
  expect(!!pred()).toBe(true);
};

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  saved.CSS = g.CSS;
  g.CSS = { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };
  g.matchMedia = (query: string) => ({
    matches: !query.includes("max-width: 640px"),
    addEventListener() {},
    removeEventListener() {},
  });
  saved.fetch = g.fetch;
  g.fetch = async (input: string, init?: RequestInit) => {
    const url = String(input);
    const path = url.split("?")[0]!;
    calls.push(path);
    if (path === "/api/work/items/seen" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
      seenPosts.push(ids);
      for (const id of ids) markedSeen.add(id);
      return new Response(JSON.stringify({ ok: true, count: ids.length }), { status: 200 });
    }
    if (path === "/api/work/items") {
      const items = BOARD_ITEMS.map((it) => (markedSeen.has(it.id) ? { ...it, seen: true } : it));
      return new Response(JSON.stringify({ items, columns: { "needs-you": 1, running: 5, done: 10 }, generatedAt: "" }), { status: 200 });
    }
    if (path === "/api/dev/recent") {
      return new Response(JSON.stringify(RECENT_ITEMS), { status: 200 });
    }
    if (path === "/api/assistant") {
      return new Response(JSON.stringify({ messages: [] }), { status: 200 });
    }
    if (path.startsWith("/api/work/items/")) {
      const id = decodeURIComponent(path.slice("/api/work/items/".length));
      const card = BOARD_ITEMS.find((x) => x.id === id) || null;
      return new Response(JSON.stringify({ ok: true, id, card, item: null, threads: [] }), { status: 200 });
    }
    if (path.startsWith("/api/dev/messages")) {
      return new Response(JSON.stringify({ messages: [{ role: "user", text: "你好", ts: new Date(now).toISOString() }], turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [] }), { status: 200 });
    }
    if (path === "/api/sessions/archived") {
      return new Response(JSON.stringify({ ok: true, archived: {} }), { status: 200 });
    }
    if (path === "/api/roles") {
      return new Response(JSON.stringify({ ok: true, roles: [] }), { status: 200 });
    }
    if (path === "/api/work/role-sessions") {
      return new Response(JSON.stringify({ ok: true, items: [], nextCursor: null, total: 0, roles: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
});

test("V4 宽侧栏：旧 localStorage role 回退、旧 item=work-library 兼容跳回主对话、状态二级折叠按需拉取历史、状态/项目/旁观切换与深链保底展开", async () => {
  // 模拟老用户 localStorage 里遗留已移除的 "role" 视角：首次加载 state/work.ts 自动平滑回退为 "status"
  localStorage.setItem("ownward-next-work-group", JSON.stringify("role"));
  const { App } = await import("../app.tsx");
  const router = await import("../router.ts");
  const workState = await import("../state/work.ts");
  expect(workState.groupMode.value).toBe("status");
  expect(workState.readGroupMode()).toBe("status");
  expect(workState.normalizeGroupMode("role")).toBe("status");
  localStorage.setItem("ownward-next-work-group", JSON.stringify("project"));
  expect(workState.readGroupMode()).toBe("project");
  localStorage.setItem("ownward-next-work-group", JSON.stringify("role"));
  expect(workState.readGroupMode()).toBe("status");
  workState.resetRecentStateForTests();
  workState.setGroupMode("status");
  workState.sidebarGroupsOpen.value = {};
  calls.length = 0;

  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(App, {}), root); await sleep(30); });

  // 1. 旧地址 ?tab=work&item=work-library 平滑规范化回 ?tab=work&item=assistant，保持 wide 宽栏
  expect(router.route.value).toMatchObject({ tab: "work", item: "assistant" });
  expect(location.search).toBe("?tab=work&item=assistant");
  const shell = root.querySelector(".nx-shell")!;
  expect(shell.getAttribute("data-rail")).toBe("wide");
  expect(root.querySelector('[data-act="work-library"]')).toBeNull();

  // 等待按需拆包的 SidebarMatters 与看板数据就绪
  await until(() => root.querySelector('.nx-rail.nx-sidebar [data-work-sidebar] [data-group="active"]'));
  const sb = root.querySelector(".nx-rail.nx-sidebar [data-work-sidebar]")!;
  // 视角切换提供「状态 | 项目 | 旁观」，不再出现「角色」胶囊
  expect([...sb.querySelectorAll<HTMLButtonElement>(".nx-sb-view-btn")].map((b) => b.dataset.view)).toEqual(["status", "project", "observe"]);
  expect(sb.querySelector('[data-view="role"]')).toBeNull();

  // 2. 状态视角：需要你与活跃事项共用统一可折叠组头且默认展开（1 条 + 12 条）、已完成·更早 与 自动例行 默认折叠且首屏不拉 /api/dev/recent
  const needsToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="needs-you"]')!;
  const activeToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="active"]')!;
  expect(needsToggle.getAttribute("aria-expanded")).toBe("true");
  expect(activeToggle.getAttribute("aria-expanded")).toBe("true");
  expect(sb.querySelectorAll('[data-group="needs-you"] .nx-sb-matter').length).toBe(1);
  expect(sb.querySelectorAll('[data-group="active"] .nx-sb-matter').length).toBe(12);

  // 校验状态视角下阿柴图标与圆点前缀：TIS.ME 来源项渲染 .nx-sb-achai（随状态 data-tone 着色），非 TIS.ME 事项保留 .nx-sb-dot
  expect(sb.querySelector('.nx-sb-matter[data-id="need-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("warn");
  expect(sb.querySelector('.nx-sb-matter[data-id="need-1"] .nx-sb-dot')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="act-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("ok");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] svg.nx-sb-achai')?.getAttribute("data-checkable")).toBe("true");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-2"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-2"] svg.nx-sb-achai')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="act-7"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("ok");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-7"] svg.nx-sb-achai')).toBeNull();
  // 点击「活跃事项」组头可折叠释放侧栏高度，再点恢复展开
  await act(async () => { activeToggle.click(); await sleep(20); });
  expect(activeToggle.getAttribute("aria-expanded")).toBe("false");
  expect(sb.querySelectorAll('[data-group="active"] .nx-sb-matter').length).toBe(0);
  await act(async () => { activeToggle.click(); await sleep(20); });
  expect(activeToggle.getAttribute("aria-expanded")).toBe("true");
  expect(sb.querySelectorAll('[data-group="active"] .nx-sb-matter').length).toBe(12);
  const doneToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="done"]')!;
  const autoToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="auto"]')!;
  expect(doneToggle.getAttribute("aria-expanded")).toBe("false");
  expect(autoToggle.getAttribute("aria-expanded")).toBe("false");
  expect(sb.querySelectorAll('[data-group="done"] .nx-sb-matter').length).toBe(0);
  expect(sb.querySelectorAll('[data-group="auto"] .nx-sb-matter').length).toBe(0);
  expect(calls.includes("/api/dev/recent")).toBe(false);

  // 3. 点开「已完成 · 更早」：按需拉取 /api/dev/recent 合并 22 条历史（共 24 条 → 先展示 20 条 + 展开更多）
  await act(async () => { doneToggle.click(); await sleep(40); });
  await until(() => calls.includes("/api/dev/recent") && sb.querySelectorAll('[data-group="done"] .nx-sb-matter').length === 20);
  expect(doneToggle.getAttribute("aria-expanded")).toBe("true");
  const moreBtn = sb.querySelector<HTMLButtonElement>('[data-more="done"]')!;
  expect(moreBtn).not.toBeNull();
  expect(moreBtn.textContent).toContain("4");
  await act(async () => { moreBtn.click(); await sleep(20); });
  expect(sb.querySelectorAll('[data-group="done"] .nx-sb-matter').length).toBe(24);
  expect(sb.querySelector('[data-more="done"]')).toBeNull();
  // 更早历史中的 TIS.ME 事项（hist-1）渲染灰态阿柴图标，普通历史事项（done-1 / hist-2）保留灰态小圆点
  expect(sb.querySelector('.nx-sb-matter[data-id="hist-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("muted");
  expect(sb.querySelector('.nx-sb-matter[data-id="done-1"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("muted");
  expect(sb.querySelector('.nx-sb-matter[data-id="done-1"] svg.nx-sb-achai')).toBeNull();

  // 点开「自动例行」：合并展示看板与历史中的自动任务（即使不是 TIS.ME 也始终保留小圆点）
  await act(async () => { autoToggle.click(); await sleep(20); });
  expect(autoToggle.getAttribute("aria-expanded")).toBe("true");
  expect(sb.querySelectorAll('[data-group="auto"] .nx-sb-matter').length).toBe(2);
  expect(sb.querySelector('.nx-sb-matter[data-id="auto-1"] .nx-sb-dot')).not.toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="auto-1"] svg.nx-sb-achai')).toBeNull();

  // 4. 切换到「项目」视角（记住 localStorage）并验证二级组折叠/展开、点选事项主区切会话而左栏不缩窄
  const projBtn = sb.querySelector<HTMLButtonElement>('[data-view="project"]')!;
  await act(async () => { projBtn.click(); await sleep(20); });
  expect(JSON.parse(localStorage.getItem("ownward-next-work-group") || '""')).toBe("project");
  const projGroups = [...sb.querySelectorAll<HTMLElement>(".nx-sb-group")].map((el) => el.dataset.group);
  expect(projGroups).toEqual(["project:internal", "project:workspace", "project:archive-proj"]);
  const wsToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="project:workspace"]')!;
  expect(wsToggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { wsToggle.click(); await sleep(20); });
  expect(wsToggle.getAttribute("aria-expanded")).toBe("true");
  const archToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="project:archive-proj"]')!;
  await act(async () => { archToggle.click(); await sleep(20); });
  const intToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="project:internal"]')!;
  await act(async () => { intToggle.click(); await sleep(20); });
  // 项目视角下同样保持 TIS.ME 事项为阿柴轮廓 SVG、非 TIS.ME 事项为原小圆点
  expect(sb.querySelector('[data-group="project:internal"] .nx-sb-matter[data-id="need-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("warn");
  expect(sb.querySelector('[data-group="project:internal"] .nx-sb-matter[data-id="act-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('[data-group="project:archive-proj"] .nx-sb-matter[data-id="hist-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("muted");
  expect(sb.querySelector('[data-group="project:workspace"] .nx-sb-matter[data-id="act-2"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('[data-group="project:workspace"] .nx-sb-matter[data-id="act-2"] svg.nx-sb-achai')).toBeNull();

  const act2Row = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="act-2"]')!;
  await act(async () => { act2Row.click(); await sleep(30); });
  expect(router.route.value).toMatchObject({ tab: "work", item: "act-2" });
  expect(shell.getAttribute("data-rail")).toBe("wide");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-2"]')?.getAttribute("aria-current")).toBe("true");

  // ⌘G 循环切换项目、旁观、状态。切标签保留主区会话。
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true, cancelable: true }));
    await sleep(20);
  });
  expect(workState.groupMode.value).toBe("observe");
  expect(router.route.value.item).toBe("act-2");
  expect(calls).toContain("/api/cc/sessions");
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true, cancelable: true }));
    await sleep(20);
  });
  expect(workState.groupMode.value).toBe("status");
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true, cancelable: true }));
    await sleep(20);
  });
  expect(workState.groupMode.value).toBe("project");
  await act(() => workState.setGroupMode("status"));

  // 5. 深链 / ⌘K 打开默认折叠组内的事项：先把自动例行收起，再导航到 auto-hist-1，自动展开并高亮
  workState.setSidebarGroupOpen("auto", false);
  await act(async () => { await sleep(15); });
  expect(sb.querySelector('[data-group-toggle="auto"]')?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => { router.navigate({ tab: "work", item: "auto-hist-1" }); await sleep(30); });
  await until(() => sb.querySelector('[data-group-toggle="auto"]')?.getAttribute("aria-expanded") === "true");
  expect(sb.querySelector('.nx-sb-matter[data-id="auto-hist-1"]')?.getAttribute("aria-current")).toBe("true");
  expect(shell.getAttribute("data-rail")).toBe("wide");

  // 6. 左侧栏「有结果」一键标为已读 + 「全部已读」批量入口：点击 ✓ 不跳转会话，标完立即移出活跃组
  seenPosts.length = 0;
  markedSeen.clear();
  const prevItem = router.route.value.item;
  const oneCheck = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="act-6"] [data-act="sb-seen"]')!;
  expect(oneCheck).not.toBeNull();
  await act(async () => { oneCheck.click(); await sleep(30); });
  expect(seenPosts).toEqual([["act-6"]]);
  expect(router.route.value.item).toBe(prevItem);
  await until(() => !sb.querySelector('[data-group="active"] .nx-sb-matter[data-id="act-6"]'));
  const readAllBtn = sb.querySelector<HTMLButtonElement>('[data-act="sb-read-all"]')!;
  expect(readAllBtn).not.toBeNull();
  await act(async () => { readAllBtn.click(); await sleep(30); });
  expect(seenPosts).toEqual([["act-6"], ["act-7", "act-8", "act-9", "act-10", "act-11", "act-12"]]);
  await until(() => sb.querySelectorAll('[data-group="active"] .nx-sb-matter').length === 5);

  render(null, root);
  root.remove();
});

test("TIS.ME 事卡（kind=ask）与失败态事项渲染 danger 着色阿柴轮廓 SVG，普通事项失败态保留 danger 圆点", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  workState.setGroupMode("status");
  workState.sidebarGroupsOpen.value = {};
  workState.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 2, running: 1, done: 0 },
    items: [
      mkBoardItem("as:u-fail", "needs-you", { kind: "ask", fromAssistant: true, failed: true, reason: "没处理完", who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: now - 5_000 }) as any,
      mkBoardItem("direct-fail", "needs-you", { failed: true, reason: "失败", lastAt: now - 8_000 }) as any,
      mkBoardItem("as:u-run", "running", { kind: "ask", fromAssistant: true, reason: "正在安排", who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: now - 9_000 }) as any,
    ],
  };

  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(SidebarMatters, {}), root); await sleep(20); });

  const askFail = root.querySelector('.nx-sb-matter[data-id="as:u-fail"] svg.nx-sb-achai');
  expect(askFail).not.toBeNull();
  expect(askFail?.getAttribute("data-tone")).toBe("danger");
  expect(askFail?.querySelector("path.nx-sb-achai-contour")).not.toBeNull();

  const askRun = root.querySelector('.nx-sb-matter[data-id="as:u-run"] svg.nx-sb-achai');
  expect(askRun?.getAttribute("data-tone")).toBe("accent");

  const directFailDot = root.querySelector('.nx-sb-matter[data-id="direct-fail"] .nx-sb-dot');
  expect(directFailDot?.getAttribute("data-tone")).toBe("danger");
  expect(root.querySelector('.nx-sb-matter[data-id="direct-fail"] svg.nx-sb-achai')).toBeNull();

  render(null, root);
  root.remove();
});

test("左侧事项栏直接展示父事项下的协作子任务：活跃/未读默认展开缩进，已读历史默认收起且可点击角标切换", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const router = await import("../router.ts");
  workState.setGroupMode("status");
  workState.sidebarGroupsOpen.value = { done: true };
  router.navigate({ tab: "work", item: "parent-live" }, { replace: true });

  const liveCollab = { rootTaskId: "parent-live", total: 2, running: 1, needsAttention: 0, reported: 1 };
  const doneCollab = { rootTaskId: "parent-done", total: 2, running: 0, needsAttention: 0, reported: 1 };
  workState.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 0, running: 1, done: 3 },
    items: [
      mkBoardItem("parent-live", "running", { headline: "调研多角色协作方案", lastAt: now - 5_000, collaboration: liveCollab }) as any,
      mkBoardItem("child-live", "done", { seen: false, acts: ["seen"], headline: "设计运行洞察看板方案", who: { roleId: "owner-public", roleName: "public Owner", project: "public" }, lastAt: now - 4_000, collaboration: liveCollab }) as any,
      mkBoardItem("parent-done", "done", { seen: true, headline: "历史主事项", lastAt: now - 50_000, collaboration: doneCollab }) as any,
      mkBoardItem("child-done", "done", { seen: true, headline: "历史已读子任务", lastAt: now - 60_000, collaboration: doneCollab }) as any,
    ],
  };

  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(SidebarMatters, {}), root); await sleep(20); });

  // 活跃未读子任务默认展开缩进显示，点击子行直接导航
  const childRow = root.querySelector<HTMLElement>('.nx-sb-children .nx-sb-matter[data-id="child-live"][data-child="true"]')!;
  expect(childRow).not.toBeNull();
  const liveToggle = root.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="parent-live"] [data-act="sb-sub-toggle"]')!;
  expect(liveToggle.getAttribute("aria-expanded")).toBe("true");
  expect(liveToggle.textContent).toContain("1");

  await act(async () => { liveToggle.click(); await sleep(15); });
  expect(root.querySelector('.nx-sb-matter[data-id="child-live"]')).toBeNull();
  expect(router.route.value.item).toBe("parent-live");

  await act(async () => { liveToggle.click(); await sleep(15); });
  const reopenedChild = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="child-live"]')!;
  await act(async () => { reopenedChild.click(); await sleep(15); });
  expect(router.route.value.item).toBe("child-live");

  // 历史全已读子任务默认折叠，点角标展开后可见
  expect(root.querySelector('.nx-sb-matter[data-id="child-done"]')).toBeNull();
  const doneToggle = root.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="parent-done"] [data-act="sb-sub-toggle"]')!;
  expect(doneToggle.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { doneToggle.click(); await sleep(15); });
  expect(root.querySelector('.nx-sb-matter[data-id="child-done"][data-child="true"]')).not.toBeNull();

  render(null, root);
  root.remove();
});

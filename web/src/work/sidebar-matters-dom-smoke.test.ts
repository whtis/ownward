// V4 统一宽侧栏事项区 DOM 冒烟测试（happy-dom）：
// 1) 访问旧地址 ?tab=work&item=work-library 平滑规范化回 ?tab=work&item=assistant，左栏保持 wide（不缩成 slim），且无「事项库」跳页按钮；
// 2) 状态视角：需要你置顶 + >10 条活跃人工项完整展开（不断头）+「已读·更早」与「自动例行」默认折叠一行（首屏不拉 /api/dev/recent）；
// 3) 点开「已读·更早」按需请求 /api/dev/recent 合并 3 天前历史并支持分批「展开更多」，点开「自动例行」展示 Shift / 定时任务；
// 4) 点击视角切换「项目」及按 ⌘G 快捷键原地切换二级折叠组，点选任一事项右侧切会话，左栏全程保持 data-rail="wide"；
// 5) 从深链 / ⌘K 跳入默认折叠组内的事项时，自动展开对应组并高亮当前激活行。
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { useDomHarness } from "../../test/dom-harness.ts";

const g = globalThis as any;
const calls: string[] = [];
const seenPosts: string[][] = [];
const unreadPosts: string[][] = [];
const seenAllPosts: Array<{ ids?: string[] }> = [];
const archivePosts: Array<{ ids?: string[]; id?: string; restore?: boolean }> = [];
const markedSeen = new Set<string>();
const markedUnread = new Set<string>();
const archivedIds = new Set<string>(["arch-init"]);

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

const ARCHIVED_INIT_ROW = {
  id: "arch-init",
  project: "internal",
  title: "已归档历史调研",
  askTitle: "已归档历史调研",
  roleName: "ownward Owner",
  roleId: "owner-internal",
  providerId: "claude",
  status: "exited",
  exitCode: 0,
  uncertain: false,
  runnerState: { pending: [], turn: "idle" },
  startedAt: "2026-11-01T08:00:00Z",
  lastAt: now - 14 * 86_400_000,
  msgs: 5,
  last: "调研完成",
};

const { win, h, render, act, until, sleep } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=work-library",
  width: 1440,
  height: 900,
  defaultReply: { ok: true, items: [] },
  fetch: ({ url, path, method, body }) => {
    calls.push(path);
    const b = body ?? {};
    if (path === "/api/work/items/seen" && method === "POST") {
      const ids: string[] = Array.isArray(b.ids) ? b.ids : [];
      seenPosts.push(ids);
      for (const id of ids) { markedSeen.add(id); markedUnread.delete(id); }
      return { ok: true, marked: ids, missing: [] };
    }
    if (path === "/api/work/items/unread" && method === "POST") {
      const ids: string[] = Array.isArray(b.ids) ? b.ids : [];
      unreadPosts.push(ids);
      for (const id of ids) { markedUnread.add(id); markedSeen.delete(id); }
      return { ok: true, marked: ids, missing: [] };
    }
    if (path === "/api/work/items/seen-all" && method === "POST") {
      seenAllPosts.push(b);
      const scopeIds = Array.isArray(b.ids) ? new Set<string>(b.ids) : null;
      const marked: string[] = [];
      let preservedActionCount = 0;
      for (const it of BOARD_ITEMS) {
        const isSeen = markedUnread.has(it.id) ? false : (markedSeen.has(it.id) ? true : Boolean(it.seen));
        if (!isSeen && (it.column === "needs-you" || (it as any).failed === true)) { preservedActionCount++; continue; }
        if (it.column !== "done" || (it as any).failed === true || (it as any).automated) continue;
        if (!isSeen && (!scopeIds || scopeIds.has(it.id))) {
          markedSeen.add(it.id);
          markedUnread.delete(it.id);
          marked.push(it.id);
        }
      }
      return { ok: true, marked, preservedActionCount };
    }
    if (path === "/api/sessions/archive" && method === "POST") {
      archivePosts.push(b);
      const ids: string[] = Array.isArray(b.ids) ? b.ids : (b.id ? [b.id] : []);
      for (const id of ids) {
        if (b.restore) archivedIds.delete(id);
        else archivedIds.add(id);
      }
      return { ok: true, count: ids.length, msg: b.restore ? "已恢复到工作中" : "已归档" };
    }
    if (path === "/api/work/items") {
      const items = BOARD_ITEMS.filter((it) => !archivedIds.has(it.id)).map((it) => {
        if (markedUnread.has(it.id)) return { ...it, seen: false, fresh: true, manualUnread: true, acts: ["seen"] };
        if (markedSeen.has(it.id)) return { ...it, seen: true, fresh: false, manualUnread: undefined };
        return it;
      });
      return { items, columns: { "needs-you": 1, running: 5, done: 10 }, archivedCount: archivedIds.size, generatedAt: "" };
    }
    if (path === "/api/dev/recent") {
      if (url.includes("archived=1")) {
        return [
          ...(archivedIds.has(ARCHIVED_INIT_ROW.id) ? [ARCHIVED_INIT_ROW] : []),
          ...BOARD_ITEMS.filter((it) => archivedIds.has(it.id)).map((it) => ({
            id: it.id,
            project: it.who.project,
            title: it.headline || it.title,
            askTitle: it.headline || it.title,
            roleName: it.who.roleName,
            roleId: it.who.roleId,
            providerId: "claude",
            status: "exited",
            exitCode: 0,
            uncertain: false,
            runnerState: { pending: [], turn: "idle" },
            startedAt: "2026-11-12T08:00:00Z",
            lastAt: it.lastAt,
            msgs: 2,
            last: "",
          })),
          ...RECENT_ITEMS.filter((it) => archivedIds.has(it.id)),
        ];
      }
      return RECENT_ITEMS.filter((it) => !archivedIds.has(it.id));
    }
    if (path === "/api/assistant") return { messages: [] };
    if (path.startsWith("/api/work/items/")) {
      const id = decodeURIComponent(path.slice("/api/work/items/".length));
      const card = BOARD_ITEMS.find((x) => x.id === id) || null;
      return { ok: true, id, card, item: null, threads: [] };
    }
    if (path.startsWith("/api/dev/messages")) {
      return { messages: [{ role: "user", text: "你好", ts: new Date(now).toISOString() }], turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [] };
    }
    if (path === "/api/sessions/archived") {
      const archived = Object.fromEntries([...archivedIds].map((id) => [id, new Date(now - 5_000).toISOString()]));
      return { ok: true, archived, assistantArchived: {} };
    }
    if (path === "/api/sessions/pinned") return { ok: true, pinned: [] };
    if (path === "/api/sessions/pin" && method === "POST") return { ok: true, msg: "已置顶" };
    if (path === "/api/roles") return { ok: true, roles: [] };
    if (path === "/api/work/role-sessions") return { ok: true, items: [], nextCursor: null, total: 0, roles: [] };
    return undefined;
  },
});

test("V4 宽侧栏：顶栏四行 + 新建会话入口、双行轻控视图/范围下拉、三分类统一分组头、原行稳态消未读与深链保底展开", async () => {
  // 模拟老用户 localStorage 里遗留已移除的 "role" / "observe" 视角：首次加载 state/work.ts 自动平滑回退为 "status"
  localStorage.setItem("ownward-next-work-group", JSON.stringify("role"));
  const { App } = await import("../app.tsx");
  const router = await import("../router.ts");
  const workState = await import("../state/work.ts");
  expect(workState.groupMode.value).toBe("status");
  expect(workState.readGroupMode()).toBe("status");
  expect(workState.normalizeGroupMode("role")).toBe("status");
  expect(workState.normalizeGroupMode("observe")).toBe("status");
  localStorage.setItem("ownward-next-work-group", JSON.stringify("project"));
  expect(workState.readGroupMode()).toBe("project");
  localStorage.setItem("ownward-next-work-group", JSON.stringify("role"));
  expect(workState.readGroupMode()).toBe("status");
  workState.resetRecentStateForTests();
  workState.setGroupMode("status");
  workState.setSidebarScope("all");
  workState.setSidebarKindFilter("all");
  workState.sidebarGroupsOpen.value = {};
  workState.sidebarArchiveOpen.value = false;
  calls.length = 0;

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
  await act(async () => { render(h(App, {}), root); await sleep(30); });

  // 1. 顶栏竖排四行（今日/角色与记忆/资料库/插件）+ 新建会话入口（弃用「案头」、无副标题）；旧 ?tab=work&item=work-library 规范化回 assistant
  expect(router.route.value).toMatchObject({ tab: "work", item: "assistant" });
  expect(location.search).toBe("?tab=work&item=assistant");
  const shell = root.querySelector(".nx-shell")!;
  expect(shell.getAttribute("data-rail")).toBe("wide");
  expect(root.querySelector('[data-act="work-library"]')).toBeNull();
  const topNavKeys = [...root.querySelectorAll<HTMLElement>(".nx-sidebar .nx-nav-top-vert > .nx-nav-item[data-nav-key]")].map((el) => el.dataset.navKey);
  expect(topNavKeys).toEqual(["today", "roles", "notes", "plugins"]);
  const mainEntry = root.querySelector('.nx-sidebar .nx-start-chat[data-nav-key="work"]')!;
  expect(mainEntry).not.toBeNull();
  expect(mainEntry.textContent).toContain("新建会话");
  expect(mainEntry.textContent).not.toContain("案头");
  expect(root.querySelector(".nx-sidebar .nx-desk-entry-sub")).toBeNull();

  // 等待按需拆包的 SidebarMatters、看板数据与首屏后的 /api/dev/recent 合并就绪
  await until(() => calls.includes("/api/dev/recent") && root.querySelectorAll('.nx-rail.nx-sidebar [data-work-sidebar] [data-group="working"] .nx-sb-matter').length === 20);
  const sb = root.querySelector(".nx-rail.nx-sidebar [data-work-sidebar]")!;
  // 第 1 行为单一视图/范围下拉触发器（默认分组 ▾），不再出现旧分段槽与悬空文字版「全部已读」
  let viewTrigger = sb.querySelector<HTMLButtonElement>('.nx-sb-view-trigger[data-act="sb-view-menu"]')!;
  expect(viewTrigger).not.toBeNull();
  expect(viewTrigger.textContent).toContain("默认分组");
  expect(sb.querySelector(".nx-sb-views")).toBeNull();
  expect(sb.querySelector(".nx-sb-readall-top")).toBeNull();

  // 2. 默认分组：统一「工作中」（默认展开，中性竖条非蓝条）与「自动例行」（默认折叠，同样中性竖条）
  const workingToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="working"]')!;
  const autoToggle = sb.querySelector<HTMLButtonElement>('[data-group-toggle="auto"]')!;
  expect(workingToggle.getAttribute("aria-expanded")).toBe("true");
  expect(autoToggle.getAttribute("aria-expanded")).toBe("false");
  expect(workingToggle.querySelector(".nx-sb-grp-bar")).not.toBeNull();
  expect(workingToggle.querySelector(".nx-sb-grp-bar")?.getAttribute("data-tone")).toBeNull();
  expect(autoToggle.querySelector(".nx-sb-grp-bar")).not.toBeNull();
  expect(sb.querySelector('[data-group="needs-you"]')).toBeNull();
  expect(sb.querySelector('[data-group="done"]')).toBeNull();
  expect(sb.querySelectorAll('[data-group="auto"] .nx-sb-matter').length).toBe(0);

  // 校验阿柴图标与圆点前缀；全栏彻底无「有结果」
  expect(sb.textContent).not.toContain("有结果");
  expect(sb.querySelector('.nx-sb-matter[data-id="need-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("warn");
  expect(sb.querySelector('.nx-sb-matter[data-id="need-1"] .nx-sb-action-tag')?.textContent).toBe("待确认");
  expect(sb.querySelector('.nx-sb-matter[data-id="need-1"] .nx-sb-dot')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="act-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("unread");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] svg.nx-sb-achai')?.getAttribute("data-checkable")).toBe("true");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"]')?.getAttribute("data-unread")).toBe("true");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] .nx-sb-unread-dot')).not.toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="act-2"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("accent");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-2"] svg.nx-sb-achai')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="act-7"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("unread");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-7"] svg.nx-sb-achai')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="done-1"] .nx-sb-dot')?.getAttribute("data-tone")).toBe("muted");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"] [data-act="sb-seen"]')?.getAttribute("aria-label")).toBe("标为已读");

  const pickRow = async (sel: string) => act(async () => { sb.querySelector<HTMLElement>(sel)!.click(); await sleep(20); });
  await pickRow('[data-act="consult-select"]');
  expect(sb.querySelector(".nx-sb-sec-title")?.textContent).toBe("已选 0 个会话");
  expect(sb.querySelector('[data-act="sb-view-menu"]')).toBeNull();
  expect(sb.querySelector(".nx-sb-filter-bar")).toBeNull();
  const buttons = [...sb.querySelectorAll<HTMLButtonElement>(".nx-sb-batch button")];
  expect(buttons.map((b) => b.textContent)).toEqual(["归档", "标为已读", "一起问"]);
  expect(buttons.every((b) => b.disabled)).toBe(true);
  expect(buttons[2]!.title).toContain((await import("../state/assistant-name.ts")).assistantName());
  await pickRow('.nx-sb-matter[data-id="act-1"]');
  expect(sb.querySelector<HTMLButtonElement>('[data-act="consult-ask"]')?.disabled).toBe(true);
  await pickRow('.nx-sb-matter[data-id="act-6"]');
  expect(sb.querySelector(".nx-sb-sec-title")?.textContent).toBe("已选 2 个会话");
  expect(router.route.value.item).toBe("assistant");
  expect(sb.querySelector('.nx-sb-matter[data-id="act-6"]')?.getAttribute("data-unread")).toBe("true");
  expect(sb.querySelector('[data-act="sb-seen"]')).toBeNull();
  await pickRow('[data-act="consult-ask"]');
  expect(router.route.value.item).toStartWith("new:consult:");
  const { getDraft } = await import("./drafts.ts");
  const prompt = getDraft(router.route.value.item!);
  expect(prompt).toContain('"act-1"');
  expect(prompt).toContain('"act-6"');
  expect(prompt).not.toContain('"act-2"');
  await until(() => root.querySelector<HTMLTextAreaElement>(".nx-draft textarea")?.value === prompt);
  await act(async () => { (mainEntry as HTMLElement).click(); await sleep(30); });
  expect(router.route.value.item).toBe("assistant");

  viewTrigger = sb.querySelector<HTMLButtonElement>('[data-act="sb-view-menu"]')!;
  // 点击「工作中」组头可折叠释放侧栏高度，再点恢复展开
  await act(async () => { workingToggle.click(); await sleep(20); });
  expect(workingToggle.getAttribute("aria-expanded")).toBe("false");
  expect(sb.querySelectorAll('[data-group="working"] .nx-sb-matter').length).toBe(0);
  await act(async () => { workingToggle.click(); await sleep(20); });
  expect(workingToggle.getAttribute("aria-expanded")).toBe("true");
  expect(sb.querySelectorAll('[data-group="working"] .nx-sb-matter').length).toBe(20);

  // 3. 点击「工作中」展开更多：15 条看板 + 22 条历史 = 37 条（20 + 17）
  const moreBtn = sb.querySelector<HTMLButtonElement>('[data-more="working"]')!;
  expect(moreBtn).not.toBeNull();
  expect(moreBtn.textContent).toContain("17");
  await act(async () => { moreBtn.click(); await sleep(20); });
  expect(sb.querySelectorAll('[data-group="working"] .nx-sb-matter').length).toBe(37);
  expect(sb.querySelector('[data-more="working"]')).toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="hist-1"] svg.nx-sb-achai')?.getAttribute("data-tone")).toBe("muted");
  expect(sb.querySelector('.nx-sb-matter[data-id="done-1"] svg.nx-sb-achai')).toBeNull();

  // 点开「自动例行」：合并展示看板与历史中的自动任务（始终保留小圆点）
  await act(async () => { autoToggle.click(); await sleep(20); });
  expect(autoToggle.getAttribute("aria-expanded")).toBe("true");
  expect(sb.querySelectorAll('[data-group="auto"] .nx-sb-matter').length).toBe(2);
  expect(sb.querySelector('.nx-sb-matter[data-id="auto-1"] .nx-sb-dot')).not.toBeNull();
  expect(sb.querySelector('.nx-sb-matter[data-id="auto-1"] svg.nx-sb-achai')).toBeNull();

  // 4. 通过视图/范围下拉切换到「按项目」（记住 localStorage）并验证二级组折叠/展开、点选事项主区切会话而左栏不缩窄
  await act(async () => { viewTrigger.click(); await sleep(15); });
  const projOpt = sb.querySelector<HTMLButtonElement>('.nx-sb-view-menu [data-group-opt="project"]')!;
  expect(projOpt).not.toBeNull();
  await act(async () => { projOpt.click(); await sleep(20); });
  expect(sb.querySelector(".nx-sb-view-menu")).toBeNull();
  expect(viewTrigger.textContent).toContain("按项目");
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

  // ⌘G 严格在「默认分组 ↔ 按项目」之间切换（不再误入外部旁观）；切入「外部旁观」后保留主区会话，按 ⌘G 退出旁观回到全部会话
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true, cancelable: true }));
    await sleep(20);
  });
  expect(workState.groupMode.value).toBe("status");
  expect(workState.sidebarScope.value).toBe("all");
  expect(router.route.value.item).toBe("act-2");

  await act(async () => { viewTrigger.click(); await sleep(15); });
  await act(async () => { sb.querySelector<HTMLButtonElement>('.nx-sb-view-menu [data-scope-opt="observe"]')!.click(); await sleep(20); });
  expect(workState.sidebarScope.value).toBe("observe");
  expect(viewTrigger.getAttribute("data-scoped")).toBe("true");
  expect(sb.querySelector(".nx-sb-filter-bar")).toBeNull();
  expect(router.route.value.item).toBe("act-2");
  expect(calls).toContain("/api/cc/sessions");

  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "g", metaKey: true, bubbles: true, cancelable: true }));
    await sleep(20);
  });
  expect(workState.sidebarScope.value).toBe("all");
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

  // 6. 原行稳态消未读：点击 ✓ 不跳转、不移出「工作中」；「全部已读」原地清除普通未读并保留待处理项
  seenPosts.length = 0;
  seenAllPosts.length = 0;
  markedSeen.clear();
  markedUnread.clear();
  const prevItem = router.route.value.item;
  const oneCheck = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="act-6"] [data-act="sb-seen"]')!;
  expect(oneCheck).not.toBeNull();
  await act(async () => { oneCheck.click(); await sleep(30); });
  expect(seenPosts).toEqual([["act-6"]]);
  expect(router.route.value.item).toBe(prevItem);
  await until(() => sb.querySelector('[data-group="working"] .nx-sb-matter[data-id="act-6"]')?.getAttribute("data-unread") === null);
  // act-6 依然停留在「工作中」原地，没有跳出分类
  expect(sb.querySelector('[data-group="working"] .nx-sb-matter[data-id="act-6"]')).not.toBeNull();

  const readAllBtn = sb.querySelector<HTMLButtonElement>('[data-act="sb-read-all"]')!;
  expect(readAllBtn).not.toBeNull();
  expect(readAllBtn.classList.contains("nx-sb-readall-ic")).toBe(true);
  await act(async () => { readAllBtn.click(); await sleep(30); });
  expect(seenAllPosts.length).toBe(1);
  // 0 未读时不显示 0 数字，且 ✓✓ 按钮自动退场
  await until(() => sb.querySelector('[data-kind-filter="unread"] .nx-sb-filter-count') === null);
  expect(sb.querySelector('[data-act="sb-read-all"]')).toBeNull();
  // 待处理项 need-1 原地保留「待确认」标
  expect(sb.querySelector('[data-group="working"] .nx-sb-matter[data-id="need-1"] .nx-sb-action-tag')?.textContent).toBe("待确认");
  } finally {
    render(null, root);
    root.remove();
  }
});

test("侧栏多选只标记选中的普通未读，混选归档部分成功仅撤销成功项，失败保留勾选", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const work = await import("../state/work.ts");
  const { toastNow } = await import("../state/toast.ts");
  const { markAllPlainUnread } = await import("./unread-actions.ts");
  const roleStore = await import("../role-workspace/store.ts");
  const prevFetch = g.fetch;
  const prevWork = work.workItems.value;
  const root = document.createElement("div");
  document.body.appendChild(root);
  const button = (name: string) => root.querySelector<HTMLButtonElement>(`[data-act="${name}"]`)!;
  const row = (id: string) => root.querySelector<HTMLElement>(`.nx-sb-matter[data-id="${id}"]`)!;
  const click = async (el: HTMLElement) => act(async () => { el.click(); await sleep(15); });
  const posts: Array<{ ids: string[]; skipActive?: boolean; restore?: boolean }> = [];
  let failRead = true;
  try {
    work.setSidebarScope("all");
    work.setSidebarKindFilter("all");
    work.setGroupMode("status");
    work.sidebarGroupsOpen.value = {};
    work.sidebarArchiveOpen.value = false;
    markedSeen.clear();
    seenAllPosts.length = 0;
    await markAllPlainUnread([]);
    expect(seenAllPosts).toHaveLength(0);
    g.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      if (failRead && String(input).endsWith("/api/work/items/seen-all")) {
        failRead = false;
        return Response.json({ ok: false, msg: "已读请求失败" }, { status: 503 });
      }
      if (String(input).endsWith("/api/sessions/archive-batch") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        if (posts.length === 1) return Response.json({ ok: false, msg: "归档被拒绝" }, { status: 409 });
        return Response.json({ ok: true, ids: ["done-1"] });
      }
      return prevFetch(input, init);
    };
    await work.refreshWork();
    await act(() => render(h(SidebarMatters, {}), root));
    await click(button("consult-select"));
    await click(row("act-1"));
    await click(row("need-1"));
    expect(button("sb-batch-read").disabled).toBe(true);
    await click(button("sb-batch-archive"));
    expect(posts).toHaveLength(0);
    expect(toastNow.value?.text).toContain("没有可归档");
    await click(row("act-6"));
    await click(row("done-1"));
    await click(button("sb-batch-read"));
    expect(toastNow.value?.text).toBe("已读请求失败");
    expect(row("act-6").getAttribute("aria-pressed")).toBe("true");
    expect(row("act-6").dataset.unread).toBe("true");
    await click(button("sb-batch-read"));
    expect(seenAllPosts).toEqual([{ ids: ["act-6"] }]);
    expect(markedSeen.has("act-7")).toBe(false);
    expect(row("need-1").dataset.signal).toBe("action");
    expect(button("sb-view-menu")).not.toBeNull();
    await click(button("consult-select"));
    for (const id of ["act-1", "need-1", "done-1", "done-2"]) await click(row(id));
    await click(button("sb-batch-archive"));
    expect(toastNow.value?.text).toBe("归档被拒绝");
    expect(row("done-1").getAttribute("aria-pressed")).toBe("true");
    await click(button("sb-batch-archive"));
    expect(posts.every((p) => p.skipActive)).toBe(true);
    expect(posts.map((p) => p.ids)).toEqual([["done-1", "done-2"], ["done-1", "done-2"]]);
    expect(toastNow.value?.text).toBe("已归档 1 个会话，跳过 3 个");
    expect(button("sb-view-menu")).not.toBeNull();
    await act(async () => { toastNow.value!.action!.run(); await sleep(20); });
    expect(posts[2]).toEqual({ ids: ["done-1"], restore: true, threadIds: [], taskIds: [], roomIds: [] });
    await click(button("consult-select"));
    await click(row("act-7"));
    await act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })));
    expect(root.querySelector(".nx-sb-batch")).toBeNull();
    expect(button("sb-view-menu")).not.toBeNull();
    expect(seenAllPosts).toHaveLength(1);
  } finally {
    render(null, root);
    root.remove();
    g.fetch = prevFetch;
    markedSeen.clear();
    roleStore.resetArchivedIndexForTests();
    work.workItems.value = prevWork;
  }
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
  workState.resetRecentStateForTests();
  workState.setGroupMode("status");
  workState.sidebarGroupsOpen.value = {};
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

test("侧边栏协作室区分与筛查：实验室关闭不露出筛查条，开启后仅以专属图标区分（不追加协作室文字标签）、支持只看协作室且默认展开已完成协作室", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const { daemonState } = await import("../state.ts");
  const router = await import("../router.ts");

  const prevDaemon = daemonState.value;
  workState.setGroupMode("status");
  workState.setSidebarScope("all");
  workState.setSidebarKindFilter("all");
  workState.sidebarGroupsOpen.value = { done: false };
  router.navigate({ tab: "work", item: "assistant" }, { replace: true });

  const roomRun = mkBoardItem("room:rm-run", "running", {
    headline: "协作室研发中",
    lastAt: now - 3_000,
    room: { id: "rm-run", stage: "dev", status: "running", activeSeat: "dev", participantCount: 2, autoHops: 0, maxAutoHops: 6 },
  }) as any;
  const roomDone = mkBoardItem("room:rm-done", "done", {
    seen: false,
    acts: ["seen"],
    headline: "已完成未读协作室",
    lastAt: now - 30_000,
    room: { id: "room:rm-done", stage: "done", status: "done", activeSeat: null, participantCount: 1, autoHops: 0, maxAutoHops: 6 },
  }) as any;
  const normalTask = mkBoardItem("plain-task", "running", {
    headline: "普通任务",
    lastAt: now - 4_000,
  }) as any;

  workState.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 0, running: 2, done: 1 },
    items: [roomRun, normalTask, roomDone],
  };

  // 1. 实验室关闭时：筛选条为「全部 | 待处理 | 未读」（无零值），视图菜单不含「协作室」，协作室不显示
  daemonState.value = { now: new Date(now).toISOString(), pid: 1, queue: 0, labs: { rooms: false } };
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(async () => { render(h(SidebarMatters, {}), root); await sleep(20); });
  expect(root.querySelector(".nx-sb-filter-bar")).not.toBeNull();
  expect(root.querySelector('[data-kind-filter="all"]')).not.toBeNull();
  expect(root.querySelector('[data-kind-filter="pending"]')).not.toBeNull();
  expect(root.querySelector('[data-kind-filter="unread"]')).not.toBeNull();
  expect(root.querySelector('[data-kind-filter="room"]')).toBeNull();
  const trigger = root.querySelector<HTMLButtonElement>('.nx-sb-view-trigger[data-act="sb-view-menu"]')!;
  await act(async () => { trigger.click(); await sleep(15); });
  expect(root.querySelector('.nx-sb-view-menu [data-scope-opt="room"]')).toBeNull();
  await act(async () => { trigger.click(); await sleep(15); });
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-run"]')).toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="plain-task"]')).not.toBeNull();

  // 2. 开启实验室协作室：仅用左侧专属图标 + 阶段状态 + hover title 区分，不再在标题后拼「协作室」文字标签；视图/范围菜单露出「协作室 2」
  await act(async () => {
    daemonState.value = { now: new Date(now).toISOString(), pid: 1, queue: 0, labs: { rooms: true } };
    await sleep(20);
  });
  const filterBar = root.querySelector(".nx-sb-filter-bar");
  expect(filterBar).not.toBeNull();

  const runRow = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="room:rm-run"][data-room="true"]')!;
  expect(runRow).not.toBeNull();
  expect(runRow.querySelector("svg.nx-sb-room-mark")?.getAttribute("data-tone")).toBe("accent");
  expect(runRow.querySelector(".nx-sb-room-tag")).toBeNull();
  expect(runRow.getAttribute("title")).toContain("协作室");
  expect(runRow.querySelector(".nx-sb-matter-m")?.textContent).toBe("研发中");
  // 普通任务无协作室标识
  expect(root.querySelector('.nx-sb-matter[data-id="plain-task"]')?.getAttribute("data-room")).toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="plain-task"] .nx-sb-room-tag')).toBeNull();
  // 全部视图下未归档协作室均在「工作中」可见
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-done"]')).not.toBeNull();

  // 3. 在视图/范围菜单切到「协作室」：过滤掉普通任务，且与「未读」筛选正交组合
  await act(async () => { trigger.click(); await sleep(15); });
  const roomOpt = root.querySelector<HTMLButtonElement>('.nx-sb-view-menu [data-scope-opt="room"]')!;
  expect(roomOpt.textContent).toContain("协作室");
  expect(roomOpt.textContent).toContain("2");
  await act(async () => { roomOpt.click(); await sleep(20); });
  expect(trigger.getAttribute("data-scope")).toBe("room");
  expect(trigger.getAttribute("data-scoped")).toBe("true");
  expect(root.querySelector('.nx-sb-matter[data-id="plain-task"]')).toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-run"]')).not.toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-run"] .nx-sb-room-tag')).toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-done"]')).not.toBeNull();

  // 正交组合：协作室范围下再点「未读」→ 仅保留未读协作室 room:rm-done
  await act(async () => { root.querySelector<HTMLButtonElement>('[data-kind-filter="unread"]')!.click(); await sleep(20); });
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-done"]')).not.toBeNull();
  expect(root.querySelector('.nx-sb-matter[data-id="room:rm-run"]')).toBeNull();
  await act(async () => { root.querySelector<HTMLButtonElement>('[data-kind-filter="all"]')!.click(); await sleep(20); });

  // 4. 跨 Tab 卸载侧栏后再跳回普通任务，重新挂载时依然自动退出「协作室」范围让普通任务高亮可见
  await act(async () => {
    router.navigate({ tab: "today", item: null }, { replace: true });
    render(null, root);
    await sleep(10);
    router.navigate({ tab: "work", item: "plain-task" }, { replace: true });
    render(h(SidebarMatters, {}), root);
    await sleep(20);
  });
  expect(workState.sidebarScope.value).toBe("all");
  expect(workState.sidebarKindFilter.value).toBe("all");
  expect(root.querySelector('.nx-sb-matter[data-id="plain-task"][data-on="true"]')).not.toBeNull();

  // 5. 无协作室时切到「协作室」范围给出空态与新建入口
  await act(async () => {
    workState.workItems.value = {
      generatedAt: new Date(now).toISOString(),
      columns: { "needs-you": 0, running: 1, done: 0 },
      items: [normalTask],
    };
    workState.setSidebarScope("room");
    await sleep(20);
  });
  expect(root.querySelector(".nx-sb-empty")?.textContent).toContain("暂无协作室");
  expect(root.querySelector('[data-act="sb-new-room"]')).not.toBeNull();

  workState.setSidebarScope("all");
  workState.setSidebarKindFilter("all");
  daemonState.value = prevDaemon;
  render(null, root);
  root.remove();
});

test("顶部置顶区、需要你双行原地 Peek 与悬停忽略、以及桌面窄轨角标归属修复", async () => {
  const { App } = await import("../app.tsx");
  const router = await import("../router.ts");
  const workState = await import("../state/work.ts");
  const { pinned } = await import("./task-actions.ts");

  workState.resetRecentStateForTests();
  workState.setGroupMode("status");
  workState.sidebarGroupsOpen.value = {};
  workState.closePeek();
  seenPosts.length = 0;

  const pinNeed = mkBoardItem("pin-need", "needs-you", { pending: 1, reason: "待批准", lastAt: now - 60_000 });
  const failItem = mkBoardItem("fail-row", "needs-you", { failed: true, automated: true, reason: "定时巡检失败", acts: ["open", "seen"], lastAt: now - 30_000 });
  const okRun = mkBoardItem("run-row", "running", { lastAt: now - 20_000 });

  workState.setWorkItems({
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 2, running: 1, done: 0 },
    items: [pinNeed, failItem, okRun],
    pinned: [{ kind: "task", ref: "pin-need", title: "置顶审批", project: "internal", pinnedAt: now }],
  });

  const root = document.createElement("div");
  document.body.appendChild(root);
  router.navigate({ tab: "work", item: "assistant" }, { replace: true });
  await act(async () => { render(h(App, {}), root); await sleep(40); });
  await until(() => root.querySelector('.nx-rail.nx-sidebar [data-group="pinned"]'));

  const sb = root.querySelector(".nx-rail.nx-sidebar [data-work-sidebar]")!;
  // 1. 置顶组排在「工作中」上方，与「工作中」统一使用中性竖条（无图钉图标、无蓝条）、计数不用暖色，且 pin-need 不在下方「工作中」重复
  const groupKeys = [...sb.querySelectorAll<HTMLElement>(".nx-sb-group")].map((el) => el.dataset.group);
  expect(groupKeys.slice(0, 2)).toEqual(["pinned", "working"]);
  expect(sb.querySelector('[data-group="needs-you"]')).toBeNull();
  expect(sb.querySelector('[data-group="pinned"] .nx-sb-grp-bar')).not.toBeNull();
  expect(sb.querySelector('[data-group="pinned"] svg.nx-sb-pin-hd-ic')).toBeNull();
  expect(sb.querySelector('[data-group="working"] .nx-sb-grp-bar')?.getAttribute("data-tone")).toBeNull();
  expect(sb.querySelector('[data-group="pinned"] .nx-sb-grp-count')?.getAttribute("data-tone")).toBeNull();
  expect([...sb.querySelectorAll<HTMLElement>('[data-group="pinned"] .nx-sb-matter')].map((r) => r.dataset.id)).toEqual(["pin-need"]);
  expect([...sb.querySelectorAll<HTMLElement>('[data-group="working"] .nx-sb-matter')].slice(0, 2).map((r) => r.dataset.id)).toEqual(["run-row", "fail-row"]);

  // 2. 宽栏「今日」导航不再错挂工作待办角标；切到今日页窄轨后角标挂在「work」而非「today」
  expect(root.querySelector('.nx-sidebar [data-nav-key="today"] .nx-rail-badge')).toBeNull();

  // 3. 需要你行（含置顶区里的 needs-you 行）渲染紧凑双行、自动微标，点击第二行原地展开 Peek
  const pinRow = sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="pin-need"]')!;
  expect(pinRow.getAttribute("data-twoline")).toBe("true");
  const peekBtn = pinRow.querySelector<HTMLButtonElement>('[data-act="sb-peek"]')!;
  expect(peekBtn).not.toBeNull();
  await act(async () => { peekBtn.click(); await sleep(20); });
  expect(sb.querySelector('[data-group="pinned"] .nx-peek')).not.toBeNull();
  // 再点一次收起 Peek
  await act(async () => { peekBtn.click(); await sleep(20); });
  expect(sb.querySelector(".nx-peek")).toBeNull();

  // 4. 失败行带「自动」微标，点击悬停 × 忽略按钮触发 POST /api/work/items/seen
  const failRow = sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="fail-row"]')!;
  expect(failRow.querySelector(".nx-sb-auto-tag")?.textContent).toBe("自动");
  const ignoreBtn = failRow.querySelector<HTMLButtonElement>('[data-act="sb-ignore"]')!;
  expect(ignoreBtn).not.toBeNull();
  await act(async () => { ignoreBtn.click(); await sleep(30); });
  expect(seenPosts.some((ids) => ids.includes("fail-row"))).toBe(true);

  // 5. 切到今日页后，窄轨（SlimRail）的角标挂在 work 上、today 上为无
  await act(async () => {
    router.navigate({ tab: "today", item: null }, { replace: true });
    await sleep(30);
  });
  expect(root.querySelector('.nx-slim-rail [data-nav-key="work"] .nx-slim-badge')).not.toBeNull();
  expect(root.querySelector('.nx-slim-rail [data-nav-key="today"] .nx-slim-badge')).toBeNull();

  pinned.value = [];
  render(null, root);
  root.remove();
});

test("仿飞书四态未读体验：无「有结果」、点开自动消未读不消待处理、当前打开项标未读防覆写、右键菜单、未读筛选与置顶父子聚合", async () => {
  const { App } = await import("../app.tsx");
  const router = await import("../router.ts");
  const workState = await import("../state/work.ts");
  const { pinned } = await import("./task-actions.ts");
  const { resetUnreadGuardForTests } = await import("./unread-actions.ts");
  const { resetArchivedRecentForTests } = await import("../role-workspace/store.ts");

  resetUnreadGuardForTests();
  resetArchivedRecentForTests();
  workState.resetRecentStateForTests();
  workState.setGroupMode("status");
  workState.setSidebarKindFilter("all");
  workState.sidebarGroupsOpen.value = {};
  workState.sidebarArchiveOpen.value = false;
  localStorage.removeItem("ownward-v4-idle-archive-snooze-until");
  workState.closePeek();
  seenPosts.length = 0;
  unreadPosts.length = 0;
  seenAllPosts.length = 0;
  archivePosts.length = 0;
  markedSeen.clear();
  markedUnread.clear();

  const pinCollab = { rootTaskId: "pin-root", total: 4, running: 0, needsAttention: 1, reported: 2, ownColumn: "done" as const, ownFailed: false };
  const customItems = [
    mkBoardItem("pin-root", "needs-you", { seen: true, pending: 0, headline: "置顶主任务", collaboration: pinCollab, lastAt: now - 10_000 }),
    mkBoardItem("pin-c-need", "needs-you", { pending: 1, reason: "待答复", headline: "待回答子任务", collaboration: pinCollab, lastAt: now - 11_000 }),
    mkBoardItem("pin-c-unread", "done", { seen: false, unreadCount: 2, acts: ["seen"], headline: "新产出子任务", collaboration: pinCollab, lastAt: now - 12_000 }),
    mkBoardItem("pin-c-read", "done", { seen: true, headline: "已读子任务", collaboration: pinCollab, lastAt: now - 13_000 }),
    mkBoardItem("u-plain", "done", { seen: false, acts: ["seen"], headline: "普通未读单轮", lastAt: now - 20_000 }),
    mkBoardItem("u-multi", "done", { seen: false, unreadCount: 3, acts: ["seen"], headline: "多轮未读任务", lastAt: now - 21_000 }),
    mkBoardItem("r-read", "done", { seen: true, acts: ["seen"], headline: "已读留白任务", lastAt: now - 30_000 }),
    mkBoardItem("n-err", "needs-you", { failed: true, reason: "失败", acts: ["open", "seen"], headline: "执行失败任务", lastAt: now - 15_000 }),
    mkBoardItem("idle-old", "done", { seen: true, headline: "十天前闲置会话", lastAt: now - 10 * 86_400_000 }),
  ];
  const customPins = [{ kind: "task" as const, ref: "pin-root", title: "置顶主任务", pinnedAt: now }];

  // 覆写 mock fetch 让本用例使用 customItems 并维持持久读写语义
  const prevFetch = g.fetch;
  const localSeen = new Set<string>(["pin-root", "pin-c-read", "r-read", "idle-old"]);
  const localUnread = new Set<string>();
  const localArchived = new Set<string>(["arch-init"]);
  g.fetch = async (input: string, init?: RequestInit) => {
    const url = String(input);
    const path = url.split("?")[0]!;
    if (path === "/api/work/items/seen" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
      seenPosts.push(ids);
      for (const id of ids) { localSeen.add(id); localUnread.delete(id); }
      return new Response(JSON.stringify({ ok: true, marked: ids, missing: [] }), { status: 200 });
    }
    if (path === "/api/work/items/unread" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      const ids: string[] = Array.isArray(body.ids) ? body.ids : [];
      unreadPosts.push(ids);
      for (const id of ids) { localUnread.add(id); localSeen.delete(id); }
      return new Response(JSON.stringify({ ok: true, marked: ids, missing: [] }), { status: 200 });
    }
    if (path === "/api/work/items/seen-all" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      seenAllPosts.push(body);
      const marked: string[] = [];
      let preservedActionCount = 0;
      for (const it of customItems) {
        if (localArchived.has(it.id)) continue;
        const isSeen = localUnread.has(it.id) ? false : localSeen.has(it.id);
        if (!isSeen && (it.column === "needs-you" || (it as any).failed === true)) { preservedActionCount++; continue; }
        if (it.column !== "done" || (it as any).failed === true) continue;
        if (!isSeen) { localSeen.add(it.id); localUnread.delete(it.id); marked.push(it.id); }
      }
      return new Response(JSON.stringify({ ok: true, marked, preservedActionCount }), { status: 200 });
    }
    if (path === "/api/sessions/archive" && init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      archivePosts.push(body);
      const ids: string[] = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
      for (const id of ids) {
        if (body.restore) localArchived.delete(id);
        else localArchived.add(id);
      }
      return new Response(JSON.stringify({ ok: true, count: ids.length, msg: body.restore ? "已恢复到工作中" : "已归档" }), { status: 200 });
    }
    if (path === "/api/sessions/archived") {
      const archived = Object.fromEntries([...localArchived].map((id) => [id, new Date(now - 2_000).toISOString()]));
      return new Response(JSON.stringify({ ok: true, archived, assistantArchived: {} }), { status: 200 });
    }
    if (path === "/api/dev/recent") {
      if (url.includes("archived=1")) {
        const rows = [
          ...(localArchived.has(ARCHIVED_INIT_ROW.id) ? [ARCHIVED_INIT_ROW] : []),
          ...customItems.filter((it) => localArchived.has(it.id)).map((it) => ({
            id: it.id,
            project: it.who.project,
            title: it.headline || it.title,
            askTitle: it.headline || it.title,
            roleName: it.who.roleName,
            roleId: it.who.roleId,
            providerId: "claude",
            status: "exited",
            exitCode: 0,
            uncertain: false,
            runnerState: { pending: [], turn: "idle" },
            startedAt: "2026-11-12T08:00:00Z",
            lastAt: it.lastAt,
            msgs: 2,
            last: "",
          })),
        ];
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (path === "/api/work/items") {
      const items = customItems.filter((it) => !localArchived.has(it.id)).map((it) => {
        if (localUnread.has(it.id)) return { ...it, seen: false, fresh: true, manualUnread: true, unreadCount: undefined, acts: ["seen"] };
        if (localSeen.has(it.id)) return { ...it, seen: true, fresh: false, manualUnread: undefined, unreadCount: undefined };
        return it;
      });
      return new Response(JSON.stringify({ items, columns: { "needs-you": 2, running: 0, done: 6 }, archivedCount: localArchived.size, generatedAt: new Date().toISOString(), pinned: customPins }), { status: 200 });
    }
    if (path === "/api/sessions/pinned") {
      return new Response(JSON.stringify({ ok: true, pinned: customPins }), { status: 200 });
    }
    return prevFetch(input, init);
  };

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    router.navigate({ tab: "work", item: "assistant" }, { replace: true });
    workState.setWorkItems({ items: customItems as any, columns: { "needs-you": 2, running: 0, done: 6 }, archivedCount: localArchived.size, generatedAt: "", pinned: customPins });
    await act(async () => { render(h(App, {}), root); await sleep(40); });
    await until(() => root.querySelector('.nx-rail.nx-sidebar [data-group="pinned"]'));
    const sb = root.querySelector(".nx-rail.nx-sidebar [data-work-sidebar]")!;

    // 1) 全栏绝不出现「有结果」；四态各自精确呈现且保留会话时间显示
    expect(sb.textContent).not.toContain("有结果");
    expect(sb.querySelector('.nx-sb-matter[data-id="u-multi"] .nx-sb-unread-badge')?.textContent).toBe("3");
    expect(sb.querySelector('.nx-sb-matter[data-id="u-multi"] time.nx-sb-time')?.textContent?.trim()).toBeTruthy();
    expect(sb.querySelector('.nx-sb-matter[data-id="u-plain"] .nx-sb-unread-dot')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="u-plain"] time.nx-sb-time')?.textContent?.trim()).toBeTruthy();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"] .nx-sb-matter-m')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"] .nx-sb-action-tag')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"] .nx-sb-unread-slot')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"] time.nx-sb-time')?.textContent?.trim()).toBeTruthy();
    expect(sb.querySelector('.nx-sb-matter[data-id="n-err"] .nx-sb-action-tag')?.textContent).toBe("出错");
    expect(sb.querySelector('.nx-sb-matter[data-id="n-err"] time.nx-sb-peek-age')?.textContent?.trim()).toBeTruthy();

    // 2) 置顶父子任务：展开时父行留白，子行各自精确显示 待回复 / 未读 2 / 留白；折叠后父行向上透出 待回复（待处理优先于未读）
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-root"] .nx-sb-action-tag')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-need"] .nx-sb-action-tag')?.textContent).toBe("待回复");
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-unread"] .nx-sb-unread-badge')?.textContent).toBe("2");
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-read"] .nx-sb-unread-slot')).toBeNull();
    const subToggle = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="pin-root"] [data-act="sb-sub-toggle"]')!;
    await act(async () => { subToggle.click(); await sleep(20); });
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-root"] .nx-sb-action-tag')?.textContent).toBe("待回复");
    await act(async () => { subToggle.click(); await sleep(20); });

    // 3) 点开普通未读自动消未读；点开待处理不消待处理
    seenPosts.length = 0;
    await act(async () => { sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="u-plain"]')!.click(); await sleep(40); });
    await until(() => seenPosts.some((ids) => ids.includes("u-plain")));
    expect(sb.querySelector('.nx-sb-matter[data-id="u-plain"]')?.getAttribute("data-unread")).toBeNull();

    seenPosts.length = 0;
    await act(async () => { sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="n-err"]')!.click(); await sleep(40); });
    expect(seenPosts.some((ids) => ids.includes("n-err"))).toBe(false);
    expect(sb.querySelector('.nx-sb-matter[data-id="n-err"] .nx-sb-action-tag')?.textContent).toBe("出错");

    // 4) 对「当前正打开」的已读事项点击「标为未读」：立即变未读且严禁被当前页自动 markSeen 覆写（模拟刷新仍保持；切走再切回才消未读）
    await act(async () => { sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="r-read"]')!.click(); await sleep(30); });
    expect(router.route.value.item).toBe("r-read");
    seenPosts.length = 0;
    unreadPosts.length = 0;
    const markUnreadBtn = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="r-read"] [data-act="sb-unread"]')!;
    expect(markUnreadBtn).not.toBeNull();
    await act(async () => { markUnreadBtn.click(); await sleep(40); });
    expect(unreadPosts).toEqual([["r-read"]]);
    expect(seenPosts.some((ids) => ids.includes("r-read"))).toBe(false);
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"]')?.getAttribute("data-unread")).toBe("true");
    // 模拟浏览器刷新（sessionStorage 保留守卫，重新按当前路由挂载）：仍保持未读不被覆写
    expect(JSON.parse(sessionStorage.getItem("ownward-v4-manual-unread-guard") || "[]")).toContain("r-read");
    // 切走再切回 r-read → 自动消未读
    await act(async () => { sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="n-err"]')!.click(); await sleep(30); });
    await act(async () => { sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="r-read"]')!.click(); await sleep(40); });
    await until(() => seenPosts.some((ids) => ids.includes("r-read")));

    // 5) 右键菜单「标为未读」
    unreadPosts.length = 0;
    const readRow = sb.querySelector<HTMLElement>('.nx-sb-matter[data-id="r-read"]')!;
    await act(async () => {
      readRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
      await sleep(20);
    });
    const ctxUnread = root.querySelector<HTMLButtonElement>('.nx-sb-ctx-menu [data-menu-act="mark-unread"]')!;
    expect(ctxUnread).not.toBeNull();
    await act(async () => { ctxUnread.click(); await sleep(40); });
    expect(unreadPosts).toEqual([["r-read"]]);

    // 6) 正交筛选：「待处理 N」与「未读 M」互不混杂；待处理页签隐藏 ✓✓，未读/全部页签在有普通未读时露出 ✓✓ + 一键撤销
    const pendingTab = sb.querySelector<HTMLButtonElement>('[data-kind-filter="pending"]')!;
    await act(async () => { pendingTab.click(); await sleep(20); });
    expect(pendingTab.getAttribute("data-on")).toBe("true");
    expect(sb.querySelector('[data-act="sb-read-all"]')).toBeNull();
    expect(sb.querySelector('[data-group="working"] .nx-sb-grp-bar')?.getAttribute("data-tone")).toBe("warn");
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-need"]')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="n-err"]')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="u-multi"]')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"]')).toBeNull();

    const unreadTab = sb.querySelector<HTMLButtonElement>('[data-kind-filter="unread"]')!;
    await act(async () => { unreadTab.click(); await sleep(20); });
    expect(unreadTab.getAttribute("data-on")).toBe("true");
    // 未读筛选仅保留普通未读（含置顶里的未读子任务），排除待处理与已读
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-unread"]')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-need"]')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-read"]')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="u-multi"]')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"]')).not.toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="n-err"]')).toBeNull();

    // 点击内联 ✓✓「全部已读」：清除 pin-c-unread / u-multi / r-read，严格保留待处理计数不变，0 未读时 ✓✓ 自动退场
    seenAllPosts.length = 0;
    const readAllTop = sb.querySelector<HTMLButtonElement>('[data-act="sb-read-all"]')!;
    expect(readAllTop).not.toBeNull();
    await act(async () => { readAllTop.click(); await sleep(40); });
    expect(seenAllPosts.length).toBe(1);
    expect(sb.querySelector('.nx-sb-matter[data-id="u-multi"]')).toBeNull();
    expect(sb.querySelector('.nx-sb-matter[data-id="pin-c-unread"]')).toBeNull();
    expect(sb.querySelector('[data-kind-filter="pending"] .nx-sb-filter-count')?.textContent).toBe("2");
    expect(sb.querySelector('[data-kind-filter="unread"] .nx-sb-filter-count')).toBeNull();
    expect(sb.querySelector('[data-act="sb-read-all"]')).toBeNull();
    expect(sb.querySelector(".nx-sb-empty")?.textContent).toContain("已全部已读");
    // Toast 提供一键撤销，点击后恢复未读
    const undoBtn = root.querySelector<HTMLButtonElement>('[data-act="toast-action"]')!;
    expect(undoBtn).not.toBeNull();
    unreadPosts.length = 0;
    await act(async () => { undoBtn.click(); await sleep(40); });
    expect(unreadPosts[0]?.sort()).toEqual(["pin-c-unread", "r-read", "u-multi"]);

    // 7) 回到全部视图，验证行内「归档」、底部 7 天闲置建议整理与底部「已归档 N」检索和恢复
    await act(async () => { sb.querySelector<HTMLButtonElement>('[data-kind-filter="all"]')!.click(); await sleep(20); });
    // 7a. 行内悬停归档按钮归档 r-read
    archivePosts.length = 0;
    const rowArchBtn = sb.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="r-read"] [data-act="sb-archive"]')!;
    expect(rowArchBtn).not.toBeNull();
    await act(async () => { rowArchBtn.click(); await sleep(40); });
    expect(archivePosts.some((p) => Array.isArray(p.ids) && p.ids.includes("r-read") && !p.restore)).toBe(true);
    await until(() => !sb.querySelector('.nx-sb-matter[data-id="r-read"]'));

    // 7b. 7 天闲置建议条露出 idle-old（1 条），点「整理归档」弹出清单并批量归档
    const idleBanner = sb.querySelector<HTMLElement>("[data-idle-banner]")!;
    expect(idleBanner).not.toBeNull();
    expect(idleBanner.textContent).toContain("1");
    await act(async () => { sb.querySelector<HTMLButtonElement>('[data-act="open-idle"]')!.click(); await sleep(20); });
    expect(sb.querySelector(".nx-idle-popover")).not.toBeNull();
    archivePosts.length = 0;
    await act(async () => { sb.querySelector<HTMLButtonElement>('[data-act="apply-idle-archive"]')!.click(); await sleep(40); });
    expect(archivePosts.some((p) => Array.isArray(p.ids) && p.ids.includes("idle-old") && !p.restore)).toBe(true);
    await until(() => !sb.querySelector('.nx-sb-matter[data-id="idle-old"]'));

    // 7c. 底部「已归档 N」入口（3 条：arch-init + r-read + idle-old）：点开检索并一键恢复 idle-old
    const archEntry = sb.querySelector<HTMLButtonElement>('[data-act="toggle-archived"]')!;
    expect(archEntry.textContent).toContain("3");
    await act(async () => { archEntry.click(); await sleep(40); });
    await until(() => sb.querySelector('.nx-sb-arch-row[data-arch-id="idle-old"]'));
    const searchInput = sb.querySelector<HTMLInputElement>("[data-arch-search]")!;
    await act(async () => {
      searchInput.value = "十天前";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(20);
    });
    expect(sb.querySelectorAll(".nx-sb-arch-row").length).toBe(1);
    archivePosts.length = 0;
    await act(async () => { sb.querySelector<HTMLButtonElement>('.nx-sb-arch-row[data-arch-id="idle-old"] [data-act="arch-restore"]')!.click(); await sleep(40); });
    expect(archivePosts.some((p) => Array.isArray(p.ids) && p.ids.includes("idle-old") && p.restore === true)).toBe(true);
    await act(async () => { sb.querySelector<HTMLButtonElement>('[data-act="close-archived"]')!.click(); await sleep(20); });
    await until(() => sb.querySelector('.nx-sb-matter[data-id="idle-old"]'));

    // 8) 全部已读空态：清掉全部未读后，待处理与未读均不渲染零值计数、✓✓ 退场，未读筛选呈现「已全部已读 · 查看全部」，点击「查看全部」回到全部视图
    await act(async () => {
      workState.setWorkItems({
        items: [mkBoardItem("r-read", "done", { seen: true, headline: "已读留白任务", lastAt: now - 30_000 }) as any],
        columns: { "needs-you": 0, running: 0, done: 0 },
        archivedCount: 0,
        generatedAt: new Date().toISOString(),
        pinned: [],
      });
      workState.setSidebarKindFilter("unread");
      await sleep(20);
    });
    expect(sb.querySelector('[data-kind-filter="pending"] .nx-sb-filter-count')).toBeNull();
    expect(sb.querySelector('[data-kind-filter="unread"] .nx-sb-filter-count')).toBeNull();
    expect(sb.querySelector('[data-act="sb-read-all"]')).toBeNull();
    expect(sb.querySelector(".nx-sb-empty")?.textContent).toContain("已全部已读");
    const showAllBtn = sb.querySelector<HTMLButtonElement>('[data-act="sb-show-all"]')!;
    expect(showAllBtn).not.toBeNull();
    await act(async () => { showAllBtn.click(); await sleep(20); });
    expect(workState.sidebarKindFilter.value).toBe("all");
    expect(sb.querySelector('.nx-sb-matter[data-id="r-read"]')).not.toBeNull();
  } finally {
    g.fetch = prevFetch;
    workState.setSidebarKindFilter("all");
    workState.sidebarArchiveOpen.value = false;
    localStorage.removeItem("ownward-v4-idle-archive-snooze-until");
    pinned.value = [];
    resetUnreadGuardForTests();
    resetArchivedRecentForTests();
    render(null, root);
    root.remove();
  }
});

test("子任务弹卡时侧边栏完整保留父子层级：精确区分父弹卡 vs 子弹卡、子行双行待确认与原地 Peek、折叠后父行聚合提示", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const router = await import("../router.ts");

  const prevDecisions = pendingDecisions.value;
  workState.setGroupMode("status");
  workState.setSidebarKindFilter("all");
  workState.sidebarGroupsOpen.value = {};
  workState.closePeek();
  router.navigate({ tab: "work", item: "assistant" }, { replace: true });

  const childOnlyCollab = {
    rootTaskId: "audit-parent",
    total: 4,
    running: 1,
    needsAttention: 1,
    reported: 2,
    ownColumn: "done" as const,
    ownFailed: false,
    ownSeen: true,
  };
  workState.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 2, running: 1, done: 1 },
    items: [
      mkBoardItem("audit-parent", "needs-you", {
        automated: true,
        pending: 0,
        seen: false,
        headline: "复核服务巡检并修Bug",
        reason: "协作有 1 项需关注",
        lastAt: now - 60_000,
        collaboration: childOnlyCollab,
      }) as any,
      mkBoardItem("audit-c-pr", "needs-you", {
        pending: 1,
        headline: "修正巡检规则误判",
        reason: "等你拍板：可交付放行",
        who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
        lastAt: now - 50_000,
        collaboration: childOnlyCollab,
      }) as any,
      mkBoardItem("audit-c-run", "running", {
        headline: "修复日报漏发",
        who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
        lastAt: now - 40_000,
        collaboration: childOnlyCollab,
      }) as any,
      mkBoardItem("audit-c-done", "done", {
        seen: true,
        headline: "修复改期反馈残留",
        who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
        lastAt: now - 30_000,
        collaboration: childOnlyCollab,
      }) as any,
    ],
  };
  pendingDecisions.value = [{
    id: "audit-c-pr:action:deliver:audit-c-pr",
    taskId: "audit-c-pr",
    sessionId: "audit-c-pr",
    requestId: "action:deliver:audit-c-pr",
    runId: "",
    kind: "signoff",
    origin: "action",
    actionId: "deliver:audit-c-pr",
    gate: "other",
    subject: {
      toolName: "拍板",
      brief: "可交付放行：修正巡检规则误判",
      question: "请确认是否提交并开 PR",
      options: [{ label: "提交并开 PR" }, { label: "仅推送分支" }, { label: "暂不发布" }],
    },
    policy: null,
    state: "pending",
    requestedAt: new Date(now - 12 * 60_000).toISOString(),
    rememberLimit: "none",
  }];

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(async () => { render(h(SidebarMatters, {}), root); await sleep(25); });

    // 1) 仅子任务弹卡时：「工作中」只出现 1 个父树根，父行不误挂待放行且自动展开子任务树；待处理筛选计数为 1
    const workingGroup = root.querySelector<HTMLElement>('[data-group="working"]')!;
    expect(workingGroup).not.toBeNull();
    expect(root.querySelector('[data-kind-filter="pending"] .nx-sb-filter-count')?.textContent).toBe("1");
    expect([...workingGroup.querySelectorAll<HTMLElement>(":scope > .nx-sb-matters-sub > .nx-sb-rowwrap > .nx-sb-matter")].map((el) => el.dataset.id)).toEqual(["audit-parent"]);

    const parentRow = workingGroup.querySelector<HTMLElement>('.nx-sb-matter[data-id="audit-parent"]')!;
    expect(parentRow.getAttribute("data-attention-container")).toBe("true");
    expect(parentRow.getAttribute("data-twoline")).toBeNull();
    expect(parentRow.querySelector(".nx-sb-action-tag")).toBeNull();
    expect(parentRow.querySelector(".nx-sb-auto-tag")?.textContent).toBe("自动");
    const toggle = parentRow.querySelector<HTMLButtonElement>('[data-act="sb-sub-toggle"]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("data-sub-tone")).toBe("warn");
    expect(toggle.textContent).toContain("3");

    // 2) 弹卡子任务缩进在 .nx-sb-children[data-has-attention="warn"] 内，呈双行 + 待放行标 + 原地 Peek，可直接点进处理
    const childrenBox = workingGroup.querySelector<HTMLElement>('.nx-sb-children[data-has-attention="warn"]')!;
    expect(childrenBox).not.toBeNull();
    expect([...childrenBox.querySelectorAll<HTMLElement>('.nx-sb-matter[data-child="true"]')].map((el) => el.dataset.id)).toEqual([
      "audit-c-pr",
      "audit-c-run",
      "audit-c-done",
    ]);
    const prChildRow = childrenBox.querySelector<HTMLElement>('.nx-sb-matter[data-id="audit-c-pr"][data-child="true"]')!;
    expect(prChildRow.getAttribute("data-twoline")).toBe("true");
    expect(prChildRow.querySelector(".nx-sb-action-tag")?.textContent).toBe("待放行");
    expect(prChildRow.querySelector(".nx-sb-peek-txt")?.textContent).toContain("可交付放行");

    // 点击子行第二行 Peek 按钮在子行下原地展开弹卡预览，点击子行本身直达子任务会话
    const childPeekBtn = prChildRow.querySelector<HTMLButtonElement>('[data-act="sb-peek"]')!;
    await act(async () => { childPeekBtn.click(); await sleep(20); });
    expect(childrenBox.querySelector(".nx-peek")).not.toBeNull();
    await act(async () => { prChildRow.click(); await sleep(20); });
    expect(router.route.value.item).toBe("audit-c-pr");

    // 3) 切走后手动折叠父任务：子列表收起，父行向上透出「待放行」提示不丢提醒
    router.navigate({ tab: "work", item: "assistant" }, { replace: true });
    await act(async () => { await sleep(15); });
    await act(async () => { toggle.click(); await sleep(15); });
    expect(workingGroup.querySelector(".nx-sb-children")).toBeNull();
    expect(parentRow.querySelector(".nx-sb-action-tag")?.textContent).toBe("待放行");

    // 4) 父任务自身也弹卡 + 两个子任务同时弹卡：父子仍在一棵树下，待处理筛选组头计数准确显示 3，各自精确显示双行待放行
    await act(async () => { toggle.click(); await sleep(15); });
    const bothCollab = { ...childOnlyCollab, needsAttention: 3, ownColumn: "needs-you" as const };
    await act(async () => {
      workState.workItems.value = {
        generatedAt: new Date(now).toISOString(),
        columns: { "needs-you": 3, running: 1, done: 0 },
        items: [
          mkBoardItem("audit-parent", "needs-you", {
            automated: true,
            pending: 1,
            headline: "复核服务巡检并修Bug",
            reason: "等你拍板：可交付放行",
            lastAt: now - 60_000,
            collaboration: bothCollab,
          }) as any,
          mkBoardItem("audit-c-pr", "needs-you", {
            pending: 1,
            headline: "修正巡检规则误判",
            reason: "等你拍板：可交付放行",
            who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
            lastAt: now - 50_000,
            collaboration: bothCollab,
          }) as any,
          mkBoardItem("audit-c-done", "needs-you", {
            pending: 1,
            headline: "修复改期反馈残留",
            reason: "等你拍板：可交付放行",
            who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
            lastAt: now - 45_000,
            collaboration: bothCollab,
          }) as any,
          mkBoardItem("audit-c-run", "running", {
            headline: "修复日报漏发",
            who: { roleId: "owner-worker-service", roleName: "协作者 Owner", project: "worker-service" },
            lastAt: now - 40_000,
            collaboration: bothCollab,
          }) as any,
        ],
      };
      await sleep(25);
    });
    expect(root.querySelector('[data-kind-filter="pending"] .nx-sb-filter-count')?.textContent).toBe("3");
    await act(async () => { root.querySelector<HTMLButtonElement>('[data-kind-filter="pending"]')!.click(); await sleep(20); });
    const pendingGroup = root.querySelector<HTMLElement>('[data-group="working"]')!;
    expect(pendingGroup.querySelector(".nx-sb-grp-count")?.textContent).toBe("3");
    expect([...pendingGroup.querySelectorAll<HTMLElement>(":scope > .nx-sb-matters-sub > .nx-sb-rowwrap > .nx-sb-matter")].map((el) => el.dataset.id)).toEqual(["audit-parent"]);
    const pendingParentRow = pendingGroup.querySelector<HTMLElement>('.nx-sb-matter[data-id="audit-parent"]')!;
    expect(pendingParentRow.getAttribute("data-twoline")).toBe("true");
    expect(pendingParentRow.querySelector(".nx-sb-action-tag")?.textContent).toBe("待放行");
    expect([...pendingGroup.querySelectorAll<HTMLElement>('.nx-sb-children .nx-sb-matter[data-child="true"][data-twoline="true"]')].map((el) => el.dataset.id)).toEqual([
      "audit-c-pr",
      "audit-c-done",
    ]);
    workState.setSidebarKindFilter("all");
  } finally {
    pendingDecisions.value = prevDecisions;
    workState.closePeek();
    render(null, root);
    root.remove();
  }
});

test("侧栏协作室行支持直接归档、发送 room:<id>（不误传 devTaskId）并在「已归档」列表展示协作室标签与一键恢复", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const roleStore = await import("../role-workspace/store.ts");
  const { daemonState } = await import("../state.ts");

  const prevDaemon = daemonState.value;
  const prevWork = workState.workItems.value;
  const prevArchRecent = roleStore.archivedRecent.value;
  const prevArchLoaded = roleStore.archivedRecentLoaded.value;
  const prevArchiveOpen = workState.sidebarArchiveOpen.value;
  const prevArchivePostLen = archivePosts.length;

  daemonState.value = { ...(prevDaemon || { now: "", pid: 1, queue: 0 }), labs: { rooms: true } } as any;
  const roomArchivableItem = mkBoardItem("room:rm-20261209-sb01", "done", {
    headline: "侧栏可归档协作室",
    seen: true,
    links: { sessionId: "dev-seat-should-not-be-sent" },
    room: { id: "rm-20261209-sb01", stage: "dev", status: "waiting_human", activeSeat: null, participantCount: 2, autoHops: 0, maxAutoHops: 6, devTaskId: "dev-seat-should-not-be-sent" },
    lastAt: now - 30_000,
  });
  const roomRunningItem = mkBoardItem("room:rm-20261209-sbrun", "running", {
    headline: "进行中协作室",
    seen: false,
    links: { sessionId: "dev-seat-running" },
    room: { id: "rm-20261209-sbrun", stage: "dev", status: "running", activeSeat: "dev", participantCount: 2, autoHops: 1, maxAutoHops: 6 },
    lastAt: now - 10_000,
  });
  workState.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 0, running: 1, done: 1 },
    items: [roomRunningItem as any, roomArchivableItem as any],
    archivedCount: 1,
  };
  roleStore.resetArchivedIndexForTests();

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(async () => { render(h(SidebarMatters, {}), root); await sleep(25); });

    // 1. 进行中协作室：显示归档按钮但为禁用态并提示「进行中不可归档」
    const runningRow = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="room:rm-20261209-sbrun"]')!;
    const runningArchBtn = runningRow.querySelector<HTMLButtonElement>('[data-act="sb-archive"]')!;
    expect(runningArchBtn).not.toBeNull();
    expect(runningArchBtn.disabled).toBe(true);
    expect(runningArchBtn.title).toContain("进行中不可归档");

    // 2. 可归档协作室：点击悬停归档按钮，必须发 room:<id> 而非 links.sessionId（devTaskId）
    const okRow = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="room:rm-20261209-sb01"]')!;
    const okArchBtn = okRow.querySelector<HTMLButtonElement>('[data-act="sb-archive"]')!;
    expect(okArchBtn).not.toBeNull();
    expect(okArchBtn.disabled).toBe(false);
    await act(async () => { okArchBtn.click(); await sleep(35); });
    const post1 = archivePosts[prevArchivePostLen];
    expect(post1).toEqual({ ids: ["room:rm-20261209-sb01"] });
    // 归档后乐观从当前侧栏列表立即移除
    expect(root.querySelector('.nx-sb-matter[data-id="room:rm-20261209-sb01"]')).toBeNull();

    // 3. 切进「已归档」抽屉：展示协作室标签与恢复按钮，点击恢复发送 restore: true
    roleStore.archivedRecent.value = [{
      id: "room:rm-20261209-sb01",
      kind: "room",
      project: "internal",
      title: "侧栏可归档协作室",
      askTitle: "侧栏可归档协作室",
      roleName: "ownward Owner",
      providerId: "room",
      status: "waiting_human",
      uncertain: false,
      runnerState: { pending: [], turn: "idle" },
      startedAt: new Date(now - 60_000).toISOString(),
      lastAt: now - 30_000,
      msgs: 2,
      last: "",
    }];
    roleStore.archivedRecentLoaded.value = true;
    await act(async () => { workState.sidebarArchiveOpen.value = true; await sleep(25); });

    const archRow = root.querySelector<HTMLElement>('.nx-sb-arch-row[data-arch-id="room:rm-20261209-sb01"]')!;
    expect(archRow).not.toBeNull();
    expect(archRow.querySelector(".nx-sb-arch-tag")?.textContent).toBe("协作室");
    const restoreBtn = archRow.querySelector<HTMLButtonElement>('[data-act="arch-restore"]')!;
    await act(async () => { restoreBtn.click(); await sleep(35); });
    expect(archivePosts[prevArchivePostLen + 1]).toEqual({ ids: ["room:rm-20261209-sb01"], restore: true });
  } finally {
    archivedIds.delete("room:rm-20261209-sb01");
    workState.sidebarArchiveOpen.value = prevArchiveOpen;
    roleStore.archivedRecent.value = prevArchRecent;
    roleStore.archivedRecentLoaded.value = prevArchLoaded;
    roleStore.resetArchivedIndexForTests();
    workState.workItems.value = prevWork;
    daemonState.value = prevDaemon;
    render(null, root);
    root.remove();
  }
});

test("侧边栏归档失败/中断会话并同步刷新主对话：failed=true 会话可归档，归档普通任务同步触发 /api/assistant 刷新", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const roleStore = await import("../role-workspace/store.ts");
  const asStore = await import("../assistant/store.ts");

  const prevWork = workState.workItems.value;
  const prevAs = asStore.assistant.value;
  const prevFetch = g.fetch;
  let assistantPolls = 0;
  const root = document.createElement("div");
  document.body.appendChild(root);
  const now = Date.now();
  try {
    asStore.assistant.value = { messages: [] } as any;
    g.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url, "http://127.0.0.1:4517").pathname;
      if (path === "/api/assistant") {
        assistantPolls++;
        return new Response(JSON.stringify({ messages: [], archivedThreads: { "u-synced": new Date(now).toISOString() } }), { status: 200 });
      }
      if (path === "/api/sessions/archive" && init?.method === "POST") {
        const body = JSON.parse(String(init.body || "{}"));
        return new Response(JSON.stringify({ ok: true, ids: body.ids || [], syncedThreadIds: ["u-synced"], syncedTaskIds: [], syncedRoomIds: [], msg: "已归档" }), { status: 200 });
      }
      return prevFetch(input, init);
    };

    workState.workItems.value = {
      items: [
        {
          id: "t-exit-130",
          kind: "task",
          fromAssistant: true,
          title: "重构支持多用户自定义",
          headline: "重构支持多用户自定义",
          who: { roleName: "Owner", project: "cockpit" },
          column: "needs-you",
          failed: true,
          reason: "失败",
          pending: 0,
          nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "failed" }],
          conclusion: "",
          lastAt: now - 10_000,
          links: { sessionId: "t-exit-130" },
          seen: false,
          fresh: false,
          acts: ["open", "seen"],
        } as any,
      ],
      columns: { "needs-you": 1, running: 0, done: 0 },
      archivedCount: 0,
      generatedAt: new Date(now).toISOString(),
      pinned: [],
    };

    await act(() => render(h(SidebarMatters, {}), root));
    const btn = root.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="t-exit-130"] [data-act="sb-archive"]')!;
    expect(btn).not.toBeNull();
    expect(btn.disabled).toBe(false);

    assistantPolls = 0;
    await act(async () => { btn.click(); await sleep(40); });
    expect(assistantPolls).toBeGreaterThanOrEqual(1);
    expect(asStore.assistant.value?.archivedThreads?.["u-synced"]).toBeTruthy();
  } finally {
    g.fetch = prevFetch;
    roleStore.resetArchivedIndexForTests();
    workState.workItems.value = prevWork;
    asStore.assistant.value = prevAs;
    render(null, root);
    root.remove();
  }
});

test("侧边栏会话时间回归：已读/未读数字/未读蓝点/进行中/待处理/折叠父子/自动例行/按项目/已归档均显示时间，lastAt=0 不渲染空节点", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const workState = await import("../state/work.ts");
  const roleStore = await import("../role-workspace/store.ts");
  const { formatTime } = await import("../time.ts");
  const { relAge } = await import("./list-model.ts");
  const { t } = await import("../i18n.ts");

  const prevWork = workState.workItems.value;
  const prevMode = workState.groupMode.value;
  const prevScope = workState.sidebarScope.value;
  const prevFilter = workState.sidebarKindFilter.value;
  const prevArchiveOpen = workState.sidebarArchiveOpen.value;
  const prevFetch = g.fetch;
  const root = document.createElement("div");
  document.body.appendChild(root);

  const now = Date.now();
  const tsJustNow = now - 20_000;
  const ts5m = now - 5 * 60_000;
  const ts3h = now - 3 * 3_600_000;
  const tsOld = now - 3 * 86_400_000;
  const expectedAge = (ms: number) => relAge(ms, Date.now(), t) || formatTime(ms, "short").slice(0, 5);

  const parentCollab = { rootTaskId: "ts-parent", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done" as const, ownFailed: false };
  const items = [
    mkBoardItem("ts-read-just", "done", { seen: true, headline: "刚刚已读会话", who: { roleName: "Owner", project: "ownward" }, lastAt: tsJustNow }),
    mkBoardItem("ts-read-old", "done", { seen: true, headline: "三天前已读会话", who: { roleName: "Owner", project: "ownward" }, lastAt: tsOld }),
    mkBoardItem("ts-unread-num", "done", { seen: false, fresh: true, unreadCount: 4, acts: ["seen"], headline: "未读数字会话", who: { roleName: "Owner", project: "ownward" }, lastAt: ts5m }),
    mkBoardItem("ts-unread-dot", "done", { seen: false, fresh: true, acts: ["seen"], headline: "未读蓝点会话", who: { roleName: "Owner", project: "ownward" }, lastAt: ts3h }),
    mkBoardItem("ts-running", "running", { seen: true, headline: "运行中会话", who: { roleName: "Owner", project: "ownward" }, lastAt: ts5m }),
    mkBoardItem("ts-action", "needs-you", { seen: false, pending: 1, reason: "待批准 Bash", headline: "待确认双行会话", who: { roleName: "Owner", project: "ownward" }, lastAt: ts3h }),
    mkBoardItem("ts-parent", "needs-you", { seen: true, pending: 0, headline: "折叠父任务", collaboration: parentCollab, who: { roleName: "Owner", project: "ownward" }, lastAt: ts5m }),
    mkBoardItem("ts-child", "needs-you", { seen: false, pending: 1, reason: "待回复", headline: "待回复子任务", collaboration: { ...parentCollab, ownColumn: "needs-you" as const }, who: { roleName: "Sub", project: "ownward" }, lastAt: tsJustNow }),
    mkBoardItem("ts-auto", "done", { seen: true, automated: true, headline: "自动例行会话", who: { roleName: "Shift", project: "ops" }, lastAt: ts3h }),
    mkBoardItem("ts-notime", "done", { seen: true, headline: "无时间戳会话", who: { roleName: "Owner", project: "ownward" }, lastAt: 0 }),
  ];

  try {
    workState.setGroupMode("status");
    workState.setSidebarScope("all");
    workState.setSidebarKindFilter("all");
    workState.sidebarArchiveOpen.value = false;
    roleStore.resetArchivedIndexForTests();

    g.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const u = new URL(url, "http://127.0.0.1:4517");
      if (u.pathname === "/api/dev/recent" && u.searchParams.get("archived") === "1") {
        return new Response(JSON.stringify([
          { id: "ts-arch-1", kind: "task", title: "历史已归档会话", roleName: "Owner", project: "ownward", lastAt: tsOld, archived: true },
        ]), { status: 200 });
      }
      if (u.pathname === "/api/dev/recent") return new Response(JSON.stringify([]), { status: 200 });
      return prevFetch(input, init);
    };

    workState.workItems.value = {
      items: items as any,
      columns: { "needs-you": 2, running: 1, done: 7 },
      archivedCount: 1,
      generatedAt: new Date(now).toISOString(),
      pinned: [],
    };

    await act(async () => { render(h(SidebarMatters, {}), root); await sleep(20); });

    const assertRowTime = (id: string, ms: number) => {
      const time = root.querySelector<HTMLElement>(`.nx-sb-matter[data-id="${id}"] time.nx-sb-time`);
      expect(time).not.toBeNull();
      expect(time?.classList.contains("mono")).toBe(false);
      expect(time?.textContent).toBe(expectedAge(ms));
      expect(time?.getAttribute("title")).toBe(formatTime(ms));
      expect(time?.getAttribute("datetime")).toBe(new Date(ms).toISOString());
    };

    // 1) 已读行（相对时间 + MM-DD 短日期）
    assertRowTime("ts-read-just", tsJustNow);
    assertRowTime("ts-read-old", tsOld);

    // 2) 未读数字 & 未读蓝点：时间与未读标记共处于 .nx-sb-right
    assertRowTime("ts-unread-num", ts5m);
    expect(root.querySelector('.nx-sb-matter[data-id="ts-unread-num"] .nx-sb-right .nx-sb-unread-badge')?.textContent).toBe("4");
    assertRowTime("ts-unread-dot", ts3h);
    expect(root.querySelector('.nx-sb-matter[data-id="ts-unread-dot"] .nx-sb-right .nx-sb-unread-dot')).not.toBeNull();

    // 3) 进行中行：时间与「进行中」标签共处于 .nx-sb-right，且带 data-running="true" 供中性状态徽标样式定位
    assertRowTime("ts-running", ts5m);
    const runningBadge = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="ts-running"] .nx-sb-right .nx-sb-matter-m[data-running="true"]');
    expect(runningBadge?.textContent).toBe("进行中");

    // 4) 待处理双行：第一行保留 5-tag 徽标且不重复画时间，第二行展示 semantic <time>（不挂 .mono 防等宽/中文基线错位）
    expect(root.querySelector('.nx-sb-matter[data-id="ts-action"] .nx-sb-m-top .nx-sb-action-tag')?.textContent).toBe("待确认");
    expect(root.querySelector('.nx-sb-matter[data-id="ts-action"] .nx-sb-m-top time.nx-sb-time')).toBeNull();
    const peekTime = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="ts-action"] .nx-sb-m-sub time.nx-sb-peek-age');
    expect(peekTime?.classList.contains("mono")).toBe(false);
    expect(peekTime?.textContent).toBe(expectedAge(ts3h));
    expect(peekTime?.getAttribute("datetime")).toBe(new Date(ts3h).toISOString());

    // 5) 折叠父节点透出子任务待处理标时，单行同时保留父任务时间与透出 5-tag
    assertRowTime("ts-parent", ts5m);
    const parentSubToggle = root.querySelector<HTMLButtonElement>('.nx-sb-matter[data-id="ts-parent"] [data-act="sb-sub-toggle"]')!;
    await act(async () => { parentSubToggle.click(); await sleep(15); });
    assertRowTime("ts-parent", ts5m);
    expect(root.querySelector('.nx-sb-matter[data-id="ts-parent"] .nx-sb-right .nx-sb-action-tag')?.textContent).toBe("待回复");

    // 6) lastAt = 0 不渲染空 <time>
    expect(root.querySelector('.nx-sb-matter[data-id="ts-notime"] time.nx-sb-time')).toBeNull();

    // 7) 自动例行分组展开后同样展示时间
    const autoToggle = root.querySelector<HTMLButtonElement>('[data-group-toggle="auto"]')!;
    await act(async () => { autoToggle.click(); await sleep(15); });
    assertRowTime("ts-auto", ts3h);

    // 8) 按项目视图展开项目分组后同样展示时间
    await act(async () => { workState.setGroupMode("project"); await sleep(20); });
    const projToggle = root.querySelector<HTMLButtonElement>('[data-group-toggle="project:ownward"]')!;
    expect(projToggle).not.toBeNull();
    await act(async () => { projToggle.click(); await sleep(15); });
    assertRowTime("ts-read-just", tsJustNow);
    assertRowTime("ts-unread-num", ts5m);

    // 9) 已归档面板条目展示 semantic <time>
    await act(async () => {
      root.querySelector<HTMLButtonElement>('[data-act="toggle-archived"]')!.click();
      await sleep(30);
    });
    await until(() => root.querySelector('.nx-sb-arch-row[data-arch-id="ts-arch-1"]'));
    const archTime = root.querySelector<HTMLElement>('.nx-sb-arch-row[data-arch-id="ts-arch-1"] time');
    expect(archTime?.classList.contains("mono")).toBe(false);
    expect(archTime?.textContent).toBe(expectedAge(tsOld));
    expect(archTime?.getAttribute("datetime")).toBe(new Date(tsOld).toISOString());
  } finally {
    g.fetch = prevFetch;
    workState.setGroupMode(prevMode);
    workState.setSidebarScope(prevScope);
    workState.setSidebarKindFilter(prevFilter);
    workState.sidebarArchiveOpen.value = prevArchiveOpen;
    roleStore.resetArchivedIndexForTests();
    workState.workItems.value = prevWork;
    render(null, root);
    root.remove();
  }
});

test("侧栏右侧信息槽 CSS 垂直居中与层级契约（统一 17px var(--font-ui) 盒模型，防止时间与进行中错位）", () => {
  const css = readFileSync(`${import.meta.dir}/../app.css`, "utf8");
  const rule = (selector: string) => {
    const idx = css.indexOf(`\n${selector}`);
    expect(idx).toBeGreaterThan(-1);
    const open = css.indexOf("{", idx);
    const close = css.indexOf("}", open);
    return css.slice(open + 1, close);
  };

  // 1) 右侧容器与时间/进行中/5-tag 统一 17px 高度与 var(--font-ui) 基线，并保留 tabular-nums
  const rightRule = rule(".nx-sb-right {");
  expect(rightRule).toContain("align-items: center");
  expect(rightRule).toContain("height: 17px");

  const timeRule = rule(".nx-sb-time {");
  expect(timeRule).toContain("height: 17px");
  expect(timeRule).toContain("10.5px/17px var(--font-ui)");
  expect(timeRule).toContain("tabular-nums");

  const metaRule = rule(".nx-sb-matter-m {");
  expect(metaRule).toContain("height: 17px");
  expect(metaRule).toContain("11px/17px var(--font-ui)");

  // 2) 进行中态采用克制中性徽标区分层级（不使用强调色/暖色，遵守 DESIGN.md）
  const runningRule = rule('.nx-sb-matter-m[data-running="true"] {');
  expect(runningRule).toContain("10px/17px var(--font-ui)");
  expect(runningRule).toContain("border-radius: 4px");
  expect(runningRule).toContain("color: var(--text-secondary)");
  expect(runningRule).not.toContain("--accent");
  expect(runningRule).not.toContain("--attention");

  // 3) 5-tag 徽标、未读槽与双行顶行保持高度一致，悬停切出 20px 操作钮无高度抖动
  const tagRule = rule(".nx-sb-action-tag {");
  expect(tagRule).toContain("height: 17px");
  expect(tagRule).toContain("10px/17px var(--font-ui)");

  const unreadSlotRule = rule(".nx-sb-unread-slot {");
  expect(unreadSlotRule).toContain("align-items: center");
  expect(unreadSlotRule).toContain("height: 17px");

  const topRule = rule(".nx-sb-m-top {");
  expect(topRule).toContain("min-height: 20px");
});

test("真实 App 跨过 640px 时只挂一套工作列表，移动端抽屉不残留遮罩", async () => {
  const { App } = await import("../app.tsx");
  const { live } = await import("../state.ts");
  const previousLive = live.value;
  const { navigate, route } = await import("../router.ts");
  const work = await import("../state/work.ts");
  (await import("../state/panes.ts")).setRailCollapsed(false);
  work.setGroupMode("status");
  work.setSidebarScope("all");
  work.setSidebarKindFilter("all");
  work.sidebarGroupsOpen.value = {};
  work.sidebarArchiveOpen.value = false;
  work.setWorkItems({ items: [mkBoardItem("act-1", "running")] });
  navigate({ tab: "work", item: "act-1" }, { replace: true });
  const root = document.createElement("div");
  document.body.appendChild(root);
  const resize = (width: number) => act(() => {
    win.happyDOM.setViewport({ width, height: 900 });
    win.dispatchEvent(new Event("resize"));
  });
  const desktop = async () => {
    await until(() => root.querySelector('.nx-rail .nx-sb-matter[data-id="act-1"]'));
    expect(root.querySelectorAll("[data-work-sidebar]")).toHaveLength(1);
    expect(root.querySelector("#nx-role-sidebar, .nx-list-resize, .nx-list-backdrop")).toBeNull();
  };
  try {
    await act(() => render(h(App, {}), root));
    await until(() => root.querySelector(".nx-role-layout"));
    await desktop();
    const wideList = root.querySelector<HTMLElement>(".nx-sb-matters")!;
    wideList.scrollTop = 150;
    wideList.dispatchEvent(new Event("scroll"));
    await resize(640);
    await until(() => root.querySelector('#nx-role-sidebar .nx-row[data-id="act-1"]'));
    expect(root.querySelectorAll("[data-work-sidebar]")).toHaveLength(1);
    expect(root.querySelector(".nx-rail, .nx-split-shell")).toBeNull();
    const shell = root.querySelector<HTMLElement>(".nx-shell")!;
    await act(() => { live.value = { ok: false, retries: 1, retryInMs: 3000 }; });
    expect(shell.dataset.live).toBe("disconnected");
    await act(() => { live.value = { ok: true, retries: 0, retryInMs: 0 }; });
    expect(shell.dataset.live).toBe("connected");
    await act(() => work.toggleList());
    expect(root.querySelector(".nx-list-backdrop")).not.toBeNull();
    const narrowList = root.querySelector<HTMLElement>("#nx-rw-pane-matters")!;
    const toggle = () => root.querySelector<HTMLButtonElement>('[data-key="running"] .nx-grp-toggle')!;
    await act(() => toggle().click());
    narrowList.scrollTop = 80;
    narrowList.dispatchEvent(new Event("scroll"));
    await resize(641);
    await desktop();
    expect(root.querySelector<HTMLElement>(".nx-sb-matters")!.scrollTop).toBe(150);
    expect(route.value.item).toBe("act-1");
    expect(work.listOpen.value).toBe(false);
    await resize(390);
    await act(() => work.toggleList());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector<HTMLElement>("#nx-rw-pane-matters")!.scrollTop).toBe(80);
  } finally {
    render(null, root);
    root.remove();
    live.value = previousLive;
    await resize(1440);
  }
});

test("主对话多派发事卡（as:<key> + 4 并行子任务）：父行显示阿柴图标与 ↳ 4 折叠角标，子行圆点缩进无阿柴图标，顶栏不重复计数", async () => {
  const { App } = await import("../app.tsx");
  const { navigate } = await import("../router.ts");
  const work = await import("../state/work.ts");
  (await import("../state/panes.ts")).setRailCollapsed(false);
  work.setGroupMode("status");
  work.setSidebarScope("all");
  work.setSidebarKindFilter("all");
  work.sidebarGroupsOpen.value = {};
  work.sidebarArchiveOpen.value = false;

  const collab = {
    rootTaskId: "as:mxkjlpvh-kze7h",
    total: 5,
    running: 0,
    needsAttention: 0,
    reported: 4,
    ownColumn: "done" as const,
    ownFailed: false,
    ownSeen: true,
  };
  work.workItems.value = {
    generatedAt: new Date(now).toISOString(),
    columns: { "needs-you": 0, running: 0, done: 2 },
    deskActiveCount: 2,
    items: [
      mkBoardItem("as:mxkjlpvh-kze7h", "done", {
        kind: "ask",
        fromAssistant: true,
        title: "🧹 Git 清理提醒：4 个仓库未提交/未推送",
        headline: "🧹 Git 清理提醒：4 个仓库未提交",
        who: { roleName: "Ownward", project: "" },
        links: { sessionId: "" },
        seen: false,
        collaboration: collab,
        lastAt: now - 1_000,
      }) as any,
      mkBoardItem("20261213-ui3e", "done", { fromAssistant: true, headline: "核查本地改动与分支", seen: false, collaboration: { ...collab, ownSeen: false }, lastAt: now - 2_000 }) as any,
      mkBoardItem("20261213-adaw", "done", { fromAssistant: true, headline: "核查分支与文件清理条件", seen: false, collaboration: { ...collab, ownSeen: false }, lastAt: now - 3_000 }) as any,
      mkBoardItem("20261213-6jt4", "done", { fromAssistant: true, headline: "排查未提交改动与工作树", seen: true, collaboration: { ...collab, ownSeen: true }, lastAt: now - 4_000 }) as any,
      mkBoardItem("20261213-jfws", "done", { fromAssistant: true, headline: "核查仓库遗留状态", seen: true, collaboration: { ...collab, ownSeen: true }, lastAt: now - 5_000 }) as any,
      mkBoardItem("20261213-t53n", "running", { fromAssistant: true, headline: "重构技术管理求职简历", lastAt: now - 500 }) as any,
    ],
  };
  navigate({ tab: "work", item: "20261213-jfws" }, { replace: true });

  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    await act(() => render(h(App, {}), root));
    await until(() => root.querySelector('.nx-sb-matter[data-id="as:mxkjlpvh-kze7h"]'));

    // 新建入口不再重复列表计数。
    expect(root.querySelector(".nx-desk-entry-cnt")).toBeNull();

    // 父行 as:mxkjlpvh-kze7h 带阿柴图标与 ↳ 4 折叠开关
    const parentRow = root.querySelector<HTMLElement>('.nx-sb-matter[data-id="as:mxkjlpvh-kze7h"]')!;
    expect(parentRow.querySelector("svg.nx-sb-achai")).not.toBeNull();
    const subToggle = parentRow.querySelector<HTMLButtonElement>('[data-act="sb-sub-toggle"]')!;
    expect(subToggle).not.toBeNull();
    expect(subToggle.textContent).toContain("4");
    expect(subToggle.getAttribute("aria-expanded")).toBe("true");

    // 4 个派发任务全部作为子行挂载在父行下方，使用圆点状态图标而非阿柴图标
    for (const cid of ["20261213-ui3e", "20261213-adaw", "20261213-6jt4", "20261213-jfws"]) {
      const childRow = root.querySelector<HTMLElement>(`.nx-sb-matter[data-id="${cid}"][data-child="true"]`)!;
      expect(childRow).not.toBeNull();
      expect(childRow.querySelector("svg.nx-sb-achai")).toBeNull();
      expect(childRow.querySelector(".nx-sb-dot")).not.toBeNull();
    }
  } finally {
    render(null, root);
    root.remove();
  }
});

test("编排和 QA 审批按工作项挂在桌面和窄屏侧栏；同一工作项按顺序展示，来源不明只跳今日", async () => {
  const { SidebarMatters } = await import("./SidebarMatters.tsx");
  const { SidebarGroups } = await import("./SidebarGroups.tsx");
  const { Capsule } = await import("./Peek.tsx");
  const { pendingDecisions } = await import("../state/decisions.ts");
  const { daemonState } = await import("../state.ts");
  const work = await import("../state/work.ts");
  const router = await import("../router.ts");
  const before = { board: work.workItems.value, decisions: pendingDecisions.value, daemon: daemonState.value, route: router.route.value };
  const root = document.createElement("div");
  document.body.appendChild(root);
  const decision = (id: string, workItemId: string | null, taskId: string, seconds: number) => ({
    id, workItemId, taskId, sessionId: "shared", requestId: id,
    requestedAt: new Date(now - seconds * 1000).toISOString(), state: "pending" as const,
    kind: "question" as const, subject: { toolName: "AskUserQuestion", brief: id, question: id }, policy: null,
  });
  const orphan = decision("无法归属", null, "org", 9);
  const qa = decision("验收范围", "room:qa", "qa-seat", 8);
  const later = decision("验收日期", "room:qa", "qa-seat", 1);
  const ask = decision("需要什么资料", "as:one", "org", 4);
  try {
    work.setGroupMode("status");
    work.setSidebarScope("all");
    work.setSidebarKindFilter("all");
    work.closePeek();
    router.navigate({ tab: "work", item: "assistant" }, { replace: true });
    daemonState.value = { now: new Date(now).toISOString(), pid: 1, queue: 0, labs: { rooms: true } };
    work.workItems.value = {
      generatedAt: new Date(now).toISOString(), columns: { "needs-you": 0, running: 2, done: 1 },
      items: [
        mkBoardItem("room:qa", "running", { links: { sessionId: "dev-seat" }, room: { id: "qa", stage: "verify", status: "running", activeSeat: "qa" } }),
        mkBoardItem("as:one", "done", { kind: "ask", seen: true, links: { sessionId: "" } }),
        mkBoardItem("as:two", "running", { kind: "ask", links: { sessionId: "shared" } }),
      ] as any,
    };
    pendingDecisions.value = [later, orphan, ask, qa];
    await act(async () => { render(h(SidebarMatters, {}), root); await sleep(20); });
    const pending = () => root.querySelector('[data-kind-filter="pending"] .nx-sb-filter-count')?.textContent;
    expect(pending()).toBe("2");
    expect(root.querySelector('[data-id="as:one"] .nx-sb-peek-txt')?.textContent).toContain(ask.id);
    expect(root.querySelector('[data-id="as:two"] .nx-sb-peek-txt')).toBeNull();
    await act(async () => { root.querySelector<HTMLButtonElement>('[data-id="room:qa"] [data-act="sb-peek"]')!.click(); });
    expect(root.querySelector(".nx-peek-cmd")?.textContent).toBe(qa.id);
    await act(async () => { pendingDecisions.value = [later, orphan, ask]; });
    expect(pending()).toBe("2");
    expect(root.querySelector(".nx-peek-cmd")?.textContent).toBe(later.id);
    work.closePeek();
    await act(async () => { render(h(SidebarGroups, { item: null, selected: null, onItem: () => {} }), root); });
    expect(root.querySelectorAll('.nx-row[data-bucket="needs-you"]').length).toBe(2);
    expect(root.querySelector('[data-id="room:qa"] .nx-row-st')?.textContent).toContain(later.id);
    await act(async () => { pendingDecisions.value = [orphan]; });
    expect(root.querySelectorAll('.nx-row[data-bucket="needs-you"]').length).toBe(0);
    await act(async () => { render(h(Capsule, {}), root); });
    await act(async () => { root.querySelector<HTMLButtonElement>('.nx-capsule [data-act="open"]')!.click(); });
    expect(router.route.value).toMatchObject({ tab: "today", todayView: "board", item: null });
  } finally {
    render(null, root);
    root.remove();
    work.closePeek();
    pendingDecisions.value = before.decisions;
    work.workItems.value = before.board;
    daemonState.value = before.daemon;
    router.navigate(before.route, { replace: true });
  }
});

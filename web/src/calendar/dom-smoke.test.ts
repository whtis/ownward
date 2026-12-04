import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
const win = new Window({ url: "http://127.0.0.1:4517/?tab=calendar&date=2026-11-18" });
const g = globalThis as any, saved: Record<string, any> = {};
const keys = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement", "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
let h: any, render: any, act: any, router: any;
const calls: { url: string; method: string; body?: string }[] = [];
const rule = { id: "weekly-report", name: "Weekly report", roleId: "biz", scope: "work", instruction: "Prepare a draft", enabled: true, revision: "r1", updatedAt: "2026-11-01T00:00:00.000Z", nextAt: "2026-11-20T06:00:00.000Z", schedule: { kind: "weekly", days: [5], time: "14:00", timezone: "Asia/Shanghai" } };
const occurrence = { id: "auto-o1", rule, scheduledFor: "2026-11-18T06:00:00.000Z", createdAt: "2026-11-18T06:00:00.000Z", manual: false, state: "ended", runtime: "done", taskId: "original-task", result: { status: "partial", summary: "Missing meeting source", evidence: ["https://example.com/draft", "javascript:alert(1)", "/private/draft.md"] } };
const entry = { id: "scheduled:weekly-report:2026-11-18T06:00:00.000Z", ruleId: rule.id, name: rule.name, roleId: "biz", scope: "work", scheduledFor: occurrence.scheduledFor, kind: "scheduled", status: "recorded", occurrence };
const issue = { id: "weekly-report:partial:auto-o1", ruleId: rule.id, roleId: "biz", scope: "work", name: rule.name, reason: "partial", occurrence };
const response = { from: "2026-11-16", days: 7, timezone: "Asia/Shanghai", checkedAt: "2026-11-18T07:00:00.000Z", entries: [entry, { ...entry, id: "manual:trial", kind: "manual", occurrence: { ...occurrence, manual: true } }, { ...entry, id: "future", occurrence: undefined, scheduledFor: "2026-11-20T06:00:00.000Z", status: "planned" }], issues: [issue], rules: [rule], roles: [{ id: "biz", name: "Business Ops", scope: "work" }, { id: "lab", name: "AI Lab", scope: "private" }], summaries: [{ ruleId: rule.id, latestScheduled: occurrence, active: [] }] };
const mockShifts: any[] = [
  {
    id: "weekly-report",
    name: "Weekly report",
    enabled: true,
    schedule: { kind: "cron", expr: "0 14 * * 5", tz: "Asia/Shanghai" },
    prompt: "Prepare a draft",
    roleId: "biz",
    dir: "/tmp/work-ops",
    sessionTarget: "isolated",
    delivery: "announce",
    state: { nextRunAtMs: Date.parse("2026-11-20T06:00:00.000Z"), consecutiveErrors: 0 },
    recentRuns: [],
  },
  {
    id: "monthly-draft",
    name: "业务运营 | 月度复盘本地待审稿",
    enabled: false,
    schedule: { kind: "dates", dates: ["2026-12-06T08:00:00.000Z", "2027-01-03T08:00:00.000Z"], tz: "Asia/Shanghai" },
    prompt: "生成月报待审稿",
    roleId: "biz",
    dir: "/tmp/demo-reports",
    sessionTarget: "isolated",
    delivery: "silent",
    state: { nextRunAtMs: null, consecutiveErrors: 0 },
    recentRuns: [
      { runAt: "2026-11-27T08:00:00.000Z", scheduledFor: "2026-11-27T08:00:00.000Z", status: "ok", taskId: "task-run-1", summary: "月报演练完成" },
    ],
  },
];
let fail = false;
beforeAll(async () => {
  for (const k of keys) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: String(url), method, ...(body ? { body } : {}) });
    if (String(url) === "/api/shifts" && method === "GET") {
      return new Response(JSON.stringify({ ok: true, shifts: mockShifts }), { status: 200 });
    }
    if (String(url) === "/api/shifts" && method === "POST") {
      const created = { id: "shift-created-1", enabled: true, state: { nextRunAtMs: null, consecutiveErrors: 0 }, recentRuns: [], ...(body ? JSON.parse(body) : {}) };
      mockShifts.push(created);
      return new Response(JSON.stringify({ ok: true, shift: created }), { status: 200 });
    }
    if (String(url) === "/api/roles") {
      return new Response(JSON.stringify([
        { id: "biz", name: "Business Ops", scope: "work", status: "active", dirs: ["/tmp/work-ops"] },
        { id: "lab", name: "AI Lab", scope: "private", status: "active", dirs: ["/tmp/lab"] },
      ]), { status: 200 });
    }
    if (String(url) === "/api/providers/catalog") {
      return new Response(JSON.stringify({ providers: {} }), { status: 200 });
    }
    const shiftMatch = /^\/api\/shifts\/([^/]+)$/.exec(String(url));
    if (shiftMatch) {
      const id = decodeURIComponent(shiftMatch[1]!);
      if (method === "GET") {
        const found = mockShifts.find((s) => s.id === id);
        return found
          ? new Response(JSON.stringify({ ok: true, shift: found }), { status: 200 })
          : new Response(JSON.stringify({ ok: false, msg: "找不到该定时任务" }), { status: 404 });
      }
      if (method === "DELETE") {
        const idx = mockShifts.findIndex((s) => s.id === id);
        if (idx >= 0) mockShifts.splice(idx, 1);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (method === "POST" || method === "PATCH") {
        const patch = body ? JSON.parse(body) : {};
        const targetRule = (response.rules as any[]).find((r) => r.id === id);
        const targetShift = mockShifts.find((s) => s.id === id);
        if (!targetRule && !targetShift) return new Response(JSON.stringify({ ok: false, msg: "找不到该定时任务" }), { status: 404 });
        if (targetRule && typeof patch.enabled === "boolean") targetRule.enabled = patch.enabled;
        if (targetShift) Object.assign(targetShift, patch);
        return new Response(JSON.stringify({ ok: true, shift: targetShift || targetRule }), { status: 200 });
      }
    }
    const calendar = url.startsWith("/api/role-automations/calendar?");
    const data = calendar ? fail ? { msg: "offline" } : response : url === "/api/work/items" ? { items: [] } : [];
    return new Response(JSON.stringify(data), { status: calendar && fail ? 503 : 200 });
  };
  ({ h, render } = await import("preact")); ({ act } = await import("preact/test-utils"));
  router = await import("../router.ts"); router.resetRouteForTests();
  (await import("../time.ts")).configureTime({ timeZone: "Asia/Shanghai" });
});
afterAll(() => { for (const [k, v] of Object.entries(saved)) g[k] = v; win.close(); });
const click = async (e: Element) => { await act(() => (e as HTMLElement).click()); await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
const button = (root: Element, label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
test("calendar renders plan and real result, drills into safe evidence and original task; refresh stays read-only", async () => {
  const { CalendarPage } = await import("./CalendarPage.tsx");
  const root = document.createElement("div"); document.body.append(root);
  await act(() => render(h(CalendarPage, {}), root)); await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
  expect(root.querySelectorAll(".nx-cal-grid.week .nx-cal-day").length).toBe(7);
  expect(root.textContent).toContain("手动试跑"); expect(root.textContent).toContain("尚未开始");
  await click(root.querySelector(".nx-cal-issue")!);
  expect(root.querySelector(".nx-cal-detail")?.textContent).toContain("模型自报，待核查");
  expect(root.querySelector(".nx-cal-detail")?.textContent).toContain("Missing meeting source");
  expect(root.querySelectorAll('.nx-cal-detail a[href^="javascript:"]').length).toBe(0);
  expect(root.querySelectorAll('.nx-cal-detail a[href^="https://example.com"]').length).toBe(1);
  await click(button(root, "立即检查"));
  expect(calls.every((c) => c.method === "GET" && c.url.startsWith("/api/role-automations/calendar?"))).toBe(true);
  await click(button(root, "月"));
  expect(root.querySelectorAll(".nx-cal-grid.month .nx-cal-day").length).toBe(42);
  expect(router.route.value.calendarView).toBe("month");
  const select = root.querySelector("select") as HTMLSelectElement; select.value = "lab";
  await act(() => select.dispatchEvent(new win.Event("change", { bubbles: true }) as any));
  expect(root.querySelectorAll(".nx-cal-entry").length).toBe(0);
  select.value = ""; await act(() => select.dispatchEvent(new win.Event("change", { bubbles: true }) as any));
  await click(root.querySelector(".nx-cal-issue")!);
  await click(button(root, "编辑定时规则"));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(router.route.value).toMatchObject({ tab: "today", todayView: "calendar", item: "shift:edit:weekly-report" });
  expect(root.querySelector("form.nx-shift-form")?.textContent).toContain("编辑 Shift · weekly-report");
  await act(() => render(null, root)); root.remove();
});
test("calendar failed refresh keeps data with visible error", async () => {
  const root = document.createElement("div"); document.body.append(root);
  const { CalendarPage } = await import("./CalendarPage.tsx");
  await act(() => render(h(CalendarPage, {}), root)); await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  fail = true; await click(button(root, "立即检查"));
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("offline");
  expect(root.querySelector(".nx-cal-grid")).not.toBeNull();
  fail = false; await act(() => render(null, root)); root.remove();
});
test("historical and manual issues preserve original identity while showing the current stopped plan", async () => {
  const { CalendarPage } = await import("./CalendarPage.tsx");
  const oldEnabled = rule.enabled, oldNext = rule.nextAt;
  const frozen = structuredClone(rule);
  const manual = { ...occurrence, id: "manual-unknown", manual: true, state: "unknown", runtime: "unknown", scheduledFor: "2026-11-17T06:00:00.000Z", rule: { ...frozen, roleId: "archived-role" } };
  const historicIssue = { ...issue, id: "historic-manual", roleId: "archived-role", reason: "unknown", occurrence: manual };
  rule.enabled = false; (rule as any).nextAt = null; (response.issues as any[]).push(historicIssue);
  router.navigate({ ...router.TODAY_CALENDAR, date: "2026-11-18", item: "historic-manual", calendarView: null });
  const root = document.createElement("div"); document.body.append(root);
  try {
    await act(() => render(h(CalendarPage, {}), root)); await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const detail = root.querySelector(".nx-cal-detail")!;
    expect(detail.textContent).toContain("手动试跑"); expect(detail.textContent).toContain("原定"); expect(detail.textContent).toContain("14:00");
    expect(detail.textContent).toContain("已停用"); expect(detail.textContent).toContain("后续尚未排定");
    expect(detail.textContent).toContain("本次执行时的规则");
    expect(detail.querySelector(".nx-cal-requirements")?.hasAttribute("open")).toBe(false);
    expect(root.querySelector('option[value="archived-role"]')?.textContent).toContain("历史身份");
  } finally { await act(() => render(null, root)); root.remove(); rule.enabled = oldEnabled; rule.nextAt = oldNext; response.issues.pop(); }
});

test("Today toggles its shared header views and Escape closes a calendar item without loading Work detail", async () => {
  const { TodayPage } = await import("../today/TodayPage.tsx");
  const { escBack } = await import("../app.tsx");
  const { bindShortcuts } = await import("../shortcuts.ts");
  const { startSelected } = await import("../state/selected.ts");
  const { panelDefaultOpen, panelOpen } = await import("../state/drawer.ts");
  const { workItems } = await import("../state/work.ts");
  const previous = panelDefaultOpen.value;
  startSelected();
  panelDefaultOpen.value = true;
  bindShortcuts({ go: (tab) => router.navigate({ tab }), back: escBack, openNew: () => {}, openSearch: () => {} });
  router.navigate(router.TODAY_CALENDAR, { fresh: true });
  const root = document.createElement("div"); document.body.append(root);
  const until = async (check: () => unknown) => {
    for (let i = 0; i < 40 && !check(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(!!check()).toBe(true);
  };
  try {
    await act(() => render(h(TodayPage, {}), root));
    await until(() => root.querySelector(".nx-calendar"));
    const header = root.querySelector("#nx-td-title");
    await click(root.querySelector('[data-view="todos"]')!);
    expect(root.querySelector("#nx-td-title")).toBe(header);
    expect(root.querySelector(".nx-td-layout")).not.toBeNull();
    expect(root.querySelector(".nx-calendar")).toBeNull();
    await click(root.querySelector('[data-view="calendar"]')!);
    await until(() => root.querySelector(".nx-cal-issue"));
    const opener = root.querySelector(".nx-cal-issue")!;
    await click(opener);
    await until(() => document.activeElement === root.querySelector(".nx-cal-detail"));
    expect(panelOpen.value).toBe(false);
    expect(calls.some((c) => c.url.startsWith("/api/work/items/"))).toBe(false);
    await act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await until(() => router.route.value.item === null && root.querySelector(".nx-cal-detail") === null);
    expect(document.activeElement).toBe(opener);
    expect(router.route.value).toMatchObject({ tab: "today", todayView: "calendar" });
  } finally {
    panelDefaultOpen.value = previous;
    workItems.value = null;
    await act(() => render(null, root)); root.remove();
  }
});

test("disabled schedules render structured card with count, human schedule, raw cron, edit navigation, and inline enable", async () => {
  const { CalendarPage } = await import("./CalendarPage.tsx");
  const extraRules = [
    {
      id: "market-scan",
      name: "收盘异动与持仓信号扫描",
      roleId: "lab",
      scope: "private",
      instruction: "Scan signals",
      enabled: false,
      schedule: { kind: "calendar", instants: [], expr: "45 14 * * 1-5", tz: "Asia/Shanghai" },
    },
    {
      id: "monthly-draft",
      name: "业务运营 | 月度复盘本地待审稿",
      roleId: "biz",
      scope: "work",
      instruction: "Prepare monthly draft",
      enabled: false,
      schedule: { kind: "calendar", instants: Array.from({ length: 24 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}T01:00:00Z`), tz: "Asia/Shanghai" },
    },
    {
      id: "worker-nightly",
      name: "通用夜间巡检",
      roleId: "none",
      scope: "",
      instruction: "Nightly check",
      enabled: false,
      schedule: { kind: "calendar", instants: [], expr: "0 20 * * *", tz: "Asia/Shanghai" },
    },
  ];
  (response.rules as any[]).push(...extraRules);
  router.navigate({ ...router.TODAY_CALENDAR, date: "2026-11-18", item: null, calendarView: null });
  const root = document.createElement("div"); document.body.append(root);
  try {
    await act(() => render(h(CalendarPage, {}), root));
    await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    const card = root.querySelector("details.nx-cal-disabled")!;
    expect(card).not.toBeNull();
    expect(card.hasAttribute("open")).toBe(false);
    expect(card.querySelector(".nx-cal-disabled-title")?.textContent).toBe("已停用的定时任务");
    expect(card.querySelector(".nx-cal-disabled-count")?.textContent).toBe("3 项");
    expect(card.querySelectorAll(".nx-link").length).toBe(0);

    const rows = [...card.querySelectorAll(".nx-cal-disabled-row")];
    expect(rows.length).toBe(3);
    expect(rows[0]!.querySelector(".nx-cal-disabled-name")?.textContent).toBe("收盘异动与持仓信号扫描");
    expect(rows[0]!.querySelector(".nx-cal-disabled-role")?.textContent).toBe("AI Lab");
    expect(rows[0]!.querySelector(".nx-cal-disabled-human")?.textContent).toBe("工作日 14:45");
    expect(rows[0]!.querySelector(".nx-cal-disabled-raw")?.textContent).toBe("45 14 * * 1-5 · Asia/Shanghai");
    expect(rows[1]!.querySelector(".nx-cal-disabled-human")?.textContent).toBe("精确时间表 · 24 个时间");
    expect(rows[2]!.querySelector(".nx-cal-disabled-role")?.textContent).toBe("通用 Worker");
    expect(rows[2]!.querySelector(".nx-cal-disabled-human")?.textContent).toBe("每天 20:00");

    await click(card.querySelector("summary.nx-cal-disabled-head")!);
    expect(card.hasAttribute("open")).toBe(true);

    const enableBtn = [...rows[0]!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "启用")!;
    await click(enableBtn);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/shifts/market-scan" && c.body === JSON.stringify({ enabled: true }))).toBe(true);
    expect(card.querySelector(".nx-cal-disabled-count")?.textContent).toBe("2 项");
    expect(card.querySelectorAll(".nx-cal-disabled-row").length).toBe(2);

    const updatedRows = [...card.querySelectorAll(".nx-cal-disabled-row")];
    const editBtn = [...updatedRows[0]!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "编辑")!;
    await click(editBtn);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(router.route.value).toMatchObject({ tab: "today", todayView: "calendar", item: "shift:edit:monthly-draft" });
    expect(root.querySelector("form.nx-shift-form")?.textContent).toContain("编辑 Shift · monthly-draft");
  } finally {
    await act(() => render(null, root)); root.remove();
    (response.rules as any[]).splice(1);
  }
});

test("list view renders all shifts, toggles run history drawer, edits dates schedule, creates with preset role, and requires confirm before delete", async () => {
  const { CalendarPage } = await import("./CalendarPage.tsx");
  router.navigate({ ...router.TODAY_CALENDAR, date: "2026-11-18", calendarView: "list", item: null });
  const root = document.createElement("div"); document.body.append(root);
  try {
    await act(() => render(h(CalendarPage, {}), root));
    await act(async () => { await new Promise((r) => setTimeout(r, 25)); });

    expect(root.textContent).toContain("业务运营 | 月度复盘本地待审稿");
    expect(root.textContent).toContain("精确时间表 · 2 个时间");

    // 展开运行历史抽屉
    await click(button(root, "记录 (1)"));
    expect(root.textContent).toContain("月报演练完成");
    expect(root.textContent).toContain("打开任务");

    // 编辑精确时间表 Shift 并保存
    const monthlyCard = root.querySelector('[data-shift-id="monthly-draft"]')!;
    await click([...monthlyCard.querySelectorAll("button")].find((b) => b.textContent?.trim() === "编辑")!);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(root.textContent).toContain("编辑 Shift · monthly-draft");
    await click(button(root, "保存修改"));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const editCall = calls.findLast((c) => c.url === "/api/shifts/monthly-draft" && c.method === "POST");
    expect(editCall).toBeTruthy();
    const editBody = JSON.parse(editCall!.body!);
    expect(editBody.roleId).toBe("biz");
    expect(editBody.schedule.kind).toBe("dates");

    // 删除需要二次确认
    const cardAfter = root.querySelector('[data-shift-id="monthly-draft"]')!;
    const delCountBefore = calls.filter((c) => c.method === "DELETE").length;
    await click([...cardAfter.querySelectorAll("button")].find((b) => b.textContent?.trim() === "删除")!);
    expect(calls.filter((c) => c.method === "DELETE").length).toBe(delCountBefore);
    await click([...cardAfter.querySelectorAll("button")].find((b) => b.textContent?.trim() === "确认删除")!);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/shifts/monthly-draft")).toBe(true);

    // 深链 shift:new:biz 自动预填角色并支持新建提交
    await act(async () => { router.navigate({ ...router.TODAY_CALENDAR, calendarView: "list", item: "shift:new:biz" }); await new Promise((r) => setTimeout(r, 20)); });
    const form = root.querySelector("form.nx-shift-form")!;
    expect(form.textContent).toContain("新建 Shift 定时任务");
    const roleSelect = form.querySelector("select") as HTMLSelectElement;
    expect(roleSelect.value).toBe("biz");
    const nameInput = form.querySelector('input[type="text"]') as HTMLInputElement;
    nameInput.value = "早会前状态巡检";
    await act(() => nameInput.dispatchEvent(new win.Event("input", { bubbles: true }) as any));
    const promptTa = form.querySelector("textarea") as HTMLTextAreaElement;
    promptTa.value = "检查昨日遗留阻塞";
    await act(() => promptTa.dispatchEvent(new win.Event("input", { bubbles: true }) as any));
    await click(button(form, "保存 Shift"));
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    const createCall = calls.findLast((c) => c.url === "/api/shifts" && c.method === "POST");
    expect(createCall).toBeTruthy();
    expect(JSON.parse(createCall!.body!)).toMatchObject({ name: "早会前状态巡检", roleId: "biz", prompt: "检查昨日遗留阻塞" });
    expect(router.route.value.item).toBeNull();
  } finally {
    await act(() => render(null, root)); root.remove();
  }
});

import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
const win = new Window({ url: "http://127.0.0.1:4517/?tab=calendar&date=2026-11-18" });
const g = globalThis as any, saved: Record<string, any> = {};
const keys = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement", "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
let h: any, render: any, act: any, router: any;
const calls: { url: string; method: string }[] = [];
const rule = { id: "weekly-report", name: "Weekly report", roleId: "biz", scope: "work", instruction: "Prepare a draft", enabled: true, revision: "r1", updatedAt: "2026-11-01T00:00:00.000Z", nextAt: "2026-11-20T06:00:00.000Z", schedule: { kind: "weekly", days: [5], time: "14:00", timezone: "Asia/Shanghai" } };
const occurrence = { id: "auto-o1", rule, scheduledFor: "2026-11-18T06:00:00.000Z", createdAt: "2026-11-18T06:00:00.000Z", manual: false, state: "ended", runtime: "done", taskId: "original-task", result: { status: "partial", summary: "Missing meeting source", evidence: ["https://example.com/draft", "javascript:alert(1)", "/private/draft.md"] } };
const entry = { id: "scheduled:weekly-report:2026-11-18T06:00:00.000Z", ruleId: rule.id, name: rule.name, roleId: "biz", scope: "work", scheduledFor: occurrence.scheduledFor, kind: "scheduled", status: "recorded", occurrence };
const issue = { id: "weekly-report:partial:auto-o1", ruleId: rule.id, roleId: "biz", scope: "work", name: rule.name, reason: "partial", occurrence };
const response = { from: "2026-11-16", days: 7, timezone: "Asia/Shanghai", checkedAt: "2026-11-18T07:00:00.000Z", entries: [entry, { ...entry, id: "manual:trial", kind: "manual", occurrence: { ...occurrence, manual: true } }, { ...entry, id: "future", occurrence: undefined, scheduledFor: "2026-11-20T06:00:00.000Z", status: "planned" }], issues: [issue], rules: [rule], roles: [{ id: "biz", name: "Business Ops", scope: "work" }, { id: "lab", name: "AI Lab", scope: "private" }], summaries: [{ ruleId: rule.id, latestScheduled: occurrence, active: [] }] };
let fail = false;
beforeAll(async () => {
  for (const k of keys) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || "GET" });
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
  expect(router.route.value).toMatchObject({ tab: "settings", item: "automation", field: "/roleAutomations/weekly-report" });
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

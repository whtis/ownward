import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=automation" });
const g = globalThis as any;
const saved: Record<string, any> = {};
const keys = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia",
  "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener",
  "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement",
];

let h: any, render: any, act: any, router: any;
const posted: { url: string; method: string; body?: any }[] = [];
const mockShifts: any[] = [
  {
    id: "monthly-report-draft",
    name: "业务运营｜月报本地待审稿",
    enabled: false,
    schedule: { kind: "dates", dates: ["2026-12-06T08:00:00.000Z", "2027-01-03T08:00:00.000Z"], tz: "Asia/Shanghai" },
    prompt: "生成月报待审稿",
    roleId: "domain-ops",
    dir: "/tmp/demo-reports",
    sessionTarget: "isolated",
    delivery: "silent",
    state: { nextRunAtMs: null, consecutiveErrors: 0 },
    recentRuns: [
      { runAt: "2026-11-27T08:00:00.000Z", scheduledFor: "2026-11-27T08:00:00.000Z", status: "ok", taskId: "task-run-1", summary: "月报演练完成" },
    ],
  },
];

beforeAll(async () => {
  for (const k of keys) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const method = init?.method || "GET";
    if (method !== "GET") {
      posted.push({ url: String(url), method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    }
    if (url === "/api/shifts" && method === "GET") {
      return new Response(JSON.stringify({ ok: true, shifts: mockShifts }), { status: 200 });
    }
    if (url === "/api/roles") {
      return new Response(JSON.stringify([{ id: "domain-ops", name: "业务运营", scope: "work", status: "active", dirs: ["/tmp/demo-reports"] }]), { status: 200 });
    }
    if (url === "/api/providers/catalog") {
      return new Response(JSON.stringify({ providers: {} }), { status: 200 });
    }
    if (url.startsWith("/api/shifts/")) {
      return new Response(JSON.stringify({ ok: true, shift: mockShifts[0] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  router = await import("../router.ts");
  router.resetRouteForTests();
  (await import("../time.ts")).configureTime({ timeZone: "Asia/Shanghai" });
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) g[k] = v;
  win.close();
});

const click = async (e: Element) => {
  await act(() => (e as HTMLElement).click());
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
};
const buttonByText = (root: Element, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;

test("ShiftsSection renders dates schedule, toggles run history drawer, edits role/prompt, and requires confirm before delete", async () => {
  const { ShiftsSection } = await import("./ShiftsSection.tsx");
  const root = document.createElement("div");
  document.body.append(root);
  await act(() => render(h(ShiftsSection, {}), root));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  expect(root.textContent).toContain("业务运营｜月报本地待审稿");
  expect(root.textContent).toContain("精确时间表 · 2 个时间");
  expect(root.querySelector('[data-field~="/shifts/monthly-report-draft"]')).not.toBeNull();

  // 展开运行历史抽屉
  await click(buttonByText(root, "记录 (1)"));
  expect(root.textContent).toContain("月报演练完成");
  expect(root.textContent).toContain("打开任务");

  // 点击编辑并保存
  await click(buttonByText(root, "编辑"));
  expect(root.textContent).toContain("编辑 Shift · monthly-report-draft");
  const submit = buttonByText(root, "保存修改");
  await click(submit);
  const editCall = posted.find((p) => p.url === "/api/shifts/monthly-report-draft" && p.method === "POST");
  expect(editCall).toBeTruthy();
  expect(editCall?.body.roleId).toBe("domain-ops");
  expect(editCall?.body.schedule.kind).toBe("dates");

  // 删除需要二次确认
  await click(buttonByText(root, "删除"));
  expect(posted.some((p) => p.method === "DELETE")).toBe(false);
  await click(buttonByText(root, "确认删除"));
  expect(posted.some((p) => p.method === "DELETE" && p.url === "/api/shifts/monthly-report-draft")).toBe(true);

  await act(() => render(null, root));
  root.remove();
});

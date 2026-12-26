import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { DecisionView, WorkItem } from "../types.ts";

const now = Date.now(), yesterday = new Date(now - 86_400_000).toISOString();
const task = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id, title: id, who: { project: "客户端", roleName: "开发" }, kind: "task", column: "done", lastAt: now, nodes: [],
  links: { sessionId: id }, pending: 0, seen: false, fresh: false, acts: ["open"], reason: "", conclusion: "这份长报告仅在原会话出现", ...patch,
});
const collaboration = { rootTaskId: "as:release", total: 3, running: 0, needsAttention: 2, reported: 0 };
const items = [
  task("as:release", { kind: "ask", column: "needs-you", title: "灰度发布", collaboration: { ...collaboration, ownColumn: "done" } }),
  task("device", { column: "needs-you", title: "真机测试", collaboration, pending: 2 }),
  task("deploy", { column: "needs-you", title: "发版", collaboration, pending: 1 }),
  task("result", { title: "比价结果" }),
  task("ci", { title: "已提交修复", seen: true, prTracking: [
    { repo: "o/r", number: "7", state: "ci", check: "build", runId: "482", checkedAt: now, staleAt: now + 600_000 },
    { repo: "o/r", number: "8", state: "review", checkedAt: now - 601_000, staleAt: now - 1_000 },
    { repo: "o/r", number: "9", state: "untracked" },
  ] }),
  task("as:ask", { kind: "ask", title: "汇总方案", column: "needs-you", links: { sessionId: "" } }),
  task("normal", { column: "running", title: "前端适配", startedAt: yesterday, nodes: [{ state: "running", label: "验证", n: 2 }] }),
  task("normal2", { column: "running", title: "体验优化", nodes: [{ state: "running", label: "实现" }] }),
];
const decisions: DecisionView[] = ["手机型号", "系统版本"].map((brief, i) => ({
  id: "device-" + i, requestId: String(i), sessionId: "device", taskId: "device", kind: "question", subject: { toolName: "", brief }, state: "pending",
  policy: null, requestedAt: new Date(now - (2 - i) * 60_000).toISOString(),
}));
decisions.push({ ...decisions[0], id: "organize", sessionId: "session-1", taskId: "hidden-runner", workItemId: "as:ask" });
decisions.push({ ...decisions[0], id: "no-origin", taskId: "unknown-route", workItemId: null });
const { h, mount, act, until, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=today&todayView=board",
  fetch: ({ path }) => jsonRes(path === "/api/decisions" ? decisions : path === "/api/today/dispatch-queue" ? {items: [], paused: true, revision: 0, limit: 2} : []),
});

test("看板按原话题聚合、浏览不写已读、回退恢复筛选和位置，原任务和话题各自直达", async () => {
  const { TodayPage } = await import("./TodayPage.tsx");
  const { route, goBack, backPlace } = await import("../router.ts");
  const { workItems } = await import("../state/work.ts");
  workItems.value = { items, columns: { "needs-you": 1, running: 2, done: 1 }, generatedAt: "" };
  const Page = () => route.value.tab === "today" ? h(TodayPage, {}) : h("div", {}, "原会话");
  const root = await mount(h(Page, {}));
  const el = (s: string) => root.querySelector<HTMLElement>(s);
  const click = async (s: string) => { await act(() => el(s)!.click()); };
  const back = async () => {
    await act(() => goBack());
    await until(() => el("#nx-td-board"));
  };

  await until(() => el('[data-request="device-1"]'));
  expect(el('[data-view="board"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(root.querySelectorAll('[data-matter="as:release"] .nx-td-board-row')).toHaveLength(2);
  expect(el('[data-board-item="device"]')?.textContent).toContain("手机型号");
  expect(el('[data-board-item="device"]')?.textContent).toContain("系统版本");
  expect(el("#nx-td-board")?.textContent).not.toContain("这份长报告");
  expect(el(".nx-td-board-summary")?.textContent).toContain("5 项等你处理");
  expect(el('[data-pr-status="ci"]')?.textContent).toContain("等 CI");
  expect(el('[data-pr-status="ci"]')?.textContent).toContain("已检查");
  expect(el('[data-pr-status="ci"] a')?.getAttribute("href")).toBe("https://github.com/o/r/pull/7");
  expect(el('[data-pr-status="ci"] a:last-of-type')?.getAttribute("href")).toBe("https://github.com/o/r/actions/runs/482");
  expect(el('[data-pr-status="stale"]')?.textContent).toContain("刷新核对");
  expect(el('[data-pr-status="stale"]')?.textContent).not.toContain("等评审");
  expect(el('[data-pr-status="untracked"]')?.textContent).toContain("尚未跟踪");
  expect(el('[data-board-item="unknown-route"]')).toBeNull();
  expect(el('.nx-td-board-unmapped .nx-dock[data-decision-id="no-origin"]')).not.toBeNull();
  await click('[data-filter="external"]');
  expect(root.querySelectorAll(".nx-td-board-row")).toHaveLength(1);
  expect(el('[data-board-item="ci"]')?.textContent).toContain("已提交修复");
  await click('[data-filter="running"]');
  expect(root.querySelectorAll(".nx-td-board-row")).toHaveLength(2);
  expect(el('[data-board-item="normal"]')?.textContent).toContain("跨日");
  expect(el('[data-board-item="normal"]')?.textContent).toContain("验证 · 第 2 轮");
  expect(el('[data-board-item="normal2"]')?.textContent).toContain("实现");
  el(".nx-today")!.scrollTop = 300;
  await click('[data-board-item="normal"]');
  expect(route.value).toMatchObject({ tab: "work", item: "normal" });
  expect(backPlace(false)).toBe("会话看板");
  await back();
  expect(el(".nx-today")!.scrollTop).toBe(300);
  expect(el('[data-filter="running"]')?.getAttribute("aria-pressed")).toBe("true");
  await click('[data-filter="waiting"]');
  expect(el('[data-board-item="hidden-runner"]')).toBeNull();
  await click('[data-request="organize"]');
  expect(route.value.item).toBe("as:ask");
  await back();
  await click('[data-request="device-0"]');
  expect(route.value.item).toBe("device");
  await back();
  await click(".nx-td-board-parent");
  expect(route.value.item).toBe("as:release");
  await back();
  await click('[data-filter="review"]');
  await click('[data-board-item="result"]');
  expect(route.value.item).toBe("result");
  expect(calls.filter((c) => c.method !== "GET" || !c.path.startsWith("/api/decisions") && c.path !== "/api/today/dispatch-queue")).toEqual([]);
});

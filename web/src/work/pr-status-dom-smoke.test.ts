import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";
import type { WorkItem } from "../types.ts";

const { h, mount, act, render, calls, until } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=job",
  fetch: ({ path }) => path === "/api/dev/repo" ? {
    branch: "topic", pr: { number: 9, url: "https://github.com/o/r/pull/9", state: "OPEN" },
  } : {},
});
test("执行卡区分尚在工作和只等检查；仅发现 PR 时显示尚未跟踪，查看不派发", async () => {
  const { ReportCard } = await import("./ReportCard.tsx");
  const { RunningCard } = await import("./RunningCard.tsx");
  const item: WorkItem = {
    id: "job", title: "修复编译", kind: "task", who: { roleName: "开发", project: "p" },
    column: "done", reason: "", pending: 0, seen: true, fresh: false, acts: ["open"],
    lastAt: Date.now(), conclusion: "提交完成", links: { sessionId: "job" }, nodes: [],
    prTracking: [{ repo: "o/r", number: "7", state: "ci", check: "build", runId: "482", checkedAt: Date.now() }],
  };
  const root = await mount(h(ReportCard, { item, data: null, model: null, sessionId: item.id }));
  await until(() => root.querySelector('[data-pr-status="untracked"]'));
  expect(root.textContent).toContain("尚未跟踪");
  expect(root.textContent).toContain("o/r#9");
  expect(root.textContent).toContain("等 CI");
  expect(root.textContent).toContain("构建 #482");
  expect(root.textContent).toContain("本会话自动更新状态");
  expect(root.textContent).not.toContain("未开");
  await act(() => render(h(RunningCard, {
    item, task: null, model: { segs: [], msgs: [] } as any, dev: {} as any, pending: [],
  }), root));
  expect(root.textContent).toContain("在跑");
  expect(root.textContent).toContain("CI 进行中");
  expect(root.textContent).not.toContain("等 CI");
  expect(calls.every(c => c.method === "GET")).toBe(true);
});

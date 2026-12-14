// W4 组件冒烟（happy-dom）：PR 页。merge / approve / 忽略第一次点只出页内确认、不打接口；确认后才 POST，失败把服务端原话摆出来。
// 和 new/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，verify.sh 里在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

let mergeReply: { status: number; body: unknown } = { status: 400, body: { ok: false, msg: "Pull request is not mergeable: required status check \"ci\" is failing" } };
const DETAIL = {
  repo: "owner/repo", number: 1, title: "fixture PR", body: "改了 **登录**", author: "someone", branch: "feat/x", baseBranch: "main", additions: 3, deletions: 1,
  mergeable: "MERGEABLE", reviewDecision: "REVIEW_REQUIRED", checks: [{ name: "ci", state: "SUCCESS" }, { name: "lint", state: "FAILURE" }],
  files: [{ path: "src/a.ts", additions: 3, deletions: 1 }], comments: [{ author: "rev", body: "看一下这里", at: "2026-11-04T01:00:00Z" }], url: "https://github.com/owner/repo/pull/1",
};

const { h, render, act, mount, until, sleep, btnByText: btn, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=work&item=pr%3Aowner%2Frepo%231",
  routes: {
    "/api/gh/pr": DETAIL,
    "/api/gh/prs": [{ repo: "owner/repo", number: 1, title: "fixture PR", author: "someone", updatedAt: "2026-11-04T00:00:00Z", bucket: "review", ignored: false }],
    "/api/gh/pr/diff": { ok: true, text: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n" },
    "/api/gh/pr/act": ({ body }: { body: any }) => (body?.action === "merge" ? jsonRes(mergeReply.body, mergeReply.status) : { ok: true, msg: "已 Approve" }),
    "/api/gh/pr/ignore": { ok: true, msg: "已忽略（不再提醒）" },
    "/api/work/items": { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" },
  },
});

const acts = () => calls.filter((c) => c.url === "/api/gh/pr/act" || c.url === "/api/gh/pr/ignore");

test("PR 页：详情铺开（标题 / 分支 / 评审结论 / 检查 / 评论）", async () => {
  const { PrPane } = await import("./PrPane.tsx");
  const root = await mount(h(PrPane, { itemId: "pr:owner/repo#1" }));
  await until(() => root.querySelector(".nx-item-title")?.textContent === "fixture PR");
  expect(root.querySelector(".nx-item-title")?.textContent).toBe("fixture PR");
  expect(root.querySelector(".nx-item-sub")?.textContent).toContain("feat/x → main");
  expect(root.querySelector(".nx-status")?.textContent).toContain("1 项检查失败");
  expect([...root.querySelectorAll(".nx-pr-tag")].map((x) => x.textContent)).toContain("需要 Review");
  expect(root.querySelector(".nx-pr-comment")?.textContent).toContain("看一下这里");
  // diff 点了才拉，按文件切
  await act(async () => { btn(root, "看 Diff")!.click(); await sleep(20); });
  expect([...root.querySelectorAll(".nx-pr-file .nx-pr-path")].map((x) => x.textContent)).toEqual(["src/a.ts"]);
  expect(root.querySelector('.nx-pr-l[data-k="add"]')?.textContent?.trim()).toBe("+new");
  render(null, root);
});

test("merge 前必须确认：第一次点只出确认、不打接口；确认后才 POST；失败摆服务端原话", async () => {
  const { PrPane } = await import("./PrPane.tsx");
  const root = await mount(h(PrPane, { itemId: "pr:owner/repo#1" }));
  await act(async () => { await sleep(30); });
  calls.length = 0;
  await act(async () => { btn(root, "Merge (squash)")!.click(); await sleep(10); });
  expect(acts()).toEqual([]);
  expect(root.querySelector('.nx-confirm[data-kind="merge"]')).not.toBeNull();
  // 取消：确认框收起，仍然没打接口
  await act(async () => { btn(root.querySelector(".nx-confirm")!, "取消")!.click(); await sleep(10); });
  expect(root.querySelector(".nx-confirm")).toBeNull();
  expect(acts()).toEqual([]);
  // 再点 → 确认 → 打 merge；服务端拒（400）→ 原话摆在页上，不显示「已合并」
  await act(async () => { btn(root, "Merge (squash)")!.click(); await sleep(10); });
  await act(async () => { (root.querySelector('.nx-confirm [data-go="merge"]') as HTMLButtonElement).click(); await sleep(30); });
  expect(acts().map((c) => c.body)).toEqual([{ repo: "owner/repo", num: 1, action: "merge" }]);
  expect(root.querySelector(".nx-pr-err[role=status]")?.textContent).toContain("required status check");
  expect(root.textContent).not.toContain("PR 已合并");
  // 服务端放行 → 页面换成「已合并」
  mergeReply = { status: 200, body: { ok: true, msg: "已合并（squash）" } };
  await act(async () => { btn(root, "Merge (squash)")!.click(); await sleep(10); });
  await act(async () => { (root.querySelector('.nx-confirm [data-go="merge"]') as HTMLButtonElement).click(); await sleep(30); });
  expect(root.textContent).toContain("PR 已合并");
  render(null, root);
});

test("approve / 忽略同样先确认", async () => {
  const { PrPane } = await import("./PrPane.tsx");
  const root = await mount(h(PrPane, { itemId: "pr:owner/repo#1" }));
  await act(async () => { await sleep(30); });
  calls.length = 0;
  await act(async () => { btn(root, "Approve")!.click(); await sleep(10); });
  expect(acts()).toEqual([]);
  await act(async () => { (root.querySelector('.nx-confirm [data-go="approve"]') as HTMLButtonElement).click(); await sleep(30); });
  expect(acts().map((c) => c.body.action)).toEqual(["approve"]);
  calls.length = 0;
  await act(async () => { btn(root, "忽略此 PR")!.click(); await sleep(10); });
  expect(acts()).toEqual([]);
  await act(async () => { (root.querySelector('.nx-confirm [data-go="ignore"]') as HTMLButtonElement).click(); await sleep(30); });
  expect(acts().map((c) => [c.url, c.body])).toEqual([["/api/gh/pr/ignore", { repo: "owner/repo", num: 1, ignore: true }]]);
  expect(root.textContent).toContain("PR 已忽略");
  render(null, root);
});

import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { Comparison, Comparisons } from "./comparison.ts";

const { h, mount, until, click, inputValue, btnByText, calls, setFetch } = useDomHarness({
  cleanupEach: true, url: "http://127.0.0.1:4517/?tab=today&todayView=board",
});
const path = "/api/today/comparisons";
const task = (): Comparison => ({
  id: "dual", dir: "/src", base: "ab".repeat(20), check: "bun test", prompt: "修改时区\n补回归测试", createdAt: Date.now(),
  sides: [
    { provider: "codex", state: "failed", taskId: "bad", error: "启动失败", checkStatus: "unknown", revision: "bad" },
    { provider: "claude", state: "done", taskId: "good", branch: "test/b", revision: "rev-1", files: ["src/time.ts"], fileCount: 102, added: 12,
      removed: 2, elapsedMs: 12450, tokens: 1000, costUsd: 0, checkStatus: "failed", checkDetail: "test/time.ts:42" },
  ],
});
const list = (items: Comparison[]): Comparisons => ({ ok: true, items, blocked: "", providers: ["claude", "codex"], checks: ["bun test", "./verify.sh"] });
const queue = { revision: 0, items: [], paused: true, limit: 2 };

test("对比按需加载，手动选择两个不同引擎，提交失败保留需求和幂等键", async () => {
  const { BoardTools } = await import("./BoardTools.tsx");
  const data = list([]), start = calls.length;
  const reqs = () => calls.slice(start).filter((c) => c.path === path);
  const writes = () => reqs().filter((c) => c.method === "POST").map((c) => c.body);
  setFetch((r) => {
    if (r.path !== path) return queue;
    if (r.method === "GET") return data;
    if (writes().length === 1) throw new Error("中断");
    data.items.push(task());
    return { ok: true, id: "dual" };
  });
  const root = await mount(h(BoardTools, { openTask: () => {} }));
  expect(reqs()).toHaveLength(0);
  await click(btnByText(root, "＋ 双方案对比"));
  const btn = (text: string) => btnByText(root, text);
  await until(() => btn("开始对比"));
  const [a, b, check] = root.querySelectorAll(".nx-cmp-fields select");
  expect((check as HTMLSelectElement).value).toBe("./verify.sh");
  await inputValue(root.querySelector(".nx-cmp-dir"), " /src ");
  await inputValue(root.querySelector("textarea"), task().prompt);
  await inputValue(a, "codex");
  await inputValue(b, "codex");
  expect(btn("开始对比")?.disabled).toBe(true);
  await inputValue(b, "claude");
  await inputValue(check, "bun test");
  expect(writes()).toHaveLength(0);
  await click(btn("开始对比"));
  expect(root.querySelector("textarea")?.value).toBe(task().prompt);
  expect(root.textContent).toContain("中断");
  await click(btn("开始对比"));
  expect(writes()).toHaveLength(2);
  expect(writes()[0]).toEqual(writes()[1]);
  expect(writes()[0]).toEqual({ action: "create", prompt: task().prompt, dir: "/src", providers: ["codex", "claude"],
    check: "bun test", clientMutationId: expect.any(String) });
  expect(root.querySelectorAll("[data-side]")).toHaveLength(2);
  for (const value of ["启动失败", "检查失败", "test/time.ts:42", "12.4 秒", "1,000 tokens", "USD 0", "+12 −2", "102 个文件", "仅列前 1 个文件", "src/time.ts"]) {
    expect(root.textContent).toContain(value);
  }
  expect(btn("选 A 评审")).toBeUndefined();
  expect(btn("选 B 评审")).toBeDefined();
});

test("回查历史和查看差异均不写。刷新后旧选择失效，确认只提交所选任务和版本，不触发交付", async () => {
  const { CompareRuns } = await import("./CompareRuns.tsx");
  const item = task(), start = calls.length;
  const other = { ...task(), id: "old", prompt: "旧需求", pickedTaskId: "bad", pickedAt: Date.now() };
  const writes = () => calls.slice(start).filter((c) => c.method !== "GET");
  const visits: string[][] = [];
  let offline = false;
  setFetch((r) => {
    if (offline) return jsonRes({ ok: false, msg: "已断开" }, 503);
    if (r.method === "GET") return list([item, other]);
    item.pickedTaskId = r.body.taskId;
    item.pickedAt = Date.now();
    return { ok: true, id: item.id };
  });
  const root = await mount(h(CompareRuns, {
    open: true, backId: other.id, openTask: (_el: HTMLButtonElement, id: string, drawer?: string) => visits.push([id, drawer || ""]),
  }));
  const btn = (text: string) => btnByText(root, text);
  const has = (text: string) => root.textContent?.includes(text);
  await until(() => has("保留初选 A"));
  await inputValue(root.querySelector(".nx-cmp-history"), item.id);
  const b = root.querySelector('[data-side="B"]')!;
  await click(btnByText(b, "看改动"));
  await click(btnByText(b, "打开会话"));
  expect(visits).toEqual([["good", "changes"], ["good", ""]]);
  expect(history.state.comparison).toBe(item.id);
  history.replaceState(null, "");
  await click(btn("选 B 评审"));
  expect(has("检查尚未通过")).toBe(true);
  item.sides[1].revision = "rev-2";
  await click(btn("刷新"));
  expect(btn("确认选择 B")).toBeUndefined();
  offline = true;
  await click(btn("刷新"));
  expect(btn("选 B 评审")?.disabled).toBe(true);
  offline = false;
  await click(btn("重试"));
  await click(btn("选 B 评审"));
  expect(writes()).toEqual([]);
  await click(btn("确认选择 B"));
  expect(writes().map((r) => r.body)).toEqual([{ action: "choose", id: "dual", taskId: "good", revision: "rev-2" }]);
  expect(has("改选 B")).toBe(true);
  expect(btn("选 B 评审")).toBeUndefined();
});

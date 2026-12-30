import { expect, test } from "bun:test";
import type { AssistantThreadOrigin, CollaborationView } from "../types.ts";
import { useDomHarness } from "../../test/dom-harness.ts";

let AssistantHistory: typeof import("./Collaboration.tsx").AssistantHistory;
let AssistantThreadBar: typeof import("./Collaboration.tsx").AssistantThreadBar;
let Collaboration: typeof import("./Collaboration.tsx").Collaboration;
const { h, render, act } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=root",
  setup: async () => {
    ({ AssistantHistory, AssistantThreadBar, Collaboration } = await import("./Collaboration.tsx"));
  },
});
const view: CollaborationView = { rootTaskId: "root", lastAt: 1, running: 0, reported: 0, needsAttention: 1, truncated: false, nodes: [
  { id: "root", taskId: "root", parentTaskId: null, depth: 0, title: "修复统计", roleName: "统计 Owner", purpose: "work", state: "ended", summary: "", prUrl: "" },
  { id: "review", taskId: "review", parentTaskId: "root", depth: 1, title: "<img src=x onerror=alert(1)>", roleName: "评审 Owner", purpose: "review", state: "failed", summary: "生产回读失败，尚未验收", prUrl: "javascript:alert(1)" },
] };

test("协作面板展开失败回报，标题按文本展示，原生按钮可跳转子事项", async () => {
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Collaboration, { view, selected: "root" }), root));
  expect(root.textContent).toContain("本轮已结束"); expect(root.textContent).toContain("未办成"); expect(root.textContent).toContain("尚未验收");
  expect(root.querySelector("details")?.open).toBe(true); expect(root.querySelector("img")).toBeNull(); expect(root.querySelector("a")).toBeNull();
  await act(() => (root.querySelector("button") as HTMLButtonElement).click());
  expect(new URLSearchParams(location.search).get("item")).toBe("review");
  await act(() => render(null, root)); root.remove();
});

test("没有协作时不增加面板；有界截断明确提示", async () => {
  const root = document.createElement("div");
  await act(() => render(h(Collaboration, { view: null, selected: "root" }), root)); expect(root.innerHTML).toBe("");
  await act(() => render(h(Collaboration, { view: { ...view, truncated: true }, selected: "root" }), root)); expect(root.textContent).toContain("前 33 项");
  await act(() => render(null, root));
});

test("无异常且子任务已回报时：折叠态仍统计已回报数并直接露出子任务与主事项直达芯片", async () => {
  const reportedView: CollaborationView = {
    rootTaskId: "root", lastAt: 2, running: 1, reported: 1, needsAttention: 0, truncated: false,
    nodes: [
      { id: "root", taskId: "root", parentTaskId: null, depth: 0, title: "调研多角色协作方案", roleName: "ownward Owner", purpose: "work", state: "running", summary: "", prUrl: "" },
      { id: "sub-1", taskId: "sub-1", parentTaskId: "root", depth: 1, title: "设计运行洞察看板方案", roleName: "public Owner", purpose: "research", state: "reported", summary: "完整调研方案", prUrl: "" },
    ],
  };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(Collaboration, { view: reportedView, selected: "root" }), root));
  expect(root.querySelector("details")?.open).toBe(false);
  expect(root.textContent).toContain("子任务 · 1");
  expect(root.textContent).toContain("1 项已回报");
  expect(root.textContent).not.toContain("0 项需处理");
  const childChip = root.querySelector<HTMLButtonElement>(".nx-collaboration-chip")!;
  expect(childChip).not.toBeNull();
  expect(childChip.textContent).toContain("设计运行洞察看板方案");
  await act(() => childChip.click());
  expect(new URLSearchParams(location.search).get("item")).toBe("sub-1");

  // 切到子任务视角时露出「主事项」返回芯片
  await act(() => render(h(Collaboration, { view: reportedView, selected: "sub-1" }), root));
  const backChip = root.querySelector<HTMLButtonElement>('.nx-collaboration-chip[data-root="true"]')!;
  expect(backChip).not.toBeNull();
  expect(backChip.textContent).toContain("主事项");
  await act(() => backChip.click());
  expect(new URLSearchParams(location.search).get("item")).toBe("root");
  await act(() => render(null, root)); root.remove();
});

test("AssistantThreadBar：在子任务详情展示「← 协调会话」事卡回跳入口及同轮兄弟任务切换芯片", async () => {
  const origin: AssistantThreadOrigin = {
    id: "as:mxkjlpvh-kze7h",
    threadId: "mxkjlpvh-kze7h",
    title: "🧹 Git 清理提醒：4 个仓库未提交/未推送",
    headline: "🧹 Git 清理提醒：4 个仓库未提交/未推送",
    siblings: [
      { taskId: "20261213-jfws", title: "看下四个仓库", headline: "核查仓库遗留状态", roleName: "ownward Owner", project: "internal", column: "done" },
      { taskId: "20261213-ui3e", title: "看下四个仓库", headline: "核查本地改动与分支", roleName: "ERP Owner", project: "erp", column: "running" },
      { taskId: "20261213-adaw", title: "看下四个仓库", headline: "核查分支与文件清理条件", roleName: "Billing Owner", project: "billing", column: "needs-you", failed: true },
    ],
  };
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantThreadBar, { origin, selected: "20261213-jfws" }), root));

  const parentBtn = root.querySelector<HTMLButtonElement>('[data-act="open-assistant-thread"]')!;
  expect(parentBtn).not.toBeNull();
  expect(parentBtn.textContent).toContain("协调会话");
  expect(parentBtn.textContent).toContain("Git 清理提醒");

  const sibBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-act="open-assistant-sibling"]')];
  expect(sibBtns.map((b) => b.dataset.taskId)).toEqual(["20261213-ui3e", "20261213-adaw"]);
  expect(sibBtns[0]?.dataset.state).toBe("running");
  expect(sibBtns[1]?.dataset.state).toBe("failed");

  await act(() => sibBtns[0]!.click());
  expect(new URLSearchParams(location.search).get("item")).toBe("20261213-ui3e");

  await act(() => parentBtn.click());
  expect(new URLSearchParams(location.search).get("item")).toBe("as:mxkjlpvh-kze7h");
  await act(() => render(null, root)); root.remove();
});

test("接手前文保持对话顺序，只显示文字，不激活历史操作或引用", async () => {
  const root = document.createElement("div");
  const origin: AssistantThreadOrigin = { id: "as:a", threadId: "a", title: "", headline: "", siblings: [], history: [
    { role: "user", text: "先讨论", ts: "2026-12-29T03:00:00Z" },
    { role: "assistant", text: "<img src=x>按需派发", ts: "2026-12-29T03:01:00Z" },
    { role: "user", text: "动手", ts: "2026-12-29T03:02:00Z" },
  ] };
  await act(() => render(h(AssistantHistory, { origin, agent: "项目负责人" }), root));
  expect([...root.querySelectorAll(".nx-msg-text")].map(e => e.textContent)).toEqual(["先讨论", "<img src=x>按需派发", "动手"]);
  expect(root.querySelector(".nx-divider")?.textContent).toContain("由 项目负责人 接手");
  expect(root.querySelector(".nx-msg-text img,button,a,[data-mi]")).toBeNull();
  await act(() => render(h(AssistantHistory, { origin: null, agent: "项目负责人" }), root));
  expect(root.innerHTML).toBe("");
  await act(() => render(null, root));
});

import { afterAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { CollaborationView } from "../types.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=root" });
const global = globalThis as any, saved: Record<string, unknown> = {};
for (const key of ["window", "document", "location", "history", "navigator", "localStorage", "HTMLElement", "Element", "Node", "Text", "Event", "MouseEvent", "CustomEvent", "addEventListener", "removeEventListener", "dispatchEvent"]) {
  saved[key] = global[key]; const value = (win as any)[key]; global[key] = typeof value === "function" && /^[a-z]/.test(key) ? value.bind(win) : value;
}
afterAll(() => { for (const key of Object.keys(saved)) global[key] = saved[key]; win.close(); });
const { h, render } = await import("preact"), { act } = await import("preact/test-utils");
const { Collaboration } = await import("./Collaboration.tsx");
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

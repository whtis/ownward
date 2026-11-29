import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=assistant" });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLButtonElement", "Element", "Node", "Text", "Event", "MouseEvent", "SVGElement",
];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
});

test("TopicCard renders concise multi-role digest, expands dual-brain debate and worker verification, and navigates on click", async () => {
  const { workItems } = await import("../state/work.ts");
  const { TopicCard } = await import("./TopicCard.tsx");
  workItems.value = {
    items: [
      { id: "w-prod", kind: "task", column: "done", title: "产品评审结论", headline: "产品评审结论", who: { roleId: "prod", roleName: "产品设计", project: "ownward" }, pending: 0, nodes: [], reason: "", conclusion: "选路线 3", lastAt: 100, seen: false, fresh: true, acts: ["seen"], links: { sessionId: "w-prod" } },
      { id: "w-eng", kind: "task", column: "running", title: "前端收敛实现", headline: "前端收敛实现", who: { roleId: "eng", roleName: "前端工程", project: "ownward" }, pending: 0, nodes: [], reason: "", conclusion: "", lastAt: 110, seen: false, fresh: false, acts: [], links: { sessionId: "w-eng" } },
    ],
    columns: { "needs-you": 0, running: 1, done: 1 },
    generatedAt: "",
  };

  const opened: string[] = [];
  const root = document.createElement("div");
  document.body.appendChild(root);

  await act(() => {
    render(h(TopicCard, {
      topic: {
        id: "tp-ui001",
        title: "工作台改版",
        goal: "收敛 V4 窄轨与角色体验",
        status: "open",
        masterTaskId: "m-lead",
        masterRoleId: "owner",
        workerTaskIds: ["w-prod", "w-eng"],
        summary: "已完成产品对撞，工程实现推进中",
        debates: [{
          id: "db-1",
          question: "要不要回顶栏？",
          verdict: "revise",
          criticEngine: "codex/gpt-6.2-astra",
          risks: ["256px 全局宽栏在多目录页造成双宽栏挤压"],
          improvements: ["保留 64px 窄轨，工作库自动收起左栏"],
          finalPlan: "采用路线 3：64px 窄轨基线 + 四处高频体验升级",
          at: "2026-11-29T01:25:00Z",
        }],
        verifications: [{
          taskId: "w-prod",
          passed: true,
          gitClean: true,
          commitsAhead: 1,
          changedFiles: 2,
          notes: [],
          verifiedAt: "2026-11-29T01:30:00Z",
        }],
        updatedAt: "2026-11-29T01:30:00Z",
      },
      roleFallback: "总控 Owner",
      go: (id: string) => opened.push(id),
    }), root);
  });

  const head = root.querySelector(".nx-topic-head")!;
  expect(head.textContent).toContain("工作台改版");
  expect(head.textContent).toMatch(/产品设计 已核验[,，]\s*前端工程 推进中/);
  expect(head.textContent).toContain("推演 · 建议修订");
  expect(root.querySelector(".nx-topic-body")).toBeNull();

  await act(() => (head as HTMLElement).click());
  expect(root.querySelector(".nx-topic-body")?.textContent).toContain("采用路线 3：64px 窄轨基线 + 四处高频体验升级");
  expect(root.querySelector(".nx-topic-body")?.textContent).toContain("核验通过");

  const rows = [...root.querySelectorAll(".nx-topic-row")];
  expect(rows).toHaveLength(3);
  await act(() => (rows[1] as HTMLElement).click());
  expect(opened).toEqual(["w-prod"]);

  render(null, root);
  root.remove();
});

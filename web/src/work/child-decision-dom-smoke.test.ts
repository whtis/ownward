import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { CollaborationView, DecisionView } from "../types.ts";

let Collaboration: typeof import("./Collaboration.tsx").Collaboration;
let decisions: typeof import("../state/decisions.ts");
let pending: DecisionView[] = [], beforeSubmit: DecisionView | undefined, conflict = false;
const { act, calls, click, h, inputValue, mount, pressKey, render, settle } = useDomHarness({
  cleanupEach: true,
  url: "http://127.0.0.1:4517/?tab=work&item=as:t",
  setup: async () => {
    ({ Collaboration } = await import("./Collaboration.tsx"));
    decisions = await import("../state/decisions.ts");
  },
  fetch: ({ method, path }) => {
    if (path === "/api/decisions") return pending;
    if (path.startsWith("/api/decisions/")) {
      const id = decodeURIComponent(path.slice("/api/decisions/".length));
      const d = pending.find((entry) => entry.id === id);
      if (!d) return jsonRes({ msg: "不存在" }, 404);
      if (method === "GET") return beforeSubmit || d;
      pending = pending.filter((entry) => entry.id !== id);
      if (conflict) return jsonRes({ errorCode: "DECISION_ALREADY_SETTLED", decision: { ...d, state: "decided", outcome: { via: "mobile", choice: "answer" } } }, 409);
      return { ok: true };
    }
    return {};
  },
});
const t = "as:t";
const view: CollaborationView = {
  rootTaskId: t, running: 2, reported: 1, needsAttention: 0, truncated: false, lastAt: 5,
  nodes: ["A", "B", "C"].map((id) => ({
    taskId: id, id, depth: 1, parentTaskId: t, roleName: "角色" + id, purpose: "work", title: "任务" + id,
    state: id === "B" ? "reported" : "running", summary: id === "B" ? "已验证 B" : "", prUrl: "",
  })),
};
function question(taskId: string, requestId = "q1"): DecisionView {
  return {
    id: taskId + ":" + requestId, taskId, sessionId: taskId, requestId, runId: "run1", kind: "question", state: "pending", policy: null,
    requestedAt: "2026-12-25T07:01:00Z", subject: { toolName: "AskUserQuestion", brief: "确认", question: taskId + " 的问题 " + requestId },
  };
}
const posts = () => calls.filter((c) => c.method === "POST");
async function start(...rows: DecisionView[]) {
  pending = rows;
  beforeSubmit = undefined;
  conflict = false;
  calls.length = 0;
  decisions.cardPhases.value = {};
  decisions.pendingDecisions.value = rows;
  return mount(h(Collaboration, { selected: t, view }));
}

test("A 待答、B 可取回报告、C 等评审；新增 C 的问题立即优先且不触发提交", async () => {
  const { workItems } = await import("../state/work.ts");
  const old = workItems.value;
  try {
    workItems.value = { generatedAt: "", columns: { "needs-you": 1, done: 2, running: 0 }, items: [
      { id: "C", prTracking: [{ repo: "o/r", number: "7", state: "review", checkedAt: Date.now() }] } as any,
    ] };
    const root = await start(question("A"));
    const nodes = view.nodes.map(n => n.id === "C" ? { ...n, state: "ended" as const } : n);
    await act(() => render(h(Collaboration, { selected: t, view: { ...view, nodes } }), root));
    expect(root.querySelector(".nx-collaboration-summary")?.textContent).toContain("1 项需处理");
    expect(root.textContent).toContain("已验证 B");
    expect(root.textContent).toContain("等评审");
    expect(root.textContent).toContain("o/r#7");
    await act(() => { decisions.pendingDecisions.value = [question("A"), question("C")]; });
    expect(root.querySelectorAll(".nx-child-request")).toHaveLength(2);
    expect(root.textContent).toContain("C 的问题");
    expect(root.textContent).not.toContain("等评审");
    expect(posts()).toEqual([]);
  } finally { workItems.value = old; }
});

test("同一摘要响应跨端更新；原地回答 A 后只剩 C，C 在手机答完时冲突不误清新请求", async () => {
  const root = await start(question("A"), question("C"), question("other"));
  expect(root.querySelectorAll(".nx-child-request")).toHaveLength(2);
  expect(root.textContent).not.toContain("other 的问题");
  expect(root.textContent).toContain("2 项需处理");
  expect(root.textContent).toContain("已验证 B");
  await click('[data-id="A:q1"]');
  expect(root.querySelector("dialog[open]")?.textContent).toContain("角色A");
  expect(posts()).toHaveLength(0);
  await inputValue(root.querySelector(".nx-dock-answer"), "只改桌面端");
  const submit = root.querySelector<HTMLButtonElement>('[data-act="answer"]')!;
  await act(() => { submit.click(); submit.click(); });
  await settle();
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatchObject({ path: "/api/decisions/A%3Aq1", body: { via: "web", choice: "answer", answer: "只改桌面端" } });
  expect(posts()[0].body.clientMutationId).toBeTruthy();
  expect(root.querySelector("dialog")).toBeNull();
  expect(root.querySelectorAll(".nx-collaboration-summary")).toHaveLength(1);
  expect(root.textContent).toContain("1 项需处理");
  expect(root.textContent).toContain("1 项在办");
  conflict = true;
  await click('[data-id="C:q1"]');
  pending.push(question("C", "q2"));
  await inputValue(root.querySelector(".nx-dock-answer"), "过期回答");
  await click('[data-act="answer"]');
  expect(posts().map((c) => c.path)).toEqual(["/api/decisions/A%3Aq1", "/api/decisions/C%3Aq1"]);
  expect(root.querySelector("dialog")).toBeNull();
  expect(root.querySelector('[data-id="C:q2"]')).not.toBeNull();
  expect(new URLSearchParams(location.search).get("item")).toBe(t);
});

test("切题与归属变更阻断旧提交；Esc 只关闭，不拒绝；切换父项时关闭弹窗", async () => {
  const a = question("A"), b = question("A", "q2");
  const root = await start(a);
  await click('[data-id="A:q1"]');
  await pressKey("Escape", root.querySelector(".nx-dock-answer"));
  expect(root.querySelector("dialog")).toBeNull();
  await click('[data-id="A:q1"]');
  await inputValue(root.querySelector(".nx-dock-answer"), "旧答案");
  beforeSubmit = { ...a, subject: b.subject };
  await click('[data-act="answer"]');
  expect(root.querySelector("dialog")?.textContent).toContain("请求已更新");
  expect(root.querySelector(".nx-dock-answer")).toBeNull();
  await click("dialog .nx-dialog-x");
  await click('[data-id="A:q1"]');
  await act(() => { decisions.pendingDecisions.value = pending = [b]; });
  expect(root.querySelector("dialog")?.textContent).toContain("请求已更新");
  expect(root.querySelector("dialog")?.textContent).not.toContain("A 的问题 q2");
  await act(() => render(h(Collaboration, { selected: "C", view }), root));
  expect(root.querySelector("dialog, .nx-child-request")).toBeNull();
  expect(posts()).toHaveLength(0);
});

test("子任务审批显示原命令并复用人工选择，提交前核对归属", async () => {
  const d: DecisionView = { ...question("C"), kind: "bash", risky: true, rememberLimit: "none",
    subject: { toolName: "Bash", command: "echo reviewed", brief: "运行检查" } };
  const root = await start(d);
  await click('[data-id="C:q1"]');
  expect(root.querySelector("dialog .nx-dock")?.textContent).toContain("echo reviewed");
  expect(posts()).toHaveLength(0);
  beforeSubmit = { ...d, taskId: "A" };
  await click('dialog [data-act="allow"]');
  expect(posts()).toHaveLength(0);
  expect(root.querySelector("dialog")?.textContent).toContain("请求已更新");
  await click("dialog .nx-dialog-x");
  beforeSubmit = undefined;
  await click('[data-id="C:q1"]');
  await click('dialog [data-act="allow"]');
  expect(posts()).toHaveLength(1);
  expect(posts()[0]).toMatchObject({ path: "/api/decisions/C%3Aq1", body: { via: "web", choice: "allow" } });
});

test("相同请求号换了轮次，父会话不得沿用旧答复", async () => {
  const a = question("A");
  const root = await start(a);
  await click('[data-id="A:q1"]');
  await inputValue(root.querySelector(".nx-dock-answer"), "上一轮的答复");
  beforeSubmit = { ...a, runId: "run2" };
  await pressKey("Enter", root.querySelector(".nx-dock-answer"));
  expect(posts()).toHaveLength(0);
  expect(root.querySelector("dialog")?.textContent).toContain("请求已更新");
});

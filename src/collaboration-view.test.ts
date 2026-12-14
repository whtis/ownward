import { expect, test } from "bun:test";
import { collaborationView, withCollaboration } from "./collaboration-view.ts";
import { workColumns } from "./work-items.ts";
import type { WorkTask } from "./dispatch.ts";
import type { WorkItem } from "./work-items.ts";
import type { MainRequest } from "./agent-mcp.ts";

const task = (id: string, parent?: string): WorkTask => ({ id, task: id, project: "project", projectDir: "/tmp", cwd: "/tmp", startedAt: "2026-11-18T01:00:00Z", status: parent ? "running" : "exited", exitCode: parent ? undefined : 0, mode: "claude-bg", roleName: id, ...(parent ? { delegation: { parentTaskId: parent, rootTaskId: "root", depth: 1, purpose: "review" } } : {}) });
const card = (id: string, column: WorkItem["column"] = "done"): WorkItem => ({ id, kind: "task", title: id, headline: id, column, reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, who: { roleName: id, project: "project" }, links: { sessionId: id }, seen: false, fresh: false, acts: [] });
const request = (taskId?: string): MainRequest => ({ id: "r1", roleId: "reviewer", mainTaskId: "root", kind: "start", text: "检查统计", at: "2026-11-18T01:00:00Z", taskId });

test("父已退出，子仍在跑：父卡等待协作；计数只数父一次", () => {
  const tasks = [task("root"), task("review", "root")], cards = [card("root"), card("review", "running")];
  const view = collaborationView("review", tasks, [request("review")], cards)!;
  expect(view.rootTaskId).toBe("root"); expect(view.nodes.map((n) => n.state)).toEqual(["ended", "running"]);
  const items = withCollaboration(cards, tasks, [request("review")]);
  expect(items[0]).toMatchObject({ column: "running", reason: "等待 1 项协作回报" });
  const detail = collaborationView("root", tasks, [request("review")], items)!;
  expect(detail.running).toBe(1); expect(detail.nodes[0].state).toBe("ended");
  expect(workColumns(items)).toEqual({ "needs-you": 0, running: 1, done: 0 });
  expect(workColumns(items.slice(1))).toEqual({ "needs-you": 0, running: 1, done: 0 });
});

test("退出码0及 done 回报只标本轮结束/已有回报，不报验收或上线", () => {
  const child = { ...task("review", "root"), status: "exited" as const, exitCode: 0 };
  const view = collaborationView("root", [task("root"), child], [{ ...request("review"), outcome: "done", report: "缺当天纪要，两格均未填写" }])!;
  expect(view.nodes[1]).toMatchObject({ state: "reported", summary: "缺当天纪要，两格均未填写" });
});

test("子失败/未知不被父的退出码0遮住；父仍在处理时不强行要求用户接手", () => {
  const child = { ...task("review", "root"), status: "exited" as const, exitCode: 1 };
  expect(withCollaboration([card("root"), card("review")], [task("root"), child], [request("review")])[0]).toMatchObject({ column: "needs-you", failed: true });
  expect(withCollaboration([card("root", "running"), card("review")], [task("root"), child], [request("review")])[0].column).toBe("running");
});

test("聚合后的父卡有子失败标记，但详情保留父自己正在待批准的事实", () => {
  const child = { ...task("review", "root"), status: "exited" as const, exitCode: 1 };
  const tasks = [task("root"), child], requests = [request("review")];
  const cards = [{ ...card("root", "needs-you"), pending: 1 }, { ...card("review", "needs-you"), failed: true as const }];
  const aggregated = withCollaboration(cards, tasks, requests);
  expect(aggregated[0].failed).toBe(true);
  expect(collaborationView("root", tasks, requests, aggregated)!.nodes.map((n) => n.state)).toEqual(["waiting", "failed"]);
});

test("任务丢失/未确认派出仍留可解释节点；不能静默消失", () => {
  const view = collaborationView("root", [task("root")], [request()])!;
  expect(view.nodes[1]).toMatchObject({ taskId: null, state: "missing", parentTaskId: "root" });
  expect(view.needsAttention).toBe(1);
});

test("父已看过之后子失败会重新提示，用户读过聚合结果后可以收起；新回报仍算未读", () => {
  const tasks = [task("root"), { ...task("review", "root"), status: "exited" as const, exitCode: 1 }];
  const cards = [{ ...card("root"), seen: true }, card("review")];
  const first = withCollaboration(cards, tasks, [request("review")], { since: 0, seen: { root: 1 } });
  expect(first[0]).toMatchObject({ column: "needs-you", seen: false }); expect(workColumns(first)["needs-you"]).toBe(1);
  const seen = { since: 0, seen: { root: first[0].lastAt } };
  expect(withCollaboration(cards, tasks, [request("review")], seen)[0]).toMatchObject({ column: "done", seen: true });
  const latest = { ...request("review"), outcome: "done" as const, reportedAt: "2026-11-18T02:00:00Z", report: "已补齐证据" };
  tasks[1] = { ...tasks[1], exitCode: 0 };
  expect(withCollaboration(cards, tasks, [latest], seen)[0]).toMatchObject({ column: "done", seen: false, fresh: true });
});

test("兄弟子任务新动态不会覆写已读子任务的 lastAt 与已读态，根任务同时保留 ownSeen 供侧栏精确展示", () => {
  const root = { ...task("root"), status: "exited" as const, exitCode: 0, endedAt: "2026-11-18T01:00:00Z" };
  const readChild = { ...task("c-read", "root"), status: "exited" as const, exitCode: 0, endedAt: "2026-11-18T01:05:00Z" };
  const newChild = { ...task("c-new", "root"), status: "exited" as const, exitCode: 0, endedAt: "2026-11-18T02:00:00Z" };
  const tRoot = Date.parse("2026-11-18T01:00:00Z");
  const tRead = Date.parse("2026-11-18T01:05:00Z");
  const tNew = Date.parse("2026-11-18T02:00:00Z");
  const cards = [
    { ...card("root"), lastAt: tRoot, seen: true },
    { ...card("c-read"), lastAt: tRead, seen: true },
    { ...card("c-new"), lastAt: tNew, seen: false },
  ];
  const store = { since: 0, seen: { root: tRoot, "c-read": tRead } };
  const out = withCollaboration(cards, [root, readChild, newChild], [], store);
  const byId = Object.fromEntries(out.map((x) => [x.id, x]));
  // 已读子任务保持自身 lastAt 与 seen=true，不被兄弟 c-new 的 02:00 冲回未读
  expect(byId["c-read"]).toMatchObject({ lastAt: tRead, seen: true });
  expect(byId["c-new"]).toMatchObject({ lastAt: tNew, seen: false });
  // 根任务记录自身已读 ownSeen=true，同时聚合整树最新时间
  expect(byId["root"]?.lastAt).toBe(tNew);
  expect(byId["root"]?.collaboration?.ownSeen).toBe(true);
});

test("循环和过量磁盘数据有界，不影响其他事项", () => {
  const many = [task("root"), ...Array.from({ length: 80 }, (_, i) => task(`child-${i}`, "root"))];
  const view = collaborationView("root", many, [])!;
  expect(view.nodes).toHaveLength(33); expect(view.truncated).toBe(true);
  expect(collaborationView("unrelated", [...many, task("unrelated")], [])).toBeNull();
});

test("org-main 主会话不误拼全天派发台账为伪协作树", () => {
  const orgMain: WorkTask = { ...task("org-20261213"), kind: "org-main" };
  const t1 = task("t-1"), t2 = task("t-2");
  const ledger: MainRequest[] = [
    { id: "mreq-1", roleId: "owner-a", mainTaskId: "org-20261213", kind: "start", text: "任务 1", at: "2026-12-13T10:00:00Z", taskId: "t-1" },
    { id: "mreq-2", roleId: "owner-b", mainTaskId: "org-20261213", kind: "start", text: "任务 2", at: "2026-12-13T10:01:00Z", taskId: "t-2" },
  ];
  expect(collaborationView("org-20261213", [orgMain, t1, t2], ledger)).toBeNull();
  expect(collaborationView("t-1", [orgMain, t1, t2], ledger)).toBeNull();
});

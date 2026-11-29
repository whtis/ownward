import { expect, test } from "bun:test";
import { listReps, needsYouCount, needsYouWork } from "./list-model.ts";
import type { WorkItem } from "../types.ts";
const card = (id: string): WorkItem => ({ id, kind: "task", title: id, column: "done", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, who: { roleName: id, project: id }, links: { sessionId: id }, seen: false, fresh: true, acts: [] });
const collaboration = { rootTaskId: "parent", total: 2, running: 0, needsAttention: 0, reported: 1 };
test("工作库聚合主事项；按角色/文本筛选没有父卡时仍显示子事项", () => {
  const items = [{ ...card("parent"), collaboration }, { ...card("child"), collaboration }];
  expect(listReps(items).map((x) => x.id)).toEqual(["parent"]);
  expect(listReps(items, (x) => x.id === "child").map((x) => x.id)).toEqual(["child"]);
  expect(listReps(items.slice(1)).map((x) => x.id)).toEqual(["child"]);
});
test("子事项的真实审批归入主事项徽标，仍保留子事项Decision身份", () => {
  const items = [{ ...card("parent"), column: "needs-you" as const, collaboration }, { ...card("child"), column: "needs-you" as const, collaboration }];
  const decisions = [{ id: "approval-child", taskId: "child", sessionId: "child", state: "pending", kind: "tool", requestedAt: "2026-11-18T01:00:00Z" }] as any;
  expect(needsYouCount(items, decisions)).toBe(1);
  expect(needsYouWork(items, decisions)[0]).toMatchObject({ sid: "parent", item: { id: "parent" }, decision: { id: "approval-child", taskId: "child" } });
});

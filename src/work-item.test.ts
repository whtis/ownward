// 看板详情：只读投影任务字段并截断长文本
import { describe, expect, test } from "bun:test";
import { workItemView } from "./work-item.ts";
import type { WorkTask } from "./dispatch.ts";

const base = { id: "t1", project: "erp", projectDir: "/r", cwd: "/w", task: "给客户列表加分页\n前端也要改", status: "running", startedAt: "2026-11-03T01:00:00Z", roleName: "ERP", roleId: "erp" } as unknown as WorkTask;

describe("看板详情", () => {
  test("投影标题、角色、结论并截断过长正文", () => {
    const v = workItemView(base, { finalText: "做完了", pending: 1, turn: "running" });
    expect(v).toMatchObject({ id: "t1", title: "给客户列表加分页", roleName: "ERP", final: "做完了", pending: 1, turn: "running" });
    expect(workItemView({ ...base, task: "x".repeat(9000) } as unknown as WorkTask, {}).task.length).toBe(8001);
  });
});

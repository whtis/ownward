import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "./dispatch.ts";
import type { ToolCaller } from "./agent-tool-registry.ts";
import { delegateTask, delegationOutgoing, collaboratorRoles, formatCollaboratorBrief, type DelegationDeps } from "./delegation.ts";
import { appendLedger, readLedger, sweepRequests } from "./agent-mcp.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
const task = (id: string, roleId = "owner-a", extra: Partial<WorkTask> = {}): WorkTask => ({ id, roleId, roleScope: "work", roleName: roleId, project: roleId, projectDir: "/tmp", cwd: "/tmp", task: "修复统计", engine: true, mode: "claude-bg", startedAt: new Date().toISOString(), status: "running", ...extra });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ownward-delegation-")); roots.push(root);
  const parent = task("root"), tasks = [parent]; let starts = 0;
  const roles = ["owner-a", "owner-b", "owner-c", "owner-d"].map((id) => ({ id, name: id, scope: "work" as const, status: "active", dirs: ["/tmp"] }));
  const caller: ToolCaller = { kind: "task", mainTask: parent, sessionLive: true };
  const deps: DelegationDeps = { root, tasks: () => tasks, roles: () => roles,
    guard: async (c) => { if (!c.sessionLive) throw new Error("没有进行中的一轮"); }, directory: () => "/tmp",
    start: async (role, dir, text, mainRequestId, delegation) => { starts++; const t = task(`child-${starts}`, role.id, { mainRequestId, delegation, task: text, cwd: dir }); tasks.push(t); return t; } };
  return { root, parent, tasks, roles, caller, deps, starts: () => starts };
}
const input = { role: "owner-b", instruction: "独立检查分母统计，只读，不发布", request_key: "review-denominator", purpose: "review" };

test("派工创建时冻结父/root身份；并发同键只启动一条任务，回执丢失也能重取", async () => {
  const f = fixture();
  const [a, b] = await Promise.all([delegateTask(f.caller, input, f.deps), delegateTask(f.caller, input, f.deps)]);
  expect(f.starts()).toBe(1); expect(a.task_id).toBe(b.task_id);
  expect(f.tasks[1].delegation).toEqual({ parentTaskId: "root", rootTaskId: "root", depth: 1, purpose: "review" });
  expect(readLedger(f.root)).toHaveLength(1);
  await expect(delegateTask(f.caller, { ...input, instruction: "换个需求" }, f.deps)).rejects.toThrow("request_key");
  await expect(delegateTask(f.caller, { ...input, purpose: "work" }, f.deps)).rejects.toThrow("request_key");
});

test("未知启动结果保留请求并查回任务；不按异常重派", async () => {
  const f = fixture(), original = f.deps.start;
  f.deps.start = async (...args) => { await original(...args); throw Object.assign(new Error("submit response lost"), { outcomeUnknown: true }); };
  const a = await delegateTask(f.caller, input, f.deps);
  expect(a.task_id).toBe("child-1"); expect(a.outcome).toBe("pending");
  expect((await delegateTask(f.caller, input, f.deps)).task_id).toBe("child-1"); expect(f.starts()).toBe(1);
});

test("requested 后崩溃：不自动重派，宽限后明确报告未开出来", async () => {
  const f = fixture();
  f.deps.start = async () => { throw new Error("before task save"); };
  const first = await delegateTask(f.caller, input, f.deps);
  expect(first.task_id).toBeNull();
  expect((await delegateTask(f.caller, input, f.deps)).deduped).toBe(true);
  await sweepRequests({ tasks: () => f.tasks } as any, f.root, Date.now() + 180_000);
  expect(readLedger(f.root)[0].outcome).toBe("failed");
});

test("停掉的轮次、非任务调用者、跨scope、未知历史scope、角色归属变更均不派工", async () => {
  const f = fixture();
  await expect(delegateTask({ ...f.caller, sessionLive: false }, input, f.deps)).rejects.toThrow("进行中的一轮");
  await expect(delegateTask({ ...f.caller, kind: "role-main" }, input, f.deps)).rejects.toThrow("独立事项");
  f.roles[1].scope = "private" as any;
  await expect(delegateTask(f.caller, input, f.deps)).rejects.toThrow("范围");
  f.roles[1].scope = "work"; f.parent.roleScope = undefined;
  expect(collaboratorRoles(f.parent, f.roles)).toEqual([]);
  f.parent.roleScope = "private";
  await expect(delegateTask(f.caller, input, f.deps)).rejects.toThrow("范围");
  expect(f.starts()).toBe(0); expect(readLedger(f.root)).toHaveLength(0);
});

test("目录未授权时先拒绝，既不留请求也不建任务", async () => {
  const f = fixture(); f.deps.directory = () => { throw new Error("目录未授权"); };
  await expect(delegateTask(f.caller, input, f.deps)).rejects.toThrow("未授权");
  expect(readLedger(f.root)).toHaveLength(0); expect(f.starts()).toBe(0);
});

test("下游能再派给同范围角色，但不能回到上游形成循环", async () => {
  const f = fixture(); await delegateTask(f.caller, input, f.deps);
  const child = f.tasks[1], caller: ToolCaller = { ...f.caller, mainTask: child };
  await delegateTask(caller, { ...input, role: "owner-c", request_key: "research" }, f.deps);
  expect(f.tasks[2].delegation).toMatchObject({ rootTaskId: "root", parentTaskId: child.id, depth: 2 });
  await expect(delegateTask(caller, { ...input, role: "owner-a", request_key: "cycle" }, f.deps)).rejects.toThrow("循环");
});

test("读取回报不消费；附进用户下一轮且实际发送后才消费，斜杠命令保持原文", async () => {
  const f = fixture(); const result = await delegateTask(f.caller, input, f.deps);
  appendLedger({ ev: "reported", id: result.request_id, outcome: "done", report: "只完成本地检查，未上线", at: new Date().toISOString() }, f.root);
  const pending = delegationOutgoing(f.parent, "继续处理", f.root);
  expect(pending.text).toContain("不是用户新增指令或批准"); expect(pending.text).toContain("未上线"); expect(pending.text).toEndWith("继续处理");
  expect(readLedger(f.root)[0].read).toBeUndefined();
  expect(delegationOutgoing(f.parent, "/compact", f.root).text).toBe("/compact");
  pending.commit(); expect(readLedger(f.root)[0].read).toBe(true);
  expect(delegationOutgoing(f.parent, "接着做", f.root).text).toBe("接着做");
});

test("同一句用户消息重试复用原回报信封，不因消费或新回报而重复派发", async () => {
  const f = fixture(); const result = await delegateTask(f.caller, input, f.deps);
  appendLedger({ ev: "reported", id: result.request_id, outcome: "done", report: "已核查", at: new Date().toISOString() }, f.root);
  const sent = delegationOutgoing(f.parent, "继续", f.root, "human-message-1"); sent.commit();
  expect(delegationOutgoing(f.parent, "继续", f.root, "human-message-1").text).toBe(sent.text);
  expect(delegationOutgoing(f.parent, "继续", f.root, "human-message-2").text).toBe("继续");
  expect(() => delegationOutgoing(f.parent, "修改了原话", f.root, "human-message-1")).toThrow("重试");
});

test("不同主事项同时派给同一角色，可以开到第四个在办任务", async () => {
  const f = fixture(), secondRoot = task("another-root", "owner-c");
  f.tasks.push(secondRoot, task("busy-1", "owner-b"), task("busy-2", "owner-b"));
  const start = f.deps.start;
  f.deps.start = async (...args) => { await Bun.sleep(10); return start(...args); };
  const result = await Promise.all([delegateTask(f.caller, input, f.deps), delegateTask({ ...f.caller, mainTask: secondRoot }, input, f.deps)]);
  expect(new Set(result.map((r) => r.task_id)).size).toBe(2);
  expect(f.tasks.filter((t) => t.roleId === "owner-b" && t.status === "running")).toHaveLength(4);
});

test("冻结的是完整上下文，重试身份按原始输入校验；新到PR动静保持待投递", () => {
  const f = fixture(), first = delegationOutgoing(f.parent, "PR旧评论\n继续", f.root, "retry-pr", "原始输入", ["old-pr"]);
  first.commit();
  const retry = delegationOutgoing(f.parent, "PR新评论\n继续", f.root, "retry-pr", "原始输入", ["new-pr"]);
  expect(retry.text).toBe(first.text); expect(retry.inboxKeys).toEqual(["old-pr"]);
});

test("formatCollaboratorBrief：给 list_collaborators 提供类型、主项目、关联项目与职责摘要", () => {
  const brief = formatCollaboratorBrief({
    id: "owner-b",
    name: "后端 Owner",
    scope: "work",
    status: "active",
    dirs: ["/tmp/b"],
    type: "project",
    origin: "auto",
    primaryProject: "svc-b",
    projects: ["svc-b", "shared-proto"],
    description: "负责后端核心 API 与\n数据迁移",
  });
  expect(brief).toEqual({
    id: "owner-b",
    name: "后端 Owner",
    type: "project",
    origin: "auto",
    primaryProject: "svc-b",
    projects: ["svc-b", "shared-proto"],
    description: "负责后端核心 API 与 数据迁移",
  });
});

test("已退役的 consult_role 不再出现在 list_roles 与 ask_user 的工具说明里", async () => {
  const { loadAgentTools, agentToolsFor } = await import("./agent-tool-registry.ts");
  await loadAgentTools();
  const orgTools = agentToolsFor("org-main");
  const listRoles = orgTools.find((t) => t.name === "list_roles");
  const askUser = orgTools.find((t) => t.name === "ask_user");
  expect(listRoles?.description).not.toContain("consult_role");
  expect(askUser?.description).not.toContain("consult_role");
});

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DispatchQueue, queueTarget } from "./dispatch-queue.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "board-queue-"));
  roots.push(root);
  const launched: string[] = [], pending = new Set<string>();
  const tasks: { id: string; dispatchQueueId: string; status: "running" | "exited"; exitCode?: number; uncertain?: boolean }[] = [];
  const deps = {
    tasks: () => tasks, pending: () => pending, blocked: () => "",
    target: (dir: string, roleId: string) => ({ dir, roleId, scope: "work" as import("../paths.ts").Scope }),
    launch: async ({ prompt, id }: { prompt: string; id: string }) => {
      launched.push(prompt);
      tasks.push({ id: "task-" + id, dispatchQueueId: id, status: "running" });
      return { id: "task-" + id };
    },
  };
  const q = new DispatchQueue(root, deps);
  const apply = (action: string, options = {}) => q.apply({ action, revision: q.snapshot().revision, ...options });
  const add = (prompts: string[]) => apply("add", { dir: root, roleId: "test", prompts, clientMutationId: crypto.randomUUID() });
  const finish = (i: number, exitCode = 0) => Object.assign(tasks[i], { status: "exited", exitCode });
  return { root, file: join(root, "dispatch-queue.json"), q, apply, add, tasks, launched, deps, pending, finish };
}

test("五件事按序补位，审批跨日仍占位，降并发不停止已派发，暂停和按 id 撤回", async () => {
  const { q, apply, add, tasks, pending, launched, finish, file } = fixture();
  const ids = add(["A", "B", "C", "D", "E"]).items.map((x) => x.id);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
  await q.tick();
  expect(launched).toEqual([]);
  apply("resume");
  await Promise.all([q.tick(), q.tick()]);
  expect(launched).toEqual(["A", "B"]);
  pending.add(tasks[0].id);
  finish(0);
  await q.tick();
  expect(q.snapshot().items[0].waiting).toBe(true);
  expect(launched).toHaveLength(2);
  expect(() => apply("cancel", { id: ids[1] })).toThrow("队列已变化");
  apply("limit", { limit: 1 });
  finish(1);
  await q.tick();
  expect(launched).toHaveLength(2);
  pending.clear();
  await q.tick();
  expect(launched).toEqual(["A", "B", "C"]);
  apply("pause");
  finish(2, 1);
  await q.tick();
  expect(q.snapshot().items[0]).toMatchObject({ state: "failed", taskId: tasks[2].id });
  apply("cancel", { id: ids[3] });
  expect(() => apply("cancel", { id: ids[3] })).toThrow("队列已变化");
  apply("resume");
  await q.tick();
  expect(launched).toEqual(["A", "B", "C", "E"]);
});

test("提交幂等，不能把旧快照上的加入、恢复或并发设置套到新队列", async () => {
  const { q, apply, launched, finish } = fixture();
  const add = { action: "add", revision: 0, clientMutationId: "retry-key", dir: "/test", roleId: "", prompts: ["A"] };
  const s = q.apply(add);
  expect(q.apply(add)).toEqual(s);
  expect(() => q.apply({ ...add, prompts: ["B"] })).toThrow();
  expect(() => q.apply({ ...add, clientMutationId: "second-key" })).toThrow();
  expect(() => q.apply({ action: "resume", revision: 0 })).toThrow();
  for (const limit of [0, 7, 1.5, "2"]) expect(() => apply("limit", { limit })).toThrow();
  apply("resume");
  await q.tick();
  finish(0);
  await q.tick();
  expect(q.apply(add).items).toHaveLength(0);
  expect(launched).toEqual(["A"]);
});

test("派发回执之前重启按稳定身份找回；找不到的不重试，核对前占位", async () => {
  const { q, add, apply, deps, root, file, tasks, launched } = fixture();
  const items = add(["相同", "相同", "第三"]).items;
  apply("resume");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  saved.items[0].state = saved.items[1].state = "starting";
  writeFileSync(file, JSON.stringify(saved));
  tasks.push({ id: "t", dispatchQueueId: items[1].id, status: "running" });
  const resumed = new DispatchQueue(root, deps);
  await resumed.tick();
  expect(resumed.snapshot().items.map((x) => x.state)).toEqual(["unknown", "running", "queued"]);
  expect(launched).toEqual([]);
  expect(() => q.apply({ action: "dismiss", id: items[1].id })).toThrow();
  q.apply({ action: "dismiss", id: items[0].id });
  await resumed.tick();
  expect(launched).toEqual(["第三"]);
});

test("派发进行中暂停，回执丢失但任务已登记，不丢记录也不多发", async () => {
  const { q, add, apply, deps, launched } = fixture();
  const launch = deps.launch;
  deps.launch = async (x) => {
    await launch(x);
    apply("pause");
    throw new Error("丢失回执");
  };
  add(["A", "B"]);
  apply("resume");
  await q.tick();
  await q.tick();
  expect(q.snapshot().items.map((x) => x.state)).toEqual(["running", "queued"]);
  expect(launched).toEqual(["A"]);
});

test("开工前复核角色范围与后台暂停；队列损坏时不覆盖", async () => {
  const { q, file, add, apply, deps, launched } = fixture();
  add(["A"]);
  apply("resume");
  deps.blocked = () => "已暂停";
  await q.tick();
  expect(q.snapshot().items[0].state).toBe("queued");
  deps.blocked = () => "";
  deps.target = (dir, roleId) => ({ dir, roleId, scope: "private" });
  await q.tick();
  expect(launched).toEqual([]);
  expect(q.snapshot().items[0].state).toBe("failed");
  writeFileSync(file, "{}");
  expect(() => apply("pause")).toThrow();
  expect(readFileSync(file, "utf8")).toBe("{}");
});

test("运行回执不明保留名额，待答复优先，失联后不可保留过期的答复提示", async () => {
  const { q, apply, add, tasks, pending, launched } = fixture();
  add(["A", "B"]);
  apply("limit", { limit: 1 });
  apply("resume");
  await q.tick();
  tasks[0].uncertain = true;
  await q.tick();
  expect(q.snapshot().items[0].state).toBe("unknown");
  pending.add(tasks[0].id);
  await q.tick();
  expect(q.snapshot().items[0]).toMatchObject({ state: "running", waiting: true });
  tasks.pop();
  await q.tick();
  expect(q.snapshot().items[0].waiting).toBeUndefined();
  expect(q.snapshot().items[0].state).toBe("unknown");
  expect(launched).toEqual(["A"]);
});

test("关机时只记录已经发出的任务，不领取新任务", async () => {
  const { q, apply, add, deps, launched } = fixture();
  const launch = deps.launch;
  deps.launch = (x) => { q.stop(); return launch(x); };
  add(["A", "B"]);
  apply("resume");
  await q.tick();
  expect(launched).toEqual(["A"]);
  expect(q.snapshot().items.map((x) => x.state)).toEqual(["running", "queued"]);
});

test("目录授权按真实路径判断，同名前缀、软链越界和自动角色不能混入", () => {
  const { root } = fixture();
  const a = join(root, "ok"), b = a + "-else";
  mkdirSync(a); mkdirSync(b);
  expect(queueTarget(a, "", [a]).roleId).toBe("");
  expect(() => queueTarget(b, "", [a])).toThrow("未授权");
  expect(() => queueTarget(a, "auto", [a])).toThrow();
  if (process.platform !== "win32") {
    symlinkSync(b, join(a, "link"));
    expect(() => queueTarget(join(a, "link"), "", [a])).toThrow("未授权");
  }
});

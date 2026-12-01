// 2026-11-06 生产部署回滚的三处主线程热点（生产数据克隆画像）各钉一条：旧代码上这三条都红
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionRepository } from "../../sessions/repository.ts";
import { RunnerEventJournal, RunnerCommandJournal } from "../../runner/journals.ts";
import { RunnerSessionConsumer } from "./runner-consumer.ts";
import { KernelSessionService } from "./service.ts";

const roots: string[] = [];
const fresh = () => { const r = mkdtempSync(join(tmpdir(), "ownward-startup-cpu-")); roots.push(r); return r; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

test("没事件的轮询不建投影器：runs.jsonl 坏了也不碰（以前每 500ms 整份解析一遍）", async () => {
  const root = fresh();
  writeFileSync(join(root, "runs.jsonl"), "not json\n");   // 一旦整份严格读就抛
  let queried = 0;
  const fake: any = { queryCommand: async () => { queried++; return { body: { events: [], truncated: false } }; }, close() {} };
  const events = await new RunnerSessionConsumer(root, () => fake).syncCommand("task", "zombie-command", 0);
  expect(events).toEqual([]);
  expect(queried).toBe(1);
});

test("索引签名：快照已分桶时，没有桶的会话就是没有事件，不回落去全量过滤", () => {
  const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
  const s = new SessionRepository(root).reserve({ taskId: "old", providerId: "claude", cwd });
  const service = new KernelSessionService(root, { mode: "runner", roots: [root] });
  const events: any = new Proxy([], { get(target, key) { if (key === "filter") throw new Error("全量过滤了"); return Reflect.get(target, key); } });
  const snapshot: any = { journal: new RunnerEventJournal(root), events, commands: new Map(new RunnerCommandJournal(root).readStrict().map((c) => [c.commandId, c])), signature: "x", bySession: new Map() };
  expect(() => service.indexSignature(s.id, snapshot)).not.toThrow();
  expect(service.indexSignature(s.id, snapshot)).toBe(service.indexSignature(s.id));
  // 命令已分桶时不再线性扫描 commands.values()（消除 O(S×C) 主线程卡顿）
  const commandsProxy: any = new Proxy(new Map(), { get(target, key) { if (key === "values") throw new Error("全量扫描了 commands"); return Reflect.get(target, key); } });
  const bucketedSnapshot: any = { ...snapshot, commands: commandsProxy, commandsBySession: new Map(), approvalsBySession: new Map() };
  expect(() => service.indexSignature(s.id, bucketedSnapshot, s)).not.toThrow();
  expect(service.indexSignature(s.id, bucketedSnapshot, s)).toBe(service.indexSignature(s.id));
});

test("会话仓库读缓存：本进程写、别的进程原地改都立刻可见；拿到的记录改了不污染缓存", () => {
  const root = fresh(), cwd = join(root, "repo"); mkdirSync(cwd);
  const repo = new SessionRepository(root), s = repo.reserve({ taskId: "t1", providerId: "claude", cwd });
  const got = repo.getById(s.id)!; (got as any).cwd = "/mutated"; got.taskIds.push("bogus");
  expect(repo.getById(s.id)!.cwd).toBe(cwd);
  expect(repo.getByTaskId("bogus")).toBeNull();
  repo.updateOptions(s.id, { model: "opus" });
  expect(new SessionRepository(root).getById(s.id)!.model).toBe("opus");
  expect(repo.getById(s.id)!.model).toBe("opus");
  const file = join(root, "kernel", "sessions.json"), raw = JSON.parse(readFileSync(file, "utf8"));
  raw.sessions[0].model = "sonnet"; writeFileSync(file, JSON.stringify(raw, null, 2));   // 原地改写（同 inode）
  expect(repo.getById(s.id)!.model).toBe("sonnet");
});

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnMsg } from "../command-report.ts";
import type { WorkTask } from "../dispatch.ts";
import { snapshotTree, turnSnapshotFile } from "../turn-snapshots.ts";
import { resetUsageStatsForTest, usageStore } from "../usage-stats.ts";
import { comparisonBlock, ComparisonStore, type Comparison, type Engine } from "./comparison-store.ts";
import { Comparisons, checkReceipt } from "./comparisons.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    resetUsageStatsForTest(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function git(dir: string, ...args: string[]) {
  const child = Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd: dir });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return child.stdout.toString().trim();
}
const at = new Date().toISOString();
const verification: TurnMsg = { role: "tool", ts: at, text: "bun test", verify: { label: "bun test", scope: "bun test", ok: true, trust: "exit" } };
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "comparison-")));
  roots.push(root);
  const dir = join(root, "repo");
  mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "commit", "--allow-empty", "-qm", "root");
  const base = git(dir, "rev-parse", "HEAD");
  const tasks: WorkTask[] = [], pending = new Set<string>();
  const deps = {
    tasks: () => tasks, roots: () => [root], engines: (): Engine[] => ["claude", "codex"], pending: () => pending,
    blocked: () => "", messages: async () => [verification],
    launch: async (entry: Comparison, provider: Engine): Promise<WorkTask> => {
      const cwd = join(root, provider);
      git(dir, "worktree", "add", "-qb", provider, cwd, entry.base);
      if (provider === "claude") git(dir, "commit", "--allow-empty", "-qm", "moved");
      const task: WorkTask = { id: provider, branch: provider, projectDir: dir, project: "repo", cwd, comparisonId: entry.id,
        startHead: git(cwd, "rev-parse", "HEAD"), mode: `${provider}-bg`, startedAt: at, task: "work", status: "running", commandId: "cmd-" + provider };
      tasks.push(task);
      return task;
    },
  };
  const finish = async (t: WorkTask) => {
    writeFileSync(join(t.cwd, "result"), t.id + "\n");
    const tree = await snapshotTree(t.cwd, join(root, "turn-snapshots"));
    writeFileSync(turnSnapshotFile(root, t.id)!, JSON.stringify({ commandId: t.commandId, phase: "end", at, ...tree }) + "\n");
    Object.assign(t, { status: "exited", endedAt: new Date().toISOString(), exitCode: 0 });
  };
  const body = { action: "create", dir, clientMutationId: "comparison-1", prompt: "work", providers: ["claude", "codex"], check: "bun test" };
  return { root, dir, base, body, tasks, pending, deps, finish, store: new ComparisonStore(root), service: new Comparisons(root, deps) };
}

test("只收明确且同范围的退出码，不能用自述、旧轮次、被吞掉的失败替代", () => {
  const read = (m: TurnMsg) => checkReceipt([m], "bun test", Date.parse(at), Date.parse(at)).checkStatus;
  expect(read(verification)).toBe("passed");
  expect(read({ ...verification, text: "/bin/zsh -lc 'bun test'" })).toBe("passed");
  expect(read({ ...verification, text: "cd sub && bun test" })).toBe("unknown");
  expect(read({ ...verification, text: "SKIP_TESTS=1 bun test" })).toBe("unknown");
  expect(read({ ...verification, verify: { ...verification.verify!, ok: false } })).toBe("failed");
  expect(read({ role: "assistant", ts: at, text: "bun test 通过" })).toBe("unknown");
  expect(read({ ...verification, ts: "2020-01-01" })).toBe("unknown");
  expect(read({ ...verification, verify: { ...verification.verify!, scope: "bun test a.ts" } })).toBe("unknown");
  expect(read({ ...verification, verify: { ...verification.verify!, trust: "none" } })).toBe("unknown");
});

test("不接受越界目录、非仓库根、停用引擎、同引擎、任意脚本和预发布派发", async () => {
  const { root, body, tasks, deps, service } = fixture();
  const subdir = join(body.dir, "sub");
  mkdirSync(subdir);
  for (const patch of [{ dir: tmpdir() }, { dir: root }, { dir: subdir }, { providers: ["claude", "pi"] },
    { providers: ["codex", "codex"] }, { check: "bun test; echo bad" }, { check: "./verify.sh" }]) {
    await expect(service.apply({ ...body, ...patch })).rejects.toThrow();
  }
  deps.blocked = () => "预发布";
  await expect(service.apply(body)).rejects.toThrow("预发布");
  expect(tasks).toHaveLength(0);
});

test("同一请求只启动一次，基线不随 HEAD 移动；一边失败不会取消另一边，重启不会重派", async () => {
  const { root, body, base, service, tasks, deps, pending, finish } = fixture();
  const first = deps.launch;
  deps.launch = async (e, p) => {
    if (p === "codex") throw new Error("缺少引擎");
    return first(e, p);
  };
  const [a, b] = await Promise.all([service.apply(body), service.apply(body)]);
  expect(a.id).toBe(b.id);
  await expect(service.apply({ ...body, prompt: "other" })).rejects.toThrow();
  expect(tasks).toHaveLength(1);
  pending.add("claude");
  const restored = new Comparisons(root, deps);
  expect((await restored.snapshot()).items[0].sides.map(s => s.state)).toEqual(["waiting", "failed"]);
  pending.clear();
  await finish(tasks[0]);
  const item = (await restored.snapshot()).items[0];
  expect(item.base).toBe(base);
  expect(item.sides[0]).toMatchObject({ state: "done", files: ["result"], added: 1, removed: 0, checkStatus: "passed" });
  expect(item.sides[1].error).toBe("缺少引擎");
  expect((await restored.apply(body)).id).toBe(a.id);
  expect(tasks).toHaveLength(1);
});

test("两棵树互不覆盖，未选不可交付；拒绝过期版本、并发改选；按首轮记额外用量并保留人工选 B 记录", async () => {
  const { service, tasks, root, body, base, pending, finish, store } = fixture();
  const { id } = await service.apply(body);
  expect(tasks.map(t => t.startHead)).toEqual([base, base]);
  await Promise.all(tasks.map(finish));
  for (const t of tasks) {
    expect(readFileSync(join(t.cwd, "result"), "utf8")).toBe(t.id + "\n");
    expect(comparisonBlock(t, root)).toContain("尚未入选");
  }
  usageStore(root).insert(["cmd-codex", "later"].map(commandId => ({ turn: {
    commandId, sessionId: "codex", at, eventId: commandId, providerId: "codex", model: "fixture", day: at.slice(0, 10),
    inputTokens: 12, outputTokens: 8, cacheReadTokens: 5, cacheCreateTokens: 0, costUsd: null, durationMs: 23,
  }, models: [] })));
  const [a, b] = (await service.snapshot()).items[0].sides;
  expect(b.tokens).toBe(20);
  expect(b.costUsd).toBeUndefined();
  const choose = (taskId?: string, revision?: string) => service.apply({ action: "choose", id, taskId, revision });
  await expect(choose(b.taskId, a.revision)).rejects.toThrow();
  pending.add("codex");
  await expect(choose(b.taskId, b.revision)).rejects.toThrow();
  pending.clear();
  writeFileSync(join(tasks[0].cwd, "later"), "changed");
  await expect(choose(a.taskId, a.revision)).rejects.toThrow();
  expect(await choose(b.taskId, b.revision)).toEqual({ ok: true, id });
  expect(await choose(b.taskId, b.revision)).toEqual({ ok: true, id });
  await expect(choose(a.taskId, a.revision)).rejects.toThrow();
  expect(store.read()[0].changedChoice).toBe(true);
  expect(comparisonBlock(tasks[1], root)).toBe("");
  expect(comparisonBlock(tasks[0], root)).toContain("尚未入选");
  expect(git(body.dir, "status", "--short")).toBe("");
  writeFileSync(join(root, "comparisons.json"), "broken");
  expect(comparisonBlock(tasks[1], root)).toContain("不可读");
});

test("同一首轮结果已缓存后再追问，仍展示原检查和差异，但不能拿来选后续修改", async () => {
  const { body, service, tasks, finish } = fixture();
  await service.apply(body);
  await finish(tasks[0]);
  const before = (await service.snapshot()).items[0];
  expect(before.sides[0].revision).toBeTruthy();
  tasks[0].commandId = "new-command";
  const after = (await service.snapshot()).items[0].sides[0];
  expect(after).toMatchObject({ fileCount: 1, added: 1, state: "done", checkStatus: "passed" });
  expect(after.revision).toBeUndefined();
  expect(after.error).toContain("任务已变化");
});

test("模拟会话边界，真实双派发只授权各自工作树，未入选的仓库操作和交付卡都被拦截", async () => {
  const { root, dir, base, body } = fixture();
  const vault = join(root, "vault");
  mkdirSync(vault);
  writeFileSync(join(root, "config.json"), JSON.stringify({
    vault: { root: vault }, dispatch: { worktreeRoot: join(root, "worktrees"), autoRole: false },
    architecture: { allowedRoots: [dir], allowFullAccess: true }, notify: { macos: false, lark: false },
    providers: { "claude-code": { enabled: true, command: [process.execPath] }, codex: { enabled: true, command: [process.execPath] } },
  }));
  const src = join(import.meta.dir, "..");
  const script = `
    import { mock } from "bun:test";
    const sessions = await import("./session-service.ts"), llm = await import("./llm.ts");
    const sent = [], created = [];
    mock.module(${JSON.stringify(join(src, "llm.ts"))}, () => ({...llm, llmJson: async () => null}));
    mock.module(${JSON.stringify(join(src, "session-service.ts"))}, () => ({...sessions, createNewSessionService: () => ({
      create: async (input, grants) => { created.push({ ...input, ...grants }); return { id: input.taskId }; },
      send: async (id, input) => { sent.push(input.text); return { commandId: "c-" + id, runId: "r-" + id }; }
    })}));
    const { comparisons } = await import("./today/comparisons.ts");
    const { loadTasks } = await import("./dispatch.ts");
    const { repoAct } = await import("./repo-panel.ts");
    const { openDeliveryCard, runDeliveryAction } = await import("./delivery-actions.ts");
    const response = await comparisons.apply(${JSON.stringify(body)});
    for (let i = 0; i < 100 && sent.length < 2; i++) await Bun.sleep(25);
    const tasks = loadTasks(), id = tasks[0]?.id;
    console.log(JSON.stringify({ created, sent, tasks, response, delivery: await openDeliveryCard(id),
      release: await runDeliveryAction({ taskId: id, via: "web", action: "stage-ship" }),
      block: await repoAct(id, "commit", "test").catch(e => e.message) }));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: src, env: { ...process.env, HOME: root,
    OWNWARD_DATA_ROOT: join(root, "data"), OWNWARD_CONFIG_ROOT: root, OWNWARD_SOURCE_ROOT: join(src, ".."),
    OWNWARD_CONFIG_OVERLAY: undefined, OWNWARD_V4_OVERLAY: undefined }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, err).toBe(0);
  const { tasks, response, sent, created, block, release, delivery } = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(tasks).toHaveLength(2);
  expect(created).toHaveLength(2);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
  expect(sent[0]).toContain("\nbun test\n");
  expect(tasks[0].cwd).not.toBe(tasks[1].cwd);
  expect(tasks[0].mode).not.toBe(tasks[1].mode);
  for (const t of tasks) {
    expect(t).toMatchObject({ projectDir: dir, startHead: base, comparisonId: response.id });
    expect(t.cwd).not.toBe(dir);
    expect(t.roleId).toBeUndefined();
  }
  for (const session of created) {
    expect(session.roots).toEqual([session.cwd]);
    expect(session.access).toBe("workspace");
  }
  expect(block).toContain("尚未入选");
  expect(delivery.msg).toContain("尚未入选");
  expect(release.status).toBe(409);
}, 15000);

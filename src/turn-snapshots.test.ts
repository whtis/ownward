// 轮次树快照（src/turn-snapshots.ts）：用临时 git 仓库跑真实 git。
// 覆盖：两轮各改不同文件 / 未跟踪文件 / 一轮没改动 / 还没结束的一轮（用当前工作区）/ cwd 被删 / worktree 回收后用主检出 /
// 老任务没快照 / end 不给没 start 的命令记 / 真实索引与工作区一字不动 / 过期清理。
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { listTurns, planTurns, pruneTurnSnapshots, readTurnSnapshots, recordTurnSnapshot, removeTurnSnapshots, resetTurnSnapshotCachesForTest, turnDiff, turnSnapshotFile } from "./turn-snapshots.ts";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
const roots: string[] = [];
afterEach(() => { resetTurnSnapshotCachesForTest(); while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function fixture(tasks: (repo: string) => any[] = (repo) => [{ id: "20261104-tsa1", cwd: repo, projectDir: repo }]) {
  const base = mkdtempSync(join(tmpdir(), "ownward-turnsnap-")); roots.push(base);
  const data = join(base, "data"), repo = join(base, "repo");
  mkdirSync(data); mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a1\na2\n");
  writeFileSync(join(repo, "b.txt"), "b1\n");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", "."); git(repo, "commit", "-q", "-m", "init");
  writeFileSync(join(data, "tasks.json"), JSON.stringify(tasks(repo)));
  return { base, data, repo, id: "20261104-tsa1" };
}
const start = (data: string, id: string, commandId: string) => recordTurnSnapshot(data, id, { commandId, runId: `${commandId}-run`, phase: "start" });
const end = (data: string, id: string, commandId: string) => recordTurnSnapshot(data, id, { commandId, runId: `${commandId}-run`, phase: "end" }, { requireStart: true });
const tick = () => Bun.sleep(5);   // 快照行按 at 排序：同一毫秒里连拍两轮时顺序要稳

describe("turn snapshots", () => {
  test("两轮各改不同文件、未跟踪文件、一轮没改动、没结束的一轮：每轮只算自己那一段", async () => {
    const f = fixture();
    // 第 1 轮：改 a.txt，agent 自己提交
    await start(f.data, f.id, "c1"); await tick();
    writeFileSync(join(f.repo, "a.txt"), "a1\nA2\na3\n");
    git(f.repo, "commit", "-qam", "agent commit");
    await end(f.data, f.id, "c1"); await tick();
    // 第 2 轮：新建未跟踪文件（不 add），另有一个被 .gitignore 忽略的
    await start(f.data, f.id, "c2"); await tick();
    writeFileSync(join(f.repo, "new.txt"), "n1\nn2\n");
    mkdirSync(join(f.repo, "ignored")); writeFileSync(join(f.repo, "ignored", "junk.txt"), "x\n");
    await end(f.data, f.id, "c2"); await tick();
    // 第 3 轮：什么都没改
    await start(f.data, f.id, "c3"); await tick();
    await end(f.data, f.id, "c3"); await tick();
    // 第 4 轮：改 b.txt，还没结束
    await start(f.data, f.id, "c4"); await tick();
    writeFileSync(join(f.repo, "b.txt"), "");

    const rows = readTurnSnapshots(f.data, f.id);
    expect(rows.map((r) => `${r.commandId}:${r.phase}`)).toEqual(["c1:start", "c1:end", "c2:start", "c2:end", "c3:start", "c3:end", "c4:start"]);
    expect(rows.every((r) => /^[0-9a-f]{40}$/.test(r.tree!) && /^[0-9a-f]{40}$/.test(r.head!))).toBeTrue();
    expect(rows[0].head).not.toBe(rows[1].head);   // 第 1 轮 agent 提交了：head 变了

    const turns = await listTurns(f.data, f.id);
    expect(turns.map((t) => [t.n, t.commandId, t.complete])).toEqual([[1, "c1", true], [2, "c2", true], [3, "c3", true], [4, "c4", false]]);
    expect(turns[0].files).toEqual([{ path: "a.txt", add: 2, del: 1, status: "M" }]);
    expect([turns[0].add, turns[0].del]).toEqual([2, 1]);
    expect(turns[1].files).toEqual([{ path: "new.txt", add: 2, del: 0, status: "A" }]);   // 未跟踪的进了，忽略的没进
    expect(turns[2]).toMatchObject({ files: [], add: 0, del: 0, complete: true });
    expect(turns[2].unavailable).toBeUndefined();
    expect(turns[3].files).toEqual([{ path: "b.txt", add: 0, del: 1, status: "M" }]);
    expect(turns[3].endedAt).toBeUndefined();
    expect(turns[0].endedAt).toBeString();

    const d1 = await turnDiff(f.data, f.id, "1");
    expect(d1!.text).toContain("+A2");
    expect(d1!.text).not.toContain("new.txt");
    expect(d1!.truncated).toBeFalse();
    const d2 = await turnDiff(f.data, f.id, "c2");
    expect(d2!.text).toContain("+++ b/new.txt");
    expect(d2!.files.map((x) => x.path)).toEqual(["new.txt"]);
    expect((await turnDiff(f.data, f.id, "3"))!.text).toBe("");
    expect((await turnDiff(f.data, f.id, "4"))!.text).toContain("-b1");
    expect(await turnDiff(f.data, f.id, "9")).toBeNull();
    expect(await turnDiff(f.data, f.id, "nope")).toBeNull();

    // 真实索引、工作区、HEAD 都没被快照动过：暂存区是空的，未跟踪文件还是未跟踪，提交只有测试自己那两个
    const indexAt = readFileSync(join(f.repo, ".git", "index"));
    await start(f.data, f.id, "c5");
    expect(readFileSync(join(f.repo, ".git", "index")).equals(indexAt)).toBeTrue();
    expect(git(f.repo, "diff", "--cached", "--name-only")).toBe("");
    expect(git(f.repo, "status", "--porcelain")).toBe("M b.txt\n?? new.txt");   // git() 去掉了首行前导空格
    expect(git(f.repo, "rev-list", "--count", "HEAD")).toBe("2");
    // 临时索引用完就删
    expect(readdirSync(join(f.data, "turn-snapshots"))).toEqual([`${f.id}.jsonl`]);
  });

  test("同一 commandId + phase 只记一次；end 不给没有 start 的命令（控制命令 / 上线前的轮次）记", async () => {
    const f = fixture();
    await Promise.all([start(f.data, f.id, "c1"), start(f.data, f.id, "c1")]);
    await start(f.data, f.id, "c1");
    await end(f.data, f.id, "interrupt-1");
    expect(readTurnSnapshots(f.data, f.id).map((r) => `${r.commandId}:${r.phase}`)).toEqual(["c1:start"]);
  });

  test("很短的一轮：end 在 start 那张还没拍完时就来了，等 start 落了再记，不丢 end", async () => {
    const f = fixture();
    const pre = Bun.sleep(150).then(() => ({ tree: "4b825dc642cb6eb9a060e54bf8d69288fbee4904" }));
    const s = recordTurnSnapshot(f.data, f.id, { commandId: "quick", phase: "start" }, { pre });
    const e = end(f.data, f.id, "quick");
    await Promise.all([s, e]);
    expect(readTurnSnapshots(f.data, f.id).map((r) => r.phase)).toEqual(["start", "end"]);
  });

  test("cwd 被删：记一行 error，不抛；这一轮 unavailable，?turn= 回 null", async () => {
    const f = fixture();
    await start(f.data, f.id, "c1");
    rmSync(f.repo, { recursive: true, force: true });
    await end(f.data, f.id, "c1");
    const rows = readTurnSnapshots(f.data, f.id);
    expect(rows[1]).toMatchObject({ commandId: "c1", phase: "end", error: "CWD_MISSING" });
    expect(rows[1].tree).toBeUndefined();
    await start(f.data, f.id, "c2");
    expect(readTurnSnapshots(f.data, f.id)[2]).toMatchObject({ phase: "start", error: "CWD_MISSING" });
    const turns = await listTurns(f.data, f.id);
    expect(turns.map((t) => [t.n, t.complete, t.unavailable])).toEqual([[1, false, "CWD_MISSING"], [2, false, "CWD_MISSING"]]);
    expect(turns[0].files).toEqual([]);
    expect(await turnDiff(f.data, f.id, "1")).toBeNull();
  });

  test("worktree 回收了但主检出还在：已结束的轮次照样从共享对象库读出来", async () => {
    const f = fixture((repo) => [{ id: "20261104-tsa1", cwd: join(repo, "..", "wt"), projectDir: repo }]);
    git(f.repo, "worktree", "add", "-q", join(f.base, "wt"), "-b", "ownward/x");
    await start(f.data, f.id, "c1"); await tick();
    writeFileSync(join(f.base, "wt", "a.txt"), "changed\n");
    await end(f.data, f.id, "c1");
    git(f.repo, "worktree", "remove", "--force", join(f.base, "wt"));
    const turns = await listTurns(f.data, f.id);
    expect(turns).toHaveLength(1);
    expect(turns[0].files).toEqual([{ path: "a.txt", add: 1, del: 2, status: "M" }]);
    expect((await turnDiff(f.data, f.id, "1"))!.text).toContain("+changed");
  });

  test("老任务没有快照：turns 是空数组、?turn= 回 null；不认识的任务抛「任务不存在」", async () => {
    const f = fixture();
    expect(await listTurns(f.data, f.id)).toEqual([]);
    expect(await turnDiff(f.data, f.id, "1")).toBeNull();
    await expect(listTurns(f.data, "20261104-none")).rejects.toThrow("任务不存在");
    // 不在 tasks.json 里的任务：什么都不写
    await recordTurnSnapshot(f.data, "20261104-none", { commandId: "c", phase: "start" });
    expect(existsSync(turnSnapshotFile(f.data, "20261104-none")!)).toBeFalse();
    // 不安全的 id 不拼路径
    expect(turnSnapshotFile(f.data, "../escape")).toBeNull();
  });

  test("planTurns：end 缺失时用下一轮的 start；最后一轮用当前工作区；start 失败的那轮 unavailable", () => {
    const r = (commandId: string, phase: "start" | "end", at: string, tree?: string, error?: string) => ({ commandId, phase, at, ...(tree ? { tree } : {}), ...(error ? { error } : {}) });
    const plans = planTurns([
      r("b", "start", "2026-11-04T00:00:02Z", "t2"),
      r("a", "start", "2026-11-04T00:00:01Z", "t1"),
      r("c", "start", "2026-11-04T00:00:03Z", undefined, "GIT_TIMEOUT"),
      r("d", "start", "2026-11-04T00:00:04Z", "t4"),
      r("b", "end", "2026-11-04T00:00:02.5Z", "t2e"),
    ]);
    expect(plans.map((p) => [p.n, p.commandId, p.from, p.to, p.toLive, p.complete, p.unavailable])).toEqual([
      [1, "a", "t1", "t2", false, false, undefined],
      [2, "b", "t2", "t2e", false, true, undefined],
      [3, "c", undefined, undefined, false, false, "GIT_TIMEOUT"],
      [4, "d", "t4", undefined, true, false, undefined],
    ]);
  });

  test("diff 超过 200KB 截断并注明", async () => {
    const f = fixture();
    await start(f.data, f.id, "c1"); await tick();
    writeFileSync(join(f.repo, "big.txt"), Array.from({ length: 30_000 }, (_, i) => `line ${i} ${"x".repeat(10)}`).join("\n"));
    await end(f.data, f.id, "c1");
    const d = await turnDiff(f.data, f.id, "1");
    expect(d!.truncated).toBeTrue();
    expect(d!.text.endsWith("…(截断)")).toBeTrue();
    expect(d!.files).toEqual([{ path: "big.txt", add: 30_000, del: 0, status: "A" }]);
  });

  test("清理：removeTurnSnapshots 删这个任务的；prune 按 mtime 删过期的与残留临时索引", async () => {
    const f = fixture();
    await start(f.data, f.id, "c1");
    const file = turnSnapshotFile(f.data, f.id)!;
    expect(existsSync(file)).toBeTrue();
    const old = join(f.data, "turn-snapshots", "20260101-oldx.jsonl"), idx = join(f.data, "turn-snapshots", ".index-1-left");
    writeFileSync(old, "{}\n"); writeFileSync(idx, "");
    const past = (Date.now() - 40 * 86_400_000) / 1000;
    utimesSync(old, past, past); utimesSync(idx, past, past);
    expect(pruneTurnSnapshots(f.data, 30)).toBe(2);
    expect(existsSync(old) || existsSync(idx)).toBeFalse();
    expect(statSync(file).isFile()).toBeTrue();
    removeTurnSnapshots(f.data, f.id);
    expect(existsSync(file)).toBeFalse();
  });
});

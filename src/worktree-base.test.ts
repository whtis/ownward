// 多领域仓库的角色从 origin 默认分支开 worktree：跑真 git，重点是「主检出停在落后的功能分支上」和「拉不到最新要说出来」。
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { run } from "./util.ts";
import { remoteWorktreeBase, worktreeAddArgs } from "./worktree-base.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};
const commit = (dir: string, name: string) => { writeFileSync(join(dir, name), name); git(dir, "add", "."); git(dir, "commit", "-qm", name); return git(dir, "rev-parse", "HEAD"); };

/** origin（默认分支 trunk）+ 一个克隆：克隆停在功能分支上，origin 之后又多了一个提交 */
function staleClone() {
  const root = mkdtempSync(join(tmpdir(), "ownward-wtbase-")); roots.push(root);
  const seed = join(root, "seed"), origin = join(root, "origin.git"), clone = join(root, "clone");
  Bun.spawnSync(["git", "init", "-q", "-b", "trunk", seed]);
  commit(seed, "a");
  Bun.spawnSync(["git", "clone", "-q", "--bare", seed, origin]);
  Bun.spawnSync(["git", "clone", "-q", origin, clone]);
  git(clone, "checkout", "-q", "-b", "feat/old");
  commit(clone, "local-only");
  git(seed, "remote", "add", "origin", origin);
  const newest = commit(seed, "b");
  git(seed, "push", "-q", "origin", "trunk");
  return { root, clone, origin, newest };
}

describe("remoteWorktreeBase", () => {
  test("主检出停在功能分支、origin 有新提交：拉到最新，从 origin 默认分支开；不带功能分支的提交，也不跟踪 origin", async () => {
    const { root, clone, newest } = staleClone();
    expect(git(clone, "rev-parse", "origin/trunk")).not.toBe(newest);   // 还没 fetch
    const base = await remoteWorktreeBase(clone);
    expect(base).toEqual({ ref: "origin/trunk", note: "" });
    expect(git(clone, "rev-parse", "origin/trunk")).toBe(newest);
    const cwd = join(root, "wt");
    const r = Bun.spawnSync(worktreeAddArgs(clone, cwd, "ownward/x", base.ref), { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(newest);
    expect(git(cwd, "branch", "--show-current")).toBe("ownward/x");
    expect(Bun.spawnSync(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "@{upstream}"], { stdout: "pipe", stderr: "pipe" }).exitCode).not.toBe(0);
    expect(git(clone, "branch", "--show-current")).toBe("feat/old");   // 主检出没被动
  });

  test("拉不到（remote 坏了）：仍然从上次拉到的 origin 默认分支开，并说明不是最新", async () => {
    const { clone, origin } = staleClone();
    const before = git(clone, "rev-parse", "origin/trunk");
    rmSync(origin, { recursive: true, force: true });
    const base = await remoteWorktreeBase(clone);
    expect(base.ref).toBe("origin/trunk");
    expect(base.note).toContain("这次基于上次拉到的 origin/trunk");
    expect(git(clone, "rev-parse", "origin/trunk")).toBe(before);
  });

  test("clone 时收窄过 fetch 配置：origin 默认分支照样要动，不能退出 0 却原地不动", async () => {
    const { clone, newest } = staleClone();
    git(clone, "config", "remote.origin.fetch", "+refs/heads/some-other:refs/remotes/origin/some-other");
    expect((await remoteWorktreeBase(clone)).note).toBe("");
    expect(git(clone, "rev-parse", "origin/trunk")).toBe(newest);
  });

  test("远端改了默认分支、旧分支还在：跟远端走，不停在本地记的旧默认分支上", async () => {
    const { clone, origin } = staleClone();
    git(origin, "branch", "main", "trunk");
    git(origin, "symbolic-ref", "HEAD", "refs/heads/main");
    expect(git(clone, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe("origin/trunk");   // 本地还记着旧的
    expect(await remoteWorktreeBase(clone)).toEqual({ ref: "origin/main", note: "" });
  });

  test("没有 origin：退回本地当前分支，并说明", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-wtbase-")); roots.push(root);
    Bun.spawnSync(["git", "init", "-q", "-b", "trunk", root]);
    commit(root, "a");
    const base = await remoteWorktreeBase(root);
    expect(base.ref).toBeNull();
    expect(base.note).toContain("从本地当前分支开");
  });
});

describe("run 的超时", () => {
  test("子进程还握着管道：主进程超时后不会被拖住，回 124", async () => {
    const started = Date.now();
    const r = await run(["sh", "-c", "sleep 8 & wait"], { timeoutMs: 200 });
    expect(r.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(4_000);
  });
  test("正常结束：输出和退出码照旧", async () => {
    expect(await run(["sh", "-c", "echo hi; echo err >&2; exit 3"], { timeoutMs: 5_000 })).toEqual({ code: 3, stdout: "hi\n", stderr: "err\n" });
  });
});

describe("worktreeAddArgs", () => {
  test("没有 ref：和以前一样从 HEAD 开，不带 --no-track", () => {
    expect(worktreeAddArgs("/r", "/w", "b", null, "darwin")).toEqual(["git", "-C", "/r", "worktree", "add", "-b", "b", "/w"]);
  });
});

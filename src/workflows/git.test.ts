import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitDevelopment, changeSummary, checkVersion, master } from "./git.ts";
import { pollVerify, resolveVerifyBash, startVerify } from "./verification.ts";
import { type Attempt, type Item, now } from "./model.ts";

const roots: string[] = [];
const canonicalPath = (p: string) => (realpathSync.native ?? realpathSync)(p);
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function setup(rc = 0) {
  const root = canonicalPath(mkdtempSync(join(tmpdir(), "rd-git-")));
  roots.push(root);
  const dir = join(root, "repo"), cwd = join(root, "tree"), branch = "ownward/feat";
  mkdirSync(join(dir, "src"), { recursive: true });
  const git = (path: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", path, ...args]);
    expect(r.exitCode, r.stderr.toString()).toBe(0);
    return r.stdout.toString().trim();
  };
  git(dir, "init", "-b", "master");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "core.hooksPath", "/dev/null");
  writeFileSync(join(dir, "src/example.ts"), "original\n");
  writeFileSync(join(dir, "verify.sh"), "#!/bin/bash\necho verified\nexit " + rc + "\n", { mode: 0o755 });
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  const startHead = git(dir, "rev-parse", "HEAD");
  git(dir, "worktree", "add", "-b", branch, cwd, startHead);
  const x = { dir, text: "示例改动", attempts: [] } as unknown as Item;
  const a: Attempt = { id: crypto.randomUUID(), startedAt: now(), status:"running", summary:"研发", step:"dev", op:"dev" };
  const task = { id: "task-1", cwd, branch, startHead };
  return { root, x, a, task, git };
}

test("临时 Git 仓库实际提交，崩溃恢复不重复提交，旧轮次不认领，主仓库不改动", async () => {
  const { x, a, task, git } = setup();
  writeFileSync(join(task.cwd, "src/example.ts"), "modified\n");
  writeFileSync(join(task.cwd, "src/example.test.ts"), "example tests\n");
  const result = await commitDevelopment(x, a, task);
  expect(result.files.sort()).toEqual(["src/example.test.ts","src/example.ts"]);
  expect(await master(x.dir)).toBe(task.startHead);
  expect((await commitDevelopment(x, a, task)).target.devSha).toBe(result.target.devSha);
  await expect(commitDevelopment(x, { ...a, id: "wrong" }, task)).rejects.toThrow("非本轮");
  expect(await changeSummary({ ...x, ...result })).toContain("+modified");
  const qa = join(x.dir, "../qa");
  git(x.dir, "worktree", "add", "--detach", qa, result.target.devSha);
  await checkVersion({ ...result.target, worktreeDir: qa, branch: "" });
  writeFileSync(join(qa, "src/example.ts"), "dirty\n");
  await expect(checkVersion({ ...result.target, worktreeDir: qa, branch: "" })).rejects.toThrow();
});

test("不得将其他受限文件带进流程提交", async () => {
  const { x, a, task, git } = setup();
  writeFileSync(join(task.cwd, "src/example.ts"), "ok\n");
  writeFileSync(join(task.cwd, "config.json"), "{}");
  await expect(commitDevelopment(x, a, task)).rejects.toThrow("范围外");
  expect(git(task.cwd, "diff", "--cached", "--name-only")).toBe("");
});

test("固定验证命令按 SHA 读取真实退出码，重复启动被拒，错版回执不能充当通过", async () => {
  for (const rc of [0,1]) {
    const { root, x, a, task } = setup(rc);
    writeFileSync(join(task.cwd, "src/example.ts"), "change\n");
    const { target } = await commitDevelopment(x, a, task);
    Object.assign(a, { op: "verify", step: "test", sha: target.devSha });
    await startVerify(root, a, target);
    await expect(startVerify(root, a, target)).rejects.toThrow();
    let result;
    const deadline = Date.now() + 15_000;
    while (!result && Date.now() < deadline) {
      result = await pollVerify(root, a, target);
      if (!result) await Bun.sleep(25);
    }
    expect(result?.status).toBe(rc === 0 ? "pass" : "fail");
    expect(result?.summary).toContain("verified");
    expect((await pollVerify(root, { ...a, sha: task.startHead }, target))?.status).toBe("unknown");
    writeFileSync(join(task.cwd, "src/example.ts"), "dirty\n");
    await expect(pollVerify(root, a, target)).rejects.toThrow();
  }
}, 30_000);

test("预发布从 linked worktree 找回项目，正式运行仍拒绝非主检出", async () => {
  const { workflowRoot } = await import("./runtime.ts");
  const { x, task } = setup();
  expect(workflowRoot(task.cwd, true)).toBe(x.dir);
  expect(workflowRoot(task.cwd, false)).toBeUndefined();
});

test("resolveVerifyBash 在 Windows 上定位 Git Bash 并避开 WSL System32 bash", () => {
  expect(resolveVerifyBash({ platform: "darwin" })).toBe("/bin/bash");
  expect(resolveVerifyBash({
    platform: "win32",
    env: { ProgramFiles: "C:\\Program Files" },
    which: (cmd) => cmd === "git" ? "C:\\Program Files\\Git\\cmd\\git.exe" : "C:\\Windows\\System32\\bash.exe",
    exists: (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe" || p === "C:\\Windows\\System32\\bash.exe",
  })).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
  expect(() => resolveVerifyBash({
    platform: "win32",
    env: { ProgramFiles: "C:\\Program Files" },
    which: (cmd) => cmd === "bash" ? "C:\\Windows\\System32\\bash.exe" : null,
    exists: (p) => p === "C:\\Windows\\System32\\bash.exe",
  })).toThrow(/Git Bash/);
});

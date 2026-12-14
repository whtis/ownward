import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { syncRepo } from "./vault-sync.ts";

let root = "";
const ENV_KEYS = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
] as const;
const savedEnvValues = new Map<string, string | undefined>();

function git(dir: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", dir, ...args], { env: process.env });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}
function commit(dir: string, file: string, body: string, msg: string) {
  writeFileSync(join(dir, file), body);
  git(dir, "add", file);
  git(dir, "commit", "-qm", msg);
}
/** 裸远端 + 两台「机器」的克隆 */
function setup(name: string) {
  const remote = join(root, `${name}.git`), a = join(root, `${name}-a`), b = join(root, `${name}-b`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  git(root, "clone", "-q", remote, a);
  commit(a, "base.md", "base\n", "base");
  git(a, "push", "-q", "-u", "origin", "main");
  git(root, "clone", "-q", remote, b);
  return { remote, a, b };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "vault-sync-test-"));
  const emptyGitConfig = join(root, "empty.gitconfig");
  writeFileSync(
    emptyGitConfig,
    "[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n[user]\n\tname = t\n\temail = t@t\n",
  );
  // 隔离本机 ~/.gitconfig（pull.rebase / 签名 / Windows autocrlf 之类会改变行为）
  for (const k of ENV_KEYS) savedEnvValues.set(k, process.env[k]);
  Object.assign(process.env, {
    GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  });
});
afterAll(() => {
  for (const [k, v] of savedEnvValues.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("vault 同步", () => {
  test("2026-10-18 复现：本地 merge 了一条已被 rebase 推过的分支，远端没动就直接推，不再假冲突", async () => {
    const { remote, a, b } = setup("dup");
    // 另一份会话把分支 rebase 后推了上去：远端有 f1'、f2'
    commit(b, "other.md", "b\n", "b 的自动同步");
    commit(b, "skill.md", "v1\n", "f1");
    commit(b, "skill.md", "v2\n", "f2");
    git(b, "push", "-q");
    // 本地手上还是原版分支，merge 进来（内容一样，merge 干净）
    git(a, "checkout", "-qb", "feat");
    commit(a, "skill.md", "v1\n", "f1");
    commit(a, "skill.md", "v2\n", "f2");
    git(a, "checkout", "-q", "main");
    git(a, "pull", "-q", "--no-rebase");
    git(a, "merge", "-q", "--no-edit", "feat");
    writeFileSync(join(a, "today.md"), "log\n");  // 待提交的自动写入

    // 确认这个现场确实能把旧逻辑（拆平重放）卡住
    expect(Bun.spawnSync(["git", "-C", a, "rebase", "@{upstream}"], { env: process.env }).exitCode).not.toBe(0);
    git(a, "rebase", "--abort");

    await syncRepo(a, "test");
    expect(git(remote, "rev-parse", "main")).toBe(git(a, "rev-parse", "HEAD"));
    expect(git(a, "status", "--porcelain")).toBe("");
  });

  test("远端也有新提交时 rebase 保留本地 merge，推上去两边内容都在", async () => {
    const { remote, a, b } = setup("ahead");
    git(a, "checkout", "-qb", "feat");
    commit(a, "feat.md", "feat\n", "feat");
    git(a, "checkout", "-q", "main");
    git(a, "merge", "-q", "--no-ff", "--no-edit", "feat");
    commit(b, "other.md", "b\n", "b 的提交");
    git(b, "push", "-q");

    await syncRepo(a, "test");
    expect(git(remote, "rev-parse", "main")).toBe(git(a, "rev-parse", "HEAD"));
    expect(git(a, "rev-list", "--merges", "origin/main~1..origin/main")).not.toBe("");
    expect(readFileSync(join(a, "other.md"), "utf8")).toBe("b\n");
    expect(readFileSync(join(a, "feat.md"), "utf8")).toBe("feat\n");
  });

  test("真冲突：中止 rebase，本地提交原样保留，不推，喊人", async () => {
    const { remote, a, b } = setup("conflict");
    commit(b, "base.md", "b 改的\n", "b");
    git(b, "push", "-q");
    commit(a, "base.md", "a 改的\n", "a");
    const before = git(a, "rev-parse", "HEAD");
    const remoteBefore = git(remote, "rev-parse", "main");

    // 真冲突会发通知：在子进程里 mock 掉 notify（mock.module 是进程级的，同进程会污染别的测试文件）
    const src = import.meta.dir;
    const script = `
      import { mock } from "bun:test";
      const notices = [];
      mock.module(${JSON.stringify(join(src, "notify.ts"))}, () => ({ notify: async (t) => { notices.push(t); return true; } }));
      const { syncRepo } = await import(${JSON.stringify(join(src, "vault-sync.ts"))});
      await syncRepo(${JSON.stringify(a)}, "test");
      console.log(JSON.stringify({ notices }));
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], { cwd: join(src, ".."), env: process.env, stdout: "pipe", stderr: "pipe" });
    const stdout = await new Response(proc.stdout).text(), stderr = await new Response(proc.stderr).text();
    expect(await proc.exited, stderr).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!).notices).toEqual(["⚠️ vault 与另一台机器改了同一处，自动同步停在这里"]);

    expect(git(a, "rev-parse", "HEAD")).toBe(before);
    expect(git(remote, "rev-parse", "main")).toBe(remoteBefore);
    expect(existsSync(join(a, ".git", "rebase-merge"))).toBe(false);
    expect(readFileSync(join(a, "base.md"), "utf8")).toBe("a 改的\n");
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "../dispatch.ts";
import { parsePorcelainPath, unquoteGitPath, verifyWorkerTask } from "./watcher.ts";

const roots: string[] = [];
const makeTmp = () => {
  const r = mkdtempSync(join(tmpdir(), "ownward-watcher-"));
  roots.push(r);
  return r;
};

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@e.invalid", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function makeTask(cwd: string, startHead?: string): Pick<WorkTask, "id" | "cwd" | "startHead" | "status" | "exitCode" | "uncertain"> {
  return { id: "w-test", cwd, startHead, status: "exited", exitCode: 0, uncertain: false };
}

describe("Watcher porcelain 路径解析", () => {
  test("保留前导空格、正确处理未暂存修改 / 重命名 / 复制 / 引号与八进制转义", () => {
    expect(parsePorcelainPath(" M internal/foo.go")).toBe("internal/foo.go");
    expect(parsePorcelainPath("M  internal/foo.go")).toBe("internal/foo.go");
    expect(parsePorcelainPath("MM internal/foo.go")).toBe("internal/foo.go");
    expect(parsePorcelainPath("?? internal/new.go")).toBe("internal/new.go");
    expect(parsePorcelainPath("R  old.ts -> new.ts")).toBe("new.ts");
    expect(parsePorcelainPath('RM "old file.ts" -> "new file.ts"')).toBe("new file.ts");
    expect(parsePorcelainPath('R  "a -> 1.ts" -> "b -> 2.ts"')).toBe("b -> 2.ts");
    expect(parsePorcelainPath('C  src/a.ts -> "src/copy b.ts"')).toBe("src/copy b.ts");
    expect(parsePorcelainPath(' M "path with spaces.ts"')).toBe("path with spaces.ts");
    expect(parsePorcelainPath(' M "\\344\\270\\255\\346\\226\\207.ts"')).toBe("中文.ts");
    expect(parsePorcelainPath('A  "dir/a \\"b\\".ts"')).toBe('dir/a "b".ts');
    expect(parsePorcelainPath(" M internal/foo.go\r")).toBe("internal/foo.go");
    expect(parsePorcelainPath("")).toBeNull();
    expect(unquoteGitPath('"plain \\"q\\" \\\\ \\344\\270\\255.txt"')).toBe('plain "q" \\ 中.txt');
  });

  test("未暂存修改（\" M \"）不截断首字符：冲突标记准确命中且 touched 去重不虚报文件数", async () => {
    const repo = makeTmp();
    git(repo, "init", "-q", "-b", "main");
    mkdirSync(join(repo, "internal"), { recursive: true });
    writeFileSync(join(repo, "internal/foo.go"), "package internal\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    const startHead = git(repo, "rev-parse", "HEAD");

    // 对已跟踪文件做未暂存修改并写入冲突标记（git status --porcelain 输出 " M internal/foo.go"）
    writeFileSync(join(repo, "internal/foo.go"), "<<<<<<< HEAD\nconst a = 1\n=======\nconst a = 2\n>>>>>>> feat\n");

    const receipt = await verifyWorkerTask(makeTask(repo, startHead));
    expect(receipt.gitClean).toBe(false);
    expect(receipt.changedFiles).toBe(1); // 不再因 "nternal/foo.go" + "internal/foo.go" 重复计成 2
    expect(receipt.conflictFiles).toEqual(["internal/foo.go"]);
    expect(receipt.passed).toBe(false);
  });

  test("重命名（R  old -> new）与带空格/中文引号路径的冲突标记也能被检测", async () => {
    const repo = makeTmp();
    git(repo, "init", "-q", "-b", "main");
    const baseBody = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join("\n") + "\n";
    writeFileSync(join(repo, "old.ts"), baseBody);
    writeFileSync(join(repo, "my file.ts"), "export const y = 1;\n");
    writeFileSync(join(repo, "中文.ts"), "export const z = 1;\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    const startHead = git(repo, "rev-parse", "HEAD");

    git(repo, "mv", "old.ts", "renamed.ts");
    writeFileSync(join(repo, "renamed.ts"), `${baseBody}<<<<<<< HEAD\n1\n=======\n2\n>>>>>>> b\n`);
    writeFileSync(join(repo, "my file.ts"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> c\n");
    writeFileSync(join(repo, "中文.ts"), "<<<<<<< HEAD\n甲\n=======\n乙\n>>>>>>> d\n");

    const receipt = await verifyWorkerTask(makeTask(repo, startHead));
    expect(receipt.passed).toBe(false);
    expect(receipt.conflictFiles.sort()).toEqual(["my file.ts", "renamed.ts", "中文.ts"].sort());
    expect(receipt.changedFiles).toBe(3);
  });
});

describe("Watcher 上游基线漂移修复", () => {
  function setupRemoteRepo(defaultBranch = "main") {
    const root = makeTmp();
    const remote = join(root, "remote.git");
    const upstreamWork = join(root, "upstream");
    const local = join(root, "local");
    mkdirSync(remote, { recursive: true });
    git(remote, "init", "--bare", "-q", "-b", defaultBranch);

    git(root, "clone", "-q", remote, upstreamWork);
    writeFileSync(join(upstreamWork, "base.txt"), "v0\n");
    git(upstreamWork, "add", ".");
    git(upstreamWork, "commit", "-qm", "base");
    git(upstreamWork, "push", "-q", "-u", "origin", defaultBranch);

    git(root, "clone", "-q", remote, local);
    const startHead = git(local, "rev-parse", "HEAD");

    // 上游前进 3 个提交、修改 3 个无关文件
    for (let i = 1; i <= 3; i++) {
      writeFileSync(join(upstreamWork, `upstream-${i}.txt`), `u${i}\n`);
      git(upstreamWork, "add", ".");
      git(upstreamWork, "commit", "-qm", `upstream ${i}`);
    }
    git(upstreamWork, "push", "-q", "origin", defaultBranch);
    git(local, "fetch", "-q", "origin");

    return { root, remote, upstreamWork, local, startHead };
  }

  test("任务分支 fast-forward 合入 origin/main 后，commitsAhead 与 changedFiles 剔除上游提交", async () => {
    const { local, startHead } = setupRemoteRepo("main");
    git(local, "checkout", "-q", "-b", "ownward/task-1");
    git(local, "merge", "--ff-only", "-q", "origin/main");

    // 仅合入上游、尚未提交任务改动：应为 0 commits / 0 files
    const afterFf = await verifyWorkerTask(makeTask(local, startHead));
    expect(afterFf.passed).toBe(true);
    expect(afterFf.commitsAhead).toBe(0);
    expect(afterFf.changedFiles).toBe(0);

    // 再提交 1 个任务提交 + 1 个未提交文件：只统计任务自己的 1 commit / 2 files
    writeFileSync(join(local, "task-a.ts"), "export const a = 1;\n");
    git(local, "add", "task-a.ts");
    git(local, "commit", "-qm", "feat: task a");
    writeFileSync(join(local, "task-b.ts"), "export const b = 2;\n");

    const afterWork = await verifyWorkerTask(makeTask(local, startHead));
    expect(afterWork.commitsAhead).toBe(1);
    expect(afterWork.changedFiles).toBe(2);
    expect(afterWork.gitClean).toBe(false);
  });

  test("原地 master/main 开发（即使已 push 到 origin）与无远端仓库安全保持原 startHead 逻辑", async () => {
    // 1) 原地 main 开发并推送后，仍保留 startHead，不把自己刚推的提交抹成 0
    const root = makeTmp();
    const remote = join(root, "remote.git");
    const local = join(root, "local");
    mkdirSync(remote, { recursive: true });
    git(remote, "init", "--bare", "-q", "-b", "main");
    git(root, "clone", "-q", remote, local);
    writeFileSync(join(local, "init.txt"), "0\n");
    git(local, "add", ".");
    git(local, "commit", "-qm", "init");
    git(local, "push", "-q", "-u", "origin", "main");
    const startHead = git(local, "rev-parse", "HEAD");

    writeFileSync(join(local, "mine.ts"), "export const m = 1;\n");
    git(local, "add", "mine.ts");
    git(local, "commit", "-qm", "feat: direct on main");
    git(local, "push", "-q", "origin", "main");

    const direct = await verifyWorkerTask(makeTask(local, startHead));
    expect(direct.commitsAhead).toBe(1);
    expect(direct.changedFiles).toBe(1);

    // 2) 无远端纯本地仓库：正常按 startHead 计数
    const solo = makeTmp();
    git(solo, "init", "-q", "-b", "main");
    writeFileSync(join(solo, "a.txt"), "1\n");
    git(solo, "add", ".");
    git(solo, "commit", "-qm", "base");
    const soloBase = git(solo, "rev-parse", "HEAD");
    git(solo, "checkout", "-q", "-b", "feat/local");
    writeFileSync(join(solo, "b.txt"), "2\n");
    git(solo, "add", ".");
    git(solo, "commit", "-qm", "local work");

    const localOnly = await verifyWorkerTask(makeTask(solo, soloBase));
    expect(localOnly.commitsAhead).toBe(1);
    expect(localOnly.changedFiles).toBe(1);
  });
});

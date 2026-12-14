// 项目身份：跑真 git（worktree 归主检出这件事只有真仓库测得出来）。scope 一律注入，不吃本机 config.json
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { clearProjectIdentityCache, projectIdentity, remoteRepoName, slugForName } from "./project-identity.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
}

/** 一个带首个提交的仓库（worktree add 要求至少一个提交） */
function repo(name: string): { base: string; root: string } {
  const base = (realpathSync.native ?? realpathSync)(mkdtempSync(join(tmpdir(), "ownward-identity-")));
  roots.push(base);
  const root = join(base, name);
  mkdirSync(root);
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "init");
  return { base, root };
}

const fixedScope = (remote: string) => (remote.includes("acme-corp") ? "work" as const : "private" as const);

describe("projectIdentity", () => {
  test("主检出：slug 是目录名小写，scope 由注入的判定决定", () => {
    const { root } = repo("Desk-App");
    const id = projectIdentity(root, { scopeFor: fixedScope })!;
    expect(id).toMatchObject({ root, slug: "desk-app", scope: "private", aliases: [], label: "Desk-App" });
  });

  test("linked worktree 和子目录都归到主检出：任务 worktree 和主目录是同一个项目", () => {
    const { base, root } = repo("internal");
    git(root, "remote", "add", "origin", "git@github.com:acme-corp/ownward.git");
    const wt = join(base, "internal-20261014-d7za");
    git(root, "worktree", "add", "-q", wt, "-b", "ownward/20261014-d7za");
    mkdirSync(join(wt, "src", "deep"), { recursive: true });
    for (const dir of [root, wt, join(wt, "src", "deep")]) {
      const id = projectIdentity(dir, { scopeFor: fixedScope })!;
      expect(id.root).toBe(root);
      expect(id.slug).toBe("internal");
      expect(id.scope).toBe("work");
      // 远程仓库名与目录名不同：作为别名（capture 按远程名记过日志），展示名也用远程名
      expect(id.aliases).toEqual(["ownward"]);
      expect(id.label).toBe("ownward");
    }
  });

  test("不是 git 仓库 / 目录不存在 → null（~/workspace 这种目录不配有 Owner）", () => {
    const plain = (realpathSync.native ?? realpathSync)(mkdtempSync(join(tmpdir(), "ownward-identity-plain-")));
    roots.push(plain);
    expect(projectIdentity(plain, { scopeFor: fixedScope })).toBeNull();
    expect(projectIdentity(join(plain, "missing"), { scopeFor: fixedScope })).toBeNull();
    expect(projectIdentity("", { scopeFor: fixedScope })).toBeNull();
  });

  test("目录名合不出合法 slug（全是中文）就没有项目身份", () => {
    const { root } = repo("中文项目");
    expect(projectIdentity(root, { scopeFor: fixedScope })).toBeNull();
  });

  test("git 子进程超时或被信号终止不写入负缓存，恢复后下一次能识别；确定性非仓库仍写负缓存", () => {
    const realGit = Bun.which("git");
    expect(realGit).toBeTruthy();
    const { base, root: timeoutRepo } = repo("transient-timeout");
    const { root: signalRepo } = repo("transient-signal");
    const plain = join(base, "plain-dir");
    mkdirSync(plain);
    const fakeBin = join(base, "fake-bin");
    mkdirSync(fakeBin);
    const savedPath = process.env.PATH;

    clearProjectIdentityCache();
    try {
      // 1. sleep 超过 timeoutMs：超时返回 null，但不写负缓存
      if (process.platform === "win32") {
        writeFileSync(join(fakeBin, "git.cmd"), `@echo off\r\n"${process.execPath}" -e "setTimeout(()=>{}, 1000)"\r\n`);
      } else {
        writeFileSync(join(fakeBin, "git"), "#!/bin/sh\nexec /bin/sleep 1\n", { mode: 0o755 });
      }
      process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;
      expect(projectIdentity(timeoutRepo, { timeoutMs: 80 })).toBeNull();

      // 恢复真 git 后不传 fresh 也能成功识别
      if (savedPath !== undefined) process.env.PATH = savedPath;
      expect(projectIdentity(timeoutRepo)).toMatchObject({ root: timeoutRepo, slug: "transient-timeout" });

      // 2. 子进程被信号终止 / 异常退出：返回 null，但不写负缓存
      if (process.platform === "win32") {
        writeFileSync(join(fakeBin, "git.cmd"), "@echo off\r\nexit /b 1\r\n");
      } else {
        writeFileSync(join(fakeBin, "git"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
      }
      process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;
      expect(projectIdentity(signalRepo)).toBeNull();

      if (savedPath !== undefined) process.env.PATH = savedPath;
      expect(projectIdentity(signalRepo)).toMatchObject({ root: signalRepo, slug: "transient-signal" });

      // 3. 确定性「not a git repository」仍写负缓存，二次查询不再拉起 git
      const countFile = join(base, "git-calls.txt");
      if (process.platform === "win32") {
        writeFileSync(join(fakeBin, "git.cmd"), `@echo off\r\necho 1>>"${countFile}"\r\n"${realGit}" %*\r\n`);
      } else {
        writeFileSync(
          join(fakeBin, "git"),
          `#!/bin/sh\necho 1 >> "${countFile}"\nexec "${realGit}" "$@"\n`,
          { mode: 0o755 },
        );
      }
      process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;
      expect(projectIdentity(plain)).toBeNull();
      expect(projectIdentity(plain)).toBeNull();
      expect(readFileSync(countFile, "utf8").trim().split(/\r?\n/)).toHaveLength(1);
    } finally {
      if (savedPath !== undefined) process.env.PATH = savedPath;
      clearProjectIdentityCache();
    }
  });
});

describe("名字归一", () => {
  test("slugForName：小写、非法字符折成连字符、去掉首尾符号", () => {
    expect(slugForName("acme 2")).toBe("acme-2");
    expect(slugForName("My_Repo.v2")).toBe("my_repo.v2");
    expect(slugForName("--Weird--")).toBe("weird");
    expect(slugForName("中文")).toBe("");
    expect(slugForName("../../etc")).toBe("etc");
  });

  test("remoteRepoName：ssh / https / 无 .git 都取最后一段，保留大小写", () => {
    expect(remoteRepoName("origin\tgit@github.com:org/Ownward.git (fetch)")).toBe("Ownward");
    expect(remoteRepoName("origin\thttps://github.com/org/acme-app (fetch)")).toBe("acme-app");
    expect(remoteRepoName("")).toBe("");
  });
});

describe("home 目录是仓库", () => {
  test("HOME 本身是 git 仓库时，它和它下面的普通目录都没有项目身份（不让一个 home Owner 吞掉所有任务）", () => {
    const { base, root } = repo("fakehome");
    const plain = join(root, "workspace");
    mkdirSync(plain);
    const saved = process.env.HOME;
    process.env.HOME = root;
    try {
      expect(projectIdentity(root, { scopeFor: fixedScope })).toBeNull();
      expect(projectIdentity(plain, { scopeFor: fixedScope })).toBeNull();
    } finally { process.env.HOME = saved; }
    expect(projectIdentity(root, { scopeFor: fixedScope })?.slug).toBe("fakehome");   // 不是 home 时照常识别
    expect(base).toBeTruthy();
  });
});

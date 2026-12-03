import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

const REPO_ROOT = join(import.meta.dir, "..");
const PRE_PUSH = join(REPO_ROOT, "scripts", "pre-push");
const EXPORT_PUBLIC = join(REPO_ROOT, "scripts", "export-public.sh");
const STAGE_SH = join(REPO_ROOT, "scripts", "stage.sh");

function git(cwd: string, args: string[], env?: Record<string, string | undefined>) {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  return {
    code: res.exitCode,
    stdout: res.stdout.toString().trim(),
    stderr: res.stderr.toString().trim(),
  };
}

function initRepo(dir: string, branch = "main") {
  mkdirSync(dir, { recursive: true });
  expect(git(dir, ["init", "-b", branch]).code).toBe(0);
  writeFileSync(join(dir, "README.md"), "# sample\n");
  expect(git(dir, ["add", "README.md"]).code).toBe(0);
  expect(git(dir, ["commit", "-m", "init"]).code).toBe(0);
}

function commitFile(dir: string, relPath: string, content = "{}\n", msg = `add ${relPath}`) {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  expect(git(dir, ["add", "-f", relPath]).code).toBe(0);
  expect(git(dir, ["commit", "-m", msg]).code).toBe(0);
  return git(dir, ["rev-parse", "HEAD"]).stdout;
}

describe("cutover 配置备份泄露三道防护（.gitignore / pre-push / export-public / stage）", () => {
  test("scripts/pre-push 具备可执行权限与合法 bash 语法，.gitignore 忽略根级和子目录备份文件", () => {
    const mode = statSync(PRE_PUSH).mode;
    expect(mode & 0o111).not.toBe(0);

    const syntax = Bun.spawnSync(["bash", "-n", PRE_PUSH, EXPORT_PUBLIC, STAGE_SH], { cwd: REPO_ROOT });
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);

    const ignoredRoot = git(REPO_ROOT, ["check-ignore", "config.json.cutover-20261202.before"]);
    expect(ignoredRoot.code).toBe(0);
    const ignoredNested = git(REPO_ROOT, ["check-ignore", "sub/config.json.cutover-20261202.before"]);
    expect(ignoredNested.code).toBe(0);

    const stageSource = readFileSync(STAGE_SH, "utf8");
    expect(stageSource).toContain('bash "$SELF_ROOT/scripts/pre-push" --check-commit "$head"');
    expect(stageSource).toContain('git -C "$PROD" merge --ff-only "$head"');
    expect(stageSource).toContain('git -C "$PROD" push origin "$head:refs/heads/master"');
  });

  test("scripts/pre-push 放行干净提交与删分支，拦截根级/子目录/大小写/目录/已删除历史/侧分支合并与浅克隆", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-prepush-guard-"));
    try {
      // 1. 干净仓库放行 + ref 删除放行
      const clean = join(root, "clean");
      initRepo(clean);
      const cleanHead = git(clean, ["rev-parse", "HEAD"]).stdout;
      const okCheck = Bun.spawnSync([PRE_PUSH, "--check-commit", cleanHead], { cwd: clean });
      expect(okCheck.exitCode, okCheck.stderr.toString()).toBe(0);

      const delStdin = Bun.spawnSync([PRE_PUSH], {
        cwd: clean,
        stdin: Buffer.from(`(delete) ${"0".repeat(40)} refs/heads/old ${cleanHead}\n`),
      });
      expect(delStdin.exitCode, delStdin.stderr.toString()).toBe(0);

      // 2. 根级、子目录、大小写变体、目录形式全部拦截
      const cases = [
        "config.json.cutover-20261202.before",
        "nested/dir/config.json.cutover-20261202.before",
        "CONFIG.JSON.CUTOVER-UPPER.BEFORE",
        "config.json.cutover-dir.before/secret.json",
      ];
      for (const [idx, relPath] of cases.entries()) {
        const repo = join(root, `case-${idx}`);
        initRepo(repo);
        const badHead = commitFile(repo, relPath, '{"token":"secret"}\n');
        const res = Bun.spawnSync([PRE_PUSH, "--check-commit", badHead], { cwd: repo });
        expect(res.exitCode, `expected block for ${relPath}`).not.toBe(0);
        expect(res.stderr.toString()).toContain("Push blocked: config.json.cutover-*.before in history");
      }

      // 3. 后续提交已删除该文件，以及从侧分支合并进来且已删除，仍因可达历史被拦截
      const histRepo = join(root, "history");
      initRepo(histRepo);
      expect(git(histRepo, ["checkout", "-b", "side"]).code).toBe(0);
      commitFile(histRepo, "config.json.cutover-1234.before", '{"coreToken":"x"}\n');
      expect(git(histRepo, ["rm", "config.json.cutover-1234.before"]).code).toBe(0);
      expect(git(histRepo, ["commit", "-m", "remove backup"]).code).toBe(0);
      expect(git(histRepo, ["checkout", "main"]).code).toBe(0);
      expect(git(histRepo, ["merge", "--no-ff", "side", "-m", "merge side"]).code).toBe(0);
      const mergedHead = git(histRepo, ["rev-parse", "HEAD"]).stdout;
      const histRes = Bun.spawnSync([PRE_PUSH, "--check-commit", mergedHead], { cwd: histRepo });
      expect(histRes.exitCode).not.toBe(0);
      expect(histRes.stderr.toString()).toContain("Push blocked: config.json.cutover-*.before in history");

      // 4. 作为真实 .git/hooks/pre-push 软链运行时拦截 git push
      const bare = join(root, "bare.git");
      expect(git(root, ["init", "--bare", bare]).code).toBe(0);
      expect(git(histRepo, ["remote", "add", "origin", bare]).code).toBe(0);
      symlinkSync(PRE_PUSH, join(histRepo, ".git", "hooks", "pre-push"));
      const pushRes = git(histRepo, ["push", "origin", "main"]);
      expect(pushRes.code).not.toBe(0);
      expect(pushRes.stderr).toContain("Push blocked: config.json.cutover-*.before in history");

      // 5. 浅克隆拒绝放行（fail closed）
      const seed = join(root, "seed");
      initRepo(seed);
      commitFile(seed, "a.txt", "1\n");
      commitFile(seed, "b.txt", "2\n");
      const shallow = join(root, "shallow");
      expect(git(root, ["clone", "--depth", "1", `file://${seed}`, shallow]).code).toBe(0);
      const shallowHead = git(shallow, ["rev-parse", "HEAD"]).stdout;
      const shallowRes = Bun.spawnSync([PRE_PUSH, "--check-commit", shallowHead], { cwd: shallow });
      expect(shallowRes.exitCode).not.toBe(0);
      expect(shallowRes.stderr.toString()).toContain("incomplete history");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("scripts/export-public.sh 在联网前即以 66 拦截候选树中任意层级的 cutover 备份", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-export-guard-"));
    try {
      const target = join(root, "public-target");
      initRepo(target, "main");
      expect(git(target, ["remote", "add", "origin", "https://github.com/whtis/ownward.git"]).code).toBe(0);
      const denylist = join(root, "denylist.txt");
      writeFileSync(denylist, "# empty\n");

      const cases = [
        "config.json.cutover-20261202.before",
        "deep/sub/config.json.cutover-20261202.before",
        "CONFIG.JSON.CUTOVER-CASE.BEFORE",
        "config.json.cutover-folder.before/nested.txt",
      ];
      for (const [idx, relPath] of cases.entries()) {
        const src = join(root, `src-${idx}`);
        initRepo(src, "master");
        commitFile(src, relPath, '{"coreToken":"leak"}\n');
        const res = Bun.spawnSync(["bash", EXPORT_PUBLIC, "--target", target, "--check"], {
          cwd: src,
          env: { ...process.env, OWNWARD_PUBLIC_DENYLIST: denylist },
        });
        expect(res.exitCode, `expected exit 66 for ${relPath}, stderr=${res.stderr.toString()}`).toBe(66);
        expect(res.stderr.toString()).toContain("Public export blocked: config.json.cutover-*.before in candidate tree.");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

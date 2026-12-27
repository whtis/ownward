import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { WorkTask } from "../dispatch.ts";
import { run } from "../util.ts";
import type { ReleaseTarget } from "./release.ts";
import { WorkflowError, type Attempt, type Item } from "./model.ts";
import { workflowWritablePath } from "./tools.ts";

async function git(dir: string, ...args: string[]) {
  const r = await run(["git", "--literal-pathspecs", "-C", dir, ...args], { timeoutMs: 30_000, env: { GIT_OPTIONAL_LOCKS: "0" } });
  if (r.code !== 0) throw new WorkflowError("Git 检查失败 " + r.stderr.slice(0, 500));
  return r.stdout;
}

export async function master(dir: string) {
  return (await git(dir, "rev-parse", "refs/heads/master")).trim();
}

function canonicalPath(p: string): string {
  const fn = realpathSync.native ?? realpathSync;
  return fn(p);
}

async function checkTree(dir: string, repo: string, branch: string) {
  const realDir = canonicalPath(dir), realRepo = canonicalPath(repo);
  let commonDir = "";
  try {
    commonDir = canonicalPath((await git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim());
  } catch {
    throw new WorkflowError("流程工作树、仓库或分支已变化");
  }
  if (realDir === realRepo || !lstatSync(join(dir, ".git")).isFile()
    || commonDir !== canonicalPath(join(realRepo, ".git"))
    || (await git(dir, "branch", "--show-current")).trim() !== branch) throw new WorkflowError("流程工作树、仓库或分支已变化");
  return (await git(dir, "rev-parse", "HEAD")).trim();
}

export async function checkVersion(t: ReleaseTarget) {
  if (await checkTree(t.worktreeDir, t.repoDir, t.branch) !== t.devSha || await git(t.worktreeDir, "status", "--porcelain")) {
    throw new WorkflowError("工作树的提交或文件已变化，请先核对并恢复到 " + t.devSha);
  }
}

export async function changeSummary(x: Item) {
  const base = x.base ?? x.previous?.base, sha = x.target?.devSha ?? x.previous?.devSha;
  if (!base || !sha) return "";
  const diff = await git(x.dir, "diff", "--no-ext-diff", "--no-textconv", "--unified=2", base, sha, "--");
  return (x.previous ? "旧版失效。以下差异仅供参考，请在新基线上重新实现并核对。\n" : "") + diff.slice(0, 24000);
}

export async function commitDevelopment(x: Item, a: Attempt, task: Pick<WorkTask, "id" | "cwd" | "branch" | "startHead">) {
  const { branch, cwd, startHead } = task;
  if (!startHead || !branch?.startsWith("ownward/")) throw new WorkflowError("缺少独立研发分支");
  const marker = "Ownward-Workflow: " + a.id;
  let head = await checkTree(cwd, x.dir, branch);
  if (head === startHead) {
    const changes = (await git(cwd, "status", "--porcelain=v1", "--untracked-files=all", "-z")).split("\0").filter(Boolean);
    if (!changes.length) throw new WorkflowError("未找到可验收的代码改动");
    const realCwd = canonicalPath(cwd);
    const files = changes.map(line => {
      const file = line.slice(3), path = join(realCwd, file);
      if (!/^(?:\?\?| M|M |A ) /.test(line) || !workflowWritablePath(file)
        || !lstatSync(path).isFile() || canonicalPath(path) !== path || lstatSync(path).nlink !== 1) throw new WorkflowError("发现流程范围外或状态异常的文件 " + file);
      return file;
    });
    await git(cwd, "add", "--", ...files);
    await git(cwd, "diff", "--cached", "--check");
    const title = x.text.split("\n")[0].slice(0, 70);
    await git(cwd, "commit", "-m", "feat: " + title, "-m", marker);
    head = await checkTree(cwd, x.dir, branch);
  }
  // commit 成功到台账落盘之间即使退出也只认同一轮、同一父提交的记录。
  const info = await git(cwd, "log", "-1", "--format=%P%n%B");
  const logLines = info.replace(/\r\n/g, "\n").split("\n");
  if (logLines[0] !== startHead || info.trim().split(/\r?\n/).at(-1) !== marker) throw new WorkflowError("研发分支出现非本轮提交");
  const base = x.base ?? startHead;
  const files = (await git(cwd, "diff", "--name-only", "-z", base, head)).split("\0").filter(Boolean);
  if (!files.length || files.some(f => !workflowWritablePath(f))) throw new WorkflowError("提交为空或包含受限文件");
  const target = { worktreeDir: cwd, repoDir: x.dir, devSha: head, branch };
  await checkVersion(target);
  return { base, files, target };
}

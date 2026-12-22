import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { WorkTask } from "./dispatch.ts";
import { formatProjectStatusDoc, isManagedStatusFile, parseProjectStatusDoc } from "./project-status-doc.ts";
import { buildProjectStatus, readDefaultBranchCommits, refreshProjectStatus, setProjectStatusPaused } from "./project-status.ts";
import { domainReadme, projectReadmeSkeleton } from "./project-knowledge.ts";
import { createRole, useVaultForTest } from "./roles.ts";

const roots: string[] = [];
afterEach(() => useVaultForTest(null));
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

function git(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`);
  return new TextDecoder().decode(r.stdout).trim();
}

describe("project-status-doc 纯文档与写保护", () => {
  test("新鲜度（<=14 天 fresh，15-30 天 stale，>30 天 expired）与外部编辑指纹检测", () => {
    const nowMs = Date.parse("2026-12-16T10:00:00+08:00");
    const fresh = formatProjectStatusDoc({ project: "demo", scope: "private", asOf: "2026-12-10", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:aaa" }, "# demo\n\n## 已合入主干\n- a");
    const pFresh = parseProjectStatusDoc(fresh.markdown, { nowMs });
    expect(pFresh.managed).toBe(true);
    expect(pFresh.externallyEdited).toBe(false);
    expect(pFresh.freshness).toBe("fresh");

    const stale = formatProjectStatusDoc({ project: "demo", scope: "private", asOf: "2026-11-28", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:bbb" }, "# demo\n\n- b");
    expect(parseProjectStatusDoc(stale.markdown, { nowMs }).freshness).toBe("stale");

    const expired = formatProjectStatusDoc({ project: "demo", scope: "private", asOf: "2026-11-01", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:ccc" }, "# demo\n\n- c");
    expect(parseProjectStatusDoc(expired.markdown, { nowMs }).freshness).toBe("expired");

    // 外部在 Obsidian 改动正文：body_hash 失配 → externallyEdited=true
    const handEdited = fresh.markdown + "\n- 我手工加了一句备注\n";
    expect(parseProjectStatusDoc(handEdited, { nowMs }).externallyEdited).toBe(true);

    // 外部把 managed 改成 false → externallyEdited=true
    const optOut = fresh.markdown.replace("managed: true", "managed: false");
    expect(parseProjectStatusDoc(optOut, { nowMs }).externallyEdited).toBe(true);
  });

  test("isManagedStatusFile 只拦截 projects/<slug>/status.md 且 managed: true", () => {
    const root = tmpDir("ownward-stdoc-");
    const projStatus = join(root, "projects", "demo", "status.md");
    const notesStatus = join(root, "notes", "status.md");
    mkdirSync(join(root, "projects", "demo"), { recursive: true });
    mkdirSync(join(root, "notes"), { recursive: true });
    const doc = formatProjectStatusDoc({ project: "demo", scope: "", asOf: "2026-12-15", generatedAt: "2026-12-16T00:00:00Z", inputHash: "sha256:1" }, "# demo\n- x");
    writeFileSync(projStatus, doc.markdown);
    writeFileSync(notesStatus, doc.markdown);
    expect(isManagedStatusFile(projStatus)).toBe(true);
    expect(isManagedStatusFile(notesStatus)).toBe(false);
    writeFileSync(projStatus, doc.markdown.replace("managed: true", "managed: false"));
    expect(isManagedStatusFile(projStatus)).toBe(false);
  });
});

describe("project-status 确定性生成与防护", () => {
  test("只读默认主干提交，严禁混入未合并 worktree 分支提交；区分已上线与待确认合入", async () => {
    const root = tmpDir("ownward-ps-vault-");
    useVaultForTest(root, [""]);
    const repo = tmpDir("ownward-ps-repo-");
    const wt = join(tmpDir("ownward-ps-wt-"), "feat");

    git(repo, "init", "-b", "master");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    writeFileSync(join(repo, "a.txt"), "v1\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-m", "feat: merged main work");
    // 在独立 worktree 分支上提交一条未合入 master 的 commit
    git(repo, "worktree", "add", "-b", "feat/unmerged", wt);
    writeFileSync(join(wt, "b.txt"), "unmerged\n");
    git(wt, "add", "b.txt");
    git(wt, "commit", "-m", "wip: unmerged worktree secret");

    const commits = await readDefaultBranchCommits(repo, "2020-01-01");
    expect(commits.map((c) => c.subject)).toContain("feat: merged main work");
    expect(commits.map((c) => c.subject)).not.toContain("wip: unmerged worktree secret");

    const projDir = join(root, "projects", "demo");
    mkdirSync(join(projDir, "log"), { recursive: true });
    writeFileSync(join(projDir, "README.md"), projectReadmeSkeleton("demo", "", "2026-12-10"));
    writeFileSync(join(projDir, "log", "2026-12.md"), [
      "## 10:00 | demo | 完成主干验证",
      "- **Solution**: 补齐单测",
      "- 来源: Ownward 任务 `t-ok`（claude-bg）",
      "",
      "## 11:00 | demo | 失败尝试",
      "- **Solution**: 报错退出",
      "- 来源: Ownward 任务 `t-fail`（claude-bg）",
      "",
      "## 12:00 | demo | 老日志导入",
      "- **Solution**: 历史迁移",
      "- 来源: 历史导入",
      "",
    ].join("\n"));

    createRole({ id: "owner-demo", name: "demo Owner", type: "project", primaryProject: "demo", dirs: [repo] });
    const now = new Date();
    const todayIso = now.toISOString();
    const tasks: WorkTask[] = [
      { id: "t-ok", project: "demo", projectDir: repo, cwd: repo, task: "实现特性 A", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
      { id: "t-deployed", project: "demo", projectDir: repo, cwd: repo, task: "已上线任务", mode: "claude-bg", status: "done", exitCode: 0, applied: true, startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
      { id: "t-fail", project: "demo", projectDir: repo, cwd: repo, task: "失败任务", mode: "claude-bg", status: "exited", exitCode: 1, startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
      { id: "t-shift", project: "demo", projectDir: repo, cwd: repo, task: "Shift 例行", mode: "claude-bg", status: "exited", exitCode: 0, shiftJobId: "s1", startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
      { id: "t-adopted-noop", project: "demo", projectDir: repo, cwd: repo, task: "未执行接管占位", mode: "claude-bg", kind: "adopted", status: "done", startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
      { id: "t-fork-noop", project: "demo", projectDir: repo, cwd: repo, task: "未执行分叉占位", mode: "claude-bg", kind: "forked", status: "exited", exitCode: 0, startedAt: todayIso, endedAt: todayIso, roleProject: "demo", roleScope: "" },
    ];
    let pausedFlag = false;
    const testDeps = { loadTasks: () => tasks, scopeOfDir: () => "" as const, allowedRoots: [repo], isPaused: () => pausedFlag };

    // dryRun 预览不写盘
    const dry = await refreshProjectStatus("", "demo", { dryRun: true, now, deps: testDeps });
    expect(dry.ok).toBe(true);
    expect(dry.ok && dry.action).toBe("dry_run");
    expect(existsSync(join(projDir, "status.md"))).toBe(false);

    // 真实刷新落盘
    const r1 = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(r1.ok && r1.action).toBe("updated");
    const md = readFileSync(join(projDir, "status.md"), "utf8");
    expect(md).toContain("managed: true");
    expect(md).toContain("feat: merged main work");
    expect(md).not.toContain("wip: unmerged worktree secret");
    expect(md).toContain("已完成 · 待确认是否已合入/上线");
    expect(md).toContain("已确认上线/合入");
    expect(md).not.toContain("失败任务");
    expect(md).not.toContain("Shift 例行");
    expect(md).not.toContain("老日志导入");
    expect(md).not.toContain("未执行接管占位");
    expect(md).not.toContain("未执行分叉占位");

    // 第二次输入未变：input_hash 命中 → unchanged（0 写入）
    const r2 = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(r2.ok && r2.action).toBe("unchanged");

    // 模拟 Obsidian 外部手改 status.md → 自动暂停覆写，绝不盖掉人工内容
    writeFileSync(join(projDir, "status.md"), md + "\n- 手工补充说明\n");
    const r3 = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(r3.ok && r3.action).toBe("paused_external_edit");
    expect(readFileSync(join(projDir, "status.md"), "utf8")).toContain("手工补充说明");

    // P0-08：已有纯手写无 frontmatter 的 status.md，或删掉 body_hash 的 status.md，绝不覆写！
    writeFileSync(join(projDir, "status.md"), "# 我的手工现状记录\n- 人工编写\n");
    const rPlain = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(rPlain.ok && rPlain.action).toBe("paused_external_edit");
    expect(readFileSync(join(projDir, "status.md"), "utf8")).toContain("我的手工现状记录");

    writeFileSync(join(projDir, "status.md"), md.replace(/^body_hash:.*$/m, ""));
    const rNoHash = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(rNoHash.ok && rNoHash.action).toBe("paused_external_edit");

    // P1-A：往托管 status.md frontmatter 增加自定义字段（owner: tis）也判 externallyEdited=true 暂停覆写
    writeFileSync(join(projDir, "status.md"), md.replace("managed: true", "managed: true\nowner: tis"));
    const rCustomFm = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(rCustomFm.ok && rCustomFm.action).toBe("paused_external_edit");

    // 显式 force=true 恢复自动生成
    const r4 = await refreshProjectStatus("", "demo", { manual: true, force: true, now, deps: testDeps });
    expect(r4.ok && r4.action).toBe("updated");
    expect(readFileSync(join(projDir, "status.md"), "utf8")).not.toContain("我的手工现状记录");

    // 单项目暂停开关（通过注入 isPaused 隔离，不碰真实 DATA/state.json）
    pausedFlag = true;
    const r5 = await refreshProjectStatus("", "demo", { manual: true, now, deps: testDeps });
    expect(r5.ok && r5.action).toBe("paused");
    pausedFlag = false;

    // P1-09：存在 origin/HEAD 时优先读远端已确认分支（绝不把本地未推送的提交标成已合入）
    const bare = tmpDir("ownward-ps-bare-");
    git(bare, "init", "--bare", "-b", "master");
    git(repo, "remote", "add", "origin", bare);
    git(repo, "push", "-u", "origin", "master");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
    writeFileSync(join(repo, "local-only.txt"), "unpushed\n");
    git(repo, "add", "local-only.txt");
    git(repo, "commit", "-m", "wip: local unpushed master commit");
    const remoteCommits = await readDefaultBranchCommits(repo, "2020-01-01");
    expect(remoteCommits.map((c) => c.subject)).toContain("feat: merged main work");
    expect(remoteCommits.map((c) => c.subject)).not.toContain("wip: local unpushed master commit");

    // P1-09：子目录不继承外层无关仓库
    const sub = join(repo, "nested-sub");
    mkdirSync(sub, { recursive: true });
    expect(await readDefaultBranchCommits(sub, "2020-01-01")).toEqual([]);

    // P1-H：配置了 origin 但无远端引用时绝不回落未推送的本地 master
    const orphanRemoteRepo = tmpDir("ownward-ps-orphan-origin-");
    git(orphanRemoteRepo, "init", "-b", "master");
    git(orphanRemoteRepo, "config", "user.email", "test@example.com");
    git(orphanRemoteRepo, "config", "user.name", "Test");
    writeFileSync(join(orphanRemoteRepo, "x.txt"), "1\n");
    git(orphanRemoteRepo, "add", "x.txt");
    git(orphanRemoteRepo, "commit", "-m", "local unpushed only");
    git(orphanRemoteRepo, "remote", "add", "origin", "/nonexistent/bare.git");
    expect(await readDefaultBranchCommits(orphanRemoteRepo, "2020-01-01")).toEqual([]);

    // P2-03：缺少合法 as_of 与 generated_at 的文档保守判 expired（绝不永久常驻 core）
    expect(parseProjectStatusDoc("# demo\n- no frontmatter").freshness).toBe("expired");
  });

  test("空骨架零噪音（不生成 status.md）；领域角色输出「近期活动」且不扫仓库", async () => {
    const root = tmpDir("ownward-ps-dom-");
    useVaultForTest(root, [""]);
    const emptyDir = join(root, "projects", "empty-proj");
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(join(emptyDir, "README.md"), projectReadmeSkeleton("empty-proj", "", "2026-12-10"));
    const emptyRes = await refreshProjectStatus("", "empty-proj", { manual: true, deps: { loadTasks: () => [], scopeOfDir: () => "", isPaused: () => false } });
    expect(emptyRes.ok && emptyRes.action).toBe("no_evidence");
    expect(existsSync(join(emptyDir, "status.md"))).toBe(false);

    const domDir = join(root, "projects", "domain-ops");
    mkdirSync(domDir, { recursive: true });
    writeFileSync(join(domDir, "README.md"), domainReadme("业务运营", "domain-ops", "", "业务排查", "2026-12-10"));
    const now = new Date();
    const domTasks: WorkTask[] = [
      { id: "d-1", project: "domain-ops", projectDir: "/tmp", cwd: "/tmp", task: "完成飞书报表核对", mode: "claude-bg", status: "exited", exitCode: 0, startedAt: now.toISOString(), endedAt: now.toISOString(), roleProject: "domain-ops", roleScope: "" },
    ];
    let gitScanned = false;
    const built = await buildProjectStatus("", "domain-ops", {
      now,
      loadTasks: () => domTasks,
      scopeOfDir: () => "",
      readDefaultCommits: () => { gitScanned = true; return []; },
    });
    expect(built.ok).toBe(true);
    expect(gitScanned).toBe(false);
    expect(built.ok && built.status.isDomain).toBe(true);
    expect(built.ok && built.status.markdown).toContain("## 近期活动");
    expect(built.ok && built.status.markdown).not.toContain("## 已合入主干");
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  renderGitHygieneHtml,
  runGitHygieneCheck,
  scanGitHygiene,
  sweepGitHygieneSchedule,
} from "./git-hygiene.ts";
import type { WorktreeEntry } from "./worktrees.ts";

const roots: string[] = [];
const freshDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
};

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(p.stderr)}`);
  }
  return new TextDecoder().decode(p.stdout).trim();
}

function initRepoWithRemote(parent: string, name: string): { repoDir: string; remoteDir: string } {
  const remoteDir = join(parent, `${name}.git`);
  const repoDir = join(parent, name);
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  git(remoteDir, "init", "--bare", "-b", "main");
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.name", "Test User");
  git(repoDir, "config", "user.email", "test@example.com");
  writeFileSync(join(repoDir, "README.md"), "# demo\n");
  git(repoDir, "add", "README.md");
  git(repoDir, "commit", "-m", "init");
  git(repoDir, "remote", "add", "origin", remoteDir);
  git(repoDir, "push", "-u", "origin", "main");
  git(repoDir, "remote", "set-head", "origin", "main");
  return { repoDir, remoteDir };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("git hygiene scanner & notifier", () => {
  test("detects dirty, unpushed, merged branches, respects active grace & exclusions, and includes dirty/unmerged worktrees", async () => {
    const base = freshDir("ownward-gh-");
    const workRoot = join(base, "work");
    const refRoot = join(workRoot, "ref");
    mkdirSync(refRoot, { recursive: true });

    // 1. P1 脏仓库 + 未推送 + 已合并分支（修改时间回拨 5 小时，超过宽限期）
    const { repoDir: dirtyRepo } = initRepoWithRemote(workRoot, "app-dirty");
    git(dirtyRepo, "checkout", "-b", "feat/old-merged");
    git(dirtyRepo, "checkout", "main");
    writeFileSync(join(dirtyRepo, "a.txt"), "v1\n");
    git(dirtyRepo, "add", "a.txt");
    git(dirtyRepo, "commit", "-m", "unpushed commit");
    const dirtyFile = join(dirtyRepo, "draft.txt");
    writeFileSync(dirtyFile, "wip\n");
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000);
    utimesSync(dirtyFile, fiveHoursAgo, fiveHoursAgo);
    utimesSync(join(dirtyRepo, ".git", "index"), fiveHoursAgo, fiveHoursAgo);

    // 2. 正在编码中的脏仓库（刚修改 1 分钟前，应被宽限期跳过）
    const { repoDir: activeRepo } = initRepoWithRemote(workRoot, "app-active");
    writeFileSync(join(activeRepo, "typing.ts"), "export const x = 1;\n");

    // 3. ref/ 目录下的脏仓库（应被默认 excludePatterns 排除）
    const { repoDir: refRepo } = initRepoWithRemote(refRoot, "third-party");
    writeFileSync(join(refRepo, "dirty.txt"), "ignored\n");
    utimesSync(join(refRepo, "dirty.txt"), fiveHoursAgo, fiveHoursAgo);

    // 4. 干净仓库（不应出现在报告中）
    initRepoWithRemote(workRoot, "app-clean");

    const fakeWts: WorktreeEntry[] = [
      {
        name: "app-20261201-ab12",
        path: "/tmp/wt/app-20261201-ab12",
        projectDir: dirtyRepo,
        branch: "ownward/20261201-ab12",
        dirty: 0,
        unmergedCommits: 2,
        sizeKb: 0,
        lastActiveAt: Date.now() - 10 * 3600_000,
        tasks: [],
        state: "unmerged",
        removable: true,
        reason: "2 个提交还没合进主检出或远端",
      },
      {
        name: "app-20261201-clean",
        path: "/tmp/wt/app-20261201-clean",
        projectDir: dirtyRepo,
        branch: "ownward/20261201-clean",
        dirty: 0,
        unmergedCommits: 0,
        sizeKb: 0,
        lastActiveAt: Date.now() - 10 * 3600_000,
        tasks: [],
        state: "clean",
        removable: true,
        reason: "已落地",
      },
    ];

    const report = await scanGitHygiene({
      config: {
        includeRoots: [workRoot],
        excludePatterns: ["ref"],
        ignoreRepos: [],
        activeGraceMinutes: 120,
      },
      roles: () => [],
      tasks: () => [],
      worktrees: async () => ({ root: "/tmp/wt", entries: fakeWts, totalKb: 0 }),
    });

    expect(report.scannedRepoCount).toBe(3); // app-dirty, app-active, app-clean（ref/third-party 被排除）
    expect(report.skippedActiveCount).toBe(1); // app-active
    expect(report.repos).toHaveLength(1);
    const f = report.repos[0]!;
    expect(f.name).toBe("work/app-dirty");
    expect(f.severity).toBe("p1");
    expect(f.dirtyCount).toBe(1);
    expect(f.unpushedBranches).toHaveLength(1);
    expect(f.unpushedBranches[0]!.count).toBe(1);
    expect(f.mergedBranches).toContain("feat/old-merged");
    expect(report.worktrees).toHaveLength(1);
    expect(report.worktrees[0]!.name).toBe("app-20261201-ab12");
    expect(report.p1Count).toBe(2);

    const html = renderGitHygieneHtml(report);
    expect(html).toContain("work/app-dirty");
    expect(html).toContain("app-20261201-ab12");
    expect(html).toContain("feat/old-merged");
  });

  test("deduplicates by fingerprint across cooldown, notifies with quietExempt, and triggers daily at 23:00", async () => {
    const base = freshDir("ownward-gh-sched-");
    const workRoot = join(base, "work");
    const dataRoot = join(base, "data");
    const shareRoot = join(base, "share");
    mkdirSync(workRoot, { recursive: true });

    const { repoDir } = initRepoWithRemote(workRoot, "svc-a");
    const dirtyFile = join(repoDir, "note.txt");
    writeFileSync(dirtyFile, "v1\n");
    const oldTime = new Date(Date.parse("2026-12-04T15:00:00+08:00"));
    utimesSync(dirtyFile, oldTime, oldTime);
    utimesSync(join(repoDir, ".git", "index"), oldTime, oldTime);

    const notifiedCalls: Array<{ text: string; opts: any }> = [];
    const assistantCalls: string[] = [];
    const baseDeps = {
      config: {
        enabled: true,
        schedule: "23:00",
        includeRoots: [workRoot],
        excludePatterns: [],
        activeGraceMinutes: 60,
        cooldownDays: 3,
        postToAssistant: true,
      },
      dataRoot,
      shareRoot,
      timeZone: "Asia/Shanghai",
      roles: () => [],
      tasks: () => [],
      worktrees: async () => ({ root: "/tmp/wt", entries: [], totalKb: 0 }),
      notifyFn: async (text: string, opts: any) => {
        notifiedCalls.push({ text, opts });
        return true;
      },
      postAssistant: (text: string) => {
        assistantCalls.push(text);
      },
    };

    // 22:55 不触发
    const tooEarly = await sweepGitHygieneSchedule({
      ...baseDeps,
      now: () => Date.parse("2026-12-04T22:55:00+08:00"),
    });
    expect(tooEarly).toBeNull();
    expect(notifiedCalls).toHaveLength(0);

    // 23:00 触发一次，走 act + quietExempt + share 链接 + 主对话同步
    const at2300 = await sweepGitHygieneSchedule({
      ...baseDeps,
      now: () => Date.parse("2026-12-04T23:00:00+08:00"),
    });
    expect(at2300?.notified).toBe(true);
    expect(at2300?.shareUrl).toContain("/share/link/");
    expect(at2300?.shareVisibility).toBe("link");
    expect(notifiedCalls).toHaveLength(1);
    expect(notifiedCalls[0]!.opts.level).toBe("act");
    expect(notifiedCalls[0]!.opts.quietExempt).toBe(true);
    expect(notifiedCalls[0]!.opts.actions[0].url).toBe(at2300?.shareUrl);
    expect(notifiedCalls[0]!.opts.actions[0].text).toContain("免登");
    expect(assistantCalls).toHaveLength(1);
    expect(assistantCalls[0]).toContain(at2300?.shareUrl);
    expect(assistantCalls[0]).toContain("免登");

    // 同日 23:10 不重复触发
    const sameDay = await sweepGitHygieneSchedule({
      ...baseDeps,
      now: () => Date.parse("2026-12-04T23:10:00+08:00"),
    });
    expect(sameDay).toBeNull();

    // 次日 23:00，由于状态指纹未变且在 3 天冷却期内，应静默
    const nextDay = await sweepGitHygieneSchedule({
      ...baseDeps,
      now: () => Date.parse("2026-12-05T23:00:00+08:00"),
    });
    expect(nextDay?.notified).toBe(false);
    expect(nextDay?.reason).toBe("cooldown");
    expect(notifiedCalls).toHaveLength(1);

    // 新增另一个未提交文件，指纹变化，应立即打破冷却重新提醒
    const dirtyFile2 = join(repoDir, "note2.txt");
    writeFileSync(dirtyFile2, "v2\n");
    utimesSync(dirtyFile2, oldTime, oldTime);
    const broken = await runGitHygieneCheck({
      deps: { ...baseDeps, now: () => Date.parse("2026-12-05T23:05:00+08:00") },
    });
    expect(broken.notified).toBe(true);
    expect(notifiedCalls).toHaveLength(2);
  });
});

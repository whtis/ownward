import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  formatGitHygieneSchedule,
  gitHygieneConfig,
  gitHygieneCronExpr,
  gitHygieneScheduleInfo,
  nextGitHygieneRunAt,
  normalizeGitHygieneFrequency,
  normalizeGitHygieneSchedule,
  normalizeGitHygieneWeekday,
  renderGitHygieneHtml,
  resolveGitHygieneConfig,
  runGitHygieneCheck,
  scanGitHygiene,
  sweepGitHygieneSchedule,
} from "./git-hygiene.ts";
import { ROOT } from "./util.ts";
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
        staleBranchDays: 14,
        staleStashDays: 7,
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

  test("deduplicates by fingerprint across cooldown, notifies with quietExempt, and supports explicit daily schedule", async () => {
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
        frequency: "daily" as const,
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

  test("defaults to weekly Friday 17:00 and normalizes config inputs with legacy weekdaysOnly compatibility", () => {
    // 直接读取仓库 config.default.json，避免受本机或预发布 dev/config.json（如 gitHygiene.enabled=false）覆盖污染
    const defaultJson = JSON.parse(readFileSync(join(ROOT, "config.default.json"), "utf8"));
    const def = resolveGitHygieneConfig(defaultJson.gitHygiene);
    expect(def.enabled).toBe(true);
    expect(def.frequency).toBe("weekly");
    expect(def.weekday).toBe("fri");
    expect(def.schedule).toBe("17:00");
    expect(gitHygieneCronExpr(def)).toBe("0 17 * * 5");
    expect(formatGitHygieneSchedule(def)).toBe("每周五 17:00");

    // 预发布/本机禁用开关生效，且不影响默认频率与 override 透传
    const stagedDisabled = resolveGitHygieneConfig({ ...defaultJson.gitHygiene, enabled: false });
    expect(stagedDisabled.enabled).toBe(false);
    expect(stagedDisabled.frequency).toBe("weekly");
    const overridden = gitHygieneConfig({ enabled: true, frequency: "weekly", weekday: "fri", schedule: "17:00" });
    expect(overridden.enabled).toBe(true);
    expect(overridden.frequency).toBe("weekly");

    // 非法值安全回退默认值
    expect(normalizeGitHygieneFrequency("monthly")).toBe("weekly");
    expect(normalizeGitHygieneWeekday("funday")).toBe("fri");
    expect(normalizeGitHygieneSchedule("25:99")).toBe("17:00");
    expect(normalizeGitHygieneSchedule("9:05")).toBe("09:05");

    // 星期别名与数字兼容
    expect(normalizeGitHygieneWeekday(5)).toBe("fri");
    expect(normalizeGitHygieneWeekday("Friday")).toBe("fri");
    expect(normalizeGitHygieneWeekday("周三")).toBe("wed");
    expect(normalizeGitHygieneWeekday(7)).toBe("sun");

    // 兼容旧本机 config.json 残留 weekdaysOnly: true（未显式指定 frequency 时视作 weekdays）
    const legacyLocal = resolveGitHygieneConfig(
      { ...defaultJson.gitHygiene, weekdaysOnly: true, schedule: "18:30" },
      undefined,
      { weekdaysOnly: true, schedule: "18:30" },
    );
    expect(legacyLocal.frequency).toBe("weekdays");
    expect(legacyLocal.schedule).toBe("18:30");
    expect(gitHygieneCronExpr(legacyLocal)).toBe("30 18 * * 1-5");
    expect(formatGitHygieneSchedule(legacyLocal)).toBe("工作日 18:30");

    // 新字段 frequency 显式存在时优先于残留 weekdaysOnly
    const migratedLocal = resolveGitHygieneConfig(
      { ...defaultJson.gitHygiene, frequency: "weekly", weekdaysOnly: true },
      undefined,
      { frequency: "weekly", weekdaysOnly: true },
    );
    expect(migratedLocal.frequency).toBe("weekly");

    // 显式 override 传 weekdaysOnly: true 同样兼容
    const legacyOverride = resolveGitHygieneConfig(defaultJson.gitHygiene, { weekdaysOnly: true, schedule: "18:30" });
    expect(legacyOverride.frequency).toBe("weekdays");
    expect(legacyOverride.schedule).toBe("18:30");
  });

  test("computes next weekly Friday 17:00 run time across midweek, pre/post Friday 17:00, weekend, restart, and year boundary", () => {
    const tz = "Asia/Shanghai";
    const baseCfg = { enabled: true, frequency: "weekly" as const, weekday: "fri" as const, schedule: "17:00" };

    // 周中（周二 2026-12-15 19:35 / 周四 2026-12-17 23:59）→ 本周五 17:00
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-15T19:35:00+08:00") })?.toISOString())
      .toBe("2026-12-18T09:00:00.000Z");
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-17T23:59:00+08:00") })?.toISOString())
      .toBe("2026-12-18T09:00:00.000Z");

    // 周五 17:00 前（16:59:59）→ 当天 17:00
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-18T16:59:59+08:00") })?.toISOString())
      .toBe("2026-12-18T09:00:00.000Z");

    // 周五 17:00 整点：未触发返回本次；当日已触发返回下周五 17:00
    expect(nextGitHygieneRunAt({
      config: baseCfg, timeZone: tz, now: Date.parse("2026-12-18T17:00:00+08:00"), lastScheduledDate: "2026-12-11",
    })?.toISOString()).toBe("2026-12-18T09:00:00.000Z");
    expect(nextGitHygieneRunAt({
      config: baseCfg, timeZone: tz, now: Date.parse("2026-12-18T17:00:00+08:00"), lastScheduledDate: "2026-12-18",
    })?.toISOString()).toBe("2026-12-25T09:00:00.000Z");

    // 周五 17:00 后（17:00:01 / 17:30 / 19:00 错过窗口）→ 下周五 17:00
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-18T17:00:01+08:00") })?.toISOString())
      .toBe("2026-12-25T09:00:00.000Z");
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-18T19:00:00+08:00") })?.toISOString())
      .toBe("2026-12-25T09:00:00.000Z");

    // 周末（周六 17:00 / 周日 10:00）→ 下周五 17:00
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-19T17:00:00+08:00") })?.toISOString())
      .toBe("2026-12-25T09:00:00.000Z");
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-20T10:00:00+08:00") })?.toISOString())
      .toBe("2026-12-25T09:00:00.000Z");

    // 重启恢复：从持久化 state 文件读取 lastScheduledDate，即使同日重启仍跳到下周五
    const dataRoot = freshDir("ownward-gh-next-");
    writeFileSync(join(dataRoot, "git-hygiene-state.json"), JSON.stringify({ lastScheduledDate: "2026-12-18", seen: {} }));
    const info = gitHygieneScheduleInfo({ config: baseCfg, timeZone: tz, dataRoot, now: Date.parse("2026-12-18T16:50:00+08:00") });
    expect(info.lastScheduledDate).toBe("2026-12-18");
    expect(info.nextRunAt).toBe("2026-12-25T09:00:00.000Z");
    expect(info.cron).toBe("0 17 * * 5");
    expect(info.label).toBe("每周五 17:00");

    // 跨年边界（2026-12-25 17:05 → 2027-01-01 17:00）
    expect(nextGitHygieneRunAt({ config: baseCfg, timeZone: tz, now: Date.parse("2026-12-25T17:05:00+08:00") })?.toISOString())
      .toBe("2027-01-01T09:00:00.000Z");

    // 关闭时返回 null
    expect(nextGitHygieneRunAt({ config: { ...baseCfg, enabled: false }, timeZone: tz, now: Date.parse("2026-12-15T19:35:00+08:00") })).toBeNull();
  });

  test("triggers once per week on Friday 17:00, skips midweek/weekend/missed window, and prevents duplicate runs across restarts", async () => {
    const base = freshDir("ownward-gh-weekly-");
    const workRoot = join(base, "work");
    const dataRoot = join(base, "data");
    const missedDataRoot = join(base, "data-missed");
    const shareRoot = join(base, "share");
    mkdirSync(workRoot, { recursive: true });

    const { repoDir } = initRepoWithRemote(workRoot, "svc-weekly");
    const dirtyFile = join(repoDir, "wip.txt");
    writeFileSync(dirtyFile, "wip\n");
    const oldTime = new Date(Date.parse("2026-12-10T10:00:00+08:00"));
    utimesSync(dirtyFile, oldTime, oldTime);
    utimesSync(join(repoDir, ".git", "index"), oldTime, oldTime);

    const notifiedAt: string[] = [];
    const baseDeps = {
      config: {
        enabled: true,
        frequency: "weekly" as const,
        weekday: "fri" as const,
        schedule: "17:00",
        includeRoots: [workRoot],
        excludePatterns: [],
        activeGraceMinutes: 60,
        cooldownDays: 3,
        postToAssistant: false,
      },
      dataRoot,
      shareRoot,
      timeZone: "Asia/Shanghai",
      roles: () => [],
      tasks: () => [],
      worktrees: async () => ({ root: "/tmp/wt", entries: [], totalKb: 0 }),
      notifyFn: async (_text: string, opts: any) => {
        notifiedAt.push(String(opts.key || ""));
        return true;
      },
    };

    // 周中（周一/周二/周四 17:00）均不触发
    for (const iso of ["2026-12-14T17:00:00+08:00", "2026-12-15T17:00:00+08:00", "2026-12-17T17:00:00+08:00"]) {
      expect(await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse(iso) })).toBeNull();
    }
    // 周五 17:00 前不触发
    expect(await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse("2026-12-18T16:59:00+08:00") })).toBeNull();
    expect(notifiedAt).toEqual([]);

    // 周五 17:00 正常触发一次
    const fri1 = await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse("2026-12-18T17:00:00+08:00") });
    expect(fri1?.notified).toBe(true);
    expect(notifiedAt).toEqual(["git-hygiene:2026-12-18"]);

    // 同周五 17:10 / 18:00 / 18:30（含重启后重读磁盘状态）均不重复触发
    for (const iso of ["2026-12-18T17:10:00+08:00", "2026-12-18T18:00:00+08:00", "2026-12-18T18:30:00+08:00"]) {
      expect(await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse(iso) })).toBeNull();
    }
    // 周末不触发
    for (const iso of ["2026-12-19T17:00:00+08:00", "2026-12-20T17:00:00+08:00"]) {
      expect(await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse(iso) })).toBeNull();
    }
    expect(notifiedAt).toEqual(["git-hygiene:2026-12-18"]);

    // 下周五 17:00（间隔 7 天 >= 3 天冷却）再次触发一次
    const fri2 = await sweepGitHygieneSchedule({ ...baseDeps, now: () => Date.parse("2026-12-25T17:00:00+08:00") });
    expect(fri2?.notified).toBe(true);
    expect(notifiedAt).toEqual(["git-hygiene:2026-12-18", "git-hygiene:2026-12-25"]);

    // 错过窗口边界（从未运行或两周前运行）：周五 18:31 / 19:00 / 周六 / 下周一重启不立即补跑
    mkdirSync(missedDataRoot, { recursive: true });
    writeFileSync(join(missedDataRoot, "git-hygiene-state.json"), JSON.stringify({ lastScheduledDate: "2026-12-04", seen: {} }));
    for (const iso of [
      "2026-12-18T18:31:00+08:00",
      "2026-12-18T19:00:00+08:00",
      "2026-12-19T10:00:00+08:00",
      "2026-12-21T09:00:00+08:00",
    ]) {
      expect(await sweepGitHygieneSchedule({ ...baseDeps, dataRoot: missedDataRoot, now: () => Date.parse(iso) })).toBeNull();
    }
    // 但周五 17:45（在 90 分钟休眠补跑窗内且当日尚未运行）可补跑一次，之后同日不再重复
    const catchup = await sweepGitHygieneSchedule({
      ...baseDeps,
      dataRoot: missedDataRoot,
      now: () => Date.parse("2026-12-18T17:45:00+08:00"),
    });
    expect(catchup?.notified).toBe(true);
    expect(await sweepGitHygieneSchedule({
      ...baseDeps,
      dataRoot: missedDataRoot,
      now: () => Date.parse("2026-12-18T18:10:00+08:00"),
    })).toBeNull();
  });

  test("weekly mode on a custom non-Friday weekday still delivers P2-only summary without deferring to Friday", async () => {
    const base = freshDir("ownward-gh-p2-");
    const workRoot = join(base, "work");
    const dataRoot = join(base, "data");
    const shareRoot = join(base, "share");
    mkdirSync(workRoot, { recursive: true });

    const { repoDir } = initRepoWithRemote(workRoot, "svc-p2");
    git(repoDir, "checkout", "-b", "feat/merged-only");
    git(repoDir, "checkout", "main");

    let notified = 0;
    const res = await sweepGitHygieneSchedule({
      config: {
        enabled: true,
        frequency: "weekly",
        weekday: "wed",
        schedule: "17:00",
        includeRoots: [workRoot],
        excludePatterns: [],
        postToAssistant: false,
      },
      dataRoot,
      shareRoot,
      timeZone: "Asia/Shanghai",
      now: () => Date.parse("2026-12-16T17:00:00+08:00"), // 周三 17:00
      roles: () => [],
      tasks: () => [],
      worktrees: async () => ({ root: "/tmp/wt", entries: [], totalKb: 0 }),
      notifyFn: async () => { notified++; return true; },
    });
    expect(res?.notified).toBe(true);
    expect(res?.reason).toBe("p2-summary");
    expect(notified).toBe(1);
  });
});

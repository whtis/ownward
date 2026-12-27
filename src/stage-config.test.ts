import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { prodVaultRoot, STAGING_PORT, stagingConfig } from "../scripts/stage-config.ts";
import { consoleFailures, SMOKE_PAGES } from "../scripts/stage-smoke.ts";

const PROD = "/w/app/prod", DEV = "/w/app/dev";
const prod = {
  owner: { name: "Tis" },
  dashboard: { port: 4517, listen: "all" },
  notify: { macos: true, lark: true, larkUserId: "ou_x" },
  heartbeat: { enabled: true, intervalMin: 10 },
  vault: { root: "~/ownward-vault/work-log", autoSync: true, workRemoteMatch: "acme-org" },
  connectors: { lark: { enabled: true, pollMin: 3 }, github: { enabled: true } },
  plugins: {
    sample: { enabled: true, dataDir: `${PROD}/data/plugins/sample` },
    other: { enabled: true, dataDir: `${PROD}/data/plugins/other` },
  },
  assistant: { lark: { enabled: true }, name: "Ownward" },
  architecture: { allowFullAccess: true, allowedRoots: ["/w"] },
  dispatch: { worktreeRoot: "~/workspace/.worktrees/", worktreeRetentionDays: 7, defaults: { dir: "~/workspace", permission: "" } },
  activeEngine: { provider: "agy", model: "gemini-4-neon", effort: "medium" },
  providers: { codex: { enabled: true }, agy: { enabled: true } },
};
const opts = { prodRoot: PROD, devRoot: DEV, vaultCopy: `${DEV}/data/staging-vault` };

describe("staging config = production config + V4 safety overlay", () => {
  test("everything that touches shared external state is switched off; the rest stays production", () => {
    const before = JSON.stringify(prod);
    const { config: c, overrides } = stagingConfig(prod, opts);
    expect(JSON.stringify(prod)).toBe(before);
    expect(c.prerelease).toEqual({ enabled: true });
    expect(c.dashboard).toEqual({ port: STAGING_PORT, listen: "local" });
    expect(c.notify).toEqual({ macos: false, lark: false, larkUserId: "ou_x" });
    expect(c.heartbeat.enabled).toBe(false);
    expect(c.assistant).toEqual({ lark: { enabled: false }, name: "Ownward" });
    expect(overrides).toContain("assistant.lark.enabled");
    expect(c.vault).toEqual({ root: `${DEV}/data/staging-vault`, autoSync: false, workRemoteMatch: "acme-org" });
    expect(c.share).toEqual({ root: `${DEV}/data/staging-share` });
    expect(c.gitHygiene).toEqual({ enabled: false });
    expect(c.memory).toEqual({ dailyExtract: { enabled: false }, autoStatus: { enabled: false } });
    expect(Object.values(c.connectors).map((s: any) => s.enabled)).toEqual([false, false]);
    expect(c.plugins.sample.enabled).toBe(false);
    expect(c.plugins.other.enabled).toBe(false);
    expect(c.dispatch).toEqual({ worktreeRoot: "~/workspace/.worktrees-staging", worktreeRetentionDays: 0, defaults: { dir: "~/workspace", permission: "" } });
    expect(c.architecture).toEqual(prod.architecture);
    expect(c.activeEngine).toEqual(prod.activeEngine);
    expect(c.providers).toEqual(prod.providers);
    expect(c.owner).toEqual(prod.owner);
    expect(overrides).toContain("connectors.lark.enabled");
  });

  test("paths into the production data dir are rewritten to dev; plugins can be opted in explicitly", () => {
    const { config: c } = stagingConfig(prod, { ...opts, allowPlugins: ["sample"] });
    expect(c.plugins.sample).toEqual({ enabled: true, dataDir: `${DEV}/data/plugins/sample` });
    expect(c.plugins.other.enabled).toBe(false);
    const { config: d } = stagingConfig({ x: `${PROD}/data-old/a`, y: `${PROD}/data` }, opts);
    expect(d.x).toBe(`${PROD}/data-old/a`);
    expect(d.y).toBe(`${DEV}/data`);
  });

  test("defaults when production leaves things unset", () => {
    const { config: c, overrides } = stagingConfig({}, opts);
    expect(c.assistant).toBeUndefined();
    expect(c.dispatch.worktreeRoot).toBe("~/.ownward-worktrees-staging");
    expect(c.dashboard.port).toBe(STAGING_PORT);
    expect(overrides).toContain("prerelease.enabled");
    expect(prodVaultRoot({}, PROD)).toMatch(/\/Documents\/ownward-vault$/);
    expect(prodVaultRoot({ vault: { root: "/abs/vault" } }, PROD)).toBe("/abs/vault");
  });

  test("staging disables lark inboxSync and every bound bot in connectors.lark.bots", () => {
    const prodWithBots = {
      ...prod,
      connectors: {
        ...prod.connectors,
        lark: {
          enabled: true,
          inboxSync: true,
          bots: [
            { id: "tisme", profile: "Tis.AI分身", target: { kind: "assistant" }, ownerOpenId: "ou_x", enabled: true },
            { id: "role-ops", profile: "运营Agent", target: { kind: "role", roleId: "ops" }, ownerOpenId: "ou_y", enabled: true },
          ],
        },
      },
    };
    const { config: c, overrides } = stagingConfig(prodWithBots, opts);
    expect(c.connectors.lark.enabled).toBe(false);
    expect(c.connectors.lark.inboxSync).toBe(false);
    expect(c.connectors.lark.bots.map((b: any) => b.enabled)).toEqual([false, false]);
    expect(overrides).toContain("connectors.lark.inboxSync");
    expect(overrides).toContain("connectors.lark.bots");
  });
});

describe("V4 staging mode in daemon & workbench", () => {
  const src = readFileSync(join(import.meta.dir, "daemon.ts"), "utf8");
  const main = src.slice(src.indexOf("async function main()"));
  const lines = main.split("\n");
  const guarded = (i: number) => {
    if (/!staging\b/.test(lines[i])) return true;
    for (let j = i - 1; j >= 0; j--) {
      if (/^ {2}if \([^)]*!staging\b[^)]*\) \{/.test(lines[j])) return true;
      if (/^ {2}\}/.test(lines[j])) return false;
    }
    return false;
  };
  const shared = [
    "syncPluginShifts",
    "runPluginMonitorsOnce",
    "runTriage()",
    "shiftService().start()",
    "setTimeout(sweep, 120_000)",
    "sweepMemoryChores",
    "sweepCapture",
    "m.sweepHarvest()",
    "sweepDaemonTranscripts",
    "sweepMeetingReminders",
    "sweepDailyMemoryExtract",
    "runHeartbeat()",
    "sweepBreakerNotices",
  ];
  test.each(shared)("%s only starts outside staging", (marker) => {
    const hits = lines.map((l, i) => (l.includes(marker) ? i : -1)).filter((i) => i >= 0);
    expect(hits.length).toBeGreaterThan(0);
    for (const i of hits) expect({ marker, line: lines[i].trim().slice(0, 80), guarded: guarded(i) }).toMatchObject({ guarded: true });
  });

  test("tasks that end in staging are not harvested into vault", () => {
    const reap = main.slice(main.indexOf("const reapOne = async"));
    expect(reap.indexOf("if (staging) return;")).toBeGreaterThan(-1);
    expect(reap.indexOf("if (staging) return;")).toBeLessThan(reap.indexOf("await harvestTask(t)"));
  });

  test("built-in daily-digest scheduler, route, and config are retired", () => {
    const workbench = readFileSync(join(import.meta.dir, "workbench.ts"), "utf8");
    const defaults = JSON.parse(readFileSync(join(import.meta.dir, "..", "config.default.json"), "utf8"));
    expect(src).not.toContain("daily-digest");
    expect(src).not.toContain("sweepDigest");
    expect(workbench).not.toContain("/api/digest/run");
    expect("digest" in defaults).toBe(false);
    expect(existsSync(join(import.meta.dir, "daily-digest.ts"))).toBe(false);
  });

  test("the V4 workbench marks a staging instance", () => {
    const server = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
    const app = readFileSync(join(import.meta.dir, "..", "web", "src", "app.tsx"), "utf8");
    expect(server).toContain("staging: cfg.prerelease?.enabled === true");
    expect(app).toContain("const staging = daemonState.value?.staging === true;");
    expect(app).toContain('<em class="nx-staging">{t("预发布")}</em>');
  });

  test("stage-smoke parses console uncaught/resource failures cleanly", () => {
    expect(SMOKE_PAGES[0].path).toBe("/");
    expect(SMOKE_PAGES).toContainEqual({ label: "next-workflow", path: "/?tab=work&item=new:workflow" });
    expect(SMOKE_PAGES.some((p) => p.path.startsWith("/legacy"))).toBe(false);
    const stderr = [
      '[1:2:0922/1:INFO:CONSOLE:1] "Uncaught TypeError: x is null", source: http://127.0.0.1:4519/notes.js (12)',
      '[1:2:0922/1:INFO:CONSOLE:0] "Failed to load resource: the server responded with a status of 404 (Not Found)", source: http://127.0.0.1:4519/nope.js (0)',
      '[1:2:0922/1:INFO:CONSOLE:3] "just a log line", source: http://127.0.0.1:4519/app.js (3)',
      '[1:2:0922/1:INFO:CONSOLE:1] "Uncaught (in promise) Error: boom", source:  (0)',
    ].join("\n");
    expect(consoleFailures(stderr)).toEqual([
      "Uncaught TypeError: x is null  (http://127.0.0.1:4519/notes.js)",
      "Failed to load resource: the server responded with a status of 404 (Not Found)  (http://127.0.0.1:4519/nope.js)",
      "Uncaught (in promise) Error: boom",
    ]);
  });
});

describe("scripts/stage.sh concurrent multi-feature git train & mutex lock", () => {
  const stageSh = join(import.meta.dir, "..", "scripts", "stage.sh");
  const sh = (cwd: string, cmd: string, extraEnv: Record<string, string> = {}) =>
    Bun.spawnSync(["bash", "-c", cmd], {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com", ...extraEnv },
    });

  test("parallel features off same master: auto-merges onto advanced master, supports integration train & --reset fast-track", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-stage-train-"));
    const prodDir = join(root, "prod");
    const devDir = join(root, "dev");
    mkdirSync(prodDir, { recursive: true });
    try {
      expect(sh(prodDir, "git init -b master && echo base > base.txt && git add . && git commit -m 'init'").exitCode).toBe(0);
      // 两个并发 feature 从同一个初始 master 分叉，改不同文件
      expect(sh(prodDir, "git checkout -b feat/a master && echo a > a.txt && git add a.txt && git commit -m 'feat a'").exitCode).toBe(0);
      expect(sh(prodDir, "git checkout -b feat/b master && echo b > b.txt && git add b.txt && git commit -m 'feat b'").exitCode).toBe(0);
      expect(sh(prodDir, "git checkout -b feat/c master && echo c > c.txt && git add c.txt && git commit -m 'feat c'").exitCode).toBe(0);
      expect(sh(prodDir, "git checkout master").exitCode).toBe(0);

      const env = { OWNWARD_STAGE_PROD_ROOT: prodDir, OWNWARD_STAGE_DEV_ROOT: devDir };
      // 1) feat/a 预发布并快进上生产 master
      const r1 = sh(prodDir, `. "${stageSh}" && ensure_dev && sync_dev_branch feat/a 0`, env);
      expect(r1.exitCode, r1.stderr.toString()).toBe(0);
      expect(sh(prodDir, "git merge --ff-only dev").exitCode).toBe(0);
      expect(existsSync(join(prodDir, "a.txt"))).toBe(true);

      // 2) feat/b 从旧 master 分出，无需人工 rebase：sync_dev_branch 自动基于新 master 合并 feat/b，且 master 可直接 ff-only 合入！
      const r2 = sh(prodDir, `. "${stageSh}" && ensure_dev && sync_dev_branch feat/b 0`, env);
      expect(r2.exitCode, r2.stderr.toString()).toBe(0);
      expect(existsSync(join(devDir, "a.txt"))).toBe(true);
      expect(existsSync(join(devDir, "b.txt"))).toBe(true);

      // 3) 此时 feat/b 尚未合入 master（停在预发布预览），feat/c 不加 --reset 走「集成列车」：dev 同时含 b 和 c
      const r3 = sh(prodDir, `. "${stageSh}" && ensure_dev && sync_dev_branch feat/c 0`, env);
      expect(r3.exitCode, r3.stderr.toString()).toBe(0);
      expect(existsSync(join(devDir, "b.txt"))).toBe(true);
      expect(existsSync(join(devDir, "c.txt"))).toBe(true);

      // 4) 若只想独立先发 feat/c（不夹带未发布的 feat/b），加 --reset (reset_dev=1)：dev 回到最新 master + feat/c
      const r4 = sh(prodDir, `. "${stageSh}" && ensure_dev && sync_dev_branch feat/c 1`, env);
      expect(r4.exitCode, r4.stderr.toString()).toBe(0);
      expect(existsSync(join(devDir, "a.txt"))).toBe(true);
      expect(existsSync(join(devDir, "b.txt"))).toBe(false);
      expect(existsSync(join(devDir, "c.txt"))).toBe(true);
      // 且生产 master 依然可以无冲突 fast-forward 到 dev！
      expect(sh(prodDir, "git merge --ff-only dev").exitCode).toBe(0);
      expect(existsSync(join(prodDir, "c.txt"))).toBe(true);
      expect(existsSync(join(prodDir, "b.txt"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("acquire_stage_lock blocks concurrent --no-wait with exit 75 and reclaims stale dead-PID lock", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-stage-lock-"));
    const prodDir = join(root, "prod");
    const devDir = join(root, "dev");
    mkdirSync(prodDir, { recursive: true });
    try {
      expect(sh(prodDir, "git init -b master && echo x > x && git add . && git commit -m 'init'").exitCode).toBe(0);
      const env = { OWNWARD_STAGE_PROD_ROOT: prodDir, OWNWARD_STAGE_DEV_ROOT: devDir };
      expect(sh(prodDir, `. "${stageSh}" && ensure_dev`, env).exitCode).toBe(0);

      // 模拟存活的当前进程占锁 → 并发 --no-wait 立即返回 75，且不误删别人的锁
      const lockDir = join(devDir, "data", "staging", ".stage.lock");
      mkdirSync(lockDir, { recursive: true });
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, action: "up:feat/a" }));
      const blocked = sh(prodDir, `. "${stageSh}" && acquire_stage_lock "up:feat/b" 1`, env);
      expect(blocked.exitCode).toBe(75);
      expect(existsSync(join(lockDir, "owner.json"))).toBe(true);

      // 模拟已退出进程的残留死锁（pid 999999）→ 自动回收并成功拿锁、退出时自动释放
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: 999999, action: "crashed" }));
      const reclaimed = sh(prodDir, `. "${stageSh}" && acquire_stage_lock "up:feat/b" 1`, env);
      expect(reclaimed.exitCode, reclaimed.stderr.toString()).toBe(0);
      expect(existsSync(lockDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// 新用户 Onboarding 单元测试：
// 验证历史会话按项目聚合、CLI 白名单安装与回退、allowedRoots 自动放行、三档沉淀深度（roles-only / distill / full）及 HUMAN_ONLY 门禁。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { isolatedEnv, prepareRoot } from "../test/daemon-fixture.ts";
import { routeConfig } from "./config/routes.ts";
import {
  buildCliSpecs,
  onboardingProgress,
  startOnboardingImports,
  dismissOnboarding,
  importOnboardingProjects,
  installOnboardingCli,
  scanOnboardingState,
  useOnboardingForTest,
} from "./onboarding.ts";
import { fmt } from "./util.ts";
import { readImportedSessions } from "./onboarding-index.ts";
import type { ProjectIdentity } from "./project-identity.ts";
import { listProjectCandidates } from "./project-memory.ts";
import { useRoleAutoForTest } from "./role-auto.ts";
import { listRoles, useVaultForTest } from "./roles.ts";

const tempDirs: string[] = [];

afterEach(() => {
  useOnboardingForTest(null);
  useRoleAutoForTest(null);
  useVaultForTest(null);
});

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function createSandbox() {
  const root = mkdtempSync(join(tmpdir(), "ownward-onboard-test-"));
  tempDirs.push(root);
  const vault = join(root, "vault");
  const data = join(root, "data");
  const cfgDir = join(root, "cfg");
  const repoA = join(root, "repos", "api-gateway");
  const repoB = join(root, "repos", "web-portal");
  mkdirSync(vault, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(join(repoA, "README.md"), "# API Gateway\nHandles OAuth2 token rotation.\n");
  writeFileSync(join(cfgDir, "config.default.json"), readFileSync(join(import.meta.dir, "..", "config.default.json"), "utf8"));
  writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ architecture: { allowedRoots: [join(root, "other")] } }, null, 2));

  const idMap = new Map<string, ProjectIdentity>([
    [repoA, { root: repoA, scope: "", slug: "api-gateway", aliases: [], label: "api-gateway" }],
    [repoB, { root: repoB, scope: "", slug: "web-portal", aliases: [], label: "web-portal" }],
  ]);

  useVaultForTest(vault, [""]);
  useRoleAutoForTest({ identity: (dir) => idMap.get(dir) ?? null, dataRoot: data });

  return {
    root,
    vault,
    data,
    repoA,
    repoB,
    idMap,
    files: { defaultFile: join(cfgDir, "config.default.json"), overrideFile: join(cfgDir, "config.json") },
  };
}

async function waitImport() {
  for (let i = 0; i < 300 && onboardingProgress().job.status === "running"; i++) await Bun.sleep(10);
  return onboardingProgress().job;
}

describe("V4 Onboarding backend", () => {
  test("scanOnboardingState 按 Git 仓库聚合 CC / Codex / AGY 历史会话并标记推荐导入项", async () => {
    const sb = createSandbox();
    const now = Date.now();
    useOnboardingForTest({
      dataDir: () => sb.data,
      identityOf: (dir) => sb.idMap.get(dir) ?? null,
      probeClis: () => ({
        agy: { id: "agy", installed: true, bin: "/usr/local/bin/agy" },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: true, bin: "/usr/local/bin/codex" },
        codebuddy: { id: "codebuddy", installed: false, bin: null },
        pi: { id: "pi", installed: false, bin: null },
        installedProviders: ["agy", "codex"],
        recommendedProvider: "agy",
        probedAt: new Date(now).toISOString(),
      }),
      listObserved: async () => [
        { id: "agy:1", provider: "agy", cwd: sb.repoA, title: "实现双令牌滑动轮换", mtime: now - 1000 },
        { id: "cdx:2", provider: "codex", cwd: sb.repoA, title: "补充限流中间件单测", mtime: now - 5000 },
        { id: "agy:3", provider: "agy", cwd: sb.repoB, title: "修复登录跳转循环", mtime: now - 9000 },
      ],
    });

    const st = await scanOnboardingState();
    expect(st.totalSessions).toBe(3);
    expect(st.existingRolesCount).toBe(0);
    expect(st.projects.map((p) => ({ slug: p.slug, count: p.sessionCount, recommended: p.recommended }))).toEqual([
      { slug: "api-gateway", count: 2, recommended: true },
      { slug: "web-portal", count: 1, recommended: true },
    ]);
    expect(st.projects[0]?.providers).toEqual(["agy", "codex"]);
    expect(st.projects[0]?.sampleTitles).toEqual(["实现双令牌滑动轮换", "补充限流中间件单测"]);
  });

  test("buildCliSpecs 覆盖全部五家引擎并按 providers.<id>.enabled 输出真实启用态", () => {
    const probe = {
      agy: { id: "agy" as const, installed: true, bin: "/usr/local/bin/agy" },
      claude: { id: "claude" as const, installed: true, bin: "/usr/local/bin/claude" },
      codex: { id: "codex" as const, installed: false, bin: null },
      codebuddy: { id: "codebuddy" as const, installed: true, bin: "/usr/local/bin/codebuddy" },
      pi: { id: "pi" as const, installed: true, bin: "/usr/local/bin/pi" },
      installedProviders: ["claude" as const, "agy" as const, "pi" as const],
      recommendedProvider: "claude" as const,
      probedAt: new Date().toISOString(),
    };
    const specs = buildCliSpecs(probe, {
      providers: {
        "claude-code": { enabled: false },
        codex: { enabled: true },
        agy: { enabled: true },
        codebuddy: { enabled: false },
        pi: { enabled: true },
      },
    });
    expect(specs.map((s) => ({ id: s.id, enabled: s.enabled, installed: s.installed }))).toEqual([
      { id: "agy", enabled: true, installed: true },
      { id: "claude", enabled: false, installed: true },
      { id: "codex", enabled: true, installed: false },
      { id: "codebuddy", enabled: false, installed: true },
      { id: "pi", enabled: true, installed: true },
    ]);
  });

  test("installOnboardingCli 严格校验白名单，支持 bun 失败后自动回退到 ~/.npm-global", async () => {
    const sb = createSandbox();
    const spawned: string[][] = [];
    let codexInstalled = false;
    useOnboardingForTest({
      dataDir: () => sb.data,
      probeClis: () => ({
        agy: { id: "agy", installed: true, bin: "/usr/local/bin/agy" },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: codexInstalled, bin: codexInstalled ? "/Users/dev/.npm-global/bin/codex" : null },
        codebuddy: { id: "codebuddy", installed: false, bin: null },
        pi: { id: "pi", installed: false, bin: null },
        installedProviders: codexInstalled ? ["agy", "codex"] : ["agy"],
        recommendedProvider: "agy",
        probedAt: new Date().toISOString(),
      }),
      spawnInstall: async (cmd) => {
        spawned.push(cmd);
        if (cmd[0] !== "npm") return { code: 1, stderr: "bun global failed" };
        codexInstalled = true;
        return { code: 0, stderr: "" };
      },
    });

    const bad = await installOnboardingCli("agy; rm -rf /");
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(400);
    expect(spawned.length).toBe(0);

    const ok = await installOnboardingCli("codex");
    expect(ok.ok).toBe(true);
    expect(spawned.length).toBe(2);
    expect(spawned[1]?.slice(0, 4)).toEqual(["npm", "install", "-g", "--prefix"]);
    expect(spawned[1]?.at(-1)).toBe("@openai/codex");
  });

  test("importOnboardingProjects 支持 roles-only 与 distill/full 深度，自动补齐 allowedRoots 并生成候选记忆与日志", async () => {
    const sb = createSandbox();
    let llmCalls = 0;
    useOnboardingForTest({
      dataDir: () => sb.data,
      identityOf: (dir) => sb.idMap.get(dir) ?? null,
      listObserved: async () => [
        { id: "agy:1", provider: "agy", cwd: sb.repoA, title: "实现双令牌滑动轮换", mtime: Date.now() - 1000 },
      ],
      extractTexts: async () => [
        "[USER] 请给网关加 OAuth2 双令牌轮换并保留 30s 宽限窗口\n\n[ASSISTANT] 已完成双令牌滑动轮换与幂等宽限期实现并通过全部测试。",
      ],
      llmDistill: async () => {
        llmCalls++;
        return {
          overview: "API 网关负责统一鉴权、OAuth2 双令牌轮换与多端限流。",
          pitfalls: ["并发刷新必须保留 30s 宽限窗口，避免误吊销"],
          candidates: [
            { text: "刷新令牌轮换统一保留 30s 并发幂等窗口", evidence: "来自会话 agy:1 双令牌改造" },
          ],
          logs: [
            { title: "实现双令牌滑动轮换", problem: "并发刷新误报错", solution: "引入 30s 宽限期缓存" },
          ],
        };
      },
    });

    // 1) roles-only：0 Token 立即建角 + 写 allowedRoots
    const r1 = await importOnboardingProjects({ dirs: [sb.repoB], depth: "roles-only" }, { files: sb.files });
    expect(r1.ok).toBe(true);
    expect(r1.job?.status).toBe("running");
    expect((await waitImport()).rolesCreated).toBe(1);
    expect(llmCalls).toBe(0);
    const savedCfg = JSON.parse(readFileSync(sb.files.overrideFile, "utf8"));
    expect(savedCfg.architecture.allowedRoots).toContain(sb.repoB);

    // 2) distill：后台提炼初始 README、候选记忆（走人工晋升门）与日志
    const r2 = await importOnboardingProjects({ dirs: [sb.repoA], depth: "distill" }, { files: sb.files });
    expect(r2.ok).toBe(true);
    expect((await waitImport()).status).toBe("done");
    expect(readImportedSessions(sb.data).map(s => [s.id, s.projectDir])).toEqual([["agy:1", sb.repoA]]);
    expect(llmCalls).toBe(1);
    expect(listRoles().map((r) => r.primaryProject).sort()).toEqual(["api-gateway", "web-portal"]);

    const readme = readFileSync(join(sb.vault, "projects", "api-gateway", "README.md"), "utf8");
    expect(readme).toContain("API 网关负责统一鉴权");
    expect(readme).toContain("并发刷新必须保留 30s 宽限窗口");

    const cands = listProjectCandidates("api-gateway", "");
    expect(cands.ok).toBe(true);
    if (cands.ok) {
      expect(cands.candidates.length).toBe(1);
      expect(cands.candidates[0]?.text).toContain("30s 并发幂等窗口");
    }

    expect(onboardingProgress().job.logsWritten).toBe(0);
    importOnboardingProjects({ dirs: [sb.repoA], depth: "full" }, { files: sb.files });
    expect((await waitImport()).logsWritten).toBe(1);
    importOnboardingProjects({ dirs: [sb.repoA], depth: "full", requestId: "explicit-new-import" }, { files: sb.files });
    expect((await waitImport()).logsWritten).toBe(0);
    expect(llmCalls).toBe(2);
    expect(readImportedSessions(sb.data).length).toBe(1);
    const logFiles = readdirSync(join(sb.vault, "projects", "api-gateway", "log"));
    expect(logFiles.length).toBe(1);
  });

  test("落盘并响应在任何扫描或建角色之前；并发确认共用任务，daemon 重启可恢复", async () => {
    const sb = createSandbox();
    let release!: () => void;
    const scanner = new Promise<void>((ok) => { release = ok; });
    let reads = 0;
    useOnboardingForTest({
      dataDir: () => sb.data, identityOf: (dir) => sb.idMap.get(dir) ?? null,
      listObserved: async () => { reads++; await scanner; return []; },
    });
    const statuses: string[] = [];
    let afterFirstProject = "";
    startOnboardingImports(job => {
      statuses.push(job.status);
      if (job.doneProjects === 1) afterFirstProject = readFileSync(join(sb.data, "onboarding.json"), "utf8");
    }, { files: sb.files });
    const input = { dirs: [sb.repoA, sb.repoB], depth: "roles-only" };
    const result = importOnboardingProjects(input, { files: sb.files });
    expect(result.status).toBe(202);
    expect(onboardingProgress().state.completedAt).toBeTruthy();
    expect(reads).toBe(0);
    expect(listRoles()).toHaveLength(0);
    expect(JSON.parse(readFileSync(sb.files.overrideFile, "utf8")).architecture.allowedRoots).not.toContain(sb.repoA);
    const parallel = { ...input, requestId: "other-window" };
    expect(importOnboardingProjects(parallel, { files: sb.files }).job?.id).toBe(result.job?.id);
    expect(importOnboardingProjects(input, { files: sb.files }).job?.id).toBe(result.job?.id);
    expect(importOnboardingProjects({ dirs: [sb.repoA], depth: "roles-only" }).status).toBe(409);
    release();
    expect((await waitImport()).doneProjects).toBe(2);
    expect(statuses.filter(s => s === "running").length).toBeGreaterThan(1);
    expect(statuses.at(-1)).toBe("done");
    const replay = importOnboardingProjects(input, { files: sb.files });
    expect(replay.status).toBe(200);
    expect(replay.job?.id).toBe(result.job?.id);
    expect(reads).toBe(1);
    expect(importOnboardingProjects(parallel, { files: sb.files }).job?.status).toBe("done");
    // A directory that was already finished may no longer exist, or the user may
    // have revoked authorization while the daemon was stopped.
    sb.idMap.delete(sb.repoA);
    writeFileSync(sb.files.overrideFile, JSON.stringify({ architecture: { allowedRoots: [sb.repoB] } }));
    writeFileSync(join(sb.data, "onboarding.json"), afterFirstProject);
    startOnboardingImports(() => {}, { files: sb.files });
    expect((await waitImport()).status).toBe("done");
    expect(JSON.parse(readFileSync(sb.files.overrideFile, "utf8")).architecture.allowedRoots).toEqual([sb.repoB]);
    expect(listRoles()).toHaveLength(2);
  });

  test("重试沿用已生成的记忆计划，即使仓库在两轮之间已改变", async () => {
    const sb = createSandbox();
    const logDir = join(sb.vault, "projects", "api-gateway", "log");
    let llmCalls = 0;
    useOnboardingForTest({
      dataDir: () => sb.data, identityOf: (dir) => sb.idMap.get(dir) ?? null,
      listObserved: async () => [], extractTexts: async () => [],
      llmDistill: async () => {
        llmCalls++;
        rmSync(logDir, { recursive: true });
        symlinkSync(sb.root, logDir, process.platform === "win32" ? "junction" : "dir");
        return { overview: "原项目概况", logs: [{ title: "导入", solution: "原始日志" }] };
      },
    });
    const input = { dirs: [sb.repoA], depth: "full" };
    importOnboardingProjects(input, { files: sb.files });
    expect((await waitImport()).status).toBe("error");
    if (process.platform === "win32") rmdirSync(logDir); else unlinkSync(logDir);
    mkdirSync(logDir);
    const outside = join(sb.root, "outside.md");
    writeFileSync(outside, "untouched");
    const monthFile = join(logDir, fmt(new Date(), "date").slice(0, 7) + ".md");
    symlinkSync(outside, monthFile);
    importOnboardingProjects(input, { files: sb.files });
    expect((await waitImport()).status).toBe("error");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    unlinkSync(monthFile);
    const readme = join(sb.vault, "projects", "api-gateway", "README.md");
    unlinkSync(readme);
    symlinkSync(outside, readme);
    importOnboardingProjects(input, { files: sb.files });
    expect((await waitImport()).status).toBe("error");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    unlinkSync(readme);
    writeFileSync(join(sb.repoA, "README.md"), "Changed after interruption");
    importOnboardingProjects(input, { files: sb.files });
    expect((await waitImport()).status).toBe("done");
    expect(llmCalls).toBe(1);
    expect(readFileSync(join(logDir, readdirSync(logDir)[0]!), "utf8")).toContain("原始日志");
  });

  test("所有写操作路由均受 HUMAN_ONLY 保护，拒绝后台 agent 自调", async () => {
    const sb = createSandbox();
    useOnboardingForTest({ dataDir: () => sb.data });
    dismissOnboarding();
    for (const path of ["/api/onboarding/dismiss", "/api/onboarding/install-cli", "/api/onboarding/import"]) {
      const url = new URL(`http://127.0.0.1:4517${path}`);
      const req = new Request(url.toString(), { method: "POST", body: "{}" });
      const res = await routeConfig(req, url, sb.files, { humanWriteDenial: () => "仅允许人工操作" });
      expect(res?.status).toBe(403);
    }
  });

  test("真实 isolatedEnv + Worker 扫描链：git 暂时被杀/超时后不会永久判非 Git，下次扫描能拿到项目", () => {
    const realGit = Bun.which("git");
    expect(realGit).toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), "ownward-onboard-worker-"));
    tempDirs.push(root);
    const dirs = prepareRoot(root);
    const cwd = join(root, "smoke-project");
    const init = Bun.spawnSync([realGit!, "init", "-q", cwd]);
    expect(init.exitCode).toBe(0);
    writeFileSync(join(cwd, "README.md"), "# Import smoke project\n");

    const transcripts = join(dirs.home, ".claude", "projects", "-smoke-project");
    mkdirSync(transcripts, { recursive: true });
    const sessionFile = join(transcripts, "11111111-2222-4333-8444-555555555555.jsonl");
    const ts = new Date(Date.now() - 4 * 3600_000);
    writeFileSync(
      sessionFile,
      [
        { type: "user", cwd, entrypoint: "cli", message: { role: "user", content: "Import smoke conversation" } },
        { type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text: "A message from before onboarding." }] } },
      ].map((x) => JSON.stringify(x)).join("\n") + "\n",
    );
    utimesSync(sessionFile, ts, ts);

    const cfgFile = join(dirs.config, "config.json");
    writeFileSync(
      cfgFile,
      JSON.stringify({
        ...JSON.parse(readFileSync(cfgFile, "utf8")),
        quietHours: { start: "23:00", end: "08:00" },
        vault: { root: join(root, "vault") },
        llm: { engine: "claude", claudeBin: join(dirs.bin, "claude") },
      }),
    );

    const failFlag = join(dirs.home, "git-transient-fail");
    writeFileSync(failFlag, "1");
    if (process.platform === "win32") {
      writeFileSync(
        join(dirs.bin, "git.cmd"),
        `@echo off\r\nif exist "%HOME%\\git-transient-fail" exit /b 1\r\n"${realGit}" %*\r\n`,
      );
    } else {
      writeFileSync(
        join(dirs.bin, "git"),
        `#!/bin/sh\nif [ -f "$HOME/git-transient-fail" ]; then\n  kill -TERM $$\nfi\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const routesPath = resolve(import.meta.dir, "./config/routes.ts");
    const idPath = resolve(import.meta.dir, "./project-identity.ts");
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { unlinkSync } from "fs";
         const { routeConfig } = await import(${JSON.stringify(routesPath)});
         const { projectIdentity } = await import(${JSON.stringify(idPath)});
         const id1 = projectIdentity(${JSON.stringify(cwd)});
         const res1 = await routeConfig(new Request("http://127.0.0.1:4519/api/onboarding/state"), new URL("http://127.0.0.1:4519/api/onboarding/state"));
         const first = await res1.json();
         unlinkSync(${JSON.stringify(failFlag)});
         const id2 = projectIdentity(${JSON.stringify(cwd)});
         const res2 = await routeConfig(new Request("http://127.0.0.1:4519/api/onboarding/state"), new URL("http://127.0.0.1:4519/api/onboarding/state"));
         const second = await res2.json();
         console.log(JSON.stringify({ id1, first, id2, second }));`,
      ],
      { env: isolatedEnv(dirs, { OWNWARD_TEST: "1" }), stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode).toBe(0);
    const out = JSON.parse(new TextDecoder().decode(probe.stdout));
    expect(out.id1).toBeNull();
    expect(out.first.totalSessions).toBe(1);
    expect(out.first.projects).toHaveLength(0);
    expect(out.id2?.slug).toBe("smoke-project");
    expect(out.second.totalSessions).toBe(1);
    expect(out.second.projects).toHaveLength(1);
    expect(out.second.projects[0]).toMatchObject({
      slug: "smoke-project",
      label: "smoke-project",
      sessionCount: 1,
      providers: ["claude"],
      recommended: true,
    });
  });
});

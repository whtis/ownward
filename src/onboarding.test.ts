// 新用户 Onboarding 单元测试：
// 验证历史会话按项目聚合、CLI 白名单安装与回退、allowedRoots 自动放行、三档沉淀深度（roles-only / distill / full）及 HUMAN_ONLY 门禁。
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { routeConfig } from "./config/routes.ts";
import {
  dismissOnboarding,
  importOnboardingProjects,
  installOnboardingCli,
  scanOnboardingState,
  useOnboardingForTest,
} from "./onboarding.ts";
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
      extractSession: async () => ({
        text: "[USER] 请给网关加 OAuth2 双令牌轮换并保留 30s 宽限窗口\n\n[ASSISTANT] 已完成双令牌滑动轮换与幂等宽限期实现并通过全部测试。",
        project: "api-gateway",
        cwd: sb.repoA,
      }),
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
    expect(r1.rolesCreated).toBe(1);
    expect(llmCalls).toBe(0);
    const savedCfg = JSON.parse(readFileSync(sb.files.overrideFile, "utf8"));
    expect(savedCfg.architecture.allowedRoots).toContain(sb.repoB);

    // 2) distill：后台提炼初始 README、候选记忆（走人工晋升门）与日志
    const r2 = await importOnboardingProjects({ dirs: [sb.repoA], depth: "distill" }, { files: sb.files });
    expect(r2.ok).toBe(true);
    for (let i = 0; i < 40; i++) {
      const cur = await scanOnboardingState();
      if (cur.job.status === "done") break;
      await Bun.sleep(15);
    }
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

    const logFiles = readdirSync(join(sb.vault, "projects", "api-gateway", "log"));
    expect(logFiles.length).toBe(1);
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
});

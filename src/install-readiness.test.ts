import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { defaultAllowedRoots } from "./config-roots.ts";
import { probeInstalledClis } from "./config/cli-probe.ts";
import { routeConfig } from "./config/routes.ts";
import { resolveEngineSpec } from "./engine-router.ts";
import { llmJson, resolveLlmEngine } from "./llm.ts";
import { ensureOrgMain, useOrgMainDepsForTest } from "./org-main.ts";
import { cfg, run } from "./util.ts";

const REPO_ROOT = join(import.meta.dir, "..");

describe("V4 fresh-machine install & single-CLI readiness", () => {
  test("install.sh, launchd/*.sh, scripts/*.sh, .github/workflows/*.yml 无残留已删路径或旧客户端根目录", () => {
    expect(existsSync(join(REPO_ROOT, "launchd", "install-release.sh"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "launchd", "lib-cold-start.sh"))).toBe(false);

    const filesToScan = [
      join(REPO_ROOT, "install.sh"),
      ...readdirSync(join(REPO_ROOT, "launchd")).filter((f) => f.endsWith(".sh")).map((f) => join(REPO_ROOT, "launchd", f)),
      ...readdirSync(join(REPO_ROOT, "scripts")).filter((f) => f.endsWith(".sh")).map((f) => join(REPO_ROOT, "scripts", f)),
      ...readdirSync(join(REPO_ROOT, ".github", "workflows")).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).map((f) => join(REPO_ROOT, ".github", "workflows", f)),
    ];

    expect(filesToScan.length).toBeGreaterThanOrEqual(8);

    for (const file of filesToScan) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} references deleted src/release/`).not.toContain("src/release/");
      expect(content, `${file} references deleted /api/system/runtime-health`).not.toContain("/api/system/runtime-health");
      expect(content, `${file} references deleted install-release.sh`).not.toContain("install-release.sh");
      expect(content, `${file} references deleted lib-cold-start.sh`).not.toContain("lib-cold-start.sh");
      expect(content, `${file} has stale cd ios`).not.toMatch(/\bcd\s+ios\b/);
      expect(content, `${file} has stale cd android`).not.toMatch(/\bcd\s+android\b/);
      expect(content, `${file} has stale $ROOT/ios/`).not.toContain("$ROOT/ios/");
      expect(content, `${file} has stale $ROOT/android/`).not.toContain("$ROOT/android/");
      expect(content, `${file} has stale working-directory: android`).not.toMatch(/working-directory:\s*android\s*$/m);
      expect(content, `${file} has stale android/app/build.gradle.kts`).not.toMatch(/(?:^|[=\s"'])android\/app\/build\.gradle\.kts/m);
    }

    const cliSource = readFileSync(join(REPO_ROOT, "src", "cli.ts"), "utf8");
    expect(cliSource).toContain('"stage.sh"');
    expect(cliSource).not.toContain("src/release/");
    expect(existsSync(join(REPO_ROOT, "scripts", "stage.sh"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "scripts", "stage-config.ts"))).toBe(true);

    const shFiles = filesToScan.filter((f) => f.endsWith(".sh"));
    const syntax = Bun.spawnSync(["bash", "-n", ...shFiles], { cwd: REPO_ROOT });
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0);

    const help = Bun.spawnSync(["bash", join(REPO_ROOT, "install.sh"), "--help"], { cwd: REPO_ROOT });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("--no-launchd");

    expect(existsSync(join(REPO_ROOT, "clients", "ios", "project.yml"))).toBe(true);
    expect(existsSync(join(REPO_ROOT, "clients", "android", "app", "build.gradle.kts"))).toBe(true);
  });

  test("install.sh 检测到 ai.ownward.v4.daemon.plist 绑定在其它源码目录时默认拒绝覆盖（防 worktree 误装）", () => {
    if (process.platform !== "darwin") return;
    const fakeHome = mkdtempSync(join(tmpdir(), "ownward-install-guard-"));
    const otherSource = join(fakeHome, "prod-v4");
    const agentDir = join(fakeHome, "Library", "LaunchAgents");
    try {
      mkdirSync(otherSource, { recursive: true });
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(join(agentDir, "ai.ownward.v4.daemon.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ai.ownward.v4.daemon</string>
  <key>WorkingDirectory</key><string>${otherSource}</string>
  <key>EnvironmentVariables</key><dict>
    <key>OWNWARD_SOURCE_ROOT</key><string>${otherSource}</string>
  </dict>
</dict></plist>`);
      const env: Record<string, string | undefined> = { ...process.env, HOME: fakeHome, OWNWARD_LANG: "en" };
      delete env.OWNWARD_ALLOW_SWITCH_SOURCE;
      const res = Bun.spawnSync(["bash", join(REPO_ROOT, "install.sh")], { cwd: REPO_ROOT, env });
      expect(res.exitCode).toBe(64);
      expect(res.stderr.toString()).toContain("already installed from");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("ownward_build_launchd_path 动态纳入本机存在的 agy / npm-global / nvm / fnm / volta 目录", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "ownward-path-test-"));
    try {
      const agyDir = join(fakeHome, ".antigravity", "antigravity", "bin");
      const npmGlobal = join(fakeHome, ".npm-global", "bin");
      const nvmBin = join(fakeHome, ".nvm", "versions", "node", "v22.14.0", "bin");
      const fnmBin = join(fakeHome, ".local", "state", "fnm_multishells", "12345", "bin");
      for (const d of [agyDir, npmGlobal, nvmBin, fnmBin]) mkdirSync(d, { recursive: true });

      const proc = Bun.spawnSync(
        ["bash", "-c", `. "${join(REPO_ROOT, "launchd", "lib-msg.sh")}" && ownward_build_launchd_path`],
        {
          env: {
            HOME: fakeHome,
            PATH: `${fnmBin}:/usr/bin:/bin`,
            OWNWARD_LANG: "en",
          },
        },
      );
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const parts = proc.stdout.toString().trim().split(":");
      expect(parts).toContain(join(fakeHome, ".local", "bin"));
      expect(parts).toContain(join(fakeHome, ".bun", "bin"));
      expect(parts).toContain(agyDir);
      expect(parts).toContain(npmGlobal);
      expect(parts).toContain(fnmBin);
      expect(parts).toContain(nvmBin);
      expect(parts).toContain("/opt/homebrew/bin");
      expect(parts).toContain("/usr/local/bin");
      expect(parts).toContain("/usr/bin");
      expect(parts).toContain("/bin");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("run(['nonexistent-ownward-bin-xyz']) 优雅返回 { code: 127 }，不同步抛 ENOENT", async () => {
    const res = await run(["nonexistent-ownward-bin-xyz"], { input: "hello" });
    expect(res.code).toBe(127);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("nonexistent-ownward-bin-xyz");
  });

  test("resolveEngineSpec 在仅安装单一 CLI（agy / codex / codebuddy）且无 claude 时自动选中已安装引擎", () => {
    const onlyAgy = {
      agy: { id: "agy" as const, installed: true, bin: "/usr/local/bin/agy" },
      claude: { id: "claude" as const, installed: false, bin: null },
      codex: { id: "codex" as const, installed: false, bin: null },
      codebuddy: { id: "codebuddy" as const, installed: false, bin: null },
      recommendedProvider: "agy" as const,
    };
    const resAgy = resolveEngineSpec({
      activeEngine: { provider: "", model: "", effort: "" },
      dispatchDefaults: { provider: "", codex: false },
      legacyFallback: { model: "opus" },
      detectedClis: onlyAgy,
    });
    expect(resAgy.providerId).toBe("agy");
    expect(resAgy.model).toBeUndefined();

    // 即使未传 recommendedProvider 或配置残留 claude，仍自动降级到已安装的 codex
    const onlyCodex = {
      agy: { installed: false },
      claude: { installed: false },
      codex: { installed: true },
    };
    const resCodex = resolveEngineSpec({
      dispatchDefaults: { provider: "", codex: false },
      detectedClis: onlyCodex,
      fillDefaultCodexModel: true,
      codexFallbackModel: "gpt-5.6-sol",
    });
    expect(resCodex.providerId).toBe("codex");
    expect(resCodex.model).toBeTruthy();

    const staleClaudeRoleToCodex = resolveEngineSpec({
      role: { engine: "claude", model: "opus" },
      detectedClis: onlyCodex,
      fillDefaultCodexModel: true,
      codexFallbackModel: "gpt-5.6-sol",
    });
    expect(staleClaudeRoleToCodex.providerId).toBe("codex");

    const onlyCodebuddy = {
      agy: { installed: false },
      claude: { installed: false },
      codex: { installed: false },
      codebuddy: { installed: true },
    };
    expect(resolveEngineSpec({ detectedClis: onlyCodebuddy }).providerId).toBe("codebuddy");
  });

  test("ensureOrgMain 与 llmJson 在无 claude、仅装 agy 的机器上自动走 agy，零 CLI 时优雅返回 null", async () => {
    const prevAssistant = cfg.assistant;
    const prevActive = cfg.activeEngine;
    const prevDefaults = cfg.dispatch?.defaults;
    const prevLlm = structuredClone(cfg.llm);
    const prevProviders = structuredClone(cfg.providers);
    const binDir = mkdtempSync(join(tmpdir(), "ownward-only-agy-"));
    try {
      cfg.assistant = { ...prevAssistant, provider: "", model: "" };
      cfg.activeEngine = { provider: "", model: "", effort: "" };
      cfg.dispatch.defaults = { ...cfg.dispatch.defaults, provider: "", model: "", effort: "" };
      const list: any[] = [];
      let createdProvider = "";
      useOrgMainDepsForTest({
        tasks: () => list,
        addTask: (t) => { list.push(t); },
        removeTask: (id) => { const idx = list.findIndex((x) => x.id === id); if (idx >= 0) list.splice(idx, 1); },
        updateTask: () => {},
        vaultRoot: () => "/vault",
        sessionOf: () => null,
        createSession: async (input) => { createdProvider = input.providerId ?? ""; return { id: "s-agy" }; },
        grant: async () => {},
        detectedClis: () => ({
          agy: { installed: true, bin: "/usr/local/bin/agy" },
          claude: { installed: false, bin: null },
          codex: { installed: false, bin: null },
          recommendedProvider: "agy",
        }),
      });
      const mainTask = await ensureOrgMain();
      expect(mainTask.mode).toBe("agy-bg");
      expect(createdProvider).toBe("agy");

      // llmJson / resolveLlmEngine 单 CLI 回退与 0-CLI 优雅跳过
      const probeOnlyAgy = {
        agy: { id: "agy" as const, installed: true, bin: "/bin/agy" },
        claude: { id: "claude" as const, installed: false, bin: null },
        codex: { id: "codex" as const, installed: false, bin: null },
        recommendedProvider: "agy",
      };
      expect(resolveLlmEngine({ llm: { engine: "claude" } }, probeOnlyAgy)).toBe("agy");
      expect(resolveLlmEngine({ llm: { engine: "claude" } }, {
        agy: { id: "agy", installed: false, bin: null },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: false, bin: null },
      })).toBeNull();

      // 端到端验证 viaAgy 单轮 JSON 输出与 0-CLI 返回 null
      const fakeAgy = join(binDir, "agy");
      writeFileSync(fakeAgy, `#!/bin/sh\necho '{"ok":true,"via":"agy"}'\n`);
      chmodSync(fakeAgy, 0o755);
      cfg.llm = { ...cfg.llm, engine: "claude", claudeBin: join(binDir, "missing-claude"), codexBin: join(binDir, "missing-codex"), codebuddyBin: join(binDir, "missing-buddy") };
      cfg.providers = {
        ...cfg.providers,
        "claude-code": { enabled: true, command: [join(binDir, "missing-claude")] },
        codex: { enabled: true, command: [join(binDir, "missing-codex")] },
        codebuddy: { enabled: false, command: [join(binDir, "missing-buddy")] },
        agy: { enabled: true, command: [fakeAgy] },
      };
      const probeCheck = probeInstalledClis({ force: true, config: cfg, pathEnv: binDir, extraDirs: [] });
      expect(probeCheck.installedProviders).toEqual(["agy"]);

      const agyOut = await llmJson("return status json", { quiet: true, timeoutMs: 10_000 });
      expect(agyOut).toEqual({ ok: true, via: "agy" });

      cfg.providers.agy.command = [join(binDir, "missing-agy")];
      cfg.llm.agyBin = join(binDir, "missing-agy");
      expect(await llmJson("no cli installed", { quiet: true, timeoutMs: 5_000 })).toBeNull();
    } finally {
      useOrgMainDepsForTest(null);
      cfg.assistant = prevAssistant;
      cfg.activeEngine = prevActive;
      cfg.dispatch.defaults = prevDefaults;
      cfg.llm = prevLlm;
      cfg.providers = prevProviders;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("defaultAllowedRoots 在 ~/ownward 克隆时同时包含 repo 与存在的 ~/workspace，绝不授权裸 $HOME", () => {
    const fakeHome = `/tmp/fake-home-${process.pid}-${Date.now()}`;
    const repo = join(fakeHome, "ownward");
    const workspace = join(fakeHome, "workspace");
    try {
      mkdirSync(repo, { recursive: true });
      mkdirSync(workspace, { recursive: true });
      const roots = defaultAllowedRoots(repo, fakeHome);
      expect(roots).toContain(realpathSync(repo));
      expect(roots).toContain(realpathSync(workspace));
      expect(roots).not.toContain(fakeHome);
      expect(roots).not.toContain(realpathSync(fakeHome));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("Web 设置保存 dashboard.listen='all' 时当场生成 0600 data/secrets/api-token.txt 并标记 restartRequired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-listen-token-"));
    try {
      const files = {
        defaultFile: join(REPO_ROOT, "config.default.json"),
        overrideFile: join(dir, "config.json"),
      };
      const dataRoot = join(dir, "data");
      const res = await routeConfig(
        new Request("http://127.0.0.1:4517/api/config", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            patches: [{ op: "set", path: "/dashboard/listen", value: "all" }],
            confirmations: ["dashboard-origin-change"],
          }),
        }),
        new URL("http://127.0.0.1:4517/api/config"),
        files,
        { dataRoot },
      );
      expect(res?.status).toBe(200);
      const body = await res!.json() as any;
      expect(body.ok).toBe(true);
      expect(body.restartRequired).toBe(true);
      const tokenFile = join(dataRoot, "secrets", "api-token.txt");
      expect(existsSync(tokenFile)).toBe(true);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("公开仓库脱敏门禁：git ls-files 零私有运行配置入库，且通过本机私有词表扫描", () => {
    const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: REPO_ROOT });
    expect(listed.exitCode).toBe(0);
    const tracked = listed.stdout.toString("utf8").split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(100);

    const privatePaths = tracked.filter((p) =>
      p === "config.json" || p === ".env" || p === "prompts/owner.md" || p.startsWith("data/"),
    );
    expect(privatePaths).toEqual([]);

    const denylistPath = process.env.OWNWARD_PUBLIC_DENYLIST || join(homedir(), ".config", "ownward", "public-denylist.txt");
    if (!existsSync(denylistPath)) return;
    const markers = readFileSync(denylistPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    expect(markers.length).toBeGreaterThan(0);

    const binaryExt = /\.(?:png|jpg|jpeg|gif|webp|ico|icns|woff2?|ttf|otf|jar|keystore|jks)$/i;
    const leaks: string[] = [];
    for (const rel of tracked) {
      if (binaryExt.test(rel)) continue;
      const full = join(REPO_ROOT, rel);
      if (!existsSync(full)) continue;
      const lower = readFileSync(full, "utf8").toLowerCase();
      for (const m of markers) {
        if (lower.includes(m.toLowerCase())) {
          leaks.push(rel);
          break;
        }
      }
    }
    expect(leaks).toEqual([]);
  });
});

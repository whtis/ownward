import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ROOT } from "../util.ts";
import { applyConfigPatches, loadSettings, probeInstalledClis, routeConfig } from "./routes-test-barrel.ts";
import { validateSettingsPatches } from "./index.ts";

describe("V4 hot-reload config & CLI probe", () => {
  test("schema 覆盖全部默认字段；JSON Pointer 补丁与 merge 对象原子落盘并刷新 sourceDigest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const initial = loadSettings(files);
      expect(initial.schema.version).toBe(4);
      expect(initial.snapshot.effective.lang).toBe("auto");
      expect(initial.snapshot.effective.timezone).toBe("auto");

      const applied = applyConfigPatches({
        sourceDigest: initial.snapshot.sourceDigest,
        patches: [{ op: "set", path: "/lang", value: "en" }, { op: "set", path: "/activeEngine/provider", value: "agy" }],
      }, files);
      expect(applied.ok).toBe(true);
      expect(applied.applied).toBe(2);
      expect(applied.restartRequired).toBe(false);
      expect(applied.snapshot.effective.lang).toBe("en");
      expect((applied.snapshot.effective.activeEngine as any).provider).toBe("agy");
      expect(JSON.parse(readFileSync(files.overrideFile, "utf8"))).toEqual({
        lang: "en",
        activeEngine: { provider: "agy" },
      });

      const buddy = applyConfigPatches({ merge: { activeEngine: { provider: "codebuddy", effort: "minimal" } } }, files);
      expect(buddy.snapshot.effective.activeEngine).toMatchObject({ provider: "codebuddy", effort: "minimal" });

      // Stale digest 被拦截（409）
      const staleReq = new Request("http://localhost/api/config", {
        method: "POST",
        body: JSON.stringify({ sourceDigest: initial.snapshot.sourceDigest, patches: [{ op: "set", path: "/lang", value: "zh" }] }),
      });
      const staleRes = await routeConfig(staleReq, new URL(staleReq.url), files);
      expect(staleRes?.status).toBe(409);

      // 不带 sourceDigest 的 merge 快捷更新（供顶栏 ActiveEngine 切换器一键调用）
      const mergeReq = new Request("http://localhost/api/config", {
        method: "POST",
        body: JSON.stringify({ merge: { activeEngine: { provider: "claude", model: "opus", effort: "high" } } }),
      });
      const mergeRes = await routeConfig(mergeReq, new URL(mergeReq.url), files);
      expect(mergeRes?.status).toBe(200);
      const mergeBody = await mergeRes!.json() as any;
      expect(mergeBody.snapshot.effective.activeEngine).toEqual({ provider: "claude", model: "opus", effort: "high" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("watchdog.maxTurnMinutes 默认 120、允许设 0 关闭、拒绝负数", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-v4-wd-cfg-"));
    try {
      const files = { defaultFile: join(ROOT, "config.default.json"), overrideFile: join(dir, "config.json") };
      const initial = loadSettings(files);
      expect((initial.snapshot.effective.watchdog as any).maxTurnMinutes).toBe(120);
      expect(initial.schema.nodes.watchdog?.children?.maxTurnMinutes).toMatchObject({
        type: "number",
        tier: "advanced",
        default: 120,
        metadata: { editable: true, restart: "hot", risk: "low" },
      });

      const disabled = applyConfigPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: 0 }],
      }, files);
      expect(disabled.ok).toBe(true);
      expect((disabled.snapshot.effective.watchdog as any).maxTurnMinutes).toBe(0);

      const bad = validateSettingsPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: -1 }],
      }, files);
      expect(bad.valid).toBe(false);
      expect(bad.issues).toEqual([{ path: "/watchdog/maxTurnMinutes", code: "VALUE", message: "不能小于 0" }]);
      expect(() => applyConfigPatches({
        patches: [{ op: "set", path: "/watchdog/maxTurnMinutes", value: -1 }],
      }, files)).toThrow("配置校验失败");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("probeInstalledClis 自动识别 PATH 中可执行 CLI 并给出推荐引擎", () => {
    const binDir = mkdtempSync(join(tmpdir(), "ownward-v4-bins-"));
    try {
      const fakeAgy = join(binDir, "agy");
      writeFileSync(fakeAgy, "#!/bin/sh\nexit 0\n");
      chmodSync(fakeAgy, 0o755);
      const probe = probeInstalledClis({ force: true, config: {}, pathEnv: binDir, extraDirs: [] });
      expect(probe.agy.installed).toBe(true);
      expect(probe.claude.installed).toBe(false);
      expect(probe.codex.installed).toBe(false);
      expect(probe.installedProviders).toEqual(["agy"]);
      expect(probe.recommendedProvider).toBe("agy");

      // pi 属显式 opt-in：即使 PATH 中存在 pi，未开 providers.pi.enabled=true 时不进 installedProviders
      const fakePi = join(binDir, "pi");
      writeFileSync(fakePi, "#!/bin/sh\nexit 0\n");
      chmodSync(fakePi, 0o755);
      const probeOptOut = probeInstalledClis({ force: true, config: {}, pathEnv: binDir, extraDirs: [] });
      expect(probeOptOut.pi.installed).toBe(true);
      expect(probeOptOut.installedProviders).toEqual(["agy"]);
      const probeOptIn = probeInstalledClis({ force: true, config: { providers: { pi: { enabled: true } } }, pathEnv: binDir, extraDirs: [] });
      expect(probeOptIn.installedProviders).toEqual(["agy", "pi"]);
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

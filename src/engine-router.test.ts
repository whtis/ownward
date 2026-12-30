import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { cleanStaleRoleEngines, resolveEngineSpec } from "./engine-router.ts";
import { listRoles, useVaultForTest } from "./roles.ts";

describe("V4 动态引擎路由器 resolveEngineSpec", () => {
  test("严格优先级链：explicit > activeEngine > role > dispatchDefaults > autoCli > fallback", () => {
    // 1. 兜底为 claude
    expect(resolveEngineSpec()).toMatchObject({ providerId: "claude", source: "fallback" });

    // 2. autoCli：零配置开箱自动命中本机已安装的推荐 CLI（如 agy）
    expect(resolveEngineSpec({
      detectedClis: {
        agy: { id: "agy", installed: true, bin: "/usr/local/bin/agy" },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: false, bin: null },
        recommendedProvider: "agy",
      },
    })).toMatchObject({ providerId: "agy", source: "autoCli" });

    // 3. dispatchDefaults 高于 autoCli
    expect(resolveEngineSpec({
      dispatchDefaults: { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
      detectedClis: {
        agy: { id: "agy", installed: true, bin: "/usr/local/bin/agy" },
        claude: { id: "claude", installed: true, bin: "/usr/local/bin/claude" },
        codex: { id: "codex", installed: true, bin: "/usr/local/bin/codex" },
        recommendedProvider: "agy",
      },
    })).toMatchObject({ providerId: "codex", model: "gpt-5.6-sol", effort: "high", source: "dispatchDefaults" });

    // 4. activeEngine 为空时，role 偏好仍高于 dispatchDefaults（兼容既有角色定制）
    expect(resolveEngineSpec({
      activeEngine: { provider: "", model: "", effort: "" },
      role: { engine: "claude", model: "sonnet", effort: "high" },
      dispatchDefaults: { provider: "codex", model: "gpt-5.6-sol" },
    })).toMatchObject({ providerId: "claude", model: "sonnet", effort: "high", source: "role" });

    // 5. activeEngine 非空时，一键覆盖所有静态 role.json 与 dispatchDefaults，且不串入异构引擎型号
    expect(resolveEngineSpec({
      activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" },
      role: { engine: "codex", model: "gpt-5.6-sol", effort: "medium" },
      dispatchDefaults: { provider: "claude", model: "opus", effort: "max" },
    })).toEqual({
      providerId: "agy",
      model: "gemini-4-carbon",
      effort: "high",
      source: "activeEngine",
    });

    // 6. 单次显式调用（explicit）最高优先级，覆盖 activeEngine
    expect(resolveEngineSpec({
      explicit: { provider: "claude", model: "opus", effort: "max" },
      activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" },
      role: { engine: "codex", model: "gpt-5.6-sol" },
    })).toEqual({
      providerId: "claude",
      model: "opus",
      effort: "max",
      source: "explicit",
    });
  });

  test("局部换型号不继承旧型号的专属深度", () => {
    const activeEngine = { provider: "agy", model: "gemini-4-neon", effort: "xhigh" };
    const local = resolveEngineSpec({ explicit: { provider: "agy", model: "gemini-4-carbon" }, activeEngine });
    expect(local).toEqual({ providerId: "agy", model: "gemini-4-carbon", source: "explicit" });
    expect(resolveEngineSpec({ activeEngine }).effort).toBe("xhigh");
  });

  test("完整局部选择清空模型或深度时跟随引擎，旧调用省略字段仍继承配置", () => {
    const activeEngine = { provider: "claude", model: "opus", effort: "high" };
    expect(resolveEngineSpec({ explicit: { provider: "claude", model: "", effort: "" }, activeEngine }))
      .toEqual({ providerId: "claude", source: "explicit" });
    expect(resolveEngineSpec({ explicit: { provider: "claude" }, activeEngine }))
      .toMatchObject({ model: "opus", effort: "high" });
  });

  test("providerDefaults 作为引擎级默认补齐未指定模型/深度，退市或不兼容配置优雅降级", () => {
    const providerDefaults = {
      codex: { model: "gpt-5.6-sol", effort: "xhigh" },
      claude: { model: "opus", effort: "xhigh" },
      agy: { model: "gemini-4-neon", effort: "xhigh" },
    };
    // 1. 仅指定引擎（或活跃引擎留空模型/深度）时自动落到该引擎默认模型与深度，不被 dispatchDefaults 劫持
    expect(resolveEngineSpec({
      activeEngine: { provider: "claude", model: "", effort: "" },
      providerDefaults,
    })).toEqual({ providerId: "claude", model: "opus", effort: "xhigh", source: "activeEngine" });
    expect(resolveEngineSpec({
      activeEngine: { provider: "codex", model: "gpt-5.6-sol", effort: "" },
      dispatchDefaults: { provider: "codex", model: "gpt-5.6-sol", effort: "low" },
      providerDefaults: { codex: { model: "gpt-5.6-sol", effort: "ultra" } },
    })).toEqual({ providerId: "codex", model: "gpt-5.6-sol", effort: "ultra", source: "activeEngine" });
    expect(resolveEngineSpec({
      explicit: { provider: "agy", model: "", effort: "" },
      providerDefaults,
    })).toEqual({ providerId: "agy", model: "gemini-4-neon", effort: "xhigh", source: "explicit" });
    // 2. 显式指定其他模型时不串入原默认模型的专属深度
    expect(resolveEngineSpec({
      explicit: { provider: "agy", model: "gemini-4-carbon" },
      providerDefaults,
    })).toEqual({ providerId: "agy", model: "gemini-4-carbon", source: "explicit" });
    // 3. 退市/非法 providerDefaults 自动剥离，不阻塞派发
    expect(resolveEngineSpec({
      activeEngine: { provider: "codex", model: "", effort: "" },
      providerDefaults: { codex: { model: "gpt-5.0-retired", effort: "ultra" } },
      fillDefaultCodexModel: true,
      codexFallbackModel: "gpt-5.6-sol",
    })).toMatchObject({ providerId: "codex", source: "activeEngine" });
    expect(resolveEngineSpec({
      explicit: { provider: "codex", model: "gpt-5.5" },
      providerDefaults: { codex: { effort: "ultra" } },
    })).toEqual({ providerId: "codex", model: "gpt-5.5", source: "explicit" });
  });

  test("退市或非法角色模型（如 codex/gpt-5.0-retired）优雅降级，绝不阻塞派发", () => {
    const res = resolveEngineSpec({
      role: { engine: "codex", model: "gpt-5.0-retired", effort: "xhigh" },
      fillDefaultCodexModel: true,
      codexFallbackModel: "gpt-5.6-sol",
    });
    expect(res.providerId).toBe("codex");
    expect(res.model).toBeTruthy();
    expect(res.model).not.toBe("gpt-5.0-retired");
    expect(res.effort).toBeUndefined();
    expect(res.degradedNote).toContain("gpt-5.0-retired");
  });

  test("角色绑定的 CLI 本机未安装时自动切换到已安装引擎", () => {
    const res = resolveEngineSpec({
      role: { engine: "codex", model: "gpt-5.6-sol" },
      detectedClis: {
        agy: { id: "agy", installed: true, bin: "/usr/local/bin/agy" },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: false, bin: null },
        recommendedProvider: "agy",
      },
    });
    expect(res.providerId).toBe("agy");
    expect(res.model).toBeUndefined();
    expect(res.degradedNote).toContain("未安装");
  });

  test("未显式启用的 opt-in 引擎（如 pi）即使本机装了二进制也不会被 autoCli 自动选中", () => {
    const res = resolveEngineSpec({
      detectedClis: {
        pi: { id: "pi", installed: true, bin: "/usr/local/bin/pi" },
        claude: { id: "claude", installed: false, bin: null },
        codex: { id: "codex", installed: false, bin: null },
        agy: { id: "agy", installed: false, bin: null },
        installedProviders: [],
        recommendedProvider: null,
      },
    });
    expect(res.providerId).toBe("claude");
    expect(res.source).toBe("fallback");
  });
});

describe("cleanStaleRoleEngines 清洗 vault 失效引擎配置", () => {
  test("自动剥离 gpt-6.1-sol 与退役 codebuddy，恢复被 listRoles 跳过的角色", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-clean-roles-"));
    try {
      useVaultForTest(root, [""]);
      const r1Dir = join(root, "roles", "stale-codex");
      const r2Dir = join(root, "roles", "retired-buddy");
      const r3Dir = join(root, "roles", "healthy-agy");
      mkdirSync(r1Dir, { recursive: true });
      mkdirSync(r2Dir, { recursive: true });
      mkdirSync(r3Dir, { recursive: true });
      const now = "2026-11-28T00:00:00.000Z";
      writeFileSync(join(r1Dir, "role.json"), JSON.stringify({
        id: "stale-codex", name: "旧版 Codex 角色", type: "lead", status: "active",
        engine: "codex", model: "gpt-5.0-retired", effort: "high", createdAt: now, updatedAt: now,
      }, null, 2));
      writeFileSync(join(r2Dir, "role.json"), JSON.stringify({
        id: "retired-buddy", name: "旧版 Buddy 角色", type: "lead", status: "active",
        engine: "codebuddy", model: "opus", effort: "minimal", createdAt: now, updatedAt: now,
      }, null, 2));
      writeFileSync(join(r3Dir, "role.json"), JSON.stringify({
        id: "healthy-agy", name: "正常 Agy 角色", type: "lead", status: "active",
        engine: "agy", model: "gemini-4-carbon", effort: "high", createdAt: now, updatedAt: now,
      }, null, 2));

      // 清洗前：stale-codex 因 gpt-6.1-sol 组合非法被 loadManifest 跳过
      expect(listRoles().map((r) => r.id)).not.toContain("stale-codex");

      const dry = cleanStaleRoleEngines({ vaultRoot: root, scopes: [""], dryRun: true });
      expect(dry.scanned).toBe(3);
      expect(dry.cleaned.map((c) => c.id).sort()).toEqual(["retired-buddy", "stale-codex"]);

      const applied = cleanStaleRoleEngines({ vaultRoot: root, scopes: [""] });
      expect(applied.cleaned).toHaveLength(2);

      // 清洗后：三个角色全部正常可读，healthy-agy 原样保留
      const loaded = listRoles();
      expect(loaded.map((r) => r.id).sort()).toEqual(["healthy-agy", "retired-buddy", "stale-codex"]);
      const fixedCodex = JSON.parse(readFileSync(join(r1Dir, "role.json"), "utf8"));
      expect(fixedCodex.engine).toBe("codex");
      expect(fixedCodex.model).toBeUndefined();
      const fixedBuddy = JSON.parse(readFileSync(join(r2Dir, "role.json"), "utf8"));
      expect(fixedBuddy.engine).toBeUndefined();
    } finally {
      useVaultForTest(null);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

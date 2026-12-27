import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CLAUDE_CAPABILITY, CODEBUDDY_CAPABILITY, PI_CAPABILITY, providerCatalog, resetAllProviderCatalogCaches } from "./provider-catalog.ts";
import { cfg } from "./util.ts";

describe("provider catalog capability defaults", () => {
  test("静态能力元信息不硬编码猜测 medium 档位", () => {
    expect(CLAUDE_CAPABILITY.defaultEffort).toBe("");
    expect(CLAUDE_CAPABILITY.handoffEffort).toBe("");
    expect(CODEBUDDY_CAPABILITY.defaultEffort).toBe("");
    expect(CODEBUDDY_CAPABILITY.handoffEffort).toBe("");
    expect(PI_CAPABILITY.defaultEffort).toBe("");
    expect(PI_CAPABILITY.handoffEffort).toBe("");
  });

  test("Ownward providers.<id>.defaultModel / defaultEffort 优先于 cliDefault，且对退市型号自动软回退", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-prov-def-"));
    const prevProviders = structuredClone(cfg.providers);
    const prevEnv = {
      HOME: process.env.HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    };
    try {
      const fakeHome = join(dir, "home");
      mkdirSync(fakeHome, { recursive: true });
      process.env.HOME = fakeHome;
      process.env.CODEX_HOME = join(fakeHome, ".codex");
      mkdirSync(process.env.CODEX_HOME);
      writeFileSync(join(process.env.CODEX_HOME, "config.toml"), 'service_tier="priority"\n');
      process.env.CLAUDE_CONFIG_DIR = join(fakeHome, ".claude");
      process.env.PI_CODING_AGENT_DIR = join(fakeHome, ".pi", "agent");

      const fakeClaude = join(dir, "fake-claude.js");
      writeFileSync(
        fakeClaude,
        `process.stdout.write("  --effort <level>  Effort (low, medium, high, xhigh, max)\\n  --model <model>   Provide an alias (e.g. 'opus' or 'sonnet')\\n");\n`,
      );

      const fakeCodex = join(dir, "fake-codex.js");
      const codexJson = JSON.stringify({
        models: [
          { slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list", priority: 1, supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra"].map((effort) => ({ effort, description: "" })), default_reasoning_level: "medium", service_tiers: [] },
          { slug: "gpt-5.6-sol", display_name: "GPT-5.6-Sol", visibility: "list", priority: 2, supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort, description: "" })), default_reasoning_level: "low", service_tiers: [] },
        ],
      });
      writeFileSync(
        fakeCodex,
        `if (process.argv[2] === "debug" && process.argv[3] === "models") {\n  process.stdout.write(${JSON.stringify(codexJson)});\n  process.exit(0);\n}\nprocess.exit(1);\n`,
      );

      const fakeAgy = join(dir, "fake-agy.js");
      const agyModelsTsv = [
        "gemini-4-neon-high\tGemini Neon (High)",
        "gemini-4-neon-xhigh\tGemini Neon (XHigh)",
        "gemini-4-carbon-medium\tGemini Carbon (Medium)",
        "gemini-4-carbon-high\tGemini Carbon (High)",
        "gemini-pro-orchestrator\tOrchestrator (Carbon)",
      ].join("\n") + "\n";
      writeFileSync(
        fakeAgy,
        `if (process.argv[2] === "models") {\n  process.stdout.write(${JSON.stringify(agyModelsTsv)});\n  process.exit(0);\n}\nprocess.exit(1);\n`,
      );

      cfg.providers = {
        ...cfg.providers,
        "claude-code": { enabled: true, command: [process.execPath, fakeClaude], defaultModel: "opus", defaultEffort: "xhigh" },
        codex: { enabled: true, command: [process.execPath, fakeCodex], defaultModel: "gpt-6.3-astra", defaultEffort: "xhigh" },
        agy: { enabled: true, command: [process.execPath, fakeAgy], defaultModel: "gemini-4-neon", defaultEffort: "xhigh" },
        codebuddy: { enabled: false, command: ["codebuddy"] },
        pi: { enabled: false, command: ["pi"] },
      } as any;
      resetAllProviderCatalogCaches();
      const cat = await providerCatalog({ force: true });
      expect(cat.claude.source).not.toBe("unavailable");
      expect(cat.codex.source).toBe("cli-models");
      expect(cat.codex.models).toHaveLength(2);
      expect(cat.agy.source).toBe("cli-models");
      expect(cat.agy.models).toHaveLength(3);
      expect(cat.claude.defaultModel).toBe("opus");
      expect(cat.claude.defaultEffort).toBe("xhigh");
      expect(cat.claude.handoffModel).toBe("opus");
      expect(cat.claude.handoffEffort).toBe("xhigh");
      expect(cat.codex.serviceTier).toEqual({ preference: "auto", cli: "priority", effective: "priority", source: "cli" });
      expect(cat.codex.defaultModel).toBe("gpt-6.3-astra");
      expect(cat.codex.defaultEffort).toBe("xhigh");
      expect(cat.agy.defaultModel).toBe("gemini-4-neon");
      expect(cat.agy.defaultEffort).toBe("xhigh");

      // 配置指向已退市模型时自动回退实时目录；无档模型不应用非法 effort
      cfg.providers = {
        ...cfg.providers,
        codex: { enabled: true, command: [process.execPath, fakeCodex], defaultModel: "gpt-retired-9", defaultEffort: "ultra", serviceTier: "default" },
        agy: { enabled: true, command: [process.execPath, fakeAgy], defaultModel: "gemini-pro-orchestrator", defaultEffort: "xhigh" },
      } as any;
      resetAllProviderCatalogCaches();
      const fallback = await providerCatalog({ force: true });
      expect(fallback.codex.serviceTier).toEqual({ preference: "default", cli: "priority", effective: "default", source: "ownward" });
      expect(fallback.codex.source).toBe("cli-models");
      expect(fallback.codex.models).toHaveLength(2);
      expect(fallback.agy.source).toBe("cli-models");
      expect(fallback.agy.models).toHaveLength(3);
      expect(fallback.codex.defaultModel).not.toBe("gpt-retired-9");
      expect(fallback.codex.models.map((m) => m.slug)).toContain(fallback.codex.defaultModel);
      expect(fallback.agy.defaultModel).toBe("gemini-pro-orchestrator");
      expect(fallback.agy.defaultEffort).toBe("");

      const secret = "MOCK_CREDENTIAL_do_not_echo";
      const command = [process.execPath, "-e", "console.error(process.argv.join(' '));process.exit(17)", secret];
      cfg.providers = Object.fromEntries(["claude-code", "codex", "codebuddy", "agy", "pi"].map(k => [k, { enabled: true, command }])) as any;
      const failed = await providerCatalog({ force: true });
      expect(JSON.stringify(failed)).not.toContain(secret);
      expect(failed.codex.reason).toContain("退出码 17");
    } finally {
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cfg.providers = prevProviders;
      resetAllProviderCatalogCaches();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

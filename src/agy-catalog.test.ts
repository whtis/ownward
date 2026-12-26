import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BUILTIN_AGY_MODELS, isAgyModelEffortPair, parseAgyModelsOutput, probeAgyCatalog, readAgyCliDefaults, resetAgyCatalogCache } from "./agy-catalog.ts";

const SAMPLE_MODELS = `Fetching available models...
gemini-4-neon-high\tGemini 4 Neon (High)
gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)
gemini-4-neon-medium\tGemini 4 Neon (Medium)
gemini-4-neon-low\tGemini 4 Neon (Low)
gemini-4-carbon-medium\tGemini 4 Carbon (Medium)
gemini-4-carbon-high\tGemini 4 Carbon (High)
gemini-4-carbon-low\tGemini 4 Carbon (Low)
gemini-pro-orchestrator\tOrchestrator (Carbon)
gpt-oss-120b-medium\tGPT-OSS 120B (Medium)
`;

const dirs: string[] = [];
afterEach(() => {
  resetAgyCatalogCache();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("agy-catalog", () => {
  test("归并同族多档位变体、保留单档与无档型号，首条出现档位作默认深度", () => {
    const { models, rawSlugs } = parseAgyModelsOutput(SAMPLE_MODELS);
    expect(models).toEqual([
      { slug: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
      { slug: "gemini-4-carbon", displayName: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { slug: "gemini-pro-orchestrator", displayName: "Orchestrator (Carbon)", efforts: [], defaultEffort: "" },
      { slug: "gpt-oss-120b-medium", displayName: "GPT-OSS 120B (Medium)", efforts: [], defaultEffort: "" },
    ]);
    expect(rawSlugs.has("gemini-4-carbon-medium")).toBe(true);
    expect(rawSlugs.has("gpt-oss-120b-medium")).toBe(true);
  });

  test("settings.json 展示名反查回模型族与思考深度", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-settings-")); dirs.push(dir);
    const file = join(dir, "settings.json");
    const liveModels = parseAgyModelsOutput(SAMPLE_MODELS).models;
    expect(BUILTIN_AGY_MODELS).toEqual([]);
    writeFileSync(file, JSON.stringify({ model: "Gemini 4 Carbon (Medium)" }));
    expect(readAgyCliDefaults(liveModels, file)).toEqual({ model: "gemini-4-carbon", effort: "medium" });
    writeFileSync(file, JSON.stringify({ model: "Orchestrator (Carbon)" }));
    expect(readAgyCliDefaults(liveModels, file)).toEqual({ model: "gemini-pro-orchestrator" });
    // `agy models` 展示名省略版本号（如 "Gemini Neon (XHigh)"）而 settings.json 保留版本号（"Gemini 4 Neon (XHigh)"）时按 slug 反查命中
    const shortLabelModels = parseAgyModelsOutput(`
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-carbon-high\tGemini Carbon (High)
`).models;
    writeFileSync(file, JSON.stringify({ model: "Gemini 4 Neon (XHigh)" }));
    expect(readAgyCliDefaults(shortLabelModels, file)).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    writeFileSync(file, JSON.stringify({ model: "Gemini 4 Carbon (Medium)" }));
    expect(readAgyCliDefaults(shortLabelModels, file)).toEqual({ model: "gemini-4-carbon", effort: "medium" });
  });

  test("model × effort 组合校验拦截越界档位与无档模型", () => {
    const cat = { source: "cli-models" as const, ...parseAgyModelsOutput(SAMPLE_MODELS) };
    expect(isAgyModelEffortPair("gemini-4-carbon", "medium", cat)).toBe(true);
    expect(isAgyModelEffortPair("gemini-4-carbon", "xhigh", cat)).toBe(false);
    expect(isAgyModelEffortPair("gemini-pro-orchestrator", undefined, cat)).toBe(true);
    expect(isAgyModelEffortPair("gemini-pro-orchestrator", "low", cat)).toBe(false);
    expect(isAgyModelEffortPair("gpt-oss-120b-medium", "high", cat)).toBe(false);
    expect(isAgyModelEffortPair("gemini-4-carbon-high", undefined, cat)).toBe(true);
    expect(isAgyModelEffortPair("gemini-4-carbon-high", "low", cat)).toBe(false);
  });

  test("未启用时不调 CLI；启用时剥离 ANTIGRAVITY_* 环境变量并缓存结果", async () => {
    const disabled = await probeAgyCatalog(["/nonexistent/agy"], { enabled: false });
    expect(disabled.source).toBe("disabled");
    expect(disabled.models).toEqual([]);
    const missing = await probeAgyCatalog(["/nonexistent/agy"], { enabled: true, force: true });
    expect(missing.source).toBe("unavailable");
    expect(missing.models).toEqual([]);

    const dir = mkdtempSync(join(tmpdir(), "agy-fake-bin-")); dirs.push(dir);
    const bin = join(dir, "agy");
    writeFileSync(bin, `#!/bin/sh\nif [ -n "$ANTIGRAVITY_CONVERSATION_ID" ]; then exit 9; fi\nprintf '${SAMPLE_MODELS.replace(/\n/g, "\\n")}'\n`, { mode: 0o755 });
    const ok = await probeAgyCatalog([bin], { enabled: true, env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: "leak" }, force: true });
    expect(ok.source).toBe("cli-models");
    expect(ok.models[0]?.slug).toBe("gemini-4-neon");
  });
});

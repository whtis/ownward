// 搬自 web/provider-catalog.test.ts 的两张用例表（旧的在真 Chrome 里求值 app.js，这里直接调纯函数）——两边期望值逐字一致
import { describe, expect, test } from "bun:test";
import { applyCatalog, BUILTIN, capOf, defaultEffort, defaultProvider, dialogChoice, knownDefaultEffort, modelDisplayName, preferredDefaultModel, providerEfforts, providerForModel, resolveDraftEngineDefault } from "./catalog.ts";

describe("provider catalog（web/provider-catalog.test.ts）", () => {
  test("BUILTIN 不写死模型列表；model→provider 反查与服务端目录整体替换（含 pi 与空列表容错）", () => {
    // CLI-first：未拉取服务端目录前，BUILTIN 不含写死模型名
    expect(capOf(BUILTIN, "claude").models).toEqual([]);
    expect(capOf(BUILTIN, "codex").models).toEqual([]);
    expect(capOf(BUILTIN, "codebuddy").models).toEqual([]);
    expect(capOf(BUILTIN, "agy").models).toEqual([]);
    expect(capOf(BUILTIN, "pi").models).toEqual([]);
    expect(applyCatalog(null)).toBeNull();
    expect(applyCatalog({ nope: true })).toBeNull();
    // CLI 暂未探测到 Codex 模型时（models: []）仍返回合法目录而不是整份丢弃
    const emptyCodex = applyCatalog({ codex: { label: "Codex", source: "unavailable", models: [] } });
    expect(emptyCodex).not.toBeNull();
    expect(capOf(emptyCodex!, "codex").models).toEqual([]);

    const c = applyCatalog({
      claude: { label: "Claude Code", source: "cli-help+settings", models: ["fable", "opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"], modelInfo: { "fable": { displayName: "Claude Fable" } } },
      codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      agy: {
        label: "Antigravity", source: "cli-models", models: ["gemini-4-carbon", "gemini-pro-orchestrator"], efforts: ["low", "medium", "high", "xhigh", "max"],
        modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"], "gemini-pro-orchestrator": [] },
        modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" }, "gemini-pro-orchestrator": { displayName: "Orchestrator (Carbon)" } },
      },
      pi: {
        label: "pi", source: "cli-models", defaultModel: "demo/model-alpha", models: ["demo/model-alpha", "demo/no-think"],
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        modelEfforts: { "demo/model-alpha": ["off", "minimal", "low", "medium", "high", "xhigh", "max"], "demo/no-think": ["off"] },
        modelInfo: { "demo/model-alpha": { displayName: "demo/model-alpha" }, "demo/no-think": { displayName: "demo/no-think" } },
      },
      codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [
        { slug: "gpt-7-nova", displayName: "GPT-7-Nova", efforts: ["low", "medium", "high", "ultra"], defaultEffort: "medium", fast: { name: "Fast", description: "2x" } },
        { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "broken", efforts: "nope" },
      ] },
    })!;
    expect(c).not.toBeNull();
    expect({
      opus: providerForModel(c, "opus"), sol: providerForModel(c, "gpt-5.6-sol"), cb: providerForModel(c, "hy4std"),
      agy: providerForModel(c, "gemini-4-carbon"), pi: providerForModel(c, "demo/model-alpha"), none: providerForModel(c, "nope"), blank: providerForModel(c, ""),
    }).toEqual({ opus: "claude", sol: "codex", cb: "codebuddy", agy: "agy", pi: "pi", none: "", blank: "" });
    expect(providerEfforts(c, "agy", "gemini-4-carbon")).toEqual(["low", "medium", "high"]);
    expect(providerEfforts(c, "agy", "gemini-pro-orchestrator")).toEqual([]);
    expect(providerEfforts(c, "pi", "demo/model-alpha")).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(providerEfforts(c, "pi", "demo/no-think")).toEqual(["off"]);
    expect(modelDisplayName(c, "claude", "fable")).toBe("Claude Fable");
    expect(modelDisplayName(c, "codex", "gpt-7-nova")).toBe("GPT-7-Nova");
    expect({
      models: capOf(c, "codex").models, nova: providerEfforts(c, "codex", "gpt-7-nova"), novaDefault: defaultEffort(c, "codex", "gpt-7-nova"),
      gone: providerEfforts(c, "codex", "gpt-5.5"), provider: providerForModel(c, "gpt-7-nova"), codebuddy: capOf(c, "codebuddy").models,
      claudeEfforts: providerEfforts(c, "claude", "opus"), source: c.source, info: c.codexInfo["gpt-7-nova"],
    }).toEqual({
      models: ["gpt-7-nova", "gpt-5.6-sol"], nova: ["low", "medium", "high", "ultra"], novaDefault: "medium", gone: [], provider: "codex",
      codebuddy: ["hy4std"], claudeEfforts: ["low", "medium", "high", "xhigh", "max"], source: "cli-models", info: { displayName: "GPT-7-Nova", defaultEffort: "medium" },
    });
  });

  test("派发框：移除笼统「默认模型」与「默认」档位，直接解析引擎默认真实型号与档位（Ownward 配置 > CLI 默认 > 目录首项）", () => {
    const c = applyCatalog({
      claude: { label: "Claude Code", models: ["fable", "opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"], cliDefault: { model: "opus[1m]", effort: "xhigh" } },
      codebuddy: { label: "CodeBuddy", models: ["hy3"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
      agy: {
        label: "Antigravity",
        models: ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
        cliDefault: { model: "gemini-4-neon", effort: "xhigh" },
        modelEfforts: {
          "gemini-4-neon": ["low", "medium", "high", "xhigh"],
          "gemini-4-carbon": ["low", "medium", "high"],
          "gemini-pro-orchestrator": [],
        },
        modelInfo: {
          "gemini-4-neon": { displayName: "Gemini 4 Neon", defaultEffort: "high" },
          "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" },
          "gemini-pro-orchestrator": { displayName: "Orchestrator (Carbon)", defaultEffort: "" },
        },
      },
      pi: {
        label: "pi",
        models: ["demo/think", "demo/no-think"],
        efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
        modelEfforts: {
          "demo/think": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          "demo/no-think": ["off"],
        },
      },
      codex: { label: "Codex", source: "official-cache", defaultModel: "gpt-6-astra", cliDefault: { model: "gpt-6-astra", effort: "ultra" }, models: [
        { slug: "gpt-6-astra", displayName: "GPT-6-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "gpt-5.5", displayName: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", fast: null },
      ] },
    })!;
    const pick = (x: ReturnType<typeof dialogChoice>) => ({ model: x.model, effort: x.effort, customModel: x.customModel });
    expect({
      claudeOpen: pick(dialogChoice(c, "claude", { model: "", effort: "" })),
      codexSwitchFromOpus: pick(dialogChoice(c, "codex", {}, { model: "opus", effort: "" })),
      codexExplicitAstra: pick(dialogChoice(c, "codex", { model: "gpt-6-astra" }, { effort: "" })),
      codexExplicit55: pick(dialogChoice(c, "codex", { model: "gpt-5.5" }, { effort: "" })),
      codexKeepsValidEffort: pick(dialogChoice(c, "codex", {}, { model: "gpt-5.6-sol", effort: "max" })),
      claudeDropsCodexOnlyEffort: pick(dialogChoice(c, "claude", {}, { model: "", effort: "ultra" })),
      explicitDefaults: pick(dialogChoice(c, "codex", { model: "gpt-5.6-sol", effort: "high" })),
      codebuddyUndeclared: pick(dialogChoice(c, "codebuddy", {}, {})),
      agyNeonUsesCliDefault: pick(dialogChoice(c, "agy", { model: "gemini-4-neon" }, {})),
      agyCarbonUsesModelDefault: pick(dialogChoice(c, "agy", { model: "gemini-4-carbon" }, {})),
      agyOrchestratorNoEffort: pick(dialogChoice(c, "agy", { model: "gemini-pro-orchestrator" }, {})),
      piNoThinkSingleEffort: pick(dialogChoice(c, "pi", { model: "demo/no-think" }, {})),
      piThinkUndeclared: pick(dialogChoice(c, "pi", { model: "demo/think" }, {})),
    }).toEqual({
      claudeOpen: { model: "opus[1m]", effort: "xhigh", customModel: ["opus[1m]"] },
      codexSwitchFromOpus: { model: "gpt-6-astra", effort: "ultra", customModel: [] },
      codexExplicitAstra: { model: "gpt-6-astra", effort: "ultra", customModel: [] },
      codexExplicit55: { model: "gpt-5.5", effort: "medium", customModel: [] },
      codexKeepsValidEffort: { model: "gpt-5.6-sol", effort: "max", customModel: [] },
      claudeDropsCodexOnlyEffort: { model: "opus[1m]", effort: "xhigh", customModel: ["opus[1m]"] },
      explicitDefaults: { model: "gpt-5.6-sol", effort: "high", customModel: [] },
      codebuddyUndeclared: { model: "hy3", effort: "", customModel: [] },
      agyNeonUsesCliDefault: { model: "gemini-4-neon", effort: "xhigh", customModel: [] },
      agyCarbonUsesModelDefault: { model: "gemini-4-carbon", effort: "medium", customModel: [] },
      agyOrchestratorNoEffort: { model: "gemini-pro-orchestrator", effort: "", customModel: [] },
      piNoThinkSingleEffort: { model: "demo/no-think", effort: "off", customModel: [] },
      piThinkUndeclared: { model: "demo/think", effort: "", customModel: [] },
    });
    // Ownward defaultModel / defaultEffort 优先于 cliDefault
    const cOwn = applyCatalog({
      claude: { label: "Claude Code", models: ["opus", "sonnet"], efforts: ["low", "medium", "high", "xhigh", "max"], defaultModel: "opus", defaultEffort: "xhigh", cliDefault: { model: "sonnet", effort: "low" } },
      codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-6.3-astra", defaultEffort: "xhigh", cliDefault: { model: "gpt-5.6-sol", effort: "low" }, models: [
        { slug: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "medium", fast: null },
        { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high"], defaultEffort: "low", fast: null },
      ] },
    })!;
    expect(preferredDefaultModel(cOwn, "claude")).toBe("opus");
    expect(knownDefaultEffort(cOwn, "claude", "opus")).toBe("xhigh");
    expect(preferredDefaultModel(cOwn, "codex")).toBe("gpt-6.3-astra");
    expect(knownDefaultEffort(cOwn, "codex", "gpt-6.3-astra")).toBe("xhigh");
    expect(pick(dialogChoice(cOwn, "claude", {}, {}))).toEqual({ model: "opus", effort: "xhigh", customModel: [] });
    expect(pick(dialogChoice(cOwn, "codex", {}, {}))).toEqual({ model: "gpt-6.3-astra", effort: "xhigh", customModel: [] });

    const c2 = applyCatalog({ codex: { label: "Codex", source: "official-cache", defaultModel: "gpt-5.6-sol", models: [
      { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high"], defaultEffort: "low", fast: null }] } })!;
    expect(pick(dialogChoice(c2, "codex", {}, { model: "", effort: "" }))).toEqual({ model: "gpt-5.6-sol", effort: "low", customModel: [] });
    expect(pick(dialogChoice(c2, "claude", {}, { model: "", effort: "" }))).toEqual({ model: "", effort: "", customModel: [] });
    expect(knownDefaultEffort(c2, "claude", "opus")).toBe("");
  });

  test("打开派发框：引擎和模型一起回默认，没配引擎按默认模型反查（不画出 codex + opus）", () => {
    const c = applyCatalog({
      claude: { label: "Claude Code", models: ["opus", "sonnet"], efforts: ["low", "medium", "high"] },
      codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.5", models: [{ slug: "gpt-5.5", displayName: "GPT-5.5", efforts: ["low", "high"], defaultEffort: "high" }] },
    })!;
    expect(defaultProvider(c, { model: "opus" })).toBe("claude");
    expect(defaultProvider(c, { model: "gpt-5.5" })).toBe("codex");
    expect(defaultProvider(c, { provider: "codebuddy", model: "opus" })).toBe("codebuddy");
    expect(defaultProvider(c, { codex: true })).toBe("codex");
    expect(defaultProvider(c, {})).toBe("claude");
  });

  test("角色草稿使用后端的 CLI 降级结果，全局引擎改动仍即时生效", () => {
    const role = { engine: "claude", model: "opus", draftEngine: { provider: "codex", model: "gpt-6" } };
    expect(resolveDraftEngineDefault({ role })).toEqual({ provider: "codex", model: "gpt-6", effort: "" });
    expect(resolveDraftEngineDefault({ role, activeEngine: { provider: "agy" } }).provider).toBe("agy");
  });

  test("resolveDraftEngineDefault 按 activeEngine > role > dispatchDefaults > 兜底顺序解析默认引擎", () => {
    const c = applyCatalog({
      claude: { label: "Claude Code", models: ["opus", "sonnet"], efforts: ["low", "medium", "high"] },
      codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high"], defaultEffort: "low" }] },
      agy: { label: "Antigravity", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"] },
    })!;
    // 1. 全局 activeEngine 优先覆盖角色和 dispatchDefaults；未写死深度/模型时补齐各引擎默认
    expect(resolveDraftEngineDefault({
      activeEngine: { provider: "agy", model: "gemini-4-carbon", effort: "high" },
      role: { engine: "codex", model: "gpt-5.6-sol", effort: "low" },
      dispatchDefaults: { provider: "claude", model: "opus", effort: "medium" },
    }, c)).toEqual({ provider: "agy", model: "gemini-4-carbon", effort: "high" });
    expect(resolveDraftEngineDefault({
      activeEngine: { provider: "codex", model: "gpt-5.6-sol", effort: "" },
      role: { engine: "claude", model: "opus", effort: "high" },
      dispatchDefaults: { provider: "codex", model: "gpt-5.6-sol", effort: "high" },
    }, c)).toEqual({ provider: "codex", model: "gpt-5.6-sol", effort: "low" });
    // 2. 全局自动（空 provider）时回显角色自身默认配置
    expect(resolveDraftEngineDefault({
      activeEngine: { provider: "", model: "", effort: "" },
      role: { engine: "codex", model: "gpt-5.6-sol", effort: "high" },
      dispatchDefaults: { provider: "claude", model: "opus", effort: "medium" },
    }, c)).toEqual({ provider: "codex", model: "gpt-5.6-sol", effort: "high" });
    // 3. 角色未配 engine 时沿用 dispatchDefaults，角色单独配了 model 则覆盖 model 且不串不同 model 的 effort
    expect(resolveDraftEngineDefault({
      activeEngine: { provider: "", model: "", effort: "" },
      role: { model: "sonnet" },
      dispatchDefaults: { provider: "claude", model: "opus", effort: "high" },
    }, c)).toEqual({ provider: "claude", model: "sonnet", effort: "" });
    expect(resolveDraftEngineDefault({
      activeEngine: null,
      role: null,
      dispatchDefaults: { codex: true, model: "gpt-5.6-sol", effort: "medium" },
    }, c)).toEqual({ provider: "codex", model: "gpt-5.6-sol", effort: "medium" });
    // 4. 仅角色配了 model 时按 catalog 反查 provider
    expect(resolveDraftEngineDefault({
      activeEngine: null,
      role: { model: "gpt-5.6-sol", effort: "low" },
      dispatchDefaults: null,
    }, c)).toEqual({ provider: "codex", model: "gpt-5.6-sol", effort: "low" });
    // 5. 全未配置返回空三元组
    expect(resolveDraftEngineDefault({ activeEngine: null, role: null, dispatchDefaults: null }, c))
      .toEqual({ provider: "", model: "", effort: "" });
  });
});

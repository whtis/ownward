// 搬自 web/provider-catalog.test.ts 的两张用例表（旧的在真 Chrome 里求值 app.js，这里直接调纯函数）——两边期望值逐字一致
import { describe, expect, test } from "bun:test";
import { applyCatalog, BUILTIN, capOf, defaultEffort, defaultProvider, dialogChoice, providerEfforts, providerForModel } from "./catalog.ts";

describe("provider catalog（web/provider-catalog.test.ts）", () => {
  test("model→provider 反查；服务端目录整体替换内置表，形状不对整份不用", () => {
    expect({ opus: providerForModel(BUILTIN, "opus"), sol: providerForModel(BUILTIN, "gpt-5.6-sol"), hy3: providerForModel(BUILTIN, "hy3"), agy: providerForModel(BUILTIN, "gemini-4-carbon"), none: providerForModel(BUILTIN, "nope"), blank: providerForModel(BUILTIN, "") })
      .toEqual({ opus: "claude", sol: "codex", hy3: "codebuddy", agy: "agy", none: "", blank: "" });
    expect(providerEfforts(BUILTIN, "agy", "gemini-4-carbon")).toEqual(["low", "medium", "high"]);
    expect(providerEfforts(BUILTIN, "agy", "gemini-pro-orchestrator")).toEqual([]);
    expect(applyCatalog({ codex: { models: [] } })).toBeNull();
    expect(applyCatalog(null)).toBeNull();
    const c = applyCatalog({
      claude: { label: "Claude Code", models: ["fable", "opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
      codebuddy: { label: "CodeBuddy", models: ["hy3"], efforts: ["low", "medium", "high", "xhigh", "max"] },
      codex: { label: "Codex", source: "official-cache", defaultModel: "gpt-5.6-sol", models: [
        { slug: "gpt-7-nova", displayName: "GPT-7-Nova", efforts: ["low", "medium", "high", "ultra"], defaultEffort: "medium", fast: { name: "Fast", description: "2x" } },
        { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "broken", efforts: "nope" },
      ] },
    })!;
    expect(c).not.toBeNull();
    expect({
      models: capOf(c, "codex").models, nova: providerEfforts(c, "codex", "gpt-7-nova"), novaDefault: defaultEffort(c, "codex", "gpt-7-nova"),
      gone: providerEfforts(c, "codex", "gpt-5.5"), provider: providerForModel(c, "gpt-7-nova"), codebuddy: capOf(c, "codebuddy").models,
      claudeEfforts: providerEfforts(c, "claude", "opus"), source: c.source, info: c.codexInfo["gpt-7-nova"],
    }).toEqual({
      models: ["gpt-7-nova", "gpt-5.6-sol"], nova: ["low", "medium", "high", "ultra"], novaDefault: "medium", gone: [], provider: "codex",
      codebuddy: ["hy3"], claudeEfforts: ["low", "medium", "high", "xhigh", "max"], source: "official-cache", info: { displayName: "GPT-7-Nova", defaultEffort: "medium" },
    });
  });

  test("派发框：没显式选的停在「默认」，文案标出 CLI 会用哪个", () => {
    const c = applyCatalog({
      claude: { label: "Claude Code", models: ["fable", "opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"], cliDefault: { model: "opus[1m]", effort: "xhigh" } },
      codebuddy: { label: "CodeBuddy", models: ["hy3"], efforts: ["low", "medium", "high", "xhigh", "max"] },
      codex: { label: "Codex", source: "official-cache", defaultModel: "gpt-6-astra", cliDefault: { model: "gpt-6-astra", effort: "ultra" }, models: [
        { slug: "gpt-6-astra", displayName: "GPT-6-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low", fast: null },
        { slug: "gpt-5.5", displayName: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium", fast: null },
      ] },
    })!;
    const pick = (x: ReturnType<typeof dialogChoice>) => ({ model: x.model, effort: x.effort, modelLabel: x.modelLabel, effortLabel: x.effortLabel });
    expect({
      claudeOpen: pick(dialogChoice(c, "claude", { model: "", effort: "" })),
      codexSwitchFromOpus: pick(dialogChoice(c, "codex", {}, { model: "opus", effort: "" })),
      codexExplicitAstra: pick(dialogChoice(c, "codex", { model: "gpt-6-astra" }, { effort: "" })),
      codexExplicit55: pick(dialogChoice(c, "codex", { model: "gpt-5.5" }, { effort: "" })),
      codexKeepsValidEffort: pick(dialogChoice(c, "codex", {}, { model: "gpt-5.6-sol", effort: "max" })),
      claudeDropsCodexOnlyEffort: pick(dialogChoice(c, "claude", {}, { model: "", effort: "ultra" })),
      explicitDefaults: pick(dialogChoice(c, "codex", { model: "gpt-5.6-sol", effort: "high" })),
    }).toEqual({
      claudeOpen: { model: "", effort: "", modelLabel: "默认（opus[1m]）", effortLabel: "默认（xhigh）" },
      codexSwitchFromOpus: { model: "", effort: "", modelLabel: "默认（gpt-6-astra）", effortLabel: "默认（ultra）" },
      codexExplicitAstra: { model: "gpt-6-astra", effort: "", modelLabel: "默认（gpt-6-astra）", effortLabel: "默认（ultra）" },
      codexExplicit55: { model: "gpt-5.5", effort: "medium", modelLabel: "默认（gpt-6-astra）", effortLabel: "默认" },
      codexKeepsValidEffort: { model: "gpt-5.6-sol", effort: "max", modelLabel: "默认（gpt-6-astra）", effortLabel: "默认（ultra）" },
      claudeDropsCodexOnlyEffort: { model: "", effort: "", modelLabel: "默认（opus[1m]）", effortLabel: "默认（xhigh）" },
      explicitDefaults: { model: "gpt-5.6-sol", effort: "high", modelLabel: "默认（gpt-6-astra）", effortLabel: "默认（ultra）" },
    });
    const c2 = applyCatalog({ codex: { label: "Codex", source: "official-cache", defaultModel: "gpt-5.6-sol", models: [
      { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high"], defaultEffort: "low", fast: null }] } })!;
    expect(pick(dialogChoice(c2, "codex", {}, { model: "", effort: "" }))).toEqual({ model: "", effort: "", modelLabel: "默认（gpt-5.6-sol）", effortLabel: "默认（low）" });
    expect(pick(dialogChoice(c2, "claude", {}, { model: "", effort: "" }))).toEqual({ model: "", effort: "", modelLabel: "默认", effortLabel: "默认" });
  });

  test("打开派发框：引擎和模型一起回默认，没配引擎按默认模型反查（不画出 codex + opus）", () => {
    expect(defaultProvider(BUILTIN, { model: "opus" })).toBe("claude");
    expect(defaultProvider(BUILTIN, { model: "gpt-5.5" })).toBe("codex");
    expect(defaultProvider(BUILTIN, { provider: "codebuddy", model: "opus" })).toBe("codebuddy");
    expect(defaultProvider(BUILTIN, { codex: true })).toBe("codex");
    expect(defaultProvider(BUILTIN, {})).toBe("claude");
  });
});

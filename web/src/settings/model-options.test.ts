import { describe, expect, test } from "bun:test";
import { applyCatalog, BUILTIN, type Caps } from "../new/catalog.ts";
import { catalogSummaryItems, effectiveDispatchSummary, groupModelOptions, modelOptionsFor, visibleLlmField } from "./model-options.ts";

const tr = (k: string, ...a: Array<string | number>) => a.reduce<string>((s, v, i) => s.replace(`{${i}}`, String(v)), k);

const LIVE: Caps = applyCatalog({
  claude: {
    label: "Claude Code",
    source: "cli-help",
    defaultModel: "sonnet",
    cliDefault: { model: "sonnet" },
    models: ["opus", "sonnet", "haiku", "codex/gpt-6.1-sol", "codex/gpt-6.2-astra", "workbuddy/glm-5.4[1m]"],
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  codex: {
    label: "Codex",
    source: "cli-models",
    defaultModel: "gpt-5.6-sol",
    cliDefault: { model: "gpt-5.6-sol", effort: "low" },
    models: [
      { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "low" },
      { slug: "gpt-5.6-luna", displayName: "GPT-5.6-Luna", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
    ],
  },
  agy: {
    label: "Antigravity",
    source: "cli-models",
    defaultModel: "gemini-4-neon",
    models: ["gemini-4-neon", "gemini-4-carbon"],
    efforts: ["low", "medium", "high", "xhigh"],
    modelEfforts: { "gemini-4-neon": ["low", "medium", "high", "xhigh"] },
    modelInfo: { "gemini-4-neon": { displayName: "Gemini 4 Neon", defaultEffort: "high" } },
  },
  codebuddy: { label: "CodeBuddy", source: "disabled", models: [], efforts: ["minimal", "low", "medium", "high"] },
  pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "low", "medium", "high"] },
  enabled: { claude: true, codex: true, agy: true, codebuddy: false, pi: false },
})!;

describe("groupModelOptions", () => {
  test("无斜杠型号保持扁平列表，去重并保留原顺序", () => {
    const res = groupModelOptions(["gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.6-sol"], (m) => m.toUpperCase());
    expect(res.groups).toEqual([]);
    expect(res.plain).toEqual([
      { value: "gpt-5.6-sol", label: "GPT-5.6-SOL", raw: true },
      { value: "gpt-5.6-luna", label: "GPT-5.6-LUNA", raw: true },
    ]);
  });

  test("含代理/网关前缀（如 Magpie 的 codex/*、workbuddy/*）按前缀收进 optgroup，option 文案保留完整值", () => {
    const res = groupModelOptions(
      ["opus", "sonnet", "codex/gpt-6.1-sol", "codex/gpt-6.2-astra", "workbuddy/glm-5.4[1m]"],
      (m) => m,
    );
    expect(res.plain.map((o) => o.value)).toEqual(["opus", "sonnet"]);
    expect(res.groups.map((g) => [g.label, g.items.map((o) => [o.value, o.label])])).toEqual([
      ["codex", [["codex/gpt-6.1-sol", "codex/gpt-6.1-sol"], ["codex/gpt-6.2-astra", "codex/gpt-6.2-astra"]]],
      ["workbuddy", [["workbuddy/glm-5.4[1m]", "workbuddy/glm-5.4[1m]"]]],
    ]);
  });
});

describe("modelOptionsFor", () => {
  const makeShown = (map: Record<string, string>) => (p: string) => map[p] ?? "";

  test("主助手引擎不含 pi，且留空时主助手模型禁用；选中具体引擎后展示实时分组模型", () => {
    const prov = modelOptionsFor("/assistant/provider", "", LIVE, makeShown({ "/activeEngine/provider": "agy" }), tr)!;
    expect(prov.options.map((o) => o.value)).toEqual(["", "claude", "codex", "agy"]);
    expect(prov.options[0]?.label).toBe("跟随当前活跃引擎（Antigravity）");

    const idleModel = modelOptionsFor("/assistant/model", "", LIVE, makeShown({ "/assistant/provider": "" }), tr)!;
    expect(idleModel.disabled).toBe(true);

    // 老配置遗留了 assistant.model 但未设 assistant.provider：保持可操作并明确提示当前不生效
    const legacyModel = modelOptionsFor("/assistant/model", "codex/gpt-6.1-sol", LIVE, makeShown({ "/assistant/provider": "" }), tr)!;
    expect(legacyModel.disabled).toBeUndefined();
    expect(legacyModel.unknownLabel?.("codex/gpt-6.1-sol").text).toContain("未指定主助手引擎");

    const claudeModel = modelOptionsFor("/assistant/model", "codex/gpt-6.1-sol", LIVE, makeShown({ "/assistant/provider": "claude" }), tr)!;
    expect(claudeModel.options[0]?.label).toBe("跟随引擎默认（当前：sonnet）");
    expect(claudeModel.groups?.map((g) => g.label)).toEqual(["codex", "workbuddy"]);
  });

  test("后台 AI 模型各自绑定对应引擎，角色匹配模型跟随当前 llm.engine", () => {
    const codexSpec = modelOptionsFor("/llm/codexModel", "gpt-5.6-sol", LIVE, makeShown({ "/llm/engine": "claude" }), tr)!;
    expect(codexSpec.options.map((o) => o.value)).toEqual(["", "gpt-5.6-sol", "gpt-5.6-luna"]);
    expect(codexSpec.options[0]?.label).toBe("跟随引擎默认（当前：GPT-5.6-Sol）");

    const roleSpec = modelOptionsFor("/llm/roleMatchModel", "", LIVE, makeShown({ "/llm/engine": "agy", "/llm/agyModel": "gemini-4-neon" }), tr)!;
    expect(roleSpec.options[0]?.label).toBe("跟随后台默认模型（当前：Gemini 4 Neon）");
    expect(roleSpec.options.slice(1).map((o) => o.value)).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
  });

  test("目录加载中 / 离线不可用 / 历史自定义值均保留原值并给出准确提示", () => {
    const loading = modelOptionsFor("/llm/agyModel", "custom-x", BUILTIN, makeShown({}), tr)!;
    expect(loading.unknownLabel?.("custom-x").text).toBe("custom-x");

    const offlineCaps = applyCatalog({
      agy: { label: "Antigravity", source: "unavailable", reason: "cli timeout", models: [], efforts: ["low", "high"] },
      enabled: { claude: false, codex: false, agy: true, codebuddy: false, pi: false },
    })!;
    const offline = modelOptionsFor("/llm/agyModel", "gemini-4-neon", offlineCaps, makeShown({}), tr)!;
    expect(offline.unknownLabel?.("gemini-4-neon").text).toBe("gemini-4-neon（目录暂不可用）");

    const custom = modelOptionsFor("/llm/codexModel", "retired-model", LIVE, makeShown({}), tr)!;
    expect(custom.unknownLabel?.("retired-model").text).toBe("retired-model（当前目录未列出）");
  });

  test("visibleLlmField 只露出当前引擎对应的默认模型字段，有草稿/定位时放行", () => {
    expect(visibleLlmField("/llm/engine", "codex", new Set())).toBe(true);
    expect(visibleLlmField("/llm/roleMatchModel", "codex", new Set())).toBe(true);
    expect(visibleLlmField("/llm/codexModel", "codex", new Set())).toBe(true);
    expect(visibleLlmField("/llm/claudeModel", "codex", new Set())).toBe(false);
    expect(visibleLlmField("/llm/agyModel", "codex", new Set(["/llm/agyModel"]))).toBe(true);
  });

  test("各引擎默认模型与思考深度：留空提示来自 CLI 默认而非自指，切换型号后联动深度选项", () => {
    const customLive = applyCatalog({
      claude: {
        label: "Claude Code",
        source: "cli-help",
        defaultModel: "opus",
        defaultEffort: "xhigh",
        cliDefault: { model: "sonnet", effort: "high" },
        models: ["opus", "sonnet", "haiku", "codex/gpt-6.3-astra"],
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      codex: {
        label: "Codex",
        source: "cli-models",
        defaultModel: "gpt-6.3-astra",
        defaultEffort: "xhigh",
        cliDefault: { model: "gpt-5.6-sol", effort: "low" },
        models: [
          { slug: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "medium" },
          { slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high"], defaultEffort: "low" },
        ],
      },
      agy: {
        label: "Antigravity",
        source: "cli-models",
        defaultModel: "gemini-4-neon",
        defaultEffort: "xhigh",
        cliDefault: { model: "gemini-4-carbon", effort: "medium" },
        models: ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator"],
        efforts: ["low", "medium", "high", "xhigh"],
        modelEfforts: { "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-4-carbon": ["low", "medium", "high"], "gemini-pro-orchestrator": [] },
        modelInfo: { "gemini-4-neon": { displayName: "Gemini Neon", defaultEffort: "high" }, "gemini-4-carbon": { displayName: "Gemini Carbon", defaultEffort: "medium" }, "gemini-pro-orchestrator": { displayName: "Orchestrator (Carbon)", defaultEffort: "" } },
      },
      enabled: { claude: true, codex: true, agy: true, codebuddy: false, pi: false },
    })!;

    // 活跃模型 / 助手模型的「跟随引擎默认」提示优先显示 Ownward 生效默认（defaultModel）
    const activeClaude = modelOptionsFor("/activeEngine/model", "", customLive, makeShown({ "/activeEngine/provider": "claude" }), tr)!;
    expect(activeClaude.options[0]?.label).toBe("跟随引擎默认（当前：opus）");

    // 而「各引擎默认模型」本身留空提示来自 CLI 默认（sonnet / GPT-5.6-Sol），避免自指
    const provClaudeModel = modelOptionsFor("/providers/claude-code/defaultModel", "opus", customLive, makeShown({}), tr)!;
    expect(provClaudeModel.options[0]?.label).toBe("跟随 CLI 默认（当前：sonnet）");
    expect(provClaudeModel.groups?.map((g) => g.label)).toEqual(["codex"]);

    const provCodexEffort = modelOptionsFor("/providers/codex/defaultEffort", "xhigh", customLive, makeShown({ "/providers/codex/defaultModel": "gpt-6.3-astra" }), tr)!;
    expect(provCodexEffort.options.map((o) => o.value)).toEqual(["", "low", "medium", "high", "xhigh", "max", "ultra"]);

    const provAgyOrchEffort = modelOptionsFor("/providers/agy/defaultEffort", "", customLive, makeShown({ "/providers/agy/defaultModel": "gemini-pro-orchestrator" }), tr)!;
    expect(provAgyOrchEffort.disabled).toBe(true);
    expect(provAgyOrchEffort.emptyDisabledLabel).toBe("无档位");
  });

  test("catalogSummaryItems 只统计已启用引擎的模型数量与不可用状态", () => {
    expect(catalogSummaryItems(LIVE)).toEqual([
      { id: "claude", label: "Claude Code", count: 6, unavailable: false },
      { id: "codex", label: "Codex", count: 2, unavailable: false },
      { id: "agy", label: "Antigravity", count: 2, unavailable: false },
    ]);
  });

  test("活跃思考深度允许留空回落引擎默认，且 effectiveDispatchSummary 准确标示实际派发值与来源", () => {
    const effSpec = modelOptionsFor(
      "/activeEngine/effort",
      "",
      LIVE,
      makeShown({ "/activeEngine/provider": "codex", "/activeEngine/model": "gpt-5.6-sol", "/providers/codex/defaultEffort": "xhigh" }),
      tr,
    )!;
    expect(effSpec.options[0]).toEqual({ value: "", label: "跟随引擎默认（当前：xhigh）", raw: true });
    expect(effSpec.options.slice(1).map((o) => o.value)).toEqual(["low", "medium", "high", "xhigh"]);

    // 1. 活跃引擎显式指定深度
    expect(effectiveDispatchSummary(
      LIVE,
      makeShown({ "/activeEngine/provider": "codex", "/activeEngine/model": "gpt-5.6-sol", "/activeEngine/effort": "high" }),
      tr,
    )).toMatchObject({
      source: "activeEngine",
      tupleText: "Codex · GPT-5.6-Sol · high",
      sourceText: "来自当前活跃引擎",
    });

    // 2. 活跃引擎未指定深度时回落「各引擎默认」并注明来源，不被派发兜底覆盖
    expect(effectiveDispatchSummary(
      LIVE,
      makeShown({
        "/activeEngine/provider": "codex",
        "/activeEngine/model": "gpt-5.6-sol",
        "/activeEngine/effort": "",
        "/providers/codex/defaultEffort": "xhigh",
        "/dispatch/defaults/provider": "codex",
        "/dispatch/defaults/effort": "low",
      }),
      tr,
    )).toMatchObject({
      source: "activeEngine",
      tupleText: "Codex · GPT-5.6-Sol · xhigh",
      sourceText: "来自当前活跃引擎，深度跟随引擎默认",
    });

    // 3. 活跃引擎留空时展示派发兜底（角色未指定时）
    expect(effectiveDispatchSummary(
      LIVE,
      makeShown({ "/dispatch/defaults/provider": "agy", "/dispatch/defaults/model": "gemini-4-neon", "/dispatch/defaults/effort": "high" }),
      tr,
    )).toMatchObject({
      source: "dispatchDefaults",
      tupleText: "Antigravity · Gemini 4 Neon · high",
      sourceText: "角色未指定时，来自派发兜底",
    });

    // 4. 两者均留空时，使用服务端解析的本机 CLI 或自动选择提示
    expect(effectiveDispatchSummary(LIVE, makeShown({}), tr, { providerId: "codex", model: "gpt-5.6-sol", effort: "low", source: "autoCli" })).toMatchObject({
      source: "autoCli",
      tupleText: "Codex · GPT-5.6-Sol · low",
      sourceText: "角色未指定时，来自本机已安装 CLI",
    });
    expect(effectiveDispatchSummary(LIVE, makeShown({}), tr)).toMatchObject({
      source: "auto",
      tupleText: "跟随角色与本机 CLI 自动选择",
      sourceText: "",
    });
  });
});

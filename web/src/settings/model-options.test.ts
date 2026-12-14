import { describe, expect, test } from "bun:test";
import { applyCatalog, BUILTIN, type Caps } from "../new/catalog.ts";
import { catalogSummaryItems, groupModelOptions, modelOptionsFor, visibleLlmField } from "./model-options.ts";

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

  test("catalogSummaryItems 只统计已启用引擎的模型数量与不可用状态", () => {
    expect(catalogSummaryItems(LIVE)).toEqual([
      { id: "claude", label: "Claude Code", count: 6, unavailable: false },
      { id: "codex", label: "Codex", count: 2, unavailable: false },
      { id: "agy", label: "Antigravity", count: 2, unavailable: false },
    ]);
  });
});

// 「设置 → 模型」的实时模型下拉选项与分组纯逻辑：
// 全部模型清单来自服务端 /api/providers/catalog（web/src/new/catalog.ts），前端不手写具体模型列表；
// 兼容带前缀的代理/网关型号（如 codex/*、workbuddy/*、pi 的 provider/model），按前缀分 <optgroup> 展示，
// 同时妥善回显不在当前实时目录里的历史自定义值，离线或探测失败时不丢值。
import { capOf, knownDefaultEffort, modelDisplayName, providerEfforts, providerEnabled, type Caps } from "../new/catalog.ts";

export const ALL_PROVIDERS = ["claude", "codex", "agy", "codebuddy", "pi"] as const;
/** 支持 Ownward 主会话 MCP 编排与后台 llmJson 决策的引擎（不含 pi） */
export const MCP_PROVIDERS = ["claude", "codex", "agy", "codebuddy"] as const;

export const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
  codebuddy: "CodeBuddy",
  pi: "pi",
};

export const LLM_MODEL_POINTER: Readonly<Record<string, string>> = {
  claude: "/llm/claudeModel",
  codex: "/llm/codexModel",
  agy: "/llm/agyModel",
  codebuddy: "/llm/codebuddyModel",
};

export const LLM_MODEL_PROVIDER: Readonly<Record<string, string>> = {
  "/llm/claudeModel": "claude",
  "/llm/codexModel": "codex",
  "/llm/agyModel": "agy",
  "/llm/codebuddyModel": "codebuddy",
};

export interface ProviderDefaultFieldMeta {
  provider: string;
  kind: "model" | "effort";
  modelPointer: string;
  effortPointer: string;
}

export const PROVIDER_DEFAULT_META: Readonly<Record<string, ProviderDefaultFieldMeta>> = {
  "/providers/claude-code/defaultModel": { provider: "claude", kind: "model", modelPointer: "/providers/claude-code/defaultModel", effortPointer: "/providers/claude-code/defaultEffort" },
  "/providers/claude-code/defaultEffort": { provider: "claude", kind: "effort", modelPointer: "/providers/claude-code/defaultModel", effortPointer: "/providers/claude-code/defaultEffort" },
  "/providers/codex/defaultModel": { provider: "codex", kind: "model", modelPointer: "/providers/codex/defaultModel", effortPointer: "/providers/codex/defaultEffort" },
  "/providers/codex/defaultEffort": { provider: "codex", kind: "effort", modelPointer: "/providers/codex/defaultModel", effortPointer: "/providers/codex/defaultEffort" },
  "/providers/agy/defaultModel": { provider: "agy", kind: "model", modelPointer: "/providers/agy/defaultModel", effortPointer: "/providers/agy/defaultEffort" },
  "/providers/agy/defaultEffort": { provider: "agy", kind: "effort", modelPointer: "/providers/agy/defaultModel", effortPointer: "/providers/agy/defaultEffort" },
  "/providers/codebuddy/defaultModel": { provider: "codebuddy", kind: "model", modelPointer: "/providers/codebuddy/defaultModel", effortPointer: "/providers/codebuddy/defaultEffort" },
  "/providers/codebuddy/defaultEffort": { provider: "codebuddy", kind: "effort", modelPointer: "/providers/codebuddy/defaultModel", effortPointer: "/providers/codebuddy/defaultEffort" },
  "/providers/pi/defaultModel": { provider: "pi", kind: "model", modelPointer: "/providers/pi/defaultModel", effortPointer: "/providers/pi/defaultEffort" },
  "/providers/pi/defaultEffort": { provider: "pi", kind: "effort", modelPointer: "/providers/pi/defaultModel", effortPointer: "/providers/pi/defaultEffort" },
};

export type OptionItem = { value: string; label: string; raw?: boolean; disabled?: boolean };
export type OptionGroup = { label: string; raw?: boolean; items: OptionItem[] };
export type SelectSpec = {
  options: OptionItem[];
  groups?: OptionGroup[];
  disabled?: boolean;
  emptyDisabledLabel?: string;
  unknownLabel?: (cur: string) => { text: string; raw?: boolean };
};

export type Translate = (key: string, ...args: Array<string | number>) => string;

/** 按第一个 `/` 前缀拆分长模型表（如 Magpie 网关的 codex/* / workbuddy/* 或 pi 的 provider/model）：
 *  原生无前缀型号保持顶层原顺序，带前缀型号按首次出现顺序收进 <optgroup>；<option> 文本仍保留完整展示名，收起态不歧义。 */
export function groupModelOptions(
  models: readonly string[],
  labelOf: (model: string) => string,
): { plain: OptionItem[]; groups: OptionGroup[] } {
  const seen = new Set<string>();
  const plain: OptionItem[] = [];
  const byPrefix = new Map<string, OptionItem[]>();
  for (const model of models) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const slash = model.indexOf("/");
    const item: OptionItem = { value: model, label: labelOf(model), raw: true };
    if (slash > 0 && slash < model.length - 1) {
      const prefix = model.slice(0, slash);
      const list = byPrefix.get(prefix);
      if (list) list.push(item);
      else byPrefix.set(prefix, [item]);
    } else {
      plain.push(item);
    }
  }
  const groups: OptionGroup[] = [...byPrefix.entries()].map(([label, items]) => ({ label, raw: true, items }));
  return { plain, groups };
}

/** 某引擎生效的默认模型展示名（Ownward 引擎默认 > CLI 配置 > 实时目录首项） */
export function defaultModelHint(c: Caps, provider: string): string {
  const cap = capOf(c, provider);
  const raw = cap.defaultModel || cap.cliDefault?.model || cap.models[0] || "";
  return raw ? modelDisplayName(c, provider, raw) : "";
}

/** 某引擎 CLI 本机配置的默认模型展示名（用于「各引擎默认模型」留空回落提示，避免自指） */
export function cliDefaultModelHint(c: Caps, provider: string): string {
  const cap = capOf(c, provider);
  const raw = cap.cliDefault?.model || cap.models[0] || "";
  return raw ? modelDisplayName(c, provider, raw) : "";
}

/** 根据实时目录为具体引擎构建模型下拉规格：保留首项语义空值 + 分组实时模型 + 离线/未知值兜底 */
export function modelSelectSpec(
  c: Caps,
  provider: string,
  opts: { emptyLabel: string; emptyHint?: string; tr: Translate },
): SelectSpec {
  const cap = capOf(c, provider);
  const { plain, groups } = groupModelOptions(cap.models, (m) => modelDisplayName(c, provider, m));
  const emptyOption: OptionItem = opts.emptyHint
    ? { value: "", label: opts.tr("{0}（当前：{1}）", opts.tr(opts.emptyLabel), opts.emptyHint), raw: true }
    : { value: "", label: opts.emptyLabel };
  const src = c.sources[provider]?.source;
  const catalogPending = c.source === "builtin" && cap.models.length === 0;
  const catalogUnavailable = !catalogPending && (cap.models.length === 0 || src === "unavailable" || src === "disabled");
  return {
    options: [emptyOption, ...plain],
    ...(groups.length ? { groups } : {}),
    unknownLabel: (cur) => {
      if (catalogPending) return { text: cur, raw: true };
      if (catalogUnavailable) return { text: opts.tr("{0}（目录暂不可用）", cur), raw: true };
      return { text: opts.tr("{0}（当前目录未列出）", cur), raw: true };
    },
  };
}

function providerOptions(
  c: Caps,
  ids: readonly string[],
  current: string,
  emptyOption?: OptionItem,
): OptionItem[] {
  const items: OptionItem[] = emptyOption ? [emptyOption] : [];
  for (const id of ids) {
    if (!providerEnabled(c, id) && id !== current) continue;
    items.push({ value: id, label: PROVIDER_LABELS[id] || id, raw: true });
  }
  return items;
}

/** 后台 AI 块按当前所选引擎只展示对应的那一个默认模型字段（有草稿 / 报错 / 定位目标时保留可见） */
export function visibleLlmField(pointer: string, llmEngine: string, keepVisible: ReadonlySet<string>): boolean {
  if (!Object.prototype.hasOwnProperty.call(LLM_MODEL_PROVIDER, pointer)) return true;
  const activePointer = LLM_MODEL_POINTER[llmEngine] || "/llm/claudeModel";
  return pointer === activePointer || keepVisible.has(pointer);
}

export function codexSettingsModel(c: Caps, shownAt: (pointer: string) => unknown): string {
  const cap = capOf(c, "codex");
  return String(shownAt("/providers/codex/defaultModel") || cap.cliDefault?.model || cap.models[0] || "");
}

/** 统一计算「模型 / 引擎 / 思考深度」相关设置项的下拉规格；非此类字段返回 null 交给通用逻辑 */
export function modelOptionsFor(
  pointer: string,
  currentValue: string,
  c: Caps,
  shownAt: (pointer: string) => unknown,
  tr: Translate,
): SelectSpec | null {
  if (pointer === "/lang") return { options: [
    { value: "auto", label: "跟随浏览器" }, { value: "zh", label: "中文", raw: true }, { value: "en", label: "English", raw: true },
  ] };
  if (pointer === "/providers/codex/serviceTier") {
    const model = codexSettingsModel(c, shownAt);
    const cli = c.codexTier?.cli;
    return { options: [
      { value: "auto", label: cli === "priority" ? "跟随 CLI（当前为 Fast）" : cli === "default" ? "跟随 CLI（当前为标准）" : "跟随 CLI 默认" },
      { value: "default", label: "标准" },
      { value: "priority", label: "Fast", raw: true, disabled: c.codexFast?.[model] !== true },
    ] };
  }
  if (pointer === "/activeEngine/provider") {
    return { options: providerOptions(c, ALL_PROVIDERS, currentValue, { value: "", label: "跟随角色与派发兜底" }) };
  }
  if (pointer === "/activeEngine/model") {
    const p = String(shownAt("/activeEngine/provider") || "");
    if (!p) {
      if (!currentValue) return { options: [{ value: "", label: "跟随角色与派发兜底" }], disabled: true };
      return {
        options: [{ value: "", label: "跟随角色与派发兜底" }],
        unknownLabel: (cur) => ({ text: tr("{0}（未选活跃引擎，当前不生效）", cur), raw: true }),
      };
    }
    return modelSelectSpec(c, p, { emptyLabel: "跟随引擎默认", emptyHint: defaultModelHint(c, p), tr });
  }
  if (pointer === "/activeEngine/effort") {
    const p = String(shownAt("/activeEngine/provider") || "");
    const m = String(shownAt("/activeEngine/model") || "");
    if (!p) {
      if (!currentValue) return { options: [], disabled: true, emptyDisabledLabel: "未指定" };
      return {
        options: [{ value: "", label: "未指定" }],
        unknownLabel: (cur) => ({ text: tr("{0}（未选活跃引擎，当前不生效）", cur), raw: true }),
      };
    }
    const efforts = providerEfforts(c, p, m);
    const defEff = providerDefaultForSummary(c, p, shownAt, m).effort;
    const emptyOption: OptionItem = defEff
      ? { value: "", label: tr("{0}（当前：{1}）", tr("跟随引擎默认"), defEff), raw: true }
      : { value: "", label: "跟随引擎默认" };
    return {
      options: efforts.length ? [emptyOption, ...efforts.map((e) => ({ value: e, label: e, raw: true }))] : [],
      disabled: !efforts.length,
      emptyDisabledLabel: "无档位",
    };
  }

  if (pointer === "/dispatch/defaults/provider") {
    return { options: providerOptions(c, ALL_PROVIDERS, currentValue, { value: "", label: "跟随系统默认" }) };
  }
  if (pointer === "/dispatch/defaults/model") {
    const p = String(shownAt("/dispatch/defaults/provider") || "claude");
    return modelSelectSpec(c, p, { emptyLabel: "跟随引擎默认", emptyHint: defaultModelHint(c, p), tr });
  }
  if (pointer === "/dispatch/defaults/effort") {
    const p = String(shownAt("/dispatch/defaults/provider") || "");
    const m = String(shownAt("/dispatch/defaults/model") || "");
    if (!p) {
      if (!currentValue) return { options: [], disabled: true, emptyDisabledLabel: "未指定" };
      return {
        options: [{ value: "", label: "未指定" }],
        unknownLabel: (cur) => ({ text: tr("{0}（未选兜底引擎，当前不生效）", cur), raw: true }),
      };
    }
    const efforts = providerEfforts(c, p, m);
    return {
      options: efforts.map((e) => ({ value: e, label: e, raw: true })),
      disabled: !efforts.length,
      emptyDisabledLabel: efforts.length ? "未指定" : "无档位",
    };
  }

  if (pointer === "/assistant/provider") {
    const activeProv = String(shownAt("/activeEngine/provider") || "");
    const activeHint = activeProv && activeProv !== "pi" ? (PROVIDER_LABELS[activeProv] || activeProv) : "";
    const emptyOption: OptionItem = activeHint
      ? { value: "", label: tr("跟随当前活跃引擎（{0}）", activeHint), raw: true }
      : { value: "", label: "跟随当前活跃引擎" };
    return { options: providerOptions(c, MCP_PROVIDERS, currentValue, emptyOption) };
  }
  if (pointer === "/assistant/model") {
    const p = String(shownAt("/assistant/provider") || "");
    if (!p) {
      if (!currentValue) return { options: [{ value: "", label: "跟随当前活跃引擎" }], disabled: true };
      return {
        options: [{ value: "", label: "跟随当前活跃引擎" }],
        unknownLabel: (cur) => ({ text: tr("{0}（未指定主助手引擎，当前不生效）", cur), raw: true }),
      };
    }
    return modelSelectSpec(c, p, { emptyLabel: "跟随引擎默认", emptyHint: defaultModelHint(c, p), tr });
  }

  if (pointer === "/llm/engine") {
    return { options: MCP_PROVIDERS.map((id) => ({ value: id, label: PROVIDER_LABELS[id]!, raw: true })) };
  }
  const fixedLlmProvider = LLM_MODEL_PROVIDER[pointer];
  if (fixedLlmProvider) {
    const hint = defaultModelHint(c, fixedLlmProvider) || (fixedLlmProvider === "claude" ? "haiku" : "");
    return modelSelectSpec(c, fixedLlmProvider, { emptyLabel: "跟随引擎默认", emptyHint: hint, tr });
  }
  if (pointer === "/llm/roleMatchModel") {
    const llmEngine = String(shownAt("/llm/engine") || "claude");
    const bgPtr = LLM_MODEL_POINTER[llmEngine] || "/llm/claudeModel";
    const bgModel = String(shownAt(bgPtr) || "");
    const bgHint = bgModel
      ? modelDisplayName(c, llmEngine, bgModel)
      : (defaultModelHint(c, llmEngine) || (llmEngine === "claude" ? "haiku" : ""));
    return modelSelectSpec(c, llmEngine, { emptyLabel: "跟随后台默认模型", emptyHint: bgHint, tr });
  }
  if (pointer === "/approval/precheck/engine") {
    return { disabled: true, options: [{ value: "codex", label: "Codex", raw: true }] };
  }
  const provDefault = PROVIDER_DEFAULT_META[pointer];
  if (provDefault) {
    if (provDefault.kind === "model") {
      return modelSelectSpec(c, provDefault.provider, {
        emptyLabel: "跟随 CLI 默认",
        emptyHint: cliDefaultModelHint(c, provDefault.provider),
        tr,
      });
    }
    const cap = capOf(c, provDefault.provider);
    const configuredModel = String(shownAt(provDefault.modelPointer) || "");
    const effModel = configuredModel || cap.cliDefault?.model || cap.models[0] || "";
    const efforts = providerEfforts(c, provDefault.provider, effModel);
    const cliEff = cap.cliDefault?.effort || "";
    const cliMatches = provDefault.provider === "claude" || provDefault.provider === "codebuddy"
      || !configuredModel || !cap.cliDefault?.model || cap.cliDefault.model === configuredModel;
    const emptyOption: OptionItem = cliMatches && cliEff && efforts.includes(cliEff)
      ? { value: "", label: tr("{0}（当前：{1}）", tr("跟随 CLI 默认"), cliEff), raw: true }
      : { value: "", label: "跟随 CLI 默认" };
    return {
      options: [emptyOption, ...efforts.map((e) => ({ value: e, label: e, raw: true }))],
      disabled: !efforts.length && !currentValue,
      emptyDisabledLabel: efforts.length ? "跟随 CLI 默认" : "无档位",
    };
  }
  return null;
}

/** 收集每个已启用引擎的实时目录摘要（供「设置 → 模型」顶部状态条展示） */
export function catalogSummaryItems(c: Caps): Array<{ id: string; label: string; count: number; unavailable: boolean }> {
  const out: Array<{ id: string; label: string; count: number; unavailable: boolean }> = [];
  for (const id of ALL_PROVIDERS) {
    if (!providerEnabled(c, id)) continue;
    const cap = capOf(c, id);
    const src = c.sources[id]?.source;
    const unavailable = src === "unavailable" || (c.source !== "builtin" && cap.models.length === 0 && src !== "disabled");
    out.push({ id, label: PROVIDER_LABELS[id] || cap.label || id, count: cap.models.length, unavailable });
  }
  return out;
}

const PROVIDER_CONFIG_KEY: Readonly<Record<string, string>> = {
  claude: "claude-code",
  codex: "codex",
  agy: "agy",
  codebuddy: "codebuddy",
  pi: "pi",
};

export interface EffectiveDispatchResolved {
  providerId?: string;
  model?: string;
  effort?: string;
  source?: string;
}

export interface EffectiveDispatchSummary {
  provider: string;
  model: string;
  effort: string;
  source: "activeEngine" | "dispatchDefaults" | "autoCli" | "fallback" | "auto";
  tupleText: string;
  sourceText: string;
}

function providerDefaultForSummary(
  c: Caps,
  provider: string,
  shownAt: (pointer: string) => unknown,
  targetModel: string,
): { model: string; effort: string } {
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const cap = capOf(c, provider);
  const key = PROVIDER_CONFIG_KEY[provider] || provider;
  const cfgModel = clean(shownAt(`/providers/${key}/defaultModel`));
  const cfgEffort = clean(shownAt(`/providers/${key}/defaultEffort`));
  const model = targetModel || cfgModel || cap.defaultModel || cap.cliDefault?.model || cap.models[0] || "";
  const efforts = providerEfforts(c, provider, model);
  if (!efforts.length) return { model, effort: "" };
  const cfgMatches = !cfgModel || !model || cfgModel === model;
  if (cfgMatches && cfgEffort && efforts.includes(cfgEffort)) return { model, effort: cfgEffort };
  return { model, effort: knownDefaultEffort(c, provider, model) };
}

/** 计算设置页「派发实际」预览与来源，实时反映草稿、活跃引擎、派发兜底与各引擎默认回落结果 */
export function effectiveDispatchSummary(
  c: Caps,
  shownAt: (pointer: string) => unknown,
  tr: Translate,
  serverResolved?: EffectiveDispatchResolved | null,
): EffectiveDispatchSummary {
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const fmt = (provider: string, model: string, effort: string) => [
    PROVIDER_LABELS[provider] || provider,
    model ? modelDisplayName(c, provider, model) : "",
    effort,
  ].filter(Boolean).join(" · ");

  const activeProv = clean(shownAt("/activeEngine/provider"));
  if (activeProv) {
    const activeModel = clean(shownAt("/activeEngine/model"));
    const activeEffort = clean(shownAt("/activeEngine/effort"));
    const def = providerDefaultForSummary(c, activeProv, shownAt, activeModel);
    const model = activeModel || def.model;
    const effort = activeEffort || def.effort;
    const sourceText = !activeEffort && effort
      ? tr("来自当前活跃引擎，深度跟随引擎默认")
      : tr("来自当前活跃引擎");
    return {
      provider: activeProv,
      model,
      effort,
      source: "activeEngine",
      tupleText: fmt(activeProv, model, effort),
      sourceText,
    };
  }

  const fbProv = clean(shownAt("/dispatch/defaults/provider"));
  if (fbProv) {
    const fbModel = clean(shownAt("/dispatch/defaults/model"));
    const fbEffort = clean(shownAt("/dispatch/defaults/effort"));
    const def = providerDefaultForSummary(c, fbProv, shownAt, fbModel);
    const model = fbModel || def.model;
    const effort = fbEffort || def.effort;
    return {
      provider: fbProv,
      model,
      effort,
      source: "dispatchDefaults",
      tupleText: fmt(fbProv, model, effort),
      sourceText: tr("角色未指定时，来自派发兜底"),
    };
  }

  const srvProv = clean(serverResolved?.providerId);
  const srvSrc = clean(serverResolved?.source);
  if (srvProv && srvSrc !== "activeEngine" && srvSrc !== "dispatchDefaults") {
    const srvModel = clean(serverResolved?.model);
    const srvEffort = clean(serverResolved?.effort);
    const def = providerDefaultForSummary(c, srvProv, shownAt, srvModel);
    const model = srvModel || def.model;
    const effort = srvEffort || def.effort;
    const source = srvSrc === "autoCli" ? "autoCli" : "fallback";
    return {
      provider: srvProv,
      model,
      effort,
      source,
      tupleText: fmt(srvProv, model, effort),
      sourceText: source === "autoCli" ? tr("角色未指定时，来自本机已安装 CLI") : tr("角色未指定时，来自系统兜底"),
    };
  }

  return {
    provider: "",
    model: "",
    effort: "",
    source: "auto",
    tupleText: tr("跟随角色与本机 CLI 自动选择"),
    sourceText: "",
  };
}

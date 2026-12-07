// Provider 能力目录：客户端派任务弹窗 / 会话重配 / 设置页共用的一份「谁有哪些模型、各支持哪些思考深度」。
// 五家全部从各自 CLI 与其本地配置动态拉取，不再硬编码模型清单：
//   codex     → `codex debug models`（实时 JSON），失败回落 `$CODEX_HOME/config.toml` 的 `model_catalog_json` 与 `models_cache.json`
//   claude    → `claude --help`（档位与别名）+ `~/.claude.json`（additionalModelOptionsCache）+ `~/.claude/settings.json`（modelPicker / availableModels）
//   codebuddy → `codebuddy --help`（Currently supported 与 --effort）+ `~/.codebuddy/settings.json`（仅在 enabled 时探测）
//   agy       → `agy models`（TSV 模型族与思考深度）+ `~/.gemini/antigravity-cli/settings.json`（仅在 enabled 时探测）
//   pi        → `pi --list-models`（provider/model 与 thinking/images）+ `~/.pi/agent/settings.json`（仅在 enabled 时探测）
import { probeCodexCatalog, readCodexCliDefaults, resetCodexCatalogCache, type CodexCatalog } from "./codex-catalog.ts";
import { claudeAdditionalModels, claudeCliDefaults, claudeSettingsModels, codebuddyCliDefaults, probeCliHelp, resetCliHelpCache } from "./cli-catalog.ts";
import { AGY_EFFORTS, probeAgyCatalog, readAgyCliDefaults, resetAgyCatalogCache, type AgyCatalog } from "./agy-catalog.ts";
import { PI_EFFORTS, probePiCatalog, readPiCliDefaults, resetPiCatalogCache, type PiCatalog } from "./pi-catalog.ts";
import { CLAUDE_EFFORTS, CODEBUDDY_EFFORTS } from "./session-options.ts";
import { cfg } from "./util.ts";

export interface StaticProviderCapability {
  label: string; models: readonly string[]; efforts: readonly string[];
  defaultModel: string; handoffModel: string; handoffEffort: string;
}
/** 仅保留协议层固定元信息（不含硬编码模型名，具体模型全部从 CLI 与 CLI 配置动态拉取） */
export const CLAUDE_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "Claude Code", models: Object.freeze([]), efforts: CLAUDE_EFFORTS,
  defaultModel: "", handoffModel: "", handoffEffort: "",
});
export const CODEBUDDY_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "CodeBuddy", models: Object.freeze([]),
  efforts: CODEBUDDY_EFFORTS, defaultModel: "", handoffModel: "", handoffEffort: "",
});
export const PI_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "pi", models: Object.freeze([]),
  efforts: PI_EFFORTS, defaultModel: "", handoffModel: "", handoffEffort: "",
});

export interface CliDefault { model?: string; effort?: string }
export interface CliProviderCatalog extends StaticProviderCapability {
  source: "cli-help" | "cli-help+account" | "cli-models" | "unavailable" | "disabled";
  reason?: string;
  /** 型号的展示名/说明（Claude 的额外/modelPicker 型号、pi 的 provider/上下文等） */
  modelInfo?: Record<string, { displayName: string; description: string }>;
  /** 可选按型号细分的思考深度（如 pi 的 thinking=false 型号仅支持 off） */
  modelEfforts?: Record<string, readonly string[]>;
  /** 选「默认」时 CLI 自己会用的型号/档位（读 CLI 的用户配置，只用于展示；派发时不传） */
  cliDefault?: CliDefault;
}
export interface AgyProviderCatalog extends StaticProviderCapability {
  source: AgyCatalog["source"];
  reason?: string;
  cliDefault?: CliDefault;
  modelEfforts: Record<string, readonly string[]>;
  modelInfo: Record<string, { displayName: string; defaultEffort: string }>;
}
export interface ProviderCatalog {
  claude: CliProviderCatalog;
  codebuddy: CliProviderCatalog;
  agy: AgyProviderCatalog;
  pi: CliProviderCatalog;
  /** 被 providers.<id>.enabled=false 关掉的引擎不该还摆在派发弹窗的下拉里——选了必然 PROVIDER_MISSING */
  enabled: Record<"claude" | "codex" | "codebuddy" | "agy" | "pi", boolean>;
  codex: {
    label: string; source: CodexCatalog["source"]; fetchedAt: string | null; reason?: string;
    defaultModel: string; handoffModel: string; handoffEffort: string;
    cliDefault: CliDefault;
    models: { slug: string; displayName: string; description: string; efforts: readonly string[]; defaultEffort: string; fast: { name: string; description: string } | null; contextWindow: number | null }[];
  };
}

const providerCommand = (id: "claude-code" | "codex" | "codebuddy" | "agy" | "pi", fallback: string): string[] => {
  const raw = (cfg.providers as Record<string, { command?: unknown }> | undefined)?.[id]?.command;
  return Array.isArray(raw) && raw.length && raw.every((x) => typeof x === "string" && x) ? [...raw] : [fallback];
};

/** Claude：档位与别名来自 `claude --help`，自定义/账号型号来自 `~/.claude.json` 与 `~/.claude/settings.json` */
async function claudeCatalog(force: boolean): Promise<CliProviderCatalog> {
  if (cfg.providers?.["claude-code"]?.enabled === false) {
    return { ...CLAUDE_CAPABILITY, source: "disabled", reason: "providers.claude-code.enabled 未开启，未探测 CLI" };
  }
  const probe = await probeCliHelp(providerCommand("claude-code", "claude"), { force });
  const efforts = probe.ok && probe.efforts.length ? probe.efforts : [...CLAUDE_CAPABILITY.efforts];
  const extra = claudeAdditionalModels();
  const settings = claudeSettingsModels();
  const cliDefault = claudeCliDefaults();
  const models: string[] = [];
  const modelInfo: Record<string, { displayName: string; description: string }> = {};
  const addModel = (slug: string, info?: { displayName: string; description: string }) => {
    if (!models.includes(slug)) models.push(slug);
    if (info && !modelInfo[slug]) modelInfo[slug] = info;
  };
  if (probe.ok) {
    const aliases = probe.aliases.length ? [...probe.aliases] : ["opus", "sonnet", "haiku"];
    if ((aliases.includes("opus") || aliases.includes("sonnet")) && !aliases.includes("haiku")) aliases.push("haiku");
    for (const a of aliases) addModel(a);
  }
  for (const item of extra) {
    // 服务端给的是全名（claude-fable-5-1[1m]）；CLI 别名已覆盖的（fable）不重复列，其余按全名追加
    const alias = models.find((a) => item.value.startsWith(`claude-${a}-`) || item.value === a);
    if (alias) { modelInfo[alias] = { displayName: item.label, description: item.description }; continue; }
    addModel(item.value, { displayName: item.label, description: item.description });
  }
  for (const m of settings.availableModels) addModel(m);
  for (const item of settings.pickerOptions) addModel(item.value, { displayName: item.label, description: item.description });

  const hasAccountOrSettings = extra.length > 0 || settings.availableModels.length > 0 || settings.pickerOptions.length > 0;
  const source: CliProviderCatalog["source"] = probe.ok
    ? (hasAccountOrSettings ? "cli-help+account" : "cli-help")
    : (models.length ? "cli-help+account" : "unavailable");
  const handoffModel = cliDefault.model || (models.includes("sonnet") ? "sonnet" : models[0] || "");
  /** 仅从 CLI 自身明确声明的默认档位推导，不猜测 medium 或首档 */
  const handoffEffort = cliDefault.effort && efforts.includes(cliDefault.effort) ? cliDefault.effort : "";
  return {
    ...CLAUDE_CAPABILITY,
    models,
    efforts,
    handoffModel,
    handoffEffort,
    source,
    ...(!probe.ok ? { reason: probe.reason } : {}),
    ...(Object.keys(modelInfo).length ? { modelInfo } : {}),
    cliDefault,
  };
}

async function codebuddyCatalog(force: boolean): Promise<CliProviderCatalog> {
  if (cfg.providers?.codebuddy?.enabled !== true) {
    return { ...CODEBUDDY_CAPABILITY, source: "disabled", reason: "providers.codebuddy.enabled 未开启，未探测 CLI" };
  }
  const probe = await probeCliHelp(providerCommand("codebuddy", "codebuddy"), { force });
  const cliDefault = codebuddyCliDefaults();
  if (!probe.ok) {
    return { ...CODEBUDDY_CAPABILITY, source: "unavailable", reason: probe.reason, cliDefault };
  }
  const handoffModel = cliDefault.model || probe.models[0] || "";
  const efforts = probe.efforts.length ? probe.efforts : CODEBUDDY_CAPABILITY.efforts;
  const handoffEffort = cliDefault.effort && efforts.includes(cliDefault.effort) ? cliDefault.effort : "";
  return {
    ...CODEBUDDY_CAPABILITY,
    models: probe.models,
    efforts,
    handoffModel,
    handoffEffort,
    source: "cli-help",
    cliDefault,
  };
}

async function agyCatalog(force: boolean): Promise<AgyProviderCatalog> {
  const cat = await probeAgyCatalog(providerCommand("agy", "agy"), { enabled: cfg.providers?.agy?.enabled === true, force });
  const cliDefault = readAgyCliDefaults(cat.models);
  const models = cat.models.map((m) => m.slug);
  const handoffModel = cliDefault.model || models[0] || "";
  const modelEfforts = Object.fromEntries(cat.models.map((m) => [m.slug, [...m.efforts]]));
  const modelInfo = Object.fromEntries(cat.models.map((m) => [m.slug, { displayName: m.displayName, defaultEffort: m.defaultEffort }]));
  const handoffAllowed = handoffModel ? (modelEfforts[handoffModel] ?? AGY_EFFORTS) : AGY_EFFORTS;
  const cliMatchesHandoff = !handoffModel || !cliDefault.model || cliDefault.model === handoffModel;
  const agyModelDefault = handoffModel ? modelInfo[handoffModel]?.defaultEffort || "" : "";
  const handoffEffort = (cliMatchesHandoff && cliDefault.effort && handoffAllowed.includes(cliDefault.effort))
    ? cliDefault.effort
    : (agyModelDefault && handoffAllowed.includes(agyModelDefault) ? agyModelDefault : "");
  return {
    label: "Antigravity",
    models,
    efforts: AGY_EFFORTS,
    defaultModel: "",
    handoffModel,
    handoffEffort,
    source: cat.source,
    ...(cat.reason ? { reason: cat.reason } : {}),
    cliDefault,
    modelEfforts,
    modelInfo,
  };
}

async function piCatalog(force: boolean): Promise<CliProviderCatalog> {
  const cat: PiCatalog = await probePiCatalog(providerCommand("pi", "pi"), { enabled: cfg.providers?.pi?.enabled === true, force });
  const cliDefault = readPiCliDefaults();
  const models = cat.models.map((m) => m.slug);
  const modelEfforts: Record<string, readonly string[]> = Object.fromEntries(
    cat.models.map((m) => [m.slug, m.thinking ? [...PI_EFFORTS] : ["off"]]),
  );
  const modelInfo: Record<string, { displayName: string; description: string }> = Object.fromEntries(
    cat.models.map((m) => [
      m.slug,
      {
        displayName: m.displayName,
        description: `${m.provider}${m.contextTokens ? ` · ${m.contextTokens >= 1_000_000 ? `${(m.contextTokens / 1_000_000).toFixed(m.contextTokens % 1_000_000 === 0 ? 0 : 1)}M` : `${Math.round(m.contextTokens / 1000)}K`}` : ""}`,
      },
    ]),
  );
  const handoffModel = cliDefault.model || models[0] || "";
  const handoffAllowed = handoffModel ? (modelEfforts[handoffModel] ?? PI_EFFORTS) : PI_EFFORTS;
  const handoffEffort = (cliDefault.effort && handoffAllowed.includes(cliDefault.effort))
    ? cliDefault.effort
    : (handoffAllowed.length === 1 ? handoffAllowed[0]! : "");
  return {
    ...PI_CAPABILITY,
    models,
    efforts: PI_EFFORTS,
    handoffModel,
    handoffEffort,
    source: cat.source,
    ...(cat.reason ? { reason: cat.reason } : {}),
    ...(Object.keys(modelInfo).length ? { modelInfo } : {}),
    ...(Object.keys(modelEfforts).length ? { modelEfforts } : {}),
    cliDefault,
  };
}

export function resetAllProviderCatalogCaches(): void {
  resetCliHelpCache();
  resetCodexCatalogCache();
  resetAgyCatalogCache();
  resetPiCatalogCache();
}

export async function providerCatalog(options: { force?: boolean } = {}): Promise<ProviderCatalog> {
  const force = options.force === true;
  const codexEnabled = cfg.providers?.codex?.enabled !== false;
  const [codex, claude, codebuddy, agy, pi] = await Promise.all([
    probeCodexCatalog(providerCommand("codex", "codex"), { enabled: codexEnabled, force }),
    claudeCatalog(force),
    codebuddyCatalog(force),
    agyCatalog(force),
    piCatalog(force),
  ]);
  const codexCli = readCodexCliDefaults();
  const codexDefault = codexCli.model || codex.models[0]?.slug || cfg.llm?.codexModel || "";
  const codexDefaultModelEntry = codex.models.find((m) => m.slug === codexDefault);
  const codexHandoffEfforts = codexDefaultModelEntry?.efforts ?? [];
  const codexHandoffEffort = (codexCli.effort && (!codexHandoffEfforts.length || codexHandoffEfforts.includes(codexCli.effort)))
    ? codexCli.effort
    : (codexDefaultModelEntry?.defaultEffort ?? "");
  return {
    claude,
    codebuddy,
    agy,
    pi,
    // claude 的配置键是 claude-code；codebuddy / agy / pi 是显式 opt-in（enabled 必须为 true），与 runner/entry.ts 同口径
    enabled: {
      claude: cfg.providers?.["claude-code"]?.enabled !== false,
      codex: codexEnabled,
      codebuddy: cfg.providers?.codebuddy?.enabled === true,
      agy: cfg.providers?.agy?.enabled === true,
      pi: cfg.providers?.pi?.enabled === true,
    },
    codex: {
      label: "Codex",
      source: codex.source,
      fetchedAt: codex.fetchedAt,
      ...(codex.reason ? { reason: codex.reason } : {}),
      defaultModel: codexDefault,
      handoffModel: codexDefault,
      handoffEffort: codexHandoffEffort,
      cliDefault: { ...(codexCli.model ? { model: codexCli.model } : {}), ...(codexCli.effort ? { effort: codexCli.effort } : {}) },
      models: codex.models.map((m) => ({
        slug: m.slug,
        displayName: m.displayName,
        description: m.description,
        efforts: m.efforts,
        defaultEffort: m.defaultEffort ?? "",
        fast: m.fast ? { name: m.fast.name, description: m.fast.description } : null,
        contextWindow: m.contextWindow,
      })),
    },
  };
}

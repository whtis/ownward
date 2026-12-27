// Provider 能力目录：客户端派任务弹窗 / 会话重配 / 设置页共用的一份「谁有哪些模型、各支持哪些思考深度」。
// 五家全部从各自 CLI 与其本地配置动态拉取，不再硬编码模型清单：
//   codex     → `codex debug models`（实时 JSON），失败回落 `$CODEX_HOME/config.toml` 的 `model_catalog_json` 与 `models_cache.json`
//   claude    → `claude --help`（档位与别名）+ `~/.claude.json`（additionalModelOptionsCache）+ `~/.claude/settings.json`（modelPicker / availableModels）
//   codebuddy → `codebuddy --help`（Currently supported 与 --effort）+ `~/.codebuddy/settings.json`（仅在 enabled 时探测）
//   agy       → `agy models`（TSV 模型族与思考深度）+ `~/.gemini/antigravity-cli/settings.json`（仅在 enabled 时探测）
//   pi        → `pi --list-models`（provider/model 与 thinking/images）+ `~/.pi/agent/settings.json`（仅在 enabled 时探测）
import { join } from "path";
import { homedir } from "os";
import { codexServiceTier, type CodexServiceTier, CODEX_EFFORTS, probeCodexCatalog, readCodexCliDefaults, resetCodexCatalogCache, type CodexCatalog } from "./codex-catalog.ts";
import { claudeAdditionalModels, claudeCliDefaults, claudeSettingsModels, codebuddyCliDefaults, probeCliHelp, resetCliHelpCache } from "./cli-catalog.ts";
import { AGY_EFFORTS, probeAgyCatalog, readAgyCliDefaults, resetAgyCatalogCache, type AgyCatalog } from "./agy-catalog.ts";
import { PI_EFFORTS, probePiCatalog, readPiCliDefaults, resetPiCatalogCache, type PiCatalog } from "./pi-catalog.ts";
import { CLAUDE_EFFORTS, CODEBUDDY_EFFORTS } from "./session-options.ts";
import { cfg } from "./util.ts";

export interface StaticProviderCapability {
  label: string; models: readonly string[]; efforts: readonly string[];
  defaultModel: string; defaultEffort: string; handoffModel: string; handoffEffort: string;
}
/** 仅保留协议层固定元信息（不含硬编码模型名，具体模型全部从 CLI 与 CLI 配置动态拉取） */
export const CLAUDE_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "Claude Code", models: Object.freeze([]), efforts: CLAUDE_EFFORTS,
  defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "",
});
export const CODEBUDDY_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "CodeBuddy", models: Object.freeze([]),
  efforts: CODEBUDDY_EFFORTS, defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "",
});
export const PI_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "pi", models: Object.freeze([]),
  efforts: PI_EFFORTS, defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "",
});

export interface CliDefault { model?: string; effort?: string }
export interface CliProviderCatalog extends StaticProviderCapability {
  source: "cli-help" | "cli-help+account" | "cli-models" | "unavailable" | "disabled";
  reason?: string;
  /** 型号的展示名/说明（Claude 的额外/modelPicker 型号、pi 的 provider/上下文等） */
  modelInfo?: Record<string, { displayName: string; description: string }>;
  /** 可选按型号细分的思考深度（如 pi 的 thinking=false 型号仅支持 off） */
  modelEfforts?: Record<string, readonly string[]>;
  /** CLI 本机用户配置声明的默认型号/档位（供设置页提示与无 Ownward 覆盖时回退） */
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
    defaultModel: string; defaultEffort: string; handoffModel: string; handoffEffort: string;
    cliDefault: CliDefault;
    /** 新任务默认请求档。已有线程以 thread_settings_applied 为准，模型能力另见 models[].fast。 */
    serviceTier: { preference: "auto" | CodexServiceTier; cli: CodexServiceTier | null; effective: CodexServiceTier | null; source: "cli" | "ownward" };
    models: { slug: string; displayName: string; description: string; efforts: readonly string[]; defaultEffort: string; fast: { name: string; description: string } | null; contextWindow: number | null }[];
  };
}

export function providerConfigKey(providerId: string): string {
  return providerId === "claude" ? "claude-code" : providerId;
}

/** 读取 Ownward 设置项（providers.<key>.defaultModel / defaultEffort）声明的引擎默认偏好 */
export function configuredProviderDefault(
  providerId: string,
  config: Record<string, any> = cfg,
): { model?: string; effort?: string } {
  const sec = config?.providers?.[providerConfigKey(providerId)];
  const model = typeof sec?.defaultModel === "string" && sec.defaultModel.trim() ? sec.defaultModel.trim() : undefined;
  const effort = typeof sec?.defaultEffort === "string" && sec.defaultEffort.trim() ? sec.defaultEffort.trim() : undefined;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** 按实时目录软校验并收敛引擎生效默认（Ownward 设置项 > CLI 本机默认 > 实时目录回退）：
 *  配置项指向已退市型号时自动回落，绝不把客户端锁死在非法型号/档位。 */
function resolveProviderDefault(opts: {
  provider: "claude" | "codex" | "codebuddy" | "agy" | "pi";
  models: readonly string[];
  configured: { model?: string; effort?: string };
  cliDefault: CliDefault;
  fallbackModel?: string;
  effortsFor: (model: string) => readonly string[];
  modelDefaultEffort?: (model: string) => string;
}): { defaultModel: string; defaultEffort: string } {
  const { provider, models, configured, cliDefault, fallbackModel = "", effortsFor, modelDefaultEffort } = opts;
  const modelAvailable = (m: string | undefined) => !!m && (!models.length || models.includes(m));
  const defaultModel =
    (modelAvailable(configured.model) ? configured.model! : "")
    || cliDefault.model
    || fallbackModel
    || "";
  const allowed = effortsFor(defaultModel);
  const configuredMatches = !configured.model || !defaultModel || configured.model === defaultModel;
  const cliMatches = (provider === "claude" || provider === "codebuddy")
    || !defaultModel || !cliDefault.model || cliDefault.model === defaultModel;
  const modelDef = defaultModel ? (modelDefaultEffort?.(defaultModel) || "") : "";
  const defaultEffort =
    (configuredMatches && configured.effort && allowed.includes(configured.effort) ? configured.effort : "")
    || (cliMatches && cliDefault.effort && allowed.includes(cliDefault.effort) ? cliDefault.effort : "")
    || (modelDef && allowed.includes(modelDef) ? modelDef : "")
    || (allowed.length === 1 ? allowed[0]! : "")
    || "";
  return { defaultModel, defaultEffort };
}

const providerCommand = (id: "claude-code" | "codex" | "codebuddy" | "agy" | "pi", fallback: string): string[] => {
  const raw = (cfg.providers as Record<string, { command?: unknown }> | undefined)?.[id]?.command;
  return Array.isArray(raw) && raw.length && raw.every((x) => typeof x === "string" && x) ? [...raw] : [fallback];
};

/** CLI 失败信息可能逐字回显带密钥的启动参数。API 仅保留停用原因和数字退出码。 */
function publicProbeReason(reason?: string): string {
  if (reason && /^providers\.[a-z-]+\.enabled 未开启，未探测 CLI$/.test(reason)) return reason;
  const code = /退出码 (-?\d{1,3})\b/.exec(reason ?? "")?.[1];
  return code ? `模型目录探测失败（退出码 ${code}），请检查 CLI 启动命令` : "模型目录探测失败，请检查 CLI 安装与启动命令";
}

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
  const fallbackModel = models.includes("sonnet") ? "sonnet" : models[0] || "";
  const { defaultModel, defaultEffort } = resolveProviderDefault({
    provider: "claude",
    models,
    configured: configuredProviderDefault("claude"),
    cliDefault,
    fallbackModel,
    effortsFor: () => efforts,
  });
  return {
    ...CLAUDE_CAPABILITY,
    models,
    efforts,
    defaultModel,
    defaultEffort,
    handoffModel: defaultModel,
    handoffEffort: defaultEffort,
    source,
    ...(!probe.ok ? { reason: publicProbeReason(probe.reason) } : {}),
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
    return { ...CODEBUDDY_CAPABILITY, source: "unavailable", reason: publicProbeReason(probe.reason), cliDefault };
  }
  const efforts = probe.efforts.length ? probe.efforts : CODEBUDDY_CAPABILITY.efforts;
  const { defaultModel, defaultEffort } = resolveProviderDefault({
    provider: "codebuddy",
    models: probe.models,
    configured: configuredProviderDefault("codebuddy"),
    cliDefault,
    fallbackModel: probe.models[0] || "",
    effortsFor: () => efforts,
  });
  return {
    ...CODEBUDDY_CAPABILITY,
    models: probe.models,
    efforts,
    defaultModel,
    defaultEffort,
    handoffModel: defaultModel,
    handoffEffort: defaultEffort,
    source: "cli-help",
    cliDefault,
  };
}

async function agyCatalog(force: boolean): Promise<AgyProviderCatalog> {
  const cat = await probeAgyCatalog(providerCommand("agy", "agy"), { enabled: cfg.providers?.agy?.enabled === true, force });
  const cliDefault = readAgyCliDefaults(cat.models);
  const models = cat.models.map((m) => m.slug);
  const modelEfforts = Object.fromEntries(cat.models.map((m) => [m.slug, [...m.efforts]]));
  const modelInfo = Object.fromEntries(cat.models.map((m) => [m.slug, { displayName: m.displayName, defaultEffort: m.defaultEffort }]));
  const { defaultModel, defaultEffort } = cat.source === "disabled"
    ? { defaultModel: "", defaultEffort: "" }
    : resolveProviderDefault({
      provider: "agy",
      models,
      configured: configuredProviderDefault("agy"),
      cliDefault,
      fallbackModel: models[0] || "",
      effortsFor: (m) => (m ? (modelEfforts[m] ?? (models.length ? [] : AGY_EFFORTS)) : AGY_EFFORTS),
      modelDefaultEffort: (m) => modelInfo[m]?.defaultEffort || "",
    });
  return {
    label: "Antigravity",
    models,
    efforts: AGY_EFFORTS,
    defaultModel,
    defaultEffort,
    handoffModel: defaultModel,
    handoffEffort: defaultEffort,
    source: cat.source,
    ...(cat.reason ? { reason: publicProbeReason(cat.reason) } : {}),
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
  const { defaultModel, defaultEffort } = cat.source === "disabled"
    ? { defaultModel: "", defaultEffort: "" }
    : resolveProviderDefault({
      provider: "pi",
      models,
      configured: configuredProviderDefault("pi"),
      cliDefault,
      fallbackModel: models[0] || "",
      effortsFor: (m) => (m ? (modelEfforts[m] ?? (models.length ? [] : PI_EFFORTS)) : PI_EFFORTS),
    });
  return {
    ...PI_CAPABILITY,
    models,
    efforts: PI_EFFORTS,
    defaultModel,
    defaultEffort,
    handoffModel: defaultModel,
    handoffEffort: defaultEffort,
    source: cat.source,
    ...(cat.reason ? { reason: publicProbeReason(cat.reason) } : {}),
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
  // 默认 Runner 任务会清除继承的 CODEX_HOME。显式指定 providerHome 的线程另读自己的 rollout。
  const cliTier = readCodexCliDefaults({ home: join(process.env.HOME || homedir(), ".codex") }).serviceTier ?? null;
  const tierOverride = codexServiceTier(cfg.providers?.codex?.serviceTier);
  const codexSlugs = codex.models.map((m) => m.slug);
  const { defaultModel: codexDefault, defaultEffort: codexDefaultEffort } = !codexEnabled
    ? { defaultModel: "", defaultEffort: "" }
    : resolveProviderDefault({
      provider: "codex",
      models: codexSlugs,
      configured: configuredProviderDefault("codex"),
      cliDefault: { ...(codexCli.model ? { model: codexCli.model } : {}), ...(codexCli.effort ? { effort: codexCli.effort } : {}) },
      fallbackModel: codex.models[0]?.slug || cfg.llm?.codexModel || "",
      effortsFor: (m) => codex.models.find((x) => x.slug === m)?.efforts ?? (codex.models.length ? [] : CODEX_EFFORTS),
      modelDefaultEffort: (m) => codex.models.find((x) => x.slug === m)?.defaultEffort ?? "",
    });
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
      ...(codex.reason ? { reason: publicProbeReason(codex.reason) } : {}),
      defaultModel: codexDefault,
      defaultEffort: codexDefaultEffort,
      handoffModel: codexDefault,
      handoffEffort: codexDefaultEffort,
      serviceTier: { preference: tierOverride ?? "auto", cli: cliTier, effective: tierOverride ?? cliTier, source: tierOverride ? "ownward" : "cli" },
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

// Provider 能力目录：客户端派任务弹窗 / 会话重配 / 设置页共用的一份「谁有哪些模型、各支持哪些思考深度」。
// 各家的真相来源各不相同，这里统一成一个形状：
//   codex     → CLI 自己缓存的官方模型表（codex-catalog.ts）
//   claude    → 内置别名 + ~/.claude.json 服务端下发的额外型号；档位解析 `claude --help`
//   codebuddy → 型号与档位都解析 `codebuddy --help`（只在 providers.codebuddy.enabled 时探测）
//   pi        → `pi --list-models`（provider/model 拼成 `--model` 认的 id；只在 providers.pi.enabled 时探测）
// 每家都带 source 说明来源，探测失败回退内置快照并注明 reason。web/src/new/catalog.ts 与安卓/iOS 各带一份同内容的
// 内置表作为离线兜底，服务端这份到达后覆盖。
import { readCodexCatalog, readCodexCliDefaults, type CodexCatalog } from "./codex-catalog.ts";
import { claudeAdditionalModels, claudeCliDefaults, probeCliHelp } from "./cli-catalog.ts";
import { AGY_EFFORTS, probeAgyCatalog, readAgyCliDefaults, type AgyCatalog } from "./agy-catalog.ts";
import { probePiCatalog } from "./pi-catalog.ts";
import { CLAUDE_EFFORTS, CODEBUDDY_EFFORTS, defaultCodexModel, PI_EFFORTS } from "./session-options.ts";
import { cfg } from "./util.ts";

export interface StaticProviderCapability {
  label: string; models: readonly string[]; efforts: readonly string[];
  defaultModel: string; handoffModel: string; handoffEffort: string;
}
/** 2026-09-05 快照：`claude --model` 认的别名（fable/opus/sonnet/haiku 实测都通） */
export const CLAUDE_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "Claude Code", models: Object.freeze(["fable", "opus", "sonnet", "haiku"]), efforts: CLAUDE_EFFORTS,
  defaultModel: "", handoffModel: "sonnet", handoffEffort: "medium",
});
/** 2026-09-05 快照：`codebuddy --help` 的 Currently supported 列表与 --effort 档位 */
export const CODEBUDDY_CAPABILITY: StaticProviderCapability = Object.freeze({
  label: "CodeBuddy",
  models: Object.freeze(["hy3", "hy3-x", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-5.1", "glm-5v-turbo", "minimax-m3-pay", "minimax-m2.7", "kimi-k3-2", "kimi-k2.7", "kimi-k2.6", "deepseek-v4-pro", "deepseek-v4-flash"]),
  efforts: CODEBUDDY_EFFORTS, defaultModel: "", handoffModel: "hy3", handoffEffort: "medium",
});

export interface CliProviderCatalog extends StaticProviderCapability {
  source: "cli-help" | "builtin" | "cli-help+account" | "disabled";
  reason?: string;
  /** 型号的展示名/说明（只有能拿到的才有：Claude 的额外型号带 label/description） */
  modelInfo?: Record<string, { displayName: string; description: string }>;
  /** 选「默认」时 CLI 自己会用的型号/档位（读 CLI 的用户配置，只用于展示；派发时不传） */
  cliDefault?: CliDefault;
}
export interface CliDefault { model?: string; effort?: string }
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
    /** ~/.codex/config.toml 里的默认型号/档位；defaultModel 已经按它解析过（没配就是 llm.codexModel / 内置默认） */
    cliDefault: CliDefault;
    models: { slug: string; displayName: string; description: string; efforts: readonly string[]; defaultEffort: string; fast: { name: string; description: string } | null; contextWindow: number | null }[];
  };
}

const providerCommand = (id: "claude-code" | "codebuddy" | "agy" | "pi", fallback: string): string[] => {
  const raw = (cfg.providers as Record<string, { command?: unknown }> | undefined)?.[id]?.command;
  return Array.isArray(raw) && raw.length && raw.every((x) => typeof x === "string" && x) ? [...raw] : [fallback];
};
/** Claude 只信 help 里声明的档位（内置五档是快照；将来 CLI 加档位这里自动跟上），型号 = 别名 + 账号额外型号 */
async function claudeCatalog(): Promise<CliProviderCatalog> {
  const probe = await probeCliHelp(providerCommand("claude-code", "claude"));
  const efforts = probe.ok && probe.efforts.length ? probe.efforts : [...CLAUDE_CAPABILITY.efforts];
  const extra = claudeAdditionalModels();
  const models = [...CLAUDE_CAPABILITY.models], modelInfo: Record<string, { displayName: string; description: string }> = {};
  for (const item of extra) {
    // 服务端给的是全名（claude-fable-5-1[1m]）；内置别名已覆盖的（fable）不重复列，其余按全名追加
    const alias = CLAUDE_CAPABILITY.models.find((a) => item.value.startsWith(`claude-${a}-`) || item.value === a);
    if (alias) { modelInfo[alias] = { displayName: item.label, description: item.description }; continue; }
    if (!models.includes(item.value)) { models.push(item.value); modelInfo[item.value] = { displayName: item.label, description: item.description }; }
  }
  return { ...CLAUDE_CAPABILITY, models, efforts, source: probe.ok ? (extra.length ? "cli-help+account" : "cli-help") : "builtin", ...(probe.ok ? {} : { reason: probe.reason }), ...(Object.keys(modelInfo).length ? { modelInfo } : {}), cliDefault: claudeCliDefaults() };
}
async function codebuddyCatalog(): Promise<CliProviderCatalog> {
  if (cfg.providers?.codebuddy?.enabled !== true) return { ...CODEBUDDY_CAPABILITY, source: "disabled", reason: "providers.codebuddy.enabled 未开启，未探测 CLI" };
  const probe = await probeCliHelp(providerCommand("codebuddy", "codebuddy"));
  if (!probe.ok) return { ...CODEBUDDY_CAPABILITY, source: "builtin", reason: probe.reason };
  return { ...CODEBUDDY_CAPABILITY, models: probe.models.length ? probe.models : CODEBUDDY_CAPABILITY.models, efforts: probe.efforts.length ? probe.efforts : CODEBUDDY_CAPABILITY.efforts, source: "cli-help" };
}
async function agyCatalog(): Promise<AgyProviderCatalog> {
  const cat = await probeAgyCatalog(providerCommand("agy", "agy"), { enabled: cfg.providers?.agy?.enabled === true });
  const cliDefault = readAgyCliDefaults(cat.models);
  return {
    label: "Antigravity",
    models: cat.models.map((m) => m.slug),
    efforts: AGY_EFFORTS,
    defaultModel: "",
    handoffModel: "gemini-4-carbon",
    handoffEffort: "medium",
    source: cat.source,
    ...(cat.reason ? { reason: cat.reason } : {}),
    cliDefault,
    modelEfforts: Object.fromEntries(cat.models.map((m) => [m.slug, [...m.efforts]])),
    modelInfo: Object.fromEntries(cat.models.map((m) => [m.slug, { displayName: m.displayName, defaultEffort: m.defaultEffort }])),
  };
}
/** pi 的目录来自 `pi --list-models`（六列 TSV：provider / model / context / max-out / thinking / images，
 *  provider/model 拼起来就是 `--model` 认的 id）。档位是全局的一张表（pi 没有型号×档位细表）。
 *  source 借 CliProviderCatalog 的既有词汇：pi 的 cli-models 就是别家的 cli-help，不改契约联合类型。 */
async function piCatalog(): Promise<CliProviderCatalog> {
  const cat = await probePiCatalog(providerCommand("pi", "pi"), { enabled: cfg.providers?.pi?.enabled === true });
  return {
    label: "pi",
    models: cat.models.map((m) => m.slug),
    efforts: PI_EFFORTS,
    defaultModel: "",
    handoffModel: "",
    handoffEffort: "medium",
    source: cat.source === "cli-models" ? "cli-help" : cat.source,
    ...(cat.reason ? { reason: cat.reason } : {}),
  };
}
export async function providerCatalog(): Promise<ProviderCatalog> {
  const codex = readCodexCatalog(), codexCli = readCodexCliDefaults(), codexDefault = defaultCodexModel(cfg.llm?.codexModel);
  const [claude, codebuddy, agy, pi] = await Promise.all([claudeCatalog(), codebuddyCatalog(), agyCatalog(), piCatalog()]);
  return {
    claude,
    codebuddy,
    agy,
    pi,
    // claude 的配置键是 claude-code；codebuddy / agy / pi 是显式 opt-in（enabled 必须为 true），与 runner/entry.ts 同口径
    enabled: {
      claude: cfg.providers?.["claude-code"]?.enabled !== false,
      codex: cfg.providers?.codex?.enabled !== false,
      codebuddy: cfg.providers?.codebuddy?.enabled === true,
      agy: cfg.providers?.agy?.enabled === true,
      pi: cfg.providers?.pi?.enabled === true,
    },
    codex: {
      label: "Codex", source: codex.source, fetchedAt: codex.fetchedAt, ...(codex.reason ? { reason: codex.reason } : {}),
      defaultModel: codexDefault, handoffModel: codexDefault, handoffEffort: "medium",
      cliDefault: { ...(codexCli.model ? { model: codexCli.model } : {}), ...(codexCli.effort ? { effort: codexCli.effort } : {}) },
      models: codex.models.map((m) => ({ slug: m.slug, displayName: m.displayName, description: m.description, efforts: m.efforts, defaultEffort: m.defaultEffort ?? "", fast: m.fast ? { name: m.fast.name, description: m.fast.description } : null, contextWindow: m.contextWindow })),
    },
  };
}

export const SETTINGS_SCHEMA_VERSION = 4 as const;

export type SettingTier = "public" | "advanced" | "internal";
export type SettingValueType = "object" | "array" | "string" | "number" | "boolean";
export type SettingRisk = "low" | "high" | "critical";

export type SettingEffect = "hot" | "next-session" | "next-fork" | "reconnect" | "restart";

export interface SettingLeafMetadata {
  effect: SettingEffect;
  editable: boolean;
  sensitive: boolean;
  restart: "hot" | "restart";
  risk: SettingRisk;
}

export interface SettingSchemaNode {
  type: SettingValueType;
  tier: SettingTier;
  default: unknown;
  children?: Record<string, SettingSchemaNode>;
  metadata?: SettingLeafMetadata;
}

export interface SettingsSchema {
  version: typeof SETTINGS_SCHEMA_VERSION;
  nodes: Record<string, SettingSchemaNode>;
}

const TIERS: Record<string, SettingTier> = {
  timezone: "public",
  lang: "public",
  quietHours: "public",
  notify: "public",
  vault: "public",
  memory: "public",
  share: "advanced",
  gitHygiene: "public",
  heartbeat: "public",
  activeEngine: "public",
  connectors: "public",
  approval: "public",
  assistant: "public",
  labs: "public",
  dashboard: "advanced",
  triage: "advanced",
  llm: "advanced",
  dispatch: "advanced",
  roles: "advanced",
  watchdog: "advanced",
  engine: "advanced",
  architecture: "internal",
  providers: "internal",
  prerelease: "internal",
};

function valueType(value: unknown): SettingValueType {
  if (Array.isArray(value)) return "array";
  if (value !== null && typeof value === "object") return "object";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  throw new Error(`不支持的设置默认值类型：${typeof value}`);
}

const INTERNAL_PATH = /^(?:\/connectors\/lark\/eventKeys$|\/providers\/[^/]+\/version$)/;
const ADVANCED_PATH = /^(?:\/dashboard\/|\/triage\/|\/llm\/|\/dispatch\/|\/roles\/|\/watchdog\/|\/engine\/|\/providers\/|\/architecture\/)/;
const HIGH_RISK_PATH = /(?:\/dispatch\/autoApprove\/(?:enabled|protectedBranches)$|\/dashboard\/(?:port|listen)$|Bin$|\/command$|\/mcpServers$|^\/providers\/[^/]+\/enabled$|\/allowedRoots$|\/allowFullAccess$|\/worktreeRoot$|\/vault\/root$|\/share\/root$)/;
/** 配置文件热重载不等于运行中的进程重新构造了适配器、路径常量或定时器。 */
export function settingEffect(path: string): SettingEffect {
  if (/^\/(?:dashboard\/(?:port|listen)|providers\/[^/]+\/(?:enabled|command|idleTtlMs|mcpServers)|vault\/(?:root|workRemoteMatch|workRemoteExclude)|triage\/intervalMin|heartbeat\/intervalMin|dispatch\/watchSec)$/.test(path)) return "restart";
  if (path.startsWith("/connectors/")) return "reconnect";
  if (path === "/providers/codex/fork") return "next-fork";
  if (/^\/(?:providers\/[^/]+\/(?:defaultModel|defaultEffort|serviceTier)|activeEngine\/.+|dispatch\/defaults\/.+|assistant\/(?:provider|model))$/.test(path)) return "next-session";
  return "hot";
}
const SENSITIVE_PATH = /(?:\/command$|\/mcpServers$|password|secret|token|api[-_]?key|credential)/i;

function leafTier(path: string, inherited: SettingTier): SettingTier {
  if (INTERNAL_PATH.test(path)) return "internal";
  if (ADVANCED_PATH.test(path)) return "advanced";
  return inherited;
}

function node(value: unknown, tier: SettingTier, path = ""): SettingSchemaNode {
  const type = valueType(value), leaf = type !== "object";
  const children = !leaf
    ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => {
      const childPath = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      return [key, node(child, tier, childPath)];
    }))
    : undefined;
  const resolvedTier = !leaf ? tier : leafTier(path, tier);
  const metadata: SettingLeafMetadata | undefined = !leaf ? undefined : {
    editable: resolvedTier !== "internal",
    sensitive: SENSITIVE_PATH.test(path),
    restart: settingEffect(path) === "restart" ? "restart" : "hot",
    effect: settingEffect(path),
    risk: resolvedTier === "internal" ? "critical" : HIGH_RISK_PATH.test(path) ? "high" : "low",
  };
  return { type, tier: resolvedTier, default: structuredClone(value), ...(children ? { children } : {}), ...(metadata ? { metadata } : {}) };
}

export function buildSettingsSchema(defaults: Record<string, unknown>): SettingsSchema {
  const unknown = Object.keys(defaults).filter((key) => !TIERS[key]);
  if (unknown.length) throw new Error(`未分类的顶层设置：${unknown.join(", ")}`);
  return {
    version: SETTINGS_SCHEMA_VERSION,
    nodes: Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, node(value, TIERS[key]!, `/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)])),
  };
}

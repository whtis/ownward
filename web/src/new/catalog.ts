// 派发 / 接力用的引擎能力表：内置兜底 + /api/providers/catalog 覆盖。纯函数原样搬自 旧 web/app.js
// （applyProviderCatalog / workProviderEfforts / workProviderDefaultEffort / workDialogChoice / workProviderForModel），
// 区别只在于查表不是模块级可变变量，而是显式传进来的 Caps——同一张用例表（catalog.test.ts，搬自 web/provider-catalog.test.ts）两边都过。
import { signal } from "@preact/signals";
import { getJSON } from "../api.ts";

export type Cap = { label: string; models: string[]; efforts?: string[]; defaultModel: string; handoffModel: string; handoffEffort: string; cliDefault?: { model?: string; effort?: string } };
export type Caps = {
  caps: Record<string, Cap>;
  codexEfforts: Record<string, string[]>;
  codexInfo: Record<string, { displayName: string; defaultEffort: string }>;
  agyEfforts: Record<string, string[]>;
  agyInfo: Record<string, { displayName: string; defaultEffort: string }>;
  enabled: Record<string, boolean>;
  source: string;
};
export const PROVIDERS = ["claude", "codex", "codebuddy", "agy", "pi"] as const;

export const BUILTIN: Caps = {
  caps: {
    claude: { label: "Claude Code", models: ["fable", "opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"], defaultModel: "", handoffModel: "sonnet", handoffEffort: "medium" },
    codex: { label: "Codex", models: ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5", "gpt-5.3-codex-spark"], defaultModel: "gpt-5.6-sol", handoffModel: "gpt-5.6-sol", handoffEffort: "medium" },
    codebuddy: { label: "CodeBuddy", models: ["hy3", "hy3-x", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-5.1", "glm-5v-turbo", "minimax-m3-pay", "minimax-m2.7", "kimi-k3-2", "kimi-k2.7", "kimi-k2.6", "deepseek-v4-pro", "deepseek-v4-flash"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultModel: "", handoffModel: "hy3", handoffEffort: "medium" },
    agy: { label: "Antigravity", models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-3.8-flash", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b-medium"], efforts: ["low", "medium", "high", "xhigh", "max"], defaultModel: "", handoffModel: "gemini-4-carbon", handoffEffort: "medium" },
    // pi 的型号是 `provider/model`（`--list-models` 的前两列拼起来）；档位全局一张表，比 claude 多一档 off
    pi: { label: "pi", models: ["cc-switch-deep-seek/deepseek-v4-pro", "magpie/auto/auto", "magpie/auto/claude-opus-5-5", "magpie/auto/claude-sonnet-5-5", "magpie/auto/gpt-5.6-sol", "magpie/auto/gpt-6-astra", "magpie/auto/glm-5.3"], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], defaultModel: "", handoffModel: "", handoffEffort: "medium" },
  },
  codexEfforts: {
    "gpt-6-astra": ["low", "medium", "high", "xhigh", "max", "ultra"], "gpt-5.6-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-5.6-terra": ["low", "medium", "high", "xhigh", "max", "ultra"], "gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
    "gpt-5.5": ["low", "medium", "high", "xhigh"], "gpt-5.3-codex-spark": ["low", "medium", "high", "xhigh"],
  },
  codexInfo: {},
  agyEfforts: {
    "gemini-4-neon": ["low", "medium", "high", "xhigh"], "gemini-4-carbon": ["low", "medium", "high"],
    "gemini-4-argon": ["low", "medium", "high"], "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
    "gemini-pro-orchestrator-neon": [], "gemini-pro-orchestrator": [], "gemini-pro-orchestrator-argon": [],
    "gemini-3.8-flash": ["low", "medium", "high"], "claude-opus-5-5": ["low", "medium", "high"],
    "claude-sonnet-5-5": ["low", "medium", "high"], "gpt-oss-120b-medium": [],
  },
  agyInfo: {},
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: true },
  source: "builtin",
};

const strings = (l: unknown): l is string[] => Array.isArray(l) && l.length > 0 && l.every((x) => typeof x === "string" && x);
const cliDefault = (v: any) => Object.fromEntries((["model", "effort"] as const).filter((k) => typeof v?.[k] === "string" && v[k]).map((k) => [k, v[k]])) as { model?: string; effort?: string };

/** 服务端目录 → 新查表；形状不对返回 null（宁可继续用旧表，也不画出半份目录） */
export function applyCatalog(catalog: any): Caps | null {
  if (!catalog || typeof catalog !== "object" || !catalog.codex || !Array.isArray(catalog.codex.models)) return null;
  const models = (catalog.codex.models as any[]).filter((m) => m && typeof m.slug === "string" && m.slug && Array.isArray(m.efforts) && m.efforts.every((x: unknown) => typeof x === "string" && x));
  if (!models.length) return null;
  const caps: Record<string, Cap> = { ...BUILTIN.caps };
  for (const id of ["claude", "codebuddy", "agy", "pi"]) {
    const c = catalog[id];
    if (c && strings(c.models) && strings(c.efforts)) caps[id] = { ...BUILTIN.caps[id], models: [...c.models], efforts: [...c.efforts], cliDefault: cliDefault(c.cliDefault) };
  }
  const agyEfforts = catalog.agy?.modelEfforts && typeof catalog.agy.modelEfforts === "object"
    ? Object.fromEntries(Object.entries(catalog.agy.modelEfforts).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, [...(v as string[])]]))
    : { ...BUILTIN.agyEfforts };
  const agyInfo = catalog.agy?.modelInfo && typeof catalog.agy.modelInfo === "object"
    ? Object.fromEntries(Object.entries(catalog.agy.modelInfo).map(([k, v]: [string, any]) => [k, { displayName: v?.displayName || k, defaultEffort: v?.defaultEffort || "" }]))
    : {};
  const defaultModel = typeof catalog.codex.defaultModel === "string" && catalog.codex.defaultModel ? catalog.codex.defaultModel : BUILTIN.caps.codex.defaultModel;
  caps.codex = { ...BUILTIN.caps.codex, models: models.map((m) => m.slug), defaultModel, handoffModel: defaultModel, cliDefault: cliDefault(catalog.codex.cliDefault) };
  return {
    caps,
    codexEfforts: Object.fromEntries(models.map((m) => [m.slug, [...m.efforts]])),
    codexInfo: Object.fromEntries(models.map((m) => [m.slug, { displayName: m.displayName || m.slug, defaultEffort: m.defaultEffort || "" }])),
    agyEfforts,
    agyInfo,
    enabled: catalog.enabled && typeof catalog.enabled === "object" ? { ...catalog.enabled } : { ...BUILTIN.enabled },
    source: catalog.codex.source || "server",
  };
}

export const capOf = (c: Caps, p: string): Cap => c.caps[p] || c.caps.claude;
export const providerEnabled = (c: Caps, p: string) => c.enabled[p] !== false;
export function providerEfforts(c: Caps, p: string, model: string): string[] {
  const cap = capOf(c, p);
  if (p === "codex") return c.codexEfforts[model || cap.defaultModel] || [];
  if (p === "agy") return !model ? (cap.efforts || []) : (c.agyEfforts?.[model] ?? cap.efforts ?? []);
  return cap.efforts || [];
}
export function defaultEffort(c: Caps, p: string, model: string): string {
  const e = providerEfforts(c, p, model);
  return e.includes("medium") ? "medium" : e[0] || "";
}
/** 只配了默认模型没配默认引擎时，按模型反查它属于哪家 */
export function providerForModel(c: Caps, model: string): string {
  return Object.keys(c.caps).find((p) => c.caps[p].models.includes(model)) || "";
}

export type Choice = { model: string; customModel: string[]; efforts: string[]; effort: string; modelLabel: string; effortLabel: string };
/** 派发框的型号 / 深度选中项与「默认」文案（旧 web/app.js workDialogChoice）。
 *  「默认」= 不传，交给 CLI 自己的配置，文案标出会落到哪；selection 是调用方显式要的，current 是下拉框当前值（切引擎时沿用） */
export function dialogChoice(c: Caps, p: string, selection: { model?: string; effort?: string } = {}, current: { model?: string; effort?: string } = {}): Choice {
  const has = (k: "model" | "effort") => Object.prototype.hasOwnProperty.call(selection, k);
  const cap = capOf(c, p), cli = cap.cliDefault || {};
  const requestedModel = selection.model ?? current.model ?? "";
  const explicitModel = has("model") && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(requestedModel);
  const model = cap.models.includes(requestedModel) || explicitModel ? requestedModel : "";
  const customModel = explicitModel && !cap.models.includes(requestedModel) ? [requestedModel] : [];
  const efforts = providerEfforts(c, p, model);
  const requestedEffort = selection.effort ?? current.effort ?? "";
  // 显式选了型号、而 CLI 配的档位它不支持：不能留「默认」，CLI 收到不认识的档位直接报错
  const cliEffortFits = !cli.effort || efforts.includes(cli.effort);
  const effort = efforts.includes(requestedEffort) ? requestedEffort
    : !model || (!requestedEffort && cliEffortFits) || (has("effort") && !requestedEffort) ? ""
    : defaultEffort(c, p, model);
  const dm = cli.model || (p === "codex" ? cap.defaultModel : "");
  const de = !cliEffortFits ? "" : cli.effort || (p === "codex" ? c.codexInfo[model || cap.defaultModel]?.defaultEffort || "" : "");
  return { model, customModel, efforts, effort, modelLabel: dm ? `默认（${dm}）` : "默认", effortLabel: de ? `默认（${de}）` : "默认" };
}

/** 派发框打开时引擎的默认值：引擎和模型必须一起回到默认（2026-09-05 实撞「codex + opus」），没配引擎按默认模型反查，再不行落 claude */
export function defaultProvider(c: Caps, d: { provider?: unknown; codex?: unknown; model?: unknown }): string {
  return (typeof d.provider === "string" && d.provider) || (d.codex !== undefined ? (d.codex ? "codex" : "claude") : "") || providerForModel(c, String(d.model || "")) || "claude";
}

export const caps = signal<Caps>(BUILTIN);
let inflight: Promise<boolean> | null = null;
/** 拉一次服务端目录；变了返回 true（调用方据此按当前选择重画） */
export function refreshCatalog(): Promise<boolean> {
  inflight ||= getJSON("/api/providers/catalog").then((raw) => { const n = applyCatalog(raw); if (n) caps.value = n; return !!n; }, () => false).finally(() => { inflight = null; });
  return inflight;
}

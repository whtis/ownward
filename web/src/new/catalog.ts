// 派发 / 接力用的引擎能力表：模型清单全部从服务端 /api/providers/catalog（各家 CLI 实时探测）拉取，
// 前端不再写死具体模型名；BUILTIN 仅保留协议层档位与标签骨架，服务端目录到达后按实际结果覆盖。
import { signal } from "@preact/signals";
import { getJSON } from "../api.ts";

export type CodexTier = "priority" | "default";
export type CodexTierInfo = { preference: "auto" | CodexTier; cli: CodexTier | null; effective: CodexTier | null; source: "cli" | "ownward" };
const tier = (v: unknown): CodexTier | null => v === "priority" || v === "default" ? v : null;
export type ModelInfo = { displayName: string; description?: string; defaultEffort?: string };
export type Cap = {
  label: string;
  models: string[];
  efforts?: string[];
  defaultModel: string;
  defaultEffort?: string;
  handoffModel: string;
  handoffEffort: string;
  cliDefault?: { model?: string; effort?: string };
};
export type Caps = {
  draftModelPage?: "v1";
  sharedInfoPages?: { modelCapabilities?: "v1"; quotaGuide?: "v1"; forkGuide?: "v1" };
  codexTier?: CodexTierInfo;
  codexFast?: Record<string, boolean>;
  caps: Record<string, Cap>;
  codexEfforts: Record<string, string[]>;
  codexInfo: Record<string, { displayName: string; defaultEffort: string }>;
  agyEfforts: Record<string, string[]>;
  agyInfo: Record<string, { displayName: string; defaultEffort: string }>;
  /** 统一按引擎存放的按型号思考深度与展示名（覆盖 claude / codex / codebuddy / agy / pi） */
  modelEfforts: Record<string, Record<string, string[]>>;
  modelInfo: Record<string, Record<string, ModelInfo>>;
  /** 各引擎各自的目录来源与失败原因 */
  sources: Record<string, { source: string; reason?: string }>;
  enabled: Record<string, boolean>;
  source: string;
};
export const PROVIDERS = ["claude", "codex", "codebuddy", "agy", "pi"] as const;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,127}$/;

export const BUILTIN: Caps = {
  caps: {
    claude: { label: "Claude Code", models: [], efforts: ["low", "medium", "high", "xhigh", "max"], defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "" },
    codex: { label: "Codex", models: [], efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "" },
    codebuddy: { label: "CodeBuddy", models: [], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"], defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "" },
    agy: { label: "Antigravity", models: [], efforts: ["low", "medium", "high", "xhigh", "max"], defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "" },
    pi: { label: "pi", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], defaultModel: "", defaultEffort: "", handoffModel: "", handoffEffort: "" },
  },
  codexEfforts: {},
  codexInfo: {},
  agyEfforts: {},
  agyInfo: {},
  modelEfforts: {},
  modelInfo: {},
  sources: {},
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: true },
  source: "builtin",
};

const nonEmptyStrings = (l: unknown): l is string[] => Array.isArray(l) && l.length > 0 && l.every((x) => typeof x === "string" && x);
const stringList = (l: unknown): string[] | null =>
  Array.isArray(l) ? l.filter((x): x is string => typeof x === "string" && x.length > 0) : null;
const cliDefault = (v: any) => Object.fromEntries((["model", "effort"] as const).filter((k) => typeof v?.[k] === "string" && v[k]).map((k) => [k, v[k]])) as { model?: string; effort?: string };

function parseModelEfforts(raw: unknown): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => [k, (v as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0)]),
  );
}

function parseModelInfo(raw: unknown): Record<string, ModelInfo> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, any>).map(([k, v]) => [
      k,
      {
        displayName: typeof v?.displayName === "string" && v.displayName ? v.displayName : k,
        ...(typeof v?.description === "string" && v.description ? { description: v.description } : {}),
        ...(typeof v?.defaultEffort === "string" && v.defaultEffort ? { defaultEffort: v.defaultEffort } : {}),
      },
    ]),
  );
}

/** 服务端目录 → 新查表；单个引擎为空列表（未安装/未启用）是合法状态，不再因为 codex 没缓存而丢弃整份目录。 */
export function applyCatalog(catalog: any): Caps | null {
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return null;
  const hasAny = PROVIDERS.some((id) => catalog[id] && typeof catalog[id] === "object");
  if (!hasAny) return null;
  if (catalog.codex && !Array.isArray(catalog.codex.models)) return null;

  const caps: Record<string, Cap> = { ...BUILTIN.caps };
  const modelEfforts: Record<string, Record<string, string[]>> = {};
  const modelInfo: Record<string, Record<string, ModelInfo>> = {};
  const sources: Record<string, { source: string; reason?: string }> = {};

  for (const id of ["claude", "codebuddy", "agy", "pi"] as const) {
    const c = catalog[id];
    if (!c || typeof c !== "object") continue;
    const models = stringList(c.models);
    if (models === null) continue;
    const efforts = nonEmptyStrings(c.efforts) ? [...c.efforts] : [...(BUILTIN.caps[id]?.efforts || [])];
    caps[id] = {
      ...BUILTIN.caps[id],
      label: typeof c.label === "string" && c.label ? c.label : BUILTIN.caps[id]!.label,
      models,
      efforts,
      defaultModel: typeof c.defaultModel === "string" ? c.defaultModel : "",
      defaultEffort: typeof c.defaultEffort === "string" ? c.defaultEffort : (typeof c.handoffEffort === "string" ? c.handoffEffort : ""),
      handoffModel: typeof c.handoffModel === "string" ? c.handoffModel : "",
      handoffEffort: typeof c.handoffEffort === "string" ? c.handoffEffort : "",
      cliDefault: cliDefault(c.cliDefault),
    };
    const me = parseModelEfforts(c.modelEfforts);
    if (Object.keys(me).length) modelEfforts[id] = me;
    const mi = parseModelInfo(c.modelInfo);
    if (Object.keys(mi).length) modelInfo[id] = mi;
    if (typeof c.source === "string" && c.source) {
      sources[id] = { source: c.source, ...(typeof c.reason === "string" && c.reason ? { reason: c.reason } : {}) };
    }
  }

  const codexRaw = catalog.codex;
  const codexModels = Array.isArray(codexRaw?.models)
    ? (codexRaw.models as any[]).filter((m) => m && typeof m.slug === "string" && m.slug && Array.isArray(m.efforts) && m.efforts.every((x: unknown) => typeof x === "string" && x))
    : [];
  const info = codexRaw?.serviceTier;
  const codexFast = Object.fromEntries(codexModels.filter(m => m.fast !== undefined).map(m => [m.slug, !!m.fast]));
  const codexEfforts = Object.fromEntries(codexModels.map((m) => [m.slug, [...m.efforts]]));
  const codexInfo = Object.fromEntries(codexModels.map((m) => [m.slug, { displayName: m.displayName || m.slug, defaultEffort: m.defaultEffort || "" }]));
  if (codexRaw) {
    const defaultModel = typeof codexRaw.defaultModel === "string" ? codexRaw.defaultModel : "";
    caps.codex = {
      ...BUILTIN.caps.codex,
      label: typeof codexRaw.label === "string" && codexRaw.label ? codexRaw.label : BUILTIN.caps.codex.label,
      models: codexModels.map((m) => m.slug),
      defaultModel,
      defaultEffort: typeof codexRaw.defaultEffort === "string" ? codexRaw.defaultEffort : (typeof codexRaw.handoffEffort === "string" ? codexRaw.handoffEffort : ""),
      handoffModel: typeof codexRaw.handoffModel === "string" ? codexRaw.handoffModel : defaultModel,
      handoffEffort: typeof codexRaw.handoffEffort === "string" ? codexRaw.handoffEffort : "",
      cliDefault: cliDefault(codexRaw.cliDefault),
    };
    if (Object.keys(codexEfforts).length) modelEfforts.codex = codexEfforts;
    if (Object.keys(codexInfo).length) {
      modelInfo.codex = Object.fromEntries(codexModels.map((m) => [
        m.slug,
        { displayName: m.displayName || m.slug, ...(m.description ? { description: m.description } : {}), ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}) },
      ]));
    }
    if (typeof codexRaw.source === "string" && codexRaw.source) {
      sources.codex = { source: codexRaw.source, ...(typeof codexRaw.reason === "string" && codexRaw.reason ? { reason: codexRaw.reason } : {}) };
    }
  }

  const agyEfforts = modelEfforts.agy ?? {};
  const agyInfo = Object.fromEntries(
    Object.entries(modelInfo.agy ?? {}).map(([k, v]) => [k, { displayName: v.displayName, defaultEffort: v.defaultEffort || "" }]),
  );

  // 整体来源标签：优先反映已拿到实时 CLI 目录的来源
  const firstLiveSource = Object.values(sources).find((s) => s.source !== "disabled" && s.source !== "unavailable" && s.source !== "builtin")?.source;
  const source = codexRaw?.source && codexRaw.source !== "disabled" && codexRaw.source !== "unavailable"
    ? codexRaw.source
    : (firstLiveSource || codexRaw?.source || "server");

  const rawInfo = catalog.sharedInfoPages && typeof catalog.sharedInfoPages === "object" ? catalog.sharedInfoPages : null;
  const sharedInfoPages = rawInfo && (rawInfo.modelCapabilities === "v1" || rawInfo.quotaGuide === "v1" || rawInfo.forkGuide === "v1")
    ? {
      ...(rawInfo.modelCapabilities === "v1" ? { modelCapabilities: "v1" as const } : {}),
      ...(rawInfo.quotaGuide === "v1" ? { quotaGuide: "v1" as const } : {}),
      ...(rawInfo.forkGuide === "v1" ? { forkGuide: "v1" as const } : {}),
    }
    : undefined;

  return {
    caps,
    codexFast,
    ...(catalog.draftModelPage === "v1" ? { draftModelPage: "v1" as const } : {}),
    ...(sharedInfoPages ? { sharedInfoPages } : {}),
    ...(info && (info.source === "cli" || info.source === "ownward") ? {
      codexTier: { preference: tier(info.preference) ?? "auto", cli: tier(info.cli), effective: tier(info.effective), source: info.source },
    } : {}),
    codexEfforts,
    codexInfo,
    agyEfforts,
    agyInfo,
    modelEfforts,
    modelInfo,
    sources,
    enabled: catalog.enabled && typeof catalog.enabled === "object" ? { ...BUILTIN.enabled, ...catalog.enabled } : { ...BUILTIN.enabled },
    source,
  };
}

export const capOf = (c: Caps, p: string): Cap => c.caps[p] || c.caps.claude;
export const providerEnabled = (c: Caps, p: string) => c.enabled[p] !== false;
export function modelDisplayName(c: Caps, p: string, model: string): string {
  return c.modelInfo?.[p]?.[model]?.displayName
    || (p === "codex" ? c.codexInfo[model]?.displayName : p === "agy" ? c.agyInfo[model]?.displayName : "")
    || model;
}
export function providerEfforts(c: Caps, p: string, model: string): string[] {
  const cap = capOf(c, p);
  if (p === "codex") return model ? (c.codexEfforts[model] || []) : (c.codexEfforts[cap.defaultModel] || cap.efforts || []);
  if (p === "agy") return !model ? (cap.efforts || []) : (c.agyEfforts?.[model] ?? c.modelEfforts?.agy?.[model] ?? cap.efforts ?? []);
  if (p === "pi") return !model ? (cap.efforts || []) : (c.modelEfforts?.pi?.[model] ?? cap.efforts ?? []);
  return cap.efforts || [];
}
/** 切到该引擎时默认选中的真实模型（Ownward 引擎默认 > CLI 本机默认 > 实时目录首项） */
export function preferredDefaultModel(c: Caps, p: string): string {
  if (!p) return "";
  const cap = capOf(c, p);
  return cap.defaultModel || cap.cliDefault?.model || cap.models[0] || "";
}
/** 仅返回引擎 / 模型明确声明的真实默认思考深度（Ownward 引擎默认 > CLI 配置 > 模型目录）；
 *  未声明时返回空串，绝不猜测 medium 或首档。 */
export function knownDefaultEffort(c: Caps, p: string, model: string): string {
  if (!p) return "";
  const cap = capOf(c, p);
  const efforts = providerEfforts(c, p, model);
  if (!efforts.length) return "";
  const defaultMatches = !model || !cap.defaultModel || cap.defaultModel === model;
  if (defaultMatches && cap.defaultEffort && efforts.includes(cap.defaultEffort)) return cap.defaultEffort;
  const cli = cap.cliDefault || {};
  // agy 的 settings.json 将型号与档位合并存成单一字符串，因此 cliDefault.effort 仅匹配对应型号或未选型号时生效
  const cliMatchesModel = p !== "agy" || !model || !cli.model || cli.model === model;
  if (cliMatchesModel && cli.effort && efforts.includes(cli.effort)) return cli.effort;
  const effectiveModel = model || cap.defaultModel || cli.model || cap.models[0] || "";
  const modelDefault =
    (p === "codex" ? c.codexInfo[effectiveModel]?.defaultEffort : "")
    || (p === "agy" ? c.agyInfo[effectiveModel]?.defaultEffort : "")
    || c.modelInfo?.[p]?.[effectiveModel]?.defaultEffort
    || "";
  if (modelDefault && efforts.includes(modelDefault)) return modelDefault;
  // 若该模型只支持唯一一个真实档位（例如 pi 非思考模型仅支持 off），直接确定为该档位
  if (efforts.length === 1) return efforts[0]!;
  return "";
}
export function defaultEffort(c: Caps, p: string, model: string): string {
  return knownDefaultEffort(c, p, model);
}
/** 只配了默认模型没配默认引擎时，按模型反查它属于哪家 */
export function providerForModel(c: Caps, model: string): string {
  if (!model) return "";
  return Object.keys(c.caps).find((p) => c.caps[p].models.includes(model)) || "";
}

export type Choice = { model: string; customModel: string[]; efforts: string[]; effort: string; modelLabel: string };
/** 派发框 / 接力框的真实型号与思考深度选中项：
 *  删掉笼统的「默认模型」和「默认」档位，直接落到引擎配置的真实默认模型（Ownward 引擎默认 > CLI 本机默认 > 目录首项）与真实档位。 */
export function dialogChoice(c: Caps, p: string, selection: { model?: string; effort?: string } = {}, current: { model?: string; effort?: string } = {}): Choice {
  if (!p) return { model: "", customModel: [], efforts: [], effort: "", modelLabel: "默认" };
  const has = (k: "model" | "effort") => Object.prototype.hasOwnProperty.call(selection, k);
  const cap = capOf(c, p), cli = cap.cliDefault || {};
  const requestedModel = selection.model ?? current.model ?? "";
  const explicitModel = has("model") && MODEL_ID_RE.test(requestedModel);
  const fallbackModel = preferredDefaultModel(c, p);
  const model = cap.models.includes(requestedModel) || explicitModel ? requestedModel : fallbackModel;
  const customModel = model && !cap.models.includes(model) ? [model] : [];
  const efforts = providerEfforts(c, p, model);
  const requestedEffort = selection.effort ?? current.effort ?? "";
  const effort = requestedEffort && efforts.includes(requestedEffort)
    ? requestedEffort
    : knownDefaultEffort(c, p, model);
  const dm = cap.defaultModel || cli.model || "";
  return { model, customModel, efforts, effort, modelLabel: dm ? `默认（${dm}）` : "默认" };
}

export type DraftEngineTuple = { provider: string; model: string; effort: string };
/** 解析新建角色会话在未手动覆盖时的默认引擎回显：
 *  严格对齐服务端 engine-router.ts 优先级：activeEngine > role.json > dispatchDefaults > 自动兜底。 */
export function resolveDraftEngineDefault(
  input: {
    activeEngine?: { provider?: string; model?: string; effort?: string } | null;
    role?: { engine?: string; model?: string; effort?: string; draftEngine?: Partial<DraftEngineTuple> } | null;
    dispatchDefaults?: { provider?: string; codex?: boolean; model?: string; effort?: string } | null;
  },
  c: Caps = caps.value,
): DraftEngineTuple {
  const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const activeProvider = clean(input.activeEngine?.provider);
  if (activeProvider) {
    const activeModel = clean(input.activeEngine?.model);
    const activeEffort = clean(input.activeEngine?.effort);
    const model = activeModel || preferredDefaultModel(c, activeProvider);
    const effort = activeEffort || knownDefaultEffort(c, activeProvider, model);
    return {
      provider: activeProvider,
      model,
      effort,
    };
  }
  const draft = input.role?.draftEngine;
  if (draft?.provider) return { provider: draft.provider, model: clean(draft.model), effort: clean(draft.effort) };
  const roleEngine = clean(input.role?.engine);
  const roleModel = clean(input.role?.model);
  const roleEffort = clean(input.role?.effort);
  if (roleEngine) {
    return { provider: roleEngine, model: roleModel, effort: roleEffort };
  }
  const defaultsProvider = clean(input.dispatchDefaults?.provider) || (input.dispatchDefaults?.codex === true ? "codex" : "");
  const defaultsModel = clean(input.dispatchDefaults?.model);
  const defaultsEffort = clean(input.dispatchDefaults?.effort);
  if (defaultsProvider) {
    const model = roleModel || defaultsModel;
    const effort = roleModel
      ? (roleEffort || (roleModel === defaultsModel ? defaultsEffort : ""))
      : (roleEffort || defaultsEffort);
    return { provider: defaultsProvider, model, effort };
  }
  if (roleModel || roleEffort) {
    return { provider: roleModel ? providerForModel(c, roleModel) : "", model: roleModel, effort: roleEffort };
  }
  return { provider: "", model: "", effort: "" };
}

/** 派发框打开时引擎的默认值：引擎和模型必须一起回到默认，没配引擎按默认模型反查，再不行落 claude */
export function defaultProvider(c: Caps, d: { provider?: unknown; codex?: unknown; model?: unknown }): string {
  return (typeof d.provider === "string" && d.provider) || (d.codex !== undefined ? (d.codex ? "codex" : "claude") : "") || providerForModel(c, String(d.model || "")) || "claude";
}

export const caps = signal<Caps>(BUILTIN);
let inflight: Promise<boolean> | null = null;
let catalogRevision = 0;
/** 已保存的明确默认档位立即回显，保存前的目录请求不得覆盖它。 */
export function updateCodexTier(preference: CodexTier): void {
  catalogRevision++;
  inflight = null;
  caps.value = { ...caps.value, codexTier: { preference, effective: preference, cli: caps.value.codexTier?.cli ?? null, source: "ownward" } };
}
/** 拉一次服务端目录；force=true 时通知服务端重跑各家 CLI 探测。变了返回 true */
export function refreshCatalog(force = false): Promise<boolean> {
  if (!force && inflight) return inflight;
  const revision = ++catalogRevision;
  const request = getJSON(force ? "/api/providers/catalog?refresh=1" : "/api/providers/catalog").then((raw) => {
    const n = applyCatalog(raw);
    if (n && revision === catalogRevision) caps.value = n;
    return !!n;
  }, () => false).finally(() => { if (inflight === request) inflight = null; });
  inflight = request;
  return request;
}

// V4 动态引擎路由器（Phase 2）：解决静态 role.json 覆盖全局设置与退市模型（如 gpt-6.1-sol）阻塞派发的问题。
//
// 严格优先级链：
//   1. explicit         单次调用显式指定（opts.provider / opts.codex / opts.model / opts.effort）
//   2. activeEngine     全局动态活跃档位（cfg.activeEngine.provider 非空时覆盖所有静态 role.json 与 dispatch.defaults）
//   3. role             角色偏好（role.json 的 engine / model / effort；若模型已退市或组合非法则优雅降级，绝不炸单）
//   4. dispatchDefaults 派发默认（cfg.dispatch.defaults）
//   5. fallback         历史兜底或本机已安装 CLI 探针（agy / claude / codex）
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { probeInstalledClis, type CliProbeSnapshot } from "./config/cli-probe.ts";
import { ALL_SCOPES, rolesDir, type Scope } from "./paths.ts";
import { ROLE_ENGINES, type RoleEngineFields, type RoleEngineSpec, type RoleProviderId } from "./role-engine.ts";
import { activeVault, ROLE_ID_RE } from "./roles.ts";
import { assertProviderOptions, codexEffortsForModel, defaultCodexModel } from "./session-options.ts";
import { cfg, log } from "./util.ts";

export interface EngineLayerInput {
  provider?: string;
  model?: string;
  effort?: string;
  codex?: boolean;
}

export interface DetectedClisInput {
  agy?: { id?: string; installed: boolean; bin?: string | null };
  claude?: { id?: string; installed: boolean; bin?: string | null };
  codex?: { id?: string; installed: boolean; bin?: string | null };
  codebuddy?: { id?: string; installed: boolean; bin?: string | null };
  pi?: { id?: string; installed: boolean; bin?: string | null };
  installedProviders?: readonly string[];
  recommendedProvider?: string;
}

export type ProviderDefaultsMap = Partial<Record<RoleProviderId, { model?: string; effort?: string }>>;

export function providerDefaultsFromConfig(config: Record<string, any> = cfg): ProviderDefaultsMap {
  const out: ProviderDefaultsMap = {};
  const raw = config?.providers;
  if (!raw || typeof raw !== "object") return out;
  for (const [id, key] of [
    ["claude", "claude-code"],
    ["codex", "codex"],
    ["agy", "agy"],
    ["codebuddy", "codebuddy"],
    ["pi", "pi"],
  ] as const) {
    const sec = raw[key];
    const model = opt(sec?.defaultModel);
    const effort = opt(sec?.defaultEffort);
    if (model || effort) out[id] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  return out;
}

export interface ResolveEngineInput {
  explicit?: EngineLayerInput & { codex?: boolean };
  activeEngine?: EngineLayerInput | null;
  role?: RoleEngineFields | null;
  dispatchDefaults?: EngineLayerInput | null;
  /** Ownward 设置项配置的各引擎默认模型与思考深度（providers.<key>.defaultModel / defaultEffort） */
  providerDefaults?: ProviderDefaultsMap | null;
  legacyFallback?: Partial<RoleEngineSpec>;
  /** 传入时若候选引擎本机未安装（且非显式指定），自动降级到可用 CLI */
  detectedClis?: DetectedClisInput | null;
  /** dispatch 场景下 codex 缺省补全默认型号（org-main 等保持 undefined 的场景传 false） */
  fillDefaultCodexModel?: boolean;
  codexFallbackModel?: string;
}

export interface ResolvedEngineResult extends RoleEngineSpec {
  source: "explicit" | "activeEngine" | "role" | "dispatchDefaults" | "autoCli" | "fallback";
  degradedNote?: string;
}

const opt = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function isValidProvider(v: string | undefined): v is RoleProviderId {
  return !!v && (ROLE_ENGINES as readonly string[]).includes(v);
}

function isCliAvailable(
  provider: RoleProviderId,
  detected?: DetectedClisInput | null,
): boolean {
  if (!detected) return true;
  if (provider === "agy") return detected.agy ? detected.agy.installed : false;
  if (provider === "claude") return detected.claude ? detected.claude.installed : false;
  if (provider === "codex") return detected.codex ? detected.codex.installed : false;
  if (provider === "codebuddy") return detected.codebuddy ? detected.codebuddy.installed : false;
  if (provider === "pi") return detected.pi ? detected.pi.installed : false;
  return true;
}

function pickInstalledCli(detected?: DetectedClisInput | null): RoleProviderId | undefined {
  if (!detected) return undefined;
  if (isValidProvider(detected.recommendedProvider) && isCliAvailable(detected.recommendedProvider, detected)) {
    return detected.recommendedProvider;
  }
  // probeInstalledClis 已按 enabled 门过滤出 installedProviders；显式传入（含空数组）时绝不绕过 opt-in 开关去兜底选用未启用的 pi/codebuddy
  if (Array.isArray(detected.installedProviders)) {
    for (const p of detected.installedProviders) {
      if (isValidProvider(p) && isCliAvailable(p, detected)) return p;
    }
    return undefined;
  }
  for (const p of ["agy", "claude", "codex", "codebuddy", "pi"] as const) {
    if (detected[p]?.installed) return p;
  }
  return undefined;
}

/** 校验并清洗同一 provider 下的 model / effort：若组合非法则依次剥离 effort → model，返回降级说明而不抛错。 */
function sanitizeOptions(
  providerId: RoleProviderId,
  rawModel: string | undefined,
  rawEffort: string | undefined,
  strict: boolean,
): { model?: string; effort?: string; note?: string } {
  let model = rawModel;
  let effort = rawEffort;
  if (strict) {
    assertProviderOptions(providerId, model, effort);
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  }
  try {
    assertProviderOptions(providerId, model, effort);
    if (providerId === "codex" && model && model !== "default" && !codexEffortsForModel(model)) {
      throw new Error(`Codex 型号 ${model} 已下线或不存在`);
    }
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  } catch (firstErr) {
    if (effort !== undefined) {
      try {
        assertProviderOptions(providerId, model, undefined);
        if (providerId === "codex" && model && model !== "default" && !codexEffortsForModel(model)) {
          throw new Error(`Codex 型号 ${model} 已下线或不存在`);
        }
        return {
          ...(model ? { model } : {}),
          note: `已忽略不兼容思考深度 ${effort}`,
        };
      } catch { /* model 本身也非法，继续剥离 */ }
    }
    return {
      note: `已忽略失效模型配置 ${[model, effort].filter(Boolean).join("/") || String(firstErr)}`,
    };
  }
}

export function resolveEngineSpec(input: ResolveEngineInput = {}): ResolvedEngineResult {
  const explicitProviderRaw = opt(input.explicit?.provider) ?? (input.explicit?.codex ? "codex" : undefined);
  if (explicitProviderRaw && !isValidProvider(explicitProviderRaw)) {
    throw new Error(`未知 engine：${explicitProviderRaw}（只能是 ${ROLE_ENGINES.join(" / ")}）`);
  }

  const activeProviderRaw = opt(input.activeEngine?.provider);
  const activeProvider = isValidProvider(activeProviderRaw) ? activeProviderRaw : undefined;

  // 兼容旧配置 dispatch.defaults.codex=true；codex=false 或空 provider 一律视作未指定，不强制锁死 claude
  const defaultsProviderRaw = opt(input.dispatchDefaults?.provider)
    ?? (input.dispatchDefaults?.codex === true ? "codex" : undefined);
  if (defaultsProviderRaw && !isValidProvider(defaultsProviderRaw)) {
    throw new Error(`未知 engine：${defaultsProviderRaw}（只能是 ${ROLE_ENGINES.join(" / ")}）`);
  }
  const defaultsProvider = defaultsProviderRaw as RoleProviderId | undefined;

  const autoCliProvider = pickInstalledCli(input.detectedClis);

  const roleProviderRaw = opt(input.role?.engine);
  let degradedNote: string | undefined;
  let roleProvider = isValidProvider(roleProviderRaw) ? roleProviderRaw : undefined;
  if (roleProviderRaw && !roleProvider) {
    degradedNote = `角色引擎 ${roleProviderRaw} 不受支持，已自动降级`;
  } else if (roleProvider && !isCliAvailable(roleProvider, input.detectedClis)) {
    const alt = defaultsProvider && isCliAvailable(defaultsProvider, input.detectedClis)
      ? defaultsProvider
      : autoCliProvider;
    if (alt) {
      degradedNote = `角色引擎 ${roleProvider} 本机未安装，已自动切换为 ${alt}`;
      roleProvider = undefined;
    }
  }

  let legacyProvider = input.legacyFallback?.providerId;
  if (legacyProvider && !isCliAvailable(legacyProvider, input.detectedClis) && autoCliProvider) {
    degradedNote = degradedNote ?? `兜底引擎 ${legacyProvider} 本机未安装，已自动切换为 ${autoCliProvider}`;
    legacyProvider = undefined;
  }

  let providerId: RoleProviderId;
  let source: ResolvedEngineResult["source"];

  if (explicitProviderRaw) {
    providerId = explicitProviderRaw as RoleProviderId;
    source = "explicit";
  } else if (activeProvider) {
    providerId = activeProvider;
    source = "activeEngine";
  } else if (roleProvider) {
    providerId = roleProvider;
    source = "role";
  } else if (defaultsProvider) {
    providerId = defaultsProvider;
    source = "dispatchDefaults";
  } else if (legacyProvider) {
    providerId = legacyProvider;
    source = "fallback";
  } else if (autoCliProvider) {
    providerId = autoCliProvider;
    source = "autoCli";
  } else {
    providerId = "claude";
    source = "fallback";
  }

  // 同引擎才继承该层的 model / effort，杜绝跨引擎串味（如把 opus 传给 codex，或把 gpt-5.6-sol 传给 agy）
  const activeModel = activeProvider === providerId ? opt(input.activeEngine?.model) : undefined;
  const activeEffort = activeProvider === providerId ? opt(input.activeEngine?.effort) : undefined;

  // 当 activeEngine 激活时，静态 role.json 与 dispatch.defaults 的 model/effort 均不覆盖 activeEngine（留空直接回落到各引擎默认）
  const allowRoleLayer = source !== "activeEngine" && source !== "explicit";
  const roleMatches = allowRoleLayer && (!roleProviderRaw || roleProvider === providerId);
  const roleModel = roleMatches ? opt(input.role?.model) : undefined;
  const roleEffort = roleMatches ? opt(input.role?.effort) : undefined;

  const allowDefaultsLayer = source !== "activeEngine";
  const defaultsMatches = allowDefaultsLayer && (defaultsProvider ?? legacyProvider ?? "claude") === providerId;
  const defaultsModel = !allowDefaultsLayer
    ? undefined
    : defaultsProvider === providerId
      ? opt(input.dispatchDefaults?.model)
      : (defaultsMatches && !defaultsProvider ? opt(input.dispatchDefaults?.model) : undefined);
  const defaultsEffort = !allowDefaultsLayer
    ? undefined
    : defaultsProvider === providerId
      ? opt(input.dispatchDefaults?.effort)
      : (defaultsMatches && !defaultsProvider ? opt(input.dispatchDefaults?.effort) : undefined);

  const legacyMatches = (legacyProvider ?? "claude") === providerId;
  const legacyModel = legacyMatches ? opt(input.legacyFallback?.model) : undefined;
  const legacyEffort = legacyMatches ? opt(input.legacyFallback?.effort) : undefined;

  const explicitModel = opt(input.explicit?.model);
  const explicitEffort = opt(input.explicit?.effort);

  // 各引擎默认模型与思考深度先做软清洗：退市型号自动剥离，绝不阻塞合法显式调用。
  const rawProvDef = input.providerDefaults?.[providerId];
  const safeProvDef = rawProvDef
    ? sanitizeOptions(providerId, opt(rawProvDef.model), opt(rawProvDef.effort), false)
    : {};
  const provDefModel = safeProvDef.model;
  const provDefEffort = safeProvDef.effort;

  // 完整的局部选择用空串表示「引擎默认」（落到该引擎配置的默认模型/深度）；旧调用只给部分字段时继续逐层继承。
  const completeTuple = !!explicitProviderRaw && typeof input.explicit?.model === "string" && typeof input.explicit?.effort === "string";
  const inheritedModel = activeModel ?? roleModel ?? defaultsModel ?? provDefModel ?? legacyModel;
  const fallbackModel = providerId === "codex" && input.fillDefaultCodexModel ? defaultCodexModel(input.codexFallbackModel) : undefined;
  const pickedModel = (completeTuple ? (explicitModel ?? provDefModel) : explicitModel ?? inheritedModel) ?? fallbackModel;

  // 部分覆盖（例如只传 model）仍继承兼容的档位；引擎默认深度仅在匹配其默认模型（或未限定模型）且与目标模型兼容时应用。
  const compatible = (model: string | undefined) => !explicitModel || explicitModel === model;
  const provDefEffortFor = (targetModel: string | undefined) => {
    if (!provDefEffort) return undefined;
    if (provDefModel && targetModel && provDefModel !== targetModel) return undefined;
    try {
      assertProviderOptions(providerId, targetModel, provDefEffort);
      return provDefEffort;
    } catch {
      return undefined;
    }
  };
  const inheritedEffort = (compatible(activeModel) ? activeEffort : undefined)
    ?? (compatible(roleModel) ? roleEffort : undefined)
    ?? (compatible(defaultsModel) ? defaultsEffort : undefined)
    ?? provDefEffortFor(pickedModel)
    ?? (compatible(legacyModel) ? legacyEffort : undefined);
  const pickedEffort = completeTuple
    ? (explicitEffort ?? provDefEffortFor(pickedModel))
    : explicitEffort ?? inheritedEffort;

  // 显式调用若传错参数直接报错；来自磁盘 role.json / 旧配置的失效型号做优雅降级
  const strict = explicitModel !== undefined || explicitEffort !== undefined;
  const clean = sanitizeOptions(providerId, pickedModel, pickedEffort, strict);
  const finalModel = clean.model ?? fallbackModel;
  const notes = [degradedNote, clean.note].filter(Boolean).join("；");

  return {
    providerId,
    ...(finalModel ? { model: finalModel } : {}),
    ...(clean.effort ? { effort: clean.effort } : {}),
    source,
    ...(notes ? { degradedNote: notes } : {}),
  };
}

/** 读取当前配置快照下的全局默认解析结果（供 /api/engine/active 与顶栏展示）。 */
export function currentEffectiveEngine(config: Record<string, any> = cfg): {
  activeEngine: { provider: string; model: string; effort: string };
  resolved: ResolvedEngineResult;
  detectedClis: CliProbeSnapshot;
} {
  const detectedClis = probeInstalledClis({ config });
  const rawActive = config?.activeEngine ?? {};
  const activeEngine = {
    provider: typeof rawActive.provider === "string" ? rawActive.provider.trim() : "",
    model: typeof rawActive.model === "string" ? rawActive.model.trim() : "",
    effort: typeof rawActive.effort === "string" ? rawActive.effort.trim() : "",
  };
  const resolved = resolveEngineSpec({
    activeEngine,
    dispatchDefaults: config?.dispatch?.defaults,
    providerDefaults: providerDefaultsFromConfig(config),
    detectedClis,
    fillDefaultCodexModel: true,
    codexFallbackModel: config?.llm?.codexModel,
  });
  return { activeEngine, resolved, detectedClis };
}

export interface CleanedRoleEngineEntry {
  id: string;
  scope: Scope;
  before: { engine?: string; model?: string; effort?: string };
  after: { engine?: string; model?: string; effort?: string };
  reason: string;
}

/** 扫描 vault 下全部 role.json，清理已退市/非法模型或失效引擎绑定（如 codex/gpt-6.1-sol），恢复因校验失败被跳过的角色。 */
export function cleanStaleRoleEngines(opts: { vaultRoot?: string; scopes?: readonly Scope[]; dryRun?: boolean } = {}): {
  scanned: number;
  cleaned: CleanedRoleEngineEntry[];
} {
  const v = activeVault();
  const root = opts.vaultRoot ?? v.root;
  const scopes = opts.scopes ?? (v.scopes.length ? v.scopes : ALL_SCOPES);
  let scanned = 0;
  const cleaned: CleanedRoleEngineEntry[] = [];

  for (const scope of scopes) {
    const dir = rolesDir(scope, root);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!ROLE_ID_RE.test(name)) continue;
      const file = join(dir, name, "role.json");
      if (!existsSync(file)) continue;
      scanned++;
      let raw: Record<string, any>;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      } catch {
        continue;
      }
      const beforeEngine = typeof raw.engine === "string" && raw.engine.trim() ? raw.engine.trim() : undefined;
      const beforeModel = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
      const beforeEffort = typeof raw.effort === "string" && raw.effort.trim() ? raw.effort.trim() : undefined;
      if (!beforeEngine && !beforeModel && !beforeEffort) continue;

      let nextEngine = beforeEngine;
      let nextModel = beforeModel;
      let nextEffort = beforeEffort;
      const reasons: string[] = [];

      if (nextEngine && (!isValidProvider(nextEngine) || nextEngine === "codebuddy")) {
        reasons.push(`移除退役/未知引擎 ${nextEngine}`);
        nextEngine = undefined;
        nextModel = undefined;
        nextEffort = undefined;
      } else {
        const checkProvider = (nextEngine ?? "claude") as RoleProviderId;
        const checked = sanitizeOptions(checkProvider, nextModel, nextEffort, false);
        if (checked.model !== nextModel || checked.effort !== nextEffort) {
          reasons.push(checked.note || `清理非法型号组合 ${[nextModel, nextEffort].filter(Boolean).join("/")}`);
          nextModel = checked.model;
          nextEffort = checked.effort;
        }
      }

      if (!reasons.length) continue;
      const before = {
        ...(beforeEngine ? { engine: beforeEngine } : {}),
        ...(beforeModel ? { model: beforeModel } : {}),
        ...(beforeEffort ? { effort: beforeEffort } : {}),
      };
      const after = {
        ...(nextEngine ? { engine: nextEngine } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
      };

      if (!opts.dryRun) {
        const updated = { ...raw };
        if (nextEngine) updated.engine = nextEngine; else delete updated.engine;
        if (nextModel) updated.model = nextModel; else delete updated.model;
        if (nextEffort) updated.effort = nextEffort; else delete updated.effort;
        updated.updatedAt = new Date().toISOString();
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(updated, null, 2) + "\n");
        renameSync(tmp, file);
        log(`roles: cleaned stale engine config on ${scope ? scope + "/" : ""}${name} (${reasons.join("；")})`);
      }

      cleaned.push({ id: name, scope, before, after, reason: reasons.join("；") });
    }
  }
  return { scanned, cleaned };
}

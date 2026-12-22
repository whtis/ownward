// 跨引擎上下文压缩策略纯逻辑（零 daemon 依赖，供 daemon 的 session-compact 与 Runner 的 Codex adapter 共用）。
//
// 为什么是「窗口比例 + 绝对上限」双上限（min）：
// 1. 纯百分比（旧版 85%）在 1M 窗口下要到 850k 才压，长会话单日可烧出近亿输入 token 且延迟陡增；
// 2. 纯绝对值（旧版统一 200k）在 128k/200k 小窗口模型下根本追不上引擎原生压缩；
// 3. 不同引擎的计价与延迟拐点不同（如 Codex/GPT >272k 进入长上下文阶梯价、AGY >150k-200k 延迟明显爬坡），
//    因此允许在全局默认之上按引擎覆盖绝对上限（0 = 沿用全局默认）。
export const COMPACT_PROVIDERS = ["claude", "agy", "codex", "codebuddy"] as const;
export type CompactProviderId = (typeof COMPACT_PROVIDERS)[number];

export const DEFAULT_COMPACT_AT_TOKENS = 180_000;
export const DEFAULT_COMPACT_WINDOW_PERCENT = 70;
export const MAX_COMPACT_WINDOW_PERCENT = 95;
export const DEFAULT_COMPACT_BY_PROVIDER: Readonly<Record<CompactProviderId, number>> = Object.freeze({
  claude: 0,
  agy: 0,
  codex: 220_000,
  codebuddy: 0,
});

/** 主会话只做路由与派发，上下文过重会让每轮推理明显变慢（实测 160k+ 叠 xhigh 耗时数分钟）；
 *  因此主会话在生效阈值基础上再收紧到最多 10 万 tokens（仍尊重总开关关闭或更小配置）。 */
export const ORG_MAIN_COMPACT_AT_TOKENS = 100_000;

export interface CompactConf {
  enabled: boolean;
  atTokens: number;
  windowPercent: number;
  byProvider: Partial<Record<CompactProviderId, number>>;
}

export function normalizeCompactProvider(providerId: unknown): CompactProviderId | undefined {
  if (typeof providerId !== "string") return undefined;
  const p = providerId === "claude-code" ? "claude" : providerId;
  return (COMPACT_PROVIDERS as readonly string[]).includes(p) ? (p as CompactProviderId) : undefined;
}

export function compactProviderFromMode(mode: unknown): CompactProviderId | undefined {
  if (mode === "claude-bg") return "claude";
  if (mode === "agy-bg") return "agy";
  if (mode === "codex-bg") return "codex";
  if (mode === "codebuddy-bg") return "codebuddy";
  return undefined;
}

export function compactConfig(raw: any): CompactConf {
  const rawTokens = raw?.compactAtTokens;
  const n = rawTokens === undefined || rawTokens === null || rawTokens === "" ? NaN : Number(rawTokens);
  const atTokens = Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_COMPACT_AT_TOKENS;

  const rawPct = raw?.compactWindowPercent;
  const p = rawPct === undefined || rawPct === null || rawPct === "" ? NaN : Number(rawPct);
  const windowPercent = Number.isFinite(p) && p >= 0 && p <= MAX_COMPACT_WINDOW_PERCENT
    ? Math.floor(p)
    : DEFAULT_COMPACT_WINDOW_PERCENT;

  const byProvider: Partial<Record<CompactProviderId, number>> = {};
  const rawMap = raw?.compactByProvider;
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    for (const id of COMPACT_PROVIDERS) {
      const rv = (rawMap as Record<string, unknown>)[id];
      if (rv === undefined || rv === null || rv === "") continue;
      const v = Number(rv);
      if (Number.isFinite(v) && v >= 0) byProvider[id] = Math.floor(v);
    }
  }
  return { enabled: raw?.autoCompact !== false, atTokens, windowPercent, byProvider };
}

export interface CompactTarget {
  kind?: string;
  providerId?: string;
  ctxWindow?: number;
}

/** 计算当前会话实际生效的自动压缩阈值（token 数；0 表示不触发）。 */
export function compactThresholdFor(target: CompactTarget, conf: CompactConf): number {
  if (!conf.enabled) return 0;
  const pid = normalizeCompactProvider(target.providerId);
  const override = pid ? conf.byProvider?.[pid] : undefined;
  const cap = typeof override === "number" && override > 0 ? override : conf.atTokens;
  if (cap <= 0) return 0;

  let threshold = cap;
  const win = typeof target.ctxWindow === "number" && Number.isFinite(target.ctxWindow) && target.ctxWindow > 0
    ? Math.floor(target.ctxWindow)
    : 0;
  if (win > 0 && conf.windowPercent > 0) {
    const pctCap = Math.floor((win * conf.windowPercent) / 100);
    if (pctCap > 0) threshold = Math.min(threshold, pctCap);
  }
  return target.kind === "org-main" ? Math.min(threshold, ORG_MAIN_COMPACT_AT_TOKENS) : threshold;
}

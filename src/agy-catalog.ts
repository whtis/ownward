// Antigravity CLI（agy）的模型与思考深度目录：
// `agy models` 输出两列 TSV（`<slug>\t<Display Name>`），例如：
//   gemini-4-neon-high      Gemini 4 Neon (High)
//   gemini-4-carbon-medium  Gemini 4 Carbon (Medium)
//   gemini-pro-orchestrator Orchestrator (Carbon)
// 与 `agy acp` 原生的 configOptions（model 族 + thought_level）保持同一口径：有多个档位变体的归并成模型族，
// 单一固定后缀或无后缀的保留原 slug（efforts 为空）。只在 providers.agy.enabled === true 时探测，内存缓存 6h。
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { MODEL_ID_RE } from "./pi-catalog.ts";
import { AGY_EFFORTS, type AgyEffort } from "./providers/agy/protocol.ts";
import { killProcessByTimeout } from "./process-tree.ts";
import { resolveSpawnCommand } from "./spawn-command.ts";

export { AGY_EFFORTS, type AgyEffort };

export interface AgyModelEntry {
  slug: string;
  displayName: string;
  efforts: readonly AgyEffort[];
  defaultEffort: AgyEffort | "";
}

export interface AgyCatalog {
  source: "cli-models" | "unavailable" | "disabled";
  reason?: string;
  models: readonly AgyModelEntry[];
  rawSlugs: ReadonlySet<string>;
}

const HELP_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;

/** 不再内置硬编码的 agy 模型表：模型列表全部来自 `agy models` 实时拉取 */
export const BUILTIN_AGY_MODELS: readonly AgyModelEntry[] = Object.freeze([]);
const EMPTY_RAW_SLUGS: ReadonlySet<string> = new Set();

const SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const LABEL_SUFFIX_RE = /\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

/** 解析 `agy models` 输出，把同族多档位变体归并成 family + efforts（首条出现的档位即该族默认档位） */
export function parseAgyModelsOutput(output: string): { models: AgyModelEntry[]; rawSlugs: Set<string> } {
  const rows: { slug: string; name: string; base?: string; effort?: AgyEffort }[] = [];
  const rawSlugs = new Set<string>();
  const familyCounts = new Map<string, number>();

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const slug = line.slice(0, tab).trim(), name = line.slice(tab + 1).trim();
    if (!slug || !name || !MODEL_ID_RE.test(slug) || rawSlugs.has(slug)) continue;
    rawSlugs.add(slug);
    const m = slug.match(SUFFIX_RE);
    if (m && AGY_EFFORTS.includes(m[2] as AgyEffort)) {
      const base = m[1]!, eff = m[2] as AgyEffort;
      rows.push({ slug, name, base, effort: eff });
      familyCounts.set(base, (familyCounts.get(base) ?? 0) + 1);
    } else {
      rows.push({ slug, name });
    }
  }

  const grouped = new Map<string, { displayName: string; seen: AgyEffort[]; firstEffort: AgyEffort }>();
  const models: AgyModelEntry[] = [];
  for (const row of rows) {
    if (row.base && row.effort && (familyCounts.get(row.base) ?? 0) >= 2) {
      let g = grouped.get(row.base);
      if (!g) {
        g = { displayName: row.name.replace(LABEL_SUFFIX_RE, "").trim() || row.base, seen: [], firstEffort: row.effort };
        grouped.set(row.base, g);
        models.push({ slug: row.base, displayName: g.displayName, efforts: [], defaultEffort: g.firstEffort });
      }
      if (!g.seen.includes(row.effort)) g.seen.push(row.effort);
    } else {
      models.push({ slug: row.slug, displayName: row.name, efforts: [], defaultEffort: "" });
    }
  }
  for (const entry of models) {
    const g = grouped.get(entry.slug);
    if (g) entry.efforts = AGY_EFFORTS.filter((e) => g.seen.includes(e));
  }
  return { models, rawSlugs };
}

let cache: { key: string; at: number; catalog: AgyCatalog } | null = null;
const inflight = new Map<string, Promise<AgyCatalog>>();

export function resetAgyCatalogCache(): void { cache = null; inflight.clear(); }

export function currentAgyCatalog(): AgyCatalog {
  return cache?.catalog ?? { source: "unavailable", models: BUILTIN_AGY_MODELS, rawSlugs: EMPTY_RAW_SLUGS };
}

export function probeAgyCatalog(command: readonly string[], options: { enabled?: boolean; now?: number; env?: Record<string, string | undefined>; force?: boolean } = {}): Promise<AgyCatalog> {
  if (options.enabled !== true) {
    return Promise.resolve({ source: "disabled", reason: "providers.agy.enabled 未开启，未探测 CLI", models: BUILTIN_AGY_MODELS, rawSlugs: EMPTY_RAW_SLUGS });
  }
  const key = command.join(" "), now = options.now ?? Date.now();
  if (cache && cache.key === key && !options.force && now - cache.at < HELP_TTL_MS) return Promise.resolve(cache.catalog);
  const running = inflight.get(key);
  if (running && !options.force) return running;

  const task = (async (): Promise<AgyCatalog> => {
    let catalog: AgyCatalog;
    try {
      if (!command.length || !command[0]) throw new Error("命令为空");
      const cleanEnv: Record<string, string | undefined> = { ...(options.env ?? process.env) };
      for (const k of Object.keys(cleanEnv)) if (k.startsWith("ANTIGRAVITY_")) delete cleanEnv[k];
      const proc = Bun.spawn(resolveSpawnCommand([...command, "models"], { env: cleanEnv }), { env: cleanEnv, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const timer = setTimeout(() => { killProcessByTimeout(proc); }, PROBE_TIMEOUT_MS);
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]).finally(() => clearTimeout(timer));
      if (code !== 0) throw new Error(`退出码 ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 120)}` : ""}`);
      const parsed = parseAgyModelsOutput(stdout);
      if (!parsed.models.length) throw new Error("agy models 未返回可解析型号");
      catalog = { source: "cli-models", models: parsed.models, rawSlugs: parsed.rawSlugs };
    } catch (error) {
      catalog = { source: "unavailable", reason: error instanceof Error ? error.message : String(error), models: BUILTIN_AGY_MODELS, rawSlugs: EMPTY_RAW_SLUGS };
    }
    cache = { key, at: now, catalog };
    return catalog;
  })().finally(() => { if (inflight.get(key) === task) inflight.delete(key); });

  inflight.set(key, task);
  return task;
}

const LEVEL_MAP: Record<string, AgyEffort> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", extra: "xhigh", max: "max" };
const slugifyName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const stripVersionTokens = (s: string) => s.toLowerCase().replace(/\b\d+(?:\.\d+)*\b/g, " ").replace(/\s+/g, " ").trim();

function matchAgyModelFamily(models: readonly AgyModelEntry[], rawName: string): AgyModelEntry | undefined {
  const lower = rawName.trim().toLowerCase();
  if (!lower) return undefined;
  const exact = models.find((m) => m.slug.toLowerCase() === lower || m.displayName.toLowerCase() === lower);
  if (exact) return exact;
  // settings.json 里常保留版本号（如 "Gemini 4 Neon"），而 `agy models` 展示名可能省略版本号（"Gemini Neon"，slug 为 gemini-4-neon）
  const asSlug = slugifyName(rawName);
  if (asSlug) {
    const bySlug = models.find((m) => m.slug.toLowerCase() === asSlug);
    if (bySlug) return bySlug;
  }
  const stripped = stripVersionTokens(rawName);
  if (stripped) {
    const hits = models.filter((m) => stripVersionTokens(m.displayName) === stripped);
    if (hits.length === 1) return hits[0];
  }
  return undefined;
}

/** ~/.gemini/antigravity-cli/settings.json 里的 `model` 保存的是展示名（如 "Gemini 4 Carbon (Medium)" / "Gemini 4 Neon (XHigh)"），
 *  反查成目录里的 { model, effort } 供派发框与默认回退使用 */
export function readAgyCliDefaults(
  models: readonly AgyModelEntry[] = currentAgyCatalog().models,
  file = join(process.env.HOME || homedir(), ".gemini", "antigravity-cli", "settings.json"),
): { model?: string; effort?: AgyEffort } {
  try {
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, "utf8")) as { model?: unknown };
    const saved = typeof raw.model === "string" ? raw.model.trim() : "";
    if (!saved) return {};
    const exact = matchAgyModelFamily(models, saved);
    if (exact) return { model: exact.slug, ...(exact.defaultEffort ? { effort: exact.defaultEffort } : {}) };
    const suffixMatch = saved.match(/^(.+?)\s*\((Low|Medium|High|XHigh|Extra|Max)\)\s*$/i);
    if (suffixMatch) {
      const eff = LEVEL_MAP[suffixMatch[2]!.toLowerCase()];
      const family = matchAgyModelFamily(models, suffixMatch[1]!);
      if (family) return { model: family.slug, ...(eff && family.efforts.includes(eff) ? { effort: eff } : {}) };
    }
    const rawSlugMatch = saved.match(SUFFIX_RE);
    if (rawSlugMatch) {
      const family = models.find((m) => m.slug === rawSlugMatch[1]);
      const eff = rawSlugMatch[2] as AgyEffort;
      if (family) return { model: family.slug, ...(family.efforts.includes(eff) ? { effort: eff } : {}) };
    }
    if (MODEL_ID_RE.test(saved)) return { model: saved };
    return {};
  } catch {
    return {};
  }
}

export function isAgyEffort(value: unknown): value is AgyEffort {
  return typeof value === "string" && AGY_EFFORTS.includes(value as AgyEffort);
}

/** 校验 agy 的 model × effort 组合：
 *  - 未指定 model：effort 可省，若给则必须在 AGY_EFFORTS 内；
 *  - 命中目录里的模型族：有 efforts 的必须匹配其支持的档位，无 efforts 的（如 orchestrator / 单档模型）不允许传 effort；
 *  - 命中原始带后缀的完整 modelId（如 gemini-3.8-flash-low）：不允许叠加冲突的 effort；
 *  - 自定义模型（customModelsConfig）：放行合法的 AGY_EFFORTS。 */
export function isAgyModelEffortPair(model: string | undefined, effort: string | undefined, catalog: AgyCatalog = currentAgyCatalog()): boolean {
  if (effort !== undefined && !isAgyEffort(effort)) return false;
  if (!model) return true;
  const entry = catalog.models.find((m) => m.slug === model);
  if (entry) {
    if (effort === undefined) return true;
    return entry.efforts.length > 0 && entry.efforts.includes(effort as AgyEffort);
  }
  if (catalog.rawSlugs.has(model)) {
    if (effort === undefined) return true;
    const m = model.match(SUFFIX_RE);
    return !!m && m[2] === effort;
  }
  return true;
}

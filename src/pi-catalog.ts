// pi（@earendil-works/pi-coding-agent）的模型与思考深度目录：
// 唯一真相是 `pi --list-models`（六列输出：provider / model / context / max-out / thinking / images）。
// `--model` 认的是 `provider/model` 拼起来的 id。不写死任何内置/私人代理模型名：
// 未启用返回 disabled + 空列表，探测失败返回 unavailable + 空列表并说明原因。
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { killProcessByTimeout } from "./process-tree.ts";
import { resolveSpawnCommand } from "./spawn-command.ts";

/** pi 的思考档位（`pi --help`：off, minimal, low, medium, high, xhigh, max） */
export const PI_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiEffort = typeof PI_EFFORTS[number];
export function isPiEffort(value: unknown): value is PiEffort {
  return typeof value === "string" && PI_EFFORTS.includes(value as PiEffort);
}

/** Ownward 跨引擎共享的型号字符集：放行 `[1m]`（Claude 扩展上下文）与 `@256k`（pi 部分渠道），拒绝前导 `-`、空白与控制字符 */
export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,127}$/;

export interface PiModelEntry {
  /** 传给 --model 的完整 id：`<provider>/<model>` */
  slug: string;
  provider: string;
  model: string;
  displayName: string;
  contextTokens: number;
  maxOutputTokens: number;
  thinking: boolean;
  images: boolean;
}

export interface PiCatalog {
  /** cli-models = 探测到了真实 CLI 输出；unavailable = 探测失败（reason 说明原因）；disabled = providers.pi.enabled 未开启 */
  source: "cli-models" | "unavailable" | "disabled";
  reason?: string;
  models: readonly PiModelEntry[];
}

export interface PiCliDefaults {
  model?: string;
  effort?: PiEffort;
}

const PROBE_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;

/** "1M" / "1.0M" / "131.1K" / "384K" → token 数；认不出回 0（不猜） */
export function parsePiTokenCount(value: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([KMG])?$/i.exec(value.trim());
  if (!m) return 0;
  const n = Number(m[1]), unit = (m[2] || "").toUpperCase();
  const scale = unit === "K" ? 1_000 : unit === "M" ? 1_000_000 : unit === "G" ? 1_000_000_000 : 1;
  const result = Math.round(n * scale);
  return Number.isSafeInteger(result) && result > 0 ? result : 0;
}

/** 解析 `pi --list-models` 输出。列之间是 2+ 空格对齐（值本身不含空格），
 *  认不出六列的行（表头、新列、截断）整行跳过——目录里少一条型号比多一条假型号安全。 */
export function parsePiModelsOutput(output: string): PiModelEntry[] {
  const models: PiModelEntry[] = [], seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^(?:yes|no)$/i.test(line.split(/\s{2,}/).at(-1) || "")) continue;
    const cols = line.split(/\s{2,}/);
    if (cols.length !== 6) continue;
    const [provider, model, context, maxOut, thinking, images] = cols as [string, string, string, string, string, string];
    if (!MODEL_ID_RE.test(provider) || !MODEL_ID_RE.test(model)) continue;
    const slug = `${provider}/${model}`;
    if (!MODEL_ID_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push(Object.freeze({
      slug,
      provider,
      model,
      displayName: model,
      contextTokens: parsePiTokenCount(context),
      maxOutputTokens: parsePiTokenCount(maxOut),
      thinking: thinking.toLowerCase() === "yes",
      images: images.toLowerCase() === "yes",
    }));
  }
  return models;
}

/** 读 pi 的用户默认配置（$PI_CODING_AGENT_DIR/settings.json 或 ~/.pi/agent/settings.json）供派发框展示「默认（…）」 */
export function readPiCliDefaults(
  env: Record<string, string | undefined> = process.env,
  file = join(env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME || homedir(), ".pi", "agent"), "settings.json"),
): PiCliDefaults {
  try {
    if (!existsSync(file)) return {};
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
      defaultThinkingLevel?: unknown;
    };
    const prov = typeof raw.defaultProvider === "string" ? raw.defaultProvider.trim() : "";
    const mod = typeof raw.defaultModel === "string" ? raw.defaultModel.trim() : "";
    let full = "";
    if (mod) full = prov && !mod.startsWith(`${prov}/`) ? `${prov}/${mod}` : mod;
    const model = full && MODEL_ID_RE.test(full) ? full : undefined;
    const effort = isPiEffort(raw.defaultThinkingLevel) ? raw.defaultThinkingLevel : undefined;
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  } catch {
    return {};
  }
}

interface CacheEntry { key: string; at: number; catalog: PiCatalog }
let cache: CacheEntry | undefined;
const inflight = new Map<string, Promise<PiCatalog>>();

export function currentPiCatalog(): PiCatalog {
  return cache?.catalog ?? { source: "unavailable", models: [] };
}

/** 探测 `pi --list-models`（只在 providers.pi.enabled === true 时调用）。永不抛，不硬编码任何型号。 */
export function probePiCatalog(
  command: readonly string[],
  options: { enabled?: boolean; now?: number; env?: Record<string, string | undefined>; force?: boolean } = {},
): Promise<PiCatalog> {
  if (options.enabled !== true) {
    return Promise.resolve({ source: "disabled", reason: "providers.pi.enabled 未开启，未探测 CLI", models: [] });
  }
  const key = command.join(" "), now = options.now ?? Date.now();
  if (cache && cache.key === key && !options.force && now - cache.at < PROBE_TTL_MS) {
    return Promise.resolve(cache.catalog);
  }
  const running = inflight.get(key);
  if (running && !options.force) return running;

  const task = (async (): Promise<PiCatalog> => {
    let catalog: PiCatalog;
    try {
      if (!command.length || !command[0]) throw new Error("命令为空");
      const spawnEnv = options.env ?? process.env;
      const proc = Bun.spawn(resolveSpawnCommand([...command, "--list-models"], { env: spawnEnv }), {
        env: spawnEnv,
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const timer = setTimeout(() => { killProcessByTimeout(proc); }, PROBE_TIMEOUT_MS);
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
        new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
        proc.exited,
      ]).finally(() => clearTimeout(timer));
      if (code !== 0) throw new Error(`退出码 ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 120)}` : ""}`);
      const models = parsePiModelsOutput(stdout);
      if (!models.length) throw new Error("pi --list-models 未返回可解析型号");
      catalog = { source: "cli-models", models };
    } catch (error) {
      catalog = { source: "unavailable", reason: error instanceof Error ? error.message : String(error), models: [] };
    }
    cache = { key, at: now, catalog };
    return catalog;
  })().finally(() => { if (inflight.get(key) === task) inflight.delete(key); });

  inflight.set(key, task);
  return task;
}

export function resetPiCatalogCache(): void {
  cache = undefined;
  inflight.clear();
}

export function currentPiModel(slug: string | undefined, catalog: PiCatalog = currentPiCatalog()): PiModelEntry | undefined {
  if (!slug) return undefined;
  return catalog.models.find((m) => m.slug === slug);
}

/** 校验 pi 的 model × effort 组合：
 *  - 未传 effort 恒通过；
 *  - 无论是否传 model，effort 必须在 PI_EFFORTS（off..max）内；
 *  - 若当前缓存的目录里已知该模型 `thinking === false`，仅放行 `off`。 */
export function isPiModelEffortPair(
  model: string | undefined,
  effort: string | undefined,
  catalog: PiCatalog = currentPiCatalog(),
): boolean {
  if (effort === undefined) return true;
  if (!isPiEffort(effort)) return false;
  if (model) {
    const entry = currentPiModel(model, catalog);
    if (entry && entry.thinking === false && effort !== "off") return false;
  }
  return true;
}

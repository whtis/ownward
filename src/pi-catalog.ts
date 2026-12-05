// pi 的模型目录：唯一真相是 `pi --list-models` 自己（六列 TSV 风格，本机 v1.7.0 实测）：
//   provider             model                                              context  max-out  thinking  images
//   magpie               auto/gpt-5.6-sol                                  1.1M     128K     yes       yes
//   cc-switch-deep-seek  deepseek-flash                                     1M       384K     yes       no
// --model 要的是 `provider/model` 拼起来的那个 id（实测：`--model "magpie/auto/gpt-5.6-sol"`），
// 所以 slug 就是拼接结果。内置快照只做兜底（这台机器没装 pi / 探测失败时用），内容是一次真实输出。
import { isPiEffort, PI_EFFORTS, type PiEffort } from "./session-options.ts";

export { PI_EFFORTS, isPiEffort, type PiEffort };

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
  /** cli-models = 探测到了真实 CLI 输出；builtin = 兜底快照（reason 说明为什么）；disabled = providers.pi.enabled 没开 */
  source: "cli-models" | "builtin" | "disabled";
  reason?: string;
  models: readonly PiModelEntry[];
}

const PROBE_TTL_MS = 6 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 15_000;
/** 型号字符集跟 Ownward 的 model 正则（contract / web / Runner 共同口径）一致：
 *  本机 `pi --list-models` 里像 `cursor/grok-4.7@256k` 这种带 @ 的型号会被这里跳过——
 *  它在 Ownward 侧本来也选不了（同一道正则不放行 @），出现假选项反而更糟。 */
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

/** 2026-12-03 本机 `pi --list-models` 的真实快照（只收常用几家，兜底够用就行，别手工追新） */
export const BUILTIN_PI_MODELS: readonly PiModelEntry[] = Object.freeze([
  entry("magpie", "auto/auto", 200_000, 24_000, false, true),
  entry("magpie", "auto/claude-opus-5-5", 1_000_000, 128_000, true, true),
  entry("magpie", "auto/claude-sonnet-5-5", 1_000_000, 128_000, true, true),
  entry("magpie", "auto/gpt-5.6-sol", 1_100_000, 128_000, true, true),
  entry("magpie", "auto/gpt-6-astra", 1_100_000, 128_000, true, true),
  entry("magpie", "auto/glm-5.3", 1_000_000, 262_100, true, true),
  entry("cc-switch-deep-seek", "deepseek-v4-pro", 1_000_000, 384_000, true, false),
]);

function entry(provider: string, model: string, contextTokens: number, maxOutputTokens: number, thinking: boolean, images: boolean): PiModelEntry {
  return Object.freeze({ slug: `${provider}/${model}`, provider, model, displayName: model, contextTokens, maxOutputTokens, thinking, images });
}

/** "1M" / "1.0M" / "131.1K" / "384K" → token 数；认不出回 0（不猜） */
export function parsePiTokenCount(value: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([KMG])?$/i.exec(value.trim());
  if (!m) return 0;
  const n = Number(m[1]), unit = (m[2] || "").toUpperCase();
  const scale = unit === "K" ? 1_000 : unit === "M" ? 1_000_000 : unit === "G" ? 1_000_000_000 : 1;
  const result = Math.round(n * scale);
  return Number.isSafeInteger(result) && result > 0 ? result : 0;
}

/** 解析 `pi --list-models` 输出。列之间是 2+ 空格对齐（值本身不出空格），
 *  认不出六列的行（表头、新列、截断）整行跳过——目录里少一条型号比多一条假型号安全。 */
export function parsePiModelsOutput(output: string): PiModelEntry[] {
  const models: PiModelEntry[] = [], seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^(?:yes|no)$/i.test(line.split(/\s{2,}/).at(-1) || "")) continue;      // 表头 / 空行：最后一列不是 yes/no
    const cols = line.split(/\s{2,}/);
    if (cols.length !== 6) continue;
    const [provider, model, context, maxOut, thinking, images] = cols as [string, string, string, string, string, string];
    if (!SLUG_RE.test(provider) || !SLUG_RE.test(model)) continue;
    const slug = `${provider}/${model}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    models.push(Object.freeze({
      slug, provider, model, displayName: model,
      contextTokens: parsePiTokenCount(context), maxOutputTokens: parsePiTokenCount(maxOut),
      thinking: thinking.toLowerCase() === "yes", images: images.toLowerCase() === "yes",
    }));
  }
  return models;
}

interface CacheEntry { key: string; at: number; catalog: PiCatalog }
let cache: CacheEntry | undefined;
const inflight = new Map<string, Promise<PiCatalog>>();

export function currentPiCatalog(): PiCatalog { return cache?.catalog ?? { source: "builtin", models: BUILTIN_PI_MODELS }; }

/** 探测 `pi --list-models`（只在 providers.pi.enabled === true 时调用）。结果含内置快照兜底，永不抛 */
export function probePiCatalog(command: readonly string[], options: { enabled?: boolean; now?: number; env?: Record<string, string | undefined>; force?: boolean } = {}): Promise<PiCatalog> {
  if (options.enabled !== true) return Promise.resolve({ source: "disabled", reason: "providers.pi.enabled 未开启，未探测 CLI", models: BUILTIN_PI_MODELS });
  const key = command.join(" "), now = options.now ?? Date.now();
  if (cache && cache.key === key && !options.force && now - cache.at < PROBE_TTL_MS) return Promise.resolve(cache.catalog);
  const running = inflight.get(key);
  if (running && !options.force) return running;

  const task = (async (): Promise<PiCatalog> => {
    let catalog: PiCatalog;
    try {
      if (!command.length || !command[0]) throw new Error("命令为空");
      const proc = Bun.spawn([...command, "--list-models"], { env: options.env ?? process.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
      const timer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch { /* 已经退了 */ } }, PROBE_TIMEOUT_MS);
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
      catalog = { source: "builtin", reason: error instanceof Error ? error.message : String(error), models: BUILTIN_PI_MODELS };
    }
    cache = { key, at: now, catalog };
    return catalog;
  })().finally(() => { if (inflight.get(key) === task) inflight.delete(key); });

  inflight.set(key, task);
  return task;
}

/** 探测结果重置（测试用） */
export function resetPiCatalogForTest(): void { cache = undefined; inflight.clear(); }

export function currentPiModel(slug: string | undefined): PiModelEntry | undefined {
  if (!slug) return undefined;
  return currentPiCatalog().models.find((m) => m.slug === slug) ?? BUILTIN_PI_MODELS.find((m) => m.slug === slug);
}
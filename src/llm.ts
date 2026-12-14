// 决策引擎封装：一次推理 → 严格 JSON。
// engine=claude（默认）：claude -p，吃 Claude 订阅；engine=codex：codex exec，吃 ChatGPT 订阅；
// engine=codebuddy：CodeBuddy Code（Claude Code 协议克隆，旗标同款），吃腾讯网关额度。
// 备用引擎由 llm.fallbackEngine 指定（false/"off" = 不降级）；没配时 claude 默认降级到 codebuddy（2026-11-08 用户拍板：codex 不再作兜底）。
// 规则上下文（prompts/）通过 system prompt 显式注入，不依赖 CLI 的文件发现：
//   prompts/owner.md（gitignored，install.sh 生成的个人画像）+ prompts/decision-rules.md（通用规则）。
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { probeInstalledClis, resolveCliBinary, type CliProbeSnapshot } from "./config/cli-probe.ts";
import { notify } from "./notify.ts";
import { CONFIG_ROOT, ROOT, cfg, log, run, updateState } from "./util.ts";

export const LLM_ENGINES = ["claude", "codex", "codebuddy", "agy"] as const;
export type LlmEngine = typeof LLM_ENGINES[number];
export interface ProviderResult { value: any | null; error?: string }
const FAILOVER_NOTICE_COOLDOWN_MS = 6 * 3600_000;

/** 订阅额度用完的各种说法。限定词只认时间 / 周期 / 用量类：Claude 实际会说 "hit your limit" / "hit your weekly limit" /
 *  "hit your 5-hour limit"（2026-10-20 起生产 38 次全是最后这种，旧正则只认前两种，一次都没切到 codex）。
 *  不能放成「任意词 + limit」：context / output token / max turns / file size / recursion limit 都不是额度，
 *  切引擎救不了，还会把「额度已耗尽」写进推送；requests-per-minute 归频率受限。 */
const QUOTA_QUALIFIER = String.raw`(?:\d+-hour|hourly|daily|weekly|monthly|session|usage)`;
const QUOTA_EXHAUSTED = new RegExp(String.raw`(quota|usage limit|(?:hit|reached) (?:your |the )?(?:${QUOTA_QUALIFIER} ){0,2}limit\b)`, "i");
const RATE_LIMITED = /(rate.?limit|too many requests|requests?[- ]per[- ](?:minute|second|hour)|\b429\b)/i;

export function isFailoverEligible(error: string): boolean {
  return QUOTA_EXHAUSTED.test(error) || RATE_LIMITED.test(error) || /(authentication|unauthorized|not logged in|(?:run|use) \/login|login required|overload|unavailable|capacity|timed? out|command not found|\b(?:401|429|529)\b)/i.test(error);
}

export function safeProviderReason(error: string): string {
  if (QUOTA_EXHAUSTED.test(error)) return "额度已耗尽";
  if (RATE_LIMITED.test(error)) return "请求频率受限";
  if (/(authentication|unauthorized|not logged in|(?:run|use) \/login|login required|\b401\b)/i.test(error)) return "登录认证失效";
  if (/(timed? out)/i.test(error)) return "请求超时";
  if (/(command not found)/i.test(error)) return "命令不可用";
  return "服务暂不可用";
}

export function shouldNotifyFailover(previous: any, now: number, cooldownMs = FAILOVER_NOTICE_COOLDOWN_MS): boolean {
  const last = Date.parse(previous?.lastNotifiedAt || "");
  return !Number.isFinite(last) || now - last >= cooldownMs;
}

export async function reportFailover(state: "fallback" | "failed", primary: LlmEngine, fallback: LlmEngine, rawError: string, deps: {
  update?: typeof updateState; send?: typeof notify; now?: () => number; cooldownMs?: number;
} = {}) {
  const update = deps.update || updateState, send = deps.send || notify, now = deps.now?.() ?? Date.now();
  const detail = safeProviderReason(rawError);
  let shouldNotify = false;
  try {
    update((s) => {
      shouldNotify = shouldNotifyFailover({ lastNotifiedAt: s.llmFailoverLastNotifiedAt }, now, deps.cooldownMs);
      if (shouldNotify) s.llmFailoverLastNotifiedAt = new Date(now).toISOString();
      s.llmFailoverNotice = {
        state, primary, fallback, detail, at: new Date(now).toISOString(),
      };
    });
  } catch (e) { log(`llm failover state unavailable: ${e}`); shouldNotify = true; }
  if (!shouldNotify) return;
  const text = state === "fallback"
    ? `⚠️ 后台 AI 已自动从 ${primary} 切换到 ${fallback}\n原因：${detail}`
    : `🚨 后台 AI 摘要不可用：${primary} 与 ${fallback} 均失败\n待收尾任务会自动退避重试，不会丢失。`;
  try { await send(text, { source: "system" }); } catch (e) { log(`llm failover notification unavailable: ${e}`); }
}

function clearFailoverNotice() {
  try { updateState((s) => { delete s.llmFailoverNotice; }); }
  catch (e) { log(`llm failover recovery state unavailable: ${e}`); }
}

export async function runWithFailover(
  primary: LlmEngine,
  fallback: LlmEngine | null,
  invoke: (engine: LlmEngine) => Promise<ProviderResult>,
  report = reportFailover,
  clear = clearFailoverNotice,
  /** 只在「最终没拿到结果」时触发：降级成功不算失败，不该把熔断器拉闸。
   *  调用方（心跳 / 周期职责）拿原始错误去分类，确定性错误首次即断、瞬时错误才退避重试。 */
  onFailure?: (raw: string) => void,
): Promise<any | null> {
  const observe = (raw: string) => {
    try { onFailure?.(raw || "unknown provider failure"); }
    catch (e) { log(`llm breaker observer failed: ${e}`); }
  };
  const first = await invoke(primary);
  if (first.value !== null) {
    try { clear(); } catch (e) { log(`llm failover recovery observer failed: ${e}`); }
    return first.value;
  }
  if (!fallback || !isFailoverEligible(first.error || "")) { observe(first.error || ""); return null; }
  const second = await invoke(fallback);
  const reason = safeProviderReason(first.error || "");
  log(second.value !== null ? `llm failover: ${primary} → ${fallback}（${reason}）` : `llm failover: ${primary} → ${fallback} 也失败（${primary}：${reason}）`);
  try { await report(second.value !== null ? "fallback" : "failed", primary, fallback, first.error || "unknown provider failure"); }
  catch (e) { log(`llm failover observer failed: ${e}`); }
  if (second.value === null) observe(first.error || "");
  return second.value;
}

const rules = () => {
  let owner = "";
  try { owner = readFileSync(join(CONFIG_ROOT, "prompts", "owner.md"), "utf8").trim(); } catch { /* 没配就纯规则 */ }
  const base = readFileSync(join(ROOT, "prompts", "decision-rules.md"), "utf8");
  return owner ? `${owner}\n\n${base}` : base;
};

/** 备用引擎：false / "off" = 不降级；未显式配置时默认不降级（V4 移除腾讯 codebuddy 硬编码兜底，避免冷启动误报警） */
export function fallbackEngineOf(_engine: LlmEngine, configured: unknown): LlmEngine | null {
  if (!configured || configured === false || configured === "off") return null;
  return configured as LlmEngine;
}

type LlmProbeLike = Pick<CliProbeSnapshot, "agy" | "claude" | "codex"> & {
  codebuddy?: { installed: boolean; bin?: string | null };
  recommendedProvider?: string;
};

function isLlmCliInstalled(engine: LlmEngine, probe: LlmProbeLike): boolean {
  if (engine === "claude") return probe.claude.installed;
  if (engine === "codex") return probe.codex.installed;
  if (engine === "agy") return probe.agy.installed;
  if (engine === "codebuddy") return probe.codebuddy ? probe.codebuddy.installed : false;
  return false;
}

/** 解析后台辅助推理（triage/heartbeat/摘要等）实际可用的 CLI：
 *  优先用显式/配置的 llm.engine；若本机未装该 CLI，自动回退到已安装的 CLI（activeEngine / dispatch.defaults / codex / agy / codebuddy）；
 *  若一台新机器尚未装任何 CLI，返回 null 以优雅跳过而不抛异常或误触永久熔断。 */
export function resolveLlmEngine(
  config: Record<string, any> = cfg,
  probe: LlmProbeLike = probeInstalledClis({ config }),
  explicitEngine?: LlmEngine,
): LlmEngine | null {
  const valid = (v: unknown): v is LlmEngine => v === "claude" || v === "codex" || v === "codebuddy" || v === "agy";
  if (explicitEngine && isLlmCliInstalled(explicitEngine, probe)) return explicitEngine;
  const configured = valid(config?.llm?.engine) ? config.llm.engine : "claude";
  if (isLlmCliInstalled(configured, probe)) return configured;

  for (const preferred of [config?.activeEngine?.provider, config?.dispatch?.defaults?.provider, probe.recommendedProvider]) {
    if (valid(preferred) && isLlmCliInstalled(preferred, probe)) return preferred;
  }
  for (const candidate of ["codex", "agy", "codebuddy", "claude"] as const) {
    if (isLlmCliInstalled(candidate, probe)) return candidate;
  }
  return null;
}

/** opts.timeoutMs：默认 3 分钟够日报/周报；月度复盘这种十万字素材的长稿要给更久，由调用方按素材量决定。
 *  opts.model：仅对对应主引擎生效的型号覆盖（小而频繁的判断类活用轻量型号，别占决策模型的额度）；备用引擎或自动降级到的另一家 CLI 型号体系不同，不透传它 */
export async function llmJson(prompt: string, opts: { timeoutMs?: number; quiet?: boolean; model?: string; engine?: LlmEngine;
  /** 只给测试：替换 reportFailover 的状态写入 / 通知，断言切换后确实留了 notice 并推送 */
  failoverDeps?: Parameters<typeof reportFailover>[4];
  /** 最终失败时拿到 provider 原始错误：调用方据此做熔断分类（降级成功不触发） */
  onFailure?: (raw: string) => void } = {}): Promise<any | null> {
  const probe = probeInstalledClis({ config: cfg });
  const engine = resolveLlmEngine(cfg, probe, opts.engine);
  if (!engine) {
    log("llm skipped: no CLI installed (install agy, claude, or codex)");
    return null;
  }
  const configuredEngine: LlmEngine = (LLM_ENGINES as readonly string[]).includes(cfg.llm?.engine) ? cfg.llm.engine : "claude";
  const modelOwner: LlmEngine = opts.engine ?? configuredEngine;
  const rawFallback = fallbackEngineOf(engine, cfg.llm?.fallbackEngine);
  const fallback = rawFallback && rawFallback !== engine && isLlmCliInstalled(rawFallback, probe) ? rawFallback : null;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return runWithFailover(
    engine,
    fallback,
    (provider) => queryProviderJson(provider, prompt, { timeoutMs, model: provider === engine && provider === modelOwner ? opts.model : undefined }),
    opts.quiet ? async () => {} : (state, primary, fb, error) => reportFailover(state, primary, fb, error, opts.failoverDeps),
    opts.quiet ? () => {} : clearFailoverNotice,
    opts.onFailure,
  );
}

export async function queryProviderJson(
  provider: LlmEngine,
  prompt: string,
  opts: { timeoutMs?: number; model?: string; effort?: string } = {}
): Promise<ProviderResult> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  if (provider === "codex") return viaCodex(prompt, timeoutMs, opts.model, opts.effort);
  if (provider === "codebuddy") return viaCodebuddy(prompt, timeoutMs, opts.model, opts.effort);
  if (provider === "agy") return viaAgy(prompt, timeoutMs, opts.model, opts.effort);
  return viaClaude(prompt, timeoutMs, opts.model, opts.effort);
}

/** run() 超时只给 code=124、stderr 为空；不补一句 "timed out" 的话 isFailoverEligible 判不出来，备用引擎永远不接手。
 *  stdout 和 stderr 都要带上：claude -p 的限额原话在 stdout，stderr 只要有一行无关警告，旧写法 `stderr || stdout`
 *  就把原话整个丢了。stdout 放前面、各自截尾，stderr 再长也挤不掉 stdout 的结尾。 */
export function providerError(r: { code: number; stdout: string; stderr: string }): string {
  if (r.code === 124) return "timed out";
  return [r.stdout.trim().slice(-500), r.stderr.trim().slice(-500)].filter(Boolean).join("\n");
}

async function viaClaude(prompt: string, timeoutMs: number, model?: string, effort?: string): Promise<ProviderResult> {
  const args = [
    "-p", prompt,
    "--model", model || cfg.llm?.claudeModel || "haiku",
    "--max-turns", "3",            // 留一点余量；工具已全禁，正常一轮就出结果
    "--disallowedTools", "Bash", "Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "TodoWrite", "NotebookEdit",
    "--output-format", "text",
    "--append-system-prompt",
    rules() + "\n\n不要使用任何工具。最终回复必须是且只能是一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。",
  ];
  if (effort) args.push("--effort", effort);
  const rawBin = cfg.llm?.claudeBin || "claude";
  const bin = resolveCliBinary(rawBin) || rawBin;
  const r = await run([bin, ...args], {
    timeoutMs,
    cwd: ROOT,
    env: { DISABLE_OMC: "1" },     // 关掉用户级 OMC hooks，避免注入编排指令
  });
  if (r.code !== 0) {
    const error = providerError(r);
    log(`claude -p failed (${r.code}): ${error}`);
    return { value: null, error };
  }
  return { value: parseJson(r.stdout) };
}

/** CodeBuddy 的 CLI 是 Claude Code 克隆，-p/--model/--disallowedTools/--output-format/--append-system-prompt
 *  全部同款，所以参数照搬 viaClaude。唯一不能共用的是型号名——两家型号体系完全不同
 *  （codebuddy 是 glm/kimi/hunyuan 那一套），所以 claudeModel 绝不能顺手复用：没配 codebuddyModel
 *  就不给 --model，让 CLI 用它自己的默认，比传一个它不认识的名字直接报错强。 */
async function viaCodebuddy(prompt: string, timeoutMs: number, model?: string, effort?: string): Promise<ProviderResult> {
  const args = ["-p", prompt];
  if (model || cfg.llm?.codebuddyModel) args.push("--model", model || cfg.llm.codebuddyModel);
  if (effort) args.push("--effort", effort);
  args.push(
    "--max-turns", "3",
    "--disallowedTools", "Bash", "Edit", "Write", "Read", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "TodoWrite", "NotebookEdit",
    "--output-format", "text",
    "--append-system-prompt",
    rules() + "\n\n不要使用任何工具。最终回复必须是且只能是一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。",
  );
  const rawBin = cfg.llm?.codebuddyBin || "codebuddy";
  const bin = resolveCliBinary(rawBin) || rawBin;
  const r = await run([bin, ...args], {
    timeoutMs,
    cwd: ROOT,
    env: { DISABLE_OMC: "1" },
  });
  if (r.code !== 0) {
    const error = providerError(r);
    log(`codebuddy -p failed (${r.code}): ${error}`);
    return { value: null, error };
  }
  return { value: parseJson(r.stdout) };
}

async function viaCodex(prompt: string, timeoutMs: number, model?: string, effort?: string): Promise<ProviderResult> {
  const dir = mkdtempSync(join(tmpdir(), "ownward-llm-"));
  const outFile = join(dir, "last.txt");
  const args = [
    "exec", "--sandbox", "read-only", "--skip-git-repo-check",
    "-c", `model_reasoning_effort=${JSON.stringify(effort || "medium")}`,
    "-C", ROOT, "--output-last-message", outFile,
  ];
  if (model || cfg.llm?.codexModel) args.push("-m", model || cfg.llm.codexModel);
  args.push(prompt);
  try {
    const rawBin = cfg.llm?.codexBin || "codex";
    const bin = resolveCliBinary(rawBin) || rawBin;
    const r = await run([bin, ...args], { timeoutMs, input: "" });
    if (r.code !== 0) {
      const error = providerError(r);
      log(`codex exec failed (${r.code}): ${error}`);
      return { value: null, error };
    }
    let text = "";
    try { text = readFileSync(outFile, "utf8"); } catch { text = r.stdout; }
    return { value: parseJson(text) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function viaAgy(prompt: string, timeoutMs: number, model?: string, effort?: string): Promise<ProviderResult> {
  const fullPrompt = [
    rules(),
    "",
    "不要使用任何工具，不要修改任何文件。最终回复必须是且只能是一个 JSON 对象，不要 markdown 代码块，不要任何解释文字。",
    "",
    prompt,
  ].join("\n");
  const configuredCmd = cfg.providers?.agy?.command;
  const rawBin = (Array.isArray(configuredCmd) && typeof configuredCmd[0] === "string" && configuredCmd[0].trim())
    ? configuredCmd[0].trim()
    : (cfg.llm?.agyBin || "agy");
  const bin = resolveCliBinary(rawBin) || rawBin;
  const args = ["-p", fullPrompt, "--output-format", "text", "--disable-slash-commands", "--sandbox"];
  if (model || cfg.llm?.agyModel) args.push("--model", model || cfg.llm.agyModel);
  if (effort) args.push("--effort", effort);
  const r = await run([bin, ...args], { timeoutMs, cwd: ROOT, input: "" });
  if (r.code !== 0) {
    const error = providerError(r);
    log(`agy -p failed (${r.code}): ${error}`);
    return { value: null, error };
  }
  return { value: parseJson(r.stdout) };
}

/** 模型输出 → JSON 对象。先按「第一个 { 到最后一个 }」整段解析；不行再做一次**无损**修复（repairJsonLossless）重试；
 *  仍失败返回 null，并把原文前 200 字记进日志——生产里 3 次 "Expected ']'" 当时没留原文，事后查不了。
 *  null 是下游的重试信号（triage 靠 !res 把批次放回队列，守则 10「至少一次」）：被截断的输出宁可 null 也不能拼成一个缺了数据的对象。 */
export function parseJson(text: string): any | null {
  const stripped = text.replace(/```(?:json)?/g, "").trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0) {
    log(`llm output not JSON: ${stripped.slice(0, 200)}`);
    return null;
  }
  let firstError: unknown = null;
  if (end > start) {
    try { return JSON.parse(stripped.slice(start, end + 1)); } catch (e) { firstError = e; }
  }
  // 顶层是数组（或别的东西开头的 JSON）就不从里面抠第一个对象出来用
  const repaired = stripped.startsWith("[") ? null : repairJsonLossless(stripped.slice(start));
  if (repaired !== null) {
    try {
      const value = JSON.parse(repaired);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        log(`llm JSON repaired: ${firstError ?? "no closing brace"}（原文 ${stripped.length} 字）`);
        return value;
      }
    } catch { /* 修不好就照旧报错 */ }
  }
  log(`llm JSON parse error: ${firstError ?? "no closing brace"}；原文前 200 字：${JSON.stringify(stripped.slice(0, 200))}`);
  return null;
}

/** 只做不丢信息的修复：去掉闭合符前的悬空逗号；顶层对象闭合后截掉多余的说明文字。
 *  没闭合（被截断）、括号对不上、闭合后还跟着另一个对象 / 数组——一律返回 null。不截字符串、不截数字、不补括号：
 *  那些都会把丢了数据的输出伪装成完整结果（`{"score": 8` 可能原本是 85）。 */
export function repairJsonLossless(text: string): string | null {
  const stack: string[] = [];
  let out = "", inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === "{" || c === "[") { stack.push(c === "{" ? "}" : "]"); out += c; continue; }
    if (c === "}" || c === "]") {
      if (stack.pop() !== c) return null;
      out = out.replace(/,\s*$/, "") + c;
      if (!stack.length) return /[{[]/.test(text.slice(i + 1)) ? null : out;
      continue;
    }
    out += c;
  }
  return null;
}

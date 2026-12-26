// 只调用原版 agy 的只读子命令。登录、刷新令牌都由 CLI 管理。禁止回退到提示词或私有接口。
import { basename } from "node:path";
import { killProcessTree } from "./process-tree.ts";
import { resolveSpawnCommand } from "./spawn-command.ts";
import type { UsageWindow } from "./provider-usage.ts";

type Status = "ok" | "disabled" | "unsupported" | "sign_in" | "unavailable" | "rate_limited" | "failed";
type AgyWindow = UsageWindow & { group: "Gemini" | "Claude/GPT" };
export interface AgyUsage { status: Status; windows: AgyWindow[]; fetchedAt: string }
type Result = Pick<AgyUsage, "status" | "windows">;
type Config = { enabled?: boolean; command?: unknown };
type Output = { code: number; stdout: string; stderr: string };
const empty = (status: Status): Result => ({ status, windows: [] });
const MINUTE = 60_000;

// CLI 错误可能含邮箱、登录链接、路径。只映射固定状态，不记录、不透传。
function failure(message: string): Result {
  if (/\b429\b|rate.?limit|too many requests|resource_exhausted/i.test(message)) return empty("rate_limited");
  if (/please sign in|not (?:signed|logged) in|unauthenticated|not authenticated|agy login|authentication required|\b401\b/i.test(message)) return empty("sign_in");
  if (/api key|unknown (?:flag|command)|unexpected argument|not supported/i.test(message)) return empty("unsupported");
  return empty("failed");
}

export function parseAgyUsage(output: Output, now = Date.now()): Result {
  const failed = () => failure(output.stderr + "\n" + output.stdout);
  if (output.code !== 0) return failed();
  let data;
  try { data = JSON.parse(output.stdout); } catch { return failed(); }
  if (data?.status !== "SUCCESS") return failed();
  const groups = data.command?.data?.groups;
  if (data.command?.name !== "usage" || !Array.isArray(groups)) return empty("unavailable");

  const windows: AgyWindow[] = [];
  for (const entry of groups) {
    // 只允许确认过的分组和窗口。账户说明、原始名称、response 及用量统计均不得混入额度。
    if (typeof entry?.name !== "string") continue;
    const group = /^Gemini(?: Models)?$/i.test(entry?.name) ? "Gemini"
      : /^Claude (?:and|&) GPT(?: Models)?$/i.test(entry?.name) ? "Claude/GPT" : null;
    if (!group || !Array.isArray(entry.buckets)) continue;
    for (const b of entry.buckets) {
      const remaining = b?.remaining_fraction;
      if (b?.disabled || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const seconds = b.window === "5h" ? 18_000 : b.window === "weekly" ? 604_800 : 0;
      if (!seconds || windows.some(w => w.group === group && w.seconds === seconds)) continue;
      const reset = typeof b.reset_time === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(b.reset_time)
        ? Date.parse(b.reset_time) : NaN;
      if (reset > 0 && reset <= now) continue; // 1970 占位或缺失表示尚无重置时间
      const percent = (1 - remaining) * 100;
      windows.push({
        group, seconds, label: seconds === 18_000 ? "5h" : "周", percent,
        ...(reset > now ? { resetsAt: new Date(reset).toISOString() } : {}),
      });
    }
  }
  windows.sort((a, b) => a.group === b.group ? a.seconds - b.seconds : a.group === "Gemini" ? -1 : 1);
  return { status: windows.length ? "ok" : "unavailable", windows };
}

async function boundedText(stream: ReadableStream<Uint8Array>, max: number) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      if ((max -= value.byteLength) < 0) throw new Error("agy output too large");
      text += decoder.decode(value, { stream: true });
    }
  } finally { reader.releaseLock(); }
}

async function run(args: string[], timeout: number): Promise<Output> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(ANTIGRAVITY_|CLAUDE_CODE_|CODEBUDDY_|OWNWARD_)/.test(key)) delete env[key];
  const proc = Bun.spawn(resolveSpawnCommand(args, { env }), { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout>;
  try {
    const [code, stdout, stderr] = await Promise.race([
      Promise.all([proc.exited, boundedText(proc.stdout, 256 * 1024), boundedText(proc.stderr, 32 * 1024)]),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("agy timeout")), timeout); }),
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    if (proc.exitCode === null) void killProcessTree(proc);
    throw error;
  } finally { clearTimeout(timer); }
}

async function probe(bin: string, execute: typeof run, now: () => number): Promise<Result> {
  try {
    // 旧版可能把不认识的子命令当作对话，先确认版本。
    const version = await execute([bin, "--version"], 4_000);
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.stdout.trim());
    if (version.code !== 0 || !match) return empty("unsupported");
    const [, major, minor, patch] = match.map(Number);
    if (major < 1 || (major === 1 && (minor < 5 || (minor === 5 && patch < 22)))) return empty("unsupported");
    return parseAgyUsage(await execute([bin, "usage", "--json"], 15_000), now());
  } catch { return empty("failed"); }
}

// 按需读，多个客户端共用在途请求。失败替换旧值；到重置点立即作废该窗口，不提前突破限频。
export function createAgyUsageReader(execute = run, now = Date.now) {
  let current: { bin: string; expires: number; value: Promise<AgyUsage> } | undefined;
  return async (config?: Config): Promise<AgyUsage> => {
    const stamp = (r: Result) => ({ ...r, fetchedAt: new Date(now()).toISOString() });
    if (config?.enabled !== true) { current = undefined; return stamp(empty("disabled")); }
    const command = config.command ?? ["agy"];
    if (!Array.isArray(command) || command.length !== 1 || typeof command[0] !== "string" || !/^agy(?:\.exe)?$/i.test(basename(command[0]))) {
      current = undefined;
      return stamp(empty("unsupported"));
    }
    const bin = command[0];
    if (!current || current.bin !== bin || now() >= current.expires) {
      const value = probe(bin, execute, now).then(result => {
        const minutes = result.status === "rate_limited" ? 15 : result.status === "failed" ? 1 : 5;
        if (current?.value === value) current.expires = now() + minutes * MINUTE;
        return stamp(result);
      });
      current = { bin, expires: Infinity, value };
    }
    const pending = current;
    const result = await pending.value;
    if (pending !== current) return stamp(empty("unavailable"));
    if (result.status !== "ok") return result;
    const windows = result.windows.filter(w => !w.resetsAt || Date.parse(w.resetsAt) > now());
    return { ...result, windows, status: windows.length ? "ok" : "unavailable" };
  };
}

export const agyUsage = createAgyUsageReader();

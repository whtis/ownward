import { signalProcessTree } from "../../process-tree.ts";
import { readEnvPath, resolveSpawnCommand } from "../../spawn-command.ts";

export type EffortFlag = "--effort" | "--config";
const cache = new Map<string, { until: number; flag: Promise<EffortFlag> }>();

/** 只探测 exec 父命令，不带输入或线程。不能靠重试实际任务来判断版本。 */
export function codexEffortFlag(command: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<EffortFlag> {
  const argv = resolveSpawnCommand([...command, "exec", "--help"], { env });
  const key = JSON.stringify([argv, readEnvPath(env), cwd]);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.until > now) return hit.flag;
  for (const [id, entry] of cache) if (entry.until <= now) cache.delete(id);
  const flag = probe().catch(() => {
    cache.delete(key);
    return "--config" as const;
  });
  cache.set(key, { flag, until: now + 5 * 60_000 });
  return flag;

  async function probe(): Promise<EffortFlag> {
    const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
    // 包装脚本可能先退出，子进程仍持有管道。超时直接回退，不等待 EOF。
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        signalProcessTree(proc, "SIGKILL");
        reject(new Error("Codex exec 帮助超时"));
      }, 2_000);
    });
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const [out, err, code] = await Promise.race([output, timeout]).finally(() => clearTimeout(timer));
    const help = out + "\n" + err;
    if (code !== 0 || !help.trim()) throw new Error("Codex exec 帮助不可用");
    return /^[ \t]*--effort[ \t]+<level>/im.test(help) ? "--effort" : "--config";
  }
}

export function codexEffortArgs(effort: string | undefined, flag: EffortFlag = "--effort"): string[] {
  if (!effort) return [];
  return [flag, flag === "--effort" ? effort : `model_reasoning_effort=${JSON.stringify(effort)}`];
}

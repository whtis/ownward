import { existsSync } from "fs";
import { join, win32 } from "path";

export function resolveTaskkillBin(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  const candidate = platform === "win32" || /^[A-Za-z]:[\\/]/.test(sysRoot)
    ? win32.join(sysRoot, "System32", "taskkill.exe")
    : join(sysRoot, "System32", "taskkill.exe");
  try {
    if (platform === "win32" && existsSync(candidate)) return candidate;
  } catch {}
  return "taskkill.exe";
}

export function buildTaskkillArgs(pid: number, force: boolean): string[] {
  return force
    ? ["/PID", String(pid), "/T", "/F"]
    : ["/PID", String(pid), "/T"];
}

export function descendantPidsPosix(root: number): number[] {
  try {
    const out = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    const children = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid && ppid) (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
    }
    const found = new Set<number>(), stack = [root];
    while (stack.length) {
      for (const child of children.get(stack.pop()!) ?? []) {
        if (child !== root && !found.has(child)) {
          found.add(child);
          stack.push(child);
        }
      }
    }
    return [...found];
  } catch {
    return [];
  }
}

/**
 * 杀 CLI 连同它的整棵子孙进程树。
 * - POSIX：先用 `ps` 拍下子孙 PID 快照，再对根与全部子孙发 SIGKILL，防子进程被 PID 1 收养泄漏；
 * - Windows：`taskkill /PID <pid> /T /F` 原生按父子关系递归终止整棵进程树，释放工作目录文件句柄。
 */
export async function killProcessTree(proc: Bun.Subprocess): Promise<void> {
  if (process.platform === "win32") {
    const pid = proc.pid;
    if (pid && proc.exitCode === null) {
      try {
        const killer = Bun.spawn([resolveTaskkillBin(), ...buildTaskkillArgs(pid, true)], {
          stdout: "ignore",
          stderr: "ignore",
        });
        await killer.exited.catch(() => -1);
      } catch {}
    }
    if (proc.exitCode === null) {
      try { proc.kill(); } catch {}
    }
    await proc.exited.catch(() => -1);
    return;
  }

  const descendants = descendantPidsPosix(proc.pid);
  try { proc.kill("SIGKILL"); } catch {}
  for (const pid of descendants) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  await proc.exited.catch(() => -1);
}

/** 保持既有导出名兼容（claude-code / agy adapter 及单测直接引用） */
export const killTree = killProcessTree;

/**
 * 向单轮进程（如 codex / pi）及其子进程树发送中断或强杀信号：
 * - POSIX：优先打进程组 `-pid`，回退单进程 `proc.kill(signal)`；
 * - Windows：无负 PID 进程组概念，且无窗口后台控制台进程不响应无 `/F` 的 `WM_CLOSE`（taskkill 返回 128），
 *   先尝试不带 `/F` 的优雅关闭，若进程不支持（exitCode !== 0）立即升级为 `/T /F` 终止整棵树。
 */
export function signalProcessTree(proc: Bun.Subprocess | undefined, signal: NodeJS.Signals): boolean {
  const pid = proc?.pid;
  if (!proc || !pid) return false;
  if (process.platform === "win32") {
    const bin = resolveTaskkillBin();
    const forceFirst = signal === "SIGKILL";
    try {
      if (!forceFirst) {
        const soft = Bun.spawnSync([bin, ...buildTaskkillArgs(pid, false)], {
          stdout: "ignore",
          stderr: "ignore",
        });
        if (soft.exitCode === 0) return true;
      }
      const hard = Bun.spawnSync([bin, ...buildTaskkillArgs(pid, true)], {
        stdout: "ignore",
        stderr: "ignore",
      });
      if (hard.exitCode === 0) return true;
    } catch {}
    try {
      proc.kill();
      return true;
    } catch {
      return false;
    }
  }

  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      proc.kill(signal);
      return true;
    } catch {
      return false;
    }
  }
}

/** 短命令探测（--help / models）超时兜底清理 */
export function killProcessByTimeout(proc: Bun.Subprocess | undefined): void {
  if (!proc) return;
  if (process.platform === "win32") {
    const pid = proc.pid;
    if (pid && proc.exitCode === null) {
      try {
        Bun.spawn([resolveTaskkillBin(), ...buildTaskkillArgs(pid, true)], {
          stdout: "ignore",
          stderr: "ignore",
        });
      } catch {}
    }
    try { proc.kill(); } catch {}
    return;
  }
  try { proc.kill("SIGKILL"); } catch {}
}

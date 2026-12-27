import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";
import { writeFileAtomic } from "../fs-durable.ts";
import { checkVersion } from "./git.ts";
import type { ReleaseTarget } from "./release.ts";
import type { Attempt, Outcome } from "./model.ts";

export interface VerifyShellHooks {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  which?: (cmd: string) => string | null;
  exists?: (path: string) => boolean;
}

/** 定位执行 ./verify.sh 的 bash：POSIX 固定 /bin/bash，Windows 定位 Git Bash 并避开 WSL System32\bash.exe。 */
export function resolveVerifyBash(hooks: VerifyShellHooks = {}): string {
  const platform = hooks.platform ?? process.platform;
  if (platform !== "win32") return "/bin/bash";
  const env = hooks.env ?? process.env;
  const which = hooks.which ?? ((cmd: string) => Bun.which(cmd));
  const exists = hooks.exists ?? existsSync;
  const candidates: string[] = [];
  const gitBin = which("git");
  if (gitBin) {
    const parent = win32.dirname(win32.dirname(gitBin));
    const grand = win32.dirname(parent);
    candidates.push(
      win32.join(parent, "bin", "bash.exe"),
      win32.join(parent, "usr", "bin", "bash.exe"),
      win32.join(grand, "bin", "bash.exe"),
      win32.join(grand, "usr", "bin", "bash.exe"),
    );
  }
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  candidates.push(
    win32.join(pf, "Git", "bin", "bash.exe"),
    win32.join(pf, "Git", "usr", "bin", "bash.exe"),
    win32.join(pf86, "Git", "bin", "bash.exe"),
  );
  for (const p of candidates) {
    if (exists(p)) return p;
  }
  const fromPath = which("bash");
  if (fromPath && !/[\\/](?:system32|syswow64|sysnative|windowsapps)[\\/]bash\.exe$/i.test(fromPath) && exists(fromPath)) {
    return fromPath;
  }
  throw new Error("未找到可用的 Git Bash，无法执行 ./verify.sh");
}

function verifyEnv(bashBin: string): Record<string, string> {
  if (process.platform !== "win32") {
    return Object.fromEntries(
      Object.entries(process.env).filter((pair): pair is [string, string] =>
        typeof pair[1] === "string" && /^(?:PATH|HOME|LANG|TMPDIR|USER|SHELL|LC_.*)$/.test(pair[0])),
    );
  }
  const env: Record<string, string> = {};
  let pathKey = "PATH";
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (/^(?:PATH|HOME|USERPROFILE|SYSTEMROOT|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|USER|SHELL|LANG|LC_.*)$/i.test(k)) {
      env[k] = v;
      if (k.toLowerCase() === "path") pathKey = k;
    }
  }
  const bashDir = win32.dirname(bashBin);
  const gitUsrBin = win32.join(win32.dirname(bashDir), "usr", "bin");
  const extra = [bashDir, ...(existsSync(gitUsrBin) ? [gitUsrBin] : [])];
  env[pathKey] = [...extra, ...(env[pathKey] ? [env[pathKey]] : [])].join(";");
  return env;
}

// 只运行仓库既有门禁。命令、cwd 与回执位置均不能从模型回复中指定。
export async function startVerify(root: string, a: Attempt, target: ReleaseTarget) {
  await checkVersion(target);
  const job = join(root, "workflows", "verify", a.id);
  mkdirSync(dirname(job), { recursive: true, mode: 0o700 });
  mkdirSync(job, { mode: 0o700 });
  const log = openSync(join(job, "run.log"), "wx", 0o600);
  try {
    const bashBin = resolveVerifyBash();
    const env = verifyEnv(bashBin);
    const shellJob = process.platform === "win32" ? job.replaceAll("\\", "/") : job;
    const proc = Bun.spawn([bashBin, "-c", `umask 077
      ./verify.sh
      rc=$?
      printf '%s %s\\n' "$2" "$rc" > "$1/exit.tmp" && mv "$1/exit.tmp" "$1/exit"
      exit "$rc"`, "workflow", shellJob, target.devSha], {
      cwd: target.worktreeDir, env, stdin: "ignore", stdout: log, stderr: log,
    });
    writeFileAtomic(join(job, "pid"), String(proc.pid));
    proc.unref();
  } finally { closeSync(log); }
}

export async function pollVerify(root: string, a: Attempt, target: ReleaseTarget): Promise<Outcome | undefined> {
  const job = join(root, "workflows", "verify", a.id), file = join(job, "exit");
  const unknown: Outcome = { status: "unknown", summary: "验证进程或回执丢失，请核对 " + job };
  if (!existsSync(file)) {
    try {
      const pid = Number(readFileSync(join(job, "pid"), "utf8"));
      if (!(pid > 0) || Date.now() - Date.parse(a.startedAt) > 3 * 3600_000) return unknown;
      process.kill(pid, 0);
      return;
    } catch { return unknown; }
  }
  const receipt = readFileSync(file, "utf8").trim().match(/^([a-f0-9]+) (\d+)$/);
  if (!receipt || receipt[1] !== a.sha || a.sha !== target.devSha) return unknown;
  await checkVersion(target);
  const output = Bun.file(join(job, "run.log"));
  const log = await output.slice(Math.max(0, output.size - 2400)).text();
  return {
    status: receipt[2] === "0" ? "pass" : Number(receipt[2]) >= 126 ? "blocked" : "fail",
    summary: "./verify.sh 退出码 " + receipt[2] + "\n" + log.trim(),
  };
}

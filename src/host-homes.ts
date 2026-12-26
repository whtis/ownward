// 本机 agent 会话目录（~/.claude/projects、~/.codex[-alt]/sessions）的唯一出处。
// 每次现算、跟着 HOME 走：Bun 的 os.homedir() 在进程启动时定死，之后改 process.env.HOME 它不跟；
// 模块顶层 const 缓存更糟——测试里切 HOME 也切不走。隔离 daemon（scripts/contract-snapshot.ts / dev-next.ts
// 的 isolatedEnv）靠的就是「临时 HOME 下没有会话」，这里再读回真实目录，联调页就混进本机真实会话。
import { homedir } from "os";
import { join } from "path";

export function userHome(): string {
  return process.env.HOME || homedir();
}

export function claudeProjectsDir(): string {
  return join(userHome(), ".claude", "projects");
}

/** [home 标识, rollout 根目录]：home 标识随会话 id 走（cdx:<home>:<id>），resume 时据此选 CODEX_HOME */
export function codexSessionRoots(): [string, string][] {
  const home = userHome();
  return [
    ["codex", join(home, ".codex", "sessions")],
    ["codex-alt", join(home, ".codex-alt", "sessions")],
  ];
}

export type AgySessionSource = "cli" | "app";

/** Antigravity CLI（agy）数据根目录与 brain 目录：每次现算、跟着 HOME 走 */
export function agyRootDir(): string {
  return join(userHome(), ".gemini", "antigravity-cli");
}

export function agyBrainDir(): string {
  return join(agyRootDir(), "brain");
}

/** [source 标识, Antigravity appDataDir]：同时覆盖 agy CLI 与 Antigravity App 桌面端 */
export function agySessionRoots(): [AgySessionSource, string][] {
  const home = userHome();
  return [
    ["cli", join(home, ".gemini", "antigravity-cli")],
    ["app", join(home, ".gemini", "antigravity")],
  ];
}

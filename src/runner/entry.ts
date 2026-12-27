import { RunnerServer, type RunnerProviderResolver } from "./server.ts";
import { join, resolve } from "path";
import { ClaudeCodeRunnerProvider } from "../providers/claude-code/adapter.ts";
import { CodexRunnerProvider } from "../providers/codex/adapter.ts";
import { AgyRunnerProvider } from "../providers/agy/adapter.ts";
import { PiRunnerProvider } from "../providers/pi/adapter.ts";
import { parseAgyExtraMcpServers } from "../agent-tools.ts";
import { trackStartupSettings } from "../config/loaded-settings.ts";
import { compactConfig } from "../compact-policy.ts";
import { cfg, rotateLogFile, startConfigWatch } from "../util.ts";
import { emitCoreLog } from "../kernel/observability/contracts.ts";
import { createBreaker } from "../heartbeat-breaker.ts";

startConfigWatch();
const dataRoot = resolve(process.env.OWNWARD_DATA_ROOT || "data");
if (process.env.OWNWARD_RUNNER_ALLOW_FAKE === "1") throw new Error("生产 Runner 拒绝启用 Fake Provider");
const command=(id:"claude-code"|"codex"|"codebuddy"|"agy"|"pi",fallback:string):string[]=>{const value=cfg.providers?.[id]?.command;if(!Array.isArray(value)||!value.length||value.some((part:unknown)=>typeof part!=="string"||!part))return[fallback];return[...value];};
const providers=new Map<string,ClaudeCodeRunnerProvider|CodexRunnerProvider|AgyRunnerProvider|PiRunnerProvider>();
if(cfg.providers?.["claude-code"]?.enabled!==false){const provider=new ClaudeCodeRunnerProvider(command("claude-code","claude"),process.env,{dataRoot});providers.set(provider.id,provider);}
if(cfg.providers?.codex?.enabled!==false){const provider=new CodexRunnerProvider(command("codex","codex"),process.env,{dataRoot,compactConfig:()=>compactConfig(cfg.engine),serviceTier:()=>cfg.providers?.codex?.serviceTier});providers.set(provider.id,provider);}
// CodeBuddy（腾讯）：CLI 是 Claude Code 协议克隆，复用同一 adapter 换命令即可。
// opt-in（enabled===true 才启）：默认装机没有这个 CLI，别让 resolver 报「未注册」变成常态
if(cfg.providers?.codebuddy?.enabled===true){const provider=new ClaudeCodeRunnerProvider(command("codebuddy","codebuddy"),process.env,{dataRoot,providerId:"codebuddy"});providers.set(provider.id,provider);}
if(cfg.providers?.agy?.enabled===true){const extraMcpServers=parseAgyExtraMcpServers(cfg.providers?.agy?.mcpServers);const idleTtlMs=typeof cfg.providers?.agy?.idleTtlMs==="number"&&Number.isFinite(cfg.providers.agy.idleTtlMs)&&cfg.providers.agy.idleTtlMs>=0?cfg.providers.agy.idleTtlMs:undefined;const provider=new AgyRunnerProvider(command("agy","agy"),process.env,{dataRoot,extraMcpServers,...(idleTtlMs!==undefined?{idleTtlMs}:{})});providers.set(provider.id,provider);}
if(cfg.providers?.pi?.enabled===true){const provider=new PiRunnerProvider(command("pi","pi"),process.env,{dataRoot});providers.set(provider.id,provider);}
const resolver: RunnerProviderResolver = (providerId) => {
  const provider=providers.get(providerId);if(provider)return provider;
  throw new Error(`Provider 未注册: ${providerId}`);
};
// 熔断状态锚定 runner 自己的 dataRoot，不用单例：runner 是独立进程，
// 它的 OWNWARD_DATA_ROOT 可能与 daemon 的 SOURCE_ROOT/data 口径分叉。
// 生产 launchd 下两者是同一个绝对路径，breaker.json 因此和 daemon 写方共享。
const breaker = createBreaker(join(dataRoot, "heartbeat"), { log: (m) => console.log(new Date().toISOString(), m) });
const server = new RunnerServer(dataRoot, resolver, { breaker, pendingSettings: trackStartupSettings(cfg, "runner") });for(const provider of providers.values())server.registerProvider(provider);server.start();
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { if (shuttingDown) return; shuttingDown = true; void server.shutdown(5_000).then(() => process.exit(0), (error) => { emitCoreLog({ event: "runner-shutdown-failed", moduleType: "runner", moduleId: "session-runner", operation: "shutdown", errorClass: (error as any)?.code || "UNKNOWN", msg: "runner shutdown failed" }); process.exit(1); }); });
// runner.log 也是 launchd 一路追加，之前完全没有轮转：Provider 帧日志一天能写出几百 MB
// （2026-09-09 实测 23MB 里 7 万行是同一条丢帧记录）。daemon 只在启动时转一次就够——它重启得勤；
// runner 可以连着跑几周不重启，所以启动转一次之后还要挂个定时器。
const rotateRunnerLogs = () => {
  rotateLogFile(join(dataRoot, "logs", "runner-v4.log"));
  rotateLogFile(join(dataRoot, "logs", "runner.log"));
};
rotateRunnerLogs();
setInterval(rotateRunnerLogs, 30 * 60_000).unref();
emitCoreLog({event:"runner-ready",moduleType:"runner",moduleId:"session-runner",operation:"start",msg:`pid=${process.pid}`},console.log);

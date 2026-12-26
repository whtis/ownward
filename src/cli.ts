// Ownward CLI：状态诊断、主助手/任务操控、排班/分享/扩展管理与预发布上线。
import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";
import {
  clipSingleLine,
  daemonFetchJson,
  DaemonRequestError,
  extractAssistantOutcome,
  formatDurationCompact,
  formatHelp,
  formatRunnerProviders,
  formatShiftSchedule,
  parseCliArgs,
  resolveDaemonBaseUrl,
  summarizeTaskMessages,
  wantsHelp,
} from "./cli-helpers.ts";
import { devCliService } from "./dev-cli-service.ts";
import { harvestTask } from "./harvest.ts";
import { runHeartbeat } from "./heartbeat.ts";
import { notifyLark } from "./notify.ts";
import { queueSize } from "./spool.ts";
import { runTriage } from "./triage.ts";
import { cfg, DATA, fmt } from "./util.ts";

const VALID_ENGINES = ["agy", "claude", "codex", "codebuddy", "pi"] as const;
type ValidEngine = (typeof VALID_ENGINES)[number];

const isValidEngine = (v: string): v is ValidEngine =>
  (VALID_ENGINES as readonly string[]).includes(v);

function daemonPidState(): { running: boolean; pid: number | null; text: string } {
  const pidFile = join(DATA, "daemon.pid");
  if (!existsSync(pidFile)) return { running: false, pid: null, text: "not running" };
  const pid = parseInt(readFileSync(pidFile, "utf8"), 10);
  if (!Number.isFinite(pid)) return { running: false, pid: null, text: "not running" };
  try {
    process.kill(pid, 0);
    return { running: true, pid, text: `running (pid ${pid})` };
  } catch {
    return { running: false, pid, text: `stale pid ${pid}` };
  }
}

async function probeRunnerQuick(timeoutMs = 1_200): Promise<{
  ok: boolean;
  pid?: number;
  draining?: boolean;
  activeRuns?: number;
  providers?: string[];
  error?: string;
}> {
  let client: { request: (type: string, body: Record<string, unknown>) => Promise<any>; close: () => void } | undefined;
  try {
    const { RunnerClient } = await import("./runner/client.ts");
    client = new RunnerClient(DATA, timeoutMs);
    const reply = await client.request("ping", {});
    const body = reply?.body ?? {};
    return {
      ok: true,
      pid: typeof body.pid === "number" ? body.pid : undefined,
      draining: body.draining === true,
      activeRuns: Array.isArray(body.activeRuns) ? body.activeRuns.length : 0,
      providers: formatRunnerProviders(body.providers),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    client?.close();
  }
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  try { return (await Bun.stdin.text()).trim(); } catch { return ""; }
}

function formatEngineLine(resolved: { providerId: string; model?: string; effort?: string; source?: string }): string {
  const parts = [resolved.providerId];
  if (resolved.model) parts.push(resolved.model);
  if (resolved.effort) parts.push(`effort=${resolved.effort}`);
  return `${parts.join(" / ")}${resolved.source ? ` (${resolved.source})` : ""}`;
}

function failCli(err: unknown): never {
  if (err instanceof DaemonRequestError) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`❌ ${msg}`);
  const issues = (err as any)?.issues;
  if (Array.isArray(issues) && issues.length) {
    for (const issue of issues) {
      console.error(`   - ${issue.path || ""}: ${issue.message || issue.code}`);
    }
  }
  process.exit(1);
}

const cmd = process.argv[2];
const rawRest = process.argv.slice(3);
const { loadTasks, startWork, updateTask } = devCliService;
const daemonPort = Number(cfg.dashboard?.port) || 4517;

/** --json 模式下将内部模块的 log()（经 console.log）导流至 stderr，确保 stdout 永远输出纯净 JSON。 */
const jsonStdoutMode = rawRest.includes("--json");
const rawStdoutLog = console.log.bind(console);
if (jsonStdoutMode) {
  console.log = (...args: unknown[]) => console.error(...args);
}
function printJson(value: unknown): void {
  rawStdoutLog(JSON.stringify(value, null, 2));
}

if (!cmd) {
  console.log(formatHelp());
  process.exit(1);
}
if (cmd === "--help" || cmd === "-h" || cmd === "help") {
  console.log(formatHelp(cmd === "help" ? rawRest[0] : undefined));
  process.exit(0);
}
// stage 的 --help 直接交给 scripts/stage.sh 展示；其他命令统一支持 <cmd> --help / -h
if (cmd !== "stage" && wantsHelp(rawRest)) {
  console.log(formatHelp(cmd));
  process.exit(0);
}

try {
  switch (cmd) {
    case "status": {
      const parsed = parseCliArgs(rawRest, { boolFlags: ["--json"] });
      const asJson = parsed.flags.has("--json");
      const daemon = daemonPidState();
      const [runner, engineMod] = await Promise.all([
        probeRunnerQuick(1_200),
        import("./engine-router.ts"),
      ]);
      const engineInfo = engineMod.currentEffectiveEngine();
      const tasks = loadTasks();
      const runningTasks = tasks.filter((t) => t.status === "running").length;
      const pendingEvents = queueSize();
      const nowStr = fmt(new Date(), "datetime");

      if (asJson) {
        printJson({
          daemon: { ...daemon, port: daemonPort, url: resolveDaemonBaseUrl(daemonPort) },
          runner,
          engine: { active: engineInfo.activeEngine, resolved: engineInfo.resolved },
          tasks: { total: tasks.length, running: runningTasks },
          queue: pendingEvents,
          time: nowStr,
        });
        break;
      }

      const runnerText = runner.ok
        ? `running${runner.pid ? ` (pid ${runner.pid})` : ""}${runner.draining ? " [draining]" : ""} · activeRuns=${runner.activeRuns ?? 0}${runner.providers?.length ? ` · [${runner.providers.join(", ")}]` : ""}`
        : "not running";
      console.log(`daemon:  ${daemon.text} (${resolveDaemonBaseUrl(daemonPort)})`);
      console.log(`runner:  ${runnerText}`);
      console.log(`engine:  ${formatEngineLine(engineInfo.resolved)}`);
      console.log(`tasks:   ${runningTasks} running / ${tasks.length} total`);
      console.log(`queue:   ${pendingEvents} pending event(s)`);
      console.log(`time:    ${nowStr}`);
      break;
    }

    case "doctor": {
      const parsed = parseCliArgs(rawRest, { boolFlags: ["--json"] });
      const asJson = parsed.flags.has("--json");
      const daemon = daemonPidState();
      const baseUrl = resolveDaemonBaseUrl(daemonPort);
      const [runner, daemonState, engineMod, pathsMod, pluginsMod, oauthMod] = await Promise.all([
        probeRunnerQuick(1_500),
        daemonFetchJson<Record<string, any>>("/api/state", { port: daemonPort, timeoutMs: 2_000 })
          .then((data): { ok: boolean; data?: Record<string, any>; error?: string } => ({ ok: true, data }))
          .catch((err): { ok: boolean; data?: Record<string, any>; error?: string } => ({ ok: false, error: err instanceof Error ? err.message : String(err) })),
        import("./engine-router.ts"),
        import("./paths.ts"),
        import("./plugins/loader.ts"),
        import("./plugins/mcp-oauth.ts"),
      ]);
      const engineInfo = engineMod.currentEffectiveEngine();
      const clis = engineInfo.detectedClis;
      const connectors: { ok: boolean; list: any[]; error?: string } = daemonState.ok
        ? await daemonFetchJson<any[]>("/api/system/connectors", { port: daemonPort, timeoutMs: 3_000 })
            .then((list): { ok: boolean; list: any[]; error?: string } => ({ ok: true, list: Array.isArray(list) ? list : [] }))
            .catch((err): { ok: boolean; list: any[]; error?: string } => ({ ok: false, error: err instanceof Error ? err.message : String(err), list: [] }))
        : { ok: false, error: "daemon 未运行，跳过实时连接器探针", list: [] };
      const plugins = await pluginsMod.loadPlugins({ force: true });
      const remoteApps = oauthMod.listRemoteMcpAppStatuses();
      const vaultRoot = pathsMod.VAULT_ROOT;
      const vaultScopes = pathsMod.ALL_SCOPES;
      const vaultExists = existsSync(vaultRoot);

      const report = {
        daemon: {
          ...daemon,
          url: baseUrl,
          reachable: daemonState.ok,
          ...(daemonState.ok ? { build: daemonState.data?.build, staging: daemonState.data?.staging === true } : { error: daemonState.error }),
        },
        runner,
        engine: { active: engineInfo.activeEngine, resolved: engineInfo.resolved },
        clis,
        connectors,
        plugins: {
          localCount: plugins.length,
          readyCount: plugins.filter((p) => p.state === "ready").length,
          remoteApps: remoteApps.map((a) => ({ id: a.id, name: a.name, status: a.status })),
        },
        vault: { root: vaultRoot, exists: vaultExists, scopes: vaultScopes },
      };

      if (asJson) {
        printJson(report);
        break;
      }

      console.log("Ownward 本机诊断 (doctor)");
      console.log(`  ${daemonState.ok ? "✅" : "❌"} Daemon:  ${daemon.text} · ${baseUrl}${daemonState.ok && daemonState.data?.build ? ` · build=${daemonState.data.build}` : ""}`);
      console.log(`  ${runner.ok ? "✅" : "❌"} Runner:  ${runner.ok ? `pid=${runner.pid ?? "?"} activeRuns=${runner.activeRuns ?? 0} providers=[${(runner.providers ?? []).join(",")}]` : `不可达 (${runner.error || "not running"})`}`);
      console.log(`  ${engineInfo.resolved.providerId ? "✅" : "⚠️"} 生效引擎: ${formatEngineLine(engineInfo.resolved)}`);
      console.log("  CLI 探测:");
      for (const id of VALID_ENGINES) {
        const entry = clis[id];
        console.log(`    ${entry.installed ? "✅" : "· "} ${id.padEnd(10)} ${entry.installed ? entry.bin : "未安装"}`);
      }
      console.log(`  ${vaultExists ? "✅" : "⚠️"} Vault:   ${vaultRoot}${vaultExists ? "" : "（目录不存在）"}`);
      console.log(`  🔌 插件:    本地 ${plugins.length} 个（就绪 ${plugins.filter((p) => p.state === "ready").length}），远程 MCP 应用 ${remoteApps.length} 个`);
      if (connectors.ok) {
        if (!connectors.list.length) {
          console.log("  📡 连接器:  无已启用连接器");
        } else {
          console.log("  📡 连接器:");
          for (const c of connectors.list) {
            console.log(`    [${String(c.status || c.state || "?").padEnd(10)}] ${c.id || c.name}`);
          }
        }
      } else {
        console.log(`  📡 连接器:  ${connectors.error}`);
      }
      break;
    }

    case "test-notify": {
      const ok = await notifyLark(rawRest[0] || `✅ Ownward 测试通知 ${fmt(new Date(), "datetime")}`);
      process.exit(ok ? 0 : 1);
    }

    case "triage-now":
      await runTriage();
      break;

    case "heartbeat-now":
      await runHeartbeat();
      break;

    case "git-hygiene": {
      const parsed = parseCliArgs(rawRest, { boolFlags: ["--json", "--notify", "--force"] });
      const asJson = parsed.flags.has("--json");
      const doNotify = parsed.flags.has("--notify");
      const force = parsed.flags.has("--force") || doNotify;
      const gh = await import("./git-hygiene.ts");
      if (doNotify) {
        const res = await gh.runGitHygieneCheck({ force });
        if (asJson) { printJson(res); break; }
        console.log(`git-hygiene: ${res.reason}（扫描 ${res.report.scannedRepoCount} 仓 / ${res.report.scannedWorktreeCount} worktree；P1=${res.report.p1Count} P2=${res.report.p2Count}）`);
        if (res.shareUrl) {
          const { normalizeShareVisibility, shareVisibilityLabel } = await import("./share.ts");
          console.log(`完整清单（${shareVisibilityLabel(normalizeShareVisibility(res.shareVisibility || "link"))}）: ${res.shareUrl}`);
        }
        break;
      }
      const report = await gh.scanGitHygiene();
      if (asJson) { printJson(report); break; }
      const sched = gh.gitHygieneScheduleInfo();
      const nextLabel = sched.enabled && sched.nextRunAt
        ? `${sched.label}（${sched.timeZone}）· 下次运行 ${fmt(new Date(sched.nextRunAt), "datetime")}`
        : "已关闭";
      console.log(`定时提醒：${nextLabel}`);
      console.log(`扫描完成：${report.scannedRepoCount} 个仓库、${report.scannedWorktreeCount} 个 worktree（跳过活跃 ${report.skippedActiveCount} 个）`);
      if (!report.repos.length && !report.worktrees.length) {
        console.log("✅ 全部清理干净");
        break;
      }
      for (const r of report.repos) {
        const tags: string[] = [];
        if (r.dirtyCount) tags.push(`dirty:${r.dirtyCount}`);
        if (r.unpushedBranches.length) tags.push(`unpushed:${r.unpushedBranches.map((u) => `${u.branch}(+${u.count})`).join(",")}`);
        if (r.inProgressOp) tags.push(`op:${r.inProgressOp}`);
        if (r.mergedBranches.length) tags.push(`merged:${r.mergedBranches.length}`);
        if (r.staleBranches.length) tags.push(`stale:${r.staleBranches.length}`);
        if (r.staleStashes) tags.push(`stash:${r.staleStashes}`);
        console.log(`  [${r.severity.toUpperCase()}] ${r.name} (${r.branch})  ${tags.join("  ")}`);
      }
      for (const w of report.worktrees) {
        console.log(`  [WT/${w.state}] ${w.name} (${w.projectName})  ${w.reason}`);
      }
      break;
    }

    case "logs": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--follow", "--runner"],
        valueFlags: ["--lines"],
        aliases: { "-f": "--follow", "-n": "--lines" },
      });
      const linesRaw = parsed.values.get("--lines");
      const linesCount = linesRaw !== undefined ? parseInt(linesRaw, 10) : 40;
      if (!Number.isFinite(linesCount) || linesCount <= 0) {
        throw new Error(`--lines / -n 需要正整数，收到: ${linesRaw}`);
      }
      const wantRunner = parsed.flags.has("--runner");
      const primary = join(DATA, "logs", wantRunner ? "runner-v4.log" : "daemon-v4.log");
      const fallback = join(DATA, "logs", wantRunner ? "runner.log" : "daemon.log");
      const logFile = existsSync(primary) ? primary : fallback;
      if (!existsSync(logFile)) {
        console.log(`(暂无日志文件: ${logFile})`);
        break;
      }
      if (parsed.flags.has("--follow")) {
        if (process.platform !== "win32") {
          const proc = Bun.spawn(["tail", "-n", String(linesCount), "-f", logFile], {
            stdio: ["inherit", "inherit", "inherit"],
          });
          process.exit(await proc.exited);
        }
        const initial = readFileSync(logFile, "utf8");
        const initLines = initial.split("\n");
        process.stdout.write(initLines.slice(-linesCount).join("\n") + "\n");
        let offset = Buffer.byteLength(initial, "utf8");
        const { openSync, readSync, closeSync, statSync: fsStatSync } = await import("fs");
        for (;;) {
          await Bun.sleep(250);
          try {
            const size = fsStatSync(logFile).size;
            if (size < offset) offset = 0; // 日志轮转截断后从头跟进
            if (size > offset) {
              const len = Math.min(size - offset, 256 * 1024);
              const buf = Buffer.allocUnsafe(len);
              const fd = openSync(logFile, "r");
              let got = 0;
              try {
                got = readSync(fd, buf, 0, len, offset);
              } finally {
                closeSync(fd);
              }
              if (got > 0) {
                offset += got;
                process.stdout.write(buf.subarray(0, got));
              }
            }
          } catch {}
        }
      }
      const allLines = readFileSync(logFile, "utf8").split("\n");
      console.log(allLines.slice(-linesCount).join("\n"));
      break;
    }

    case "ask": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--wait", "--json"],
        valueFlags: ["--timeout", "--thread", "--engine", "--provider", "--model", "--effort"],
        aliases: { "-w": "--wait" },
      });
      const asJson = parsed.flags.has("--json");
      const wait = parsed.flags.has("--wait");
      const timeoutSec = parsed.values.has("--timeout") ? Number(parsed.values.get("--timeout")) : 180;
      if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
        throw new Error(`--timeout 需要正数秒数，收到: ${parsed.values.get("--timeout")}`);
      }
      const threadId = parsed.values.get("--thread")?.trim();
      const rawEngine = (parsed.values.get("--engine") ?? parsed.values.get("--provider"))?.trim();
      const model = parsed.values.get("--model")?.trim();
      const effort = parsed.values.get("--effort")?.trim();
      let enginePayload: { provider: string; model?: string; effort?: string } | undefined;
      if (rawEngine || model || effort) {
        let provider = rawEngine || "";
        if (!provider) {
          const { currentEffectiveEngine } = await import("./engine-router.ts");
          provider = currentEffectiveEngine().resolved.providerId;
        }
        if (!isValidEngine(provider)) {
          throw new Error(`不支持的引擎: ${provider}（可选: ${VALID_ENGINES.join(", ")}）`);
        }
        enginePayload = {
          provider,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        };
      }

      let text = parsed.positionals.join(" ").trim();
      if (!text || text === "-") {
        text = await readStdinIfPiped();
      }
      if (!text) {
        console.error(formatHelp("ask"));
        process.exit(1);
      }

      const cid = `cli:${crypto.randomUUID()}`;
      const sent = await daemonFetchJson<{ ok: boolean; id?: string; msg?: string }>("/api/assistant/send", {
        method: "POST",
        port: daemonPort,
        body: {
          text,
          cid,
          ...(threadId ? { threadId } : {}),
          ...(enginePayload ? { engine: enginePayload } : {}),
        },
      });
      if (!sent.ok || !sent.id) {
        throw new Error(sent.msg || "主助手未接受消息");
      }

      if (!wait) {
        if (asJson) {
          printJson({ ok: true, id: sent.id, msg: sent.msg || "已发送", waiting: false });
        } else {
          console.log(`✅ 已发送给主助手 [${sent.id}]（如需阻塞等待回复，请加 --wait）`);
        }
        break;
      }

      const deadline = Date.now() + timeoutSec * 1_000;
      let outcome = { settled: false, orphan: false, hasError: false, replies: [] as any[] };
      let assistantDisplayName = "Ownward";
      while (Date.now() < deadline) {
        const state = await daemonFetchJson<any>("/api/assistant?limit=80", { port: daemonPort, timeoutMs: 5_000 });
        if (typeof state?.name === "string" && state.name) assistantDisplayName = state.name;
        outcome = extractAssistantOutcome(state, sent.id);
        if (outcome.settled) break;
        await Bun.sleep(800);
      }

      if (!outcome.settled) {
        if (asJson) {
          printJson({ ok: false, timeout: true, id: sent.id, msg: `等待超过 ${timeoutSec}s 尚未完成` });
        } else {
          console.error(`⏱️  等待超过 ${timeoutSec}s 尚未完成（消息已送达 [${sent.id}]，可在工作台继续查看）`);
        }
        process.exit(1);
      }

      if (asJson) {
        printJson({ ok: !outcome.hasError, id: sent.id, ...outcome });
        process.exit(outcome.hasError ? 1 : 0);
      }

      if (outcome.orphan) {
        console.error(`❌ 主助手未能处理该消息 [${sent.id}]（可能发生重启或中断，请重试）`);
        process.exit(1);
      }

      for (const reply of outcome.replies) {
        const prefix = reply.error ? "❌" : `💬 ${assistantDisplayName}:`;
        if (reply.text?.trim()) {
          console.log(`${prefix}\n${reply.text.trim()}`);
        }
        if (reply.dispatch) {
          const d = reply.dispatch;
          console.log(`→ 已${d.mode === "follow" ? "追加" : "派发"}任务 [${d.taskId}]${d.roleName ? ` · 角色 ${d.roleName}` : ""}${d.project ? ` · 项目 ${d.project}` : ""}`);
        }
        if (reply.ask?.options?.length) {
          console.log("🧭 需要你在工作台 / 飞书选择角色：");
          for (const opt of reply.ask.options) {
            console.log(`   - ${opt.name} (${opt.roleId})${opt.why ? `：${opt.why}` : ""}`);
          }
        }
        if (reply.askUser?.questions?.length) {
          console.log("❓ 主助手需要你确认（请在工作台 / 飞书作答）：");
          for (const q of reply.askUser.questions) {
            console.log(`   · ${q.question}`);
          }
        }
        if (reply.roleProposal) {
          console.log(`🧩 建议新建角色：${reply.roleProposal.name}（请在工作台确认）`);
        }
      }
      if (outcome.hasError) process.exit(1);
      break;
    }

    case "work": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--bg", "--codex", "--worktree", "--no-worktree", "--no-role", "--json"],
        valueFlags: ["--branch", "--role", "--engine", "--provider", "--model", "--effort"],
      });
      if (parsed.flags.has("--worktree") && parsed.flags.has("--no-worktree")) {
        throw new Error("--worktree 与 --no-worktree 不能同时指定");
      }
      const rawEngine = (parsed.values.get("--engine") ?? parsed.values.get("--provider"))?.trim();
      if (rawEngine && !isValidEngine(rawEngine)) {
        throw new Error(`不支持的引擎: ${rawEngine}（可选: ${VALID_ENGINES.join(", ")}）`);
      }
      const provider = rawEngine ? (rawEngine as ValidEngine) : undefined;
      const model = parsed.values.get("--model")?.trim() || undefined;
      const effort = parsed.values.get("--effort")?.trim() || undefined;
      const branch = parsed.values.get("--branch")?.trim() || undefined;
      const roleArg = parsed.values.get("--role")?.trim() || undefined;
      const [dir, ...taskParts] = parsed.positionals;
      if (!dir || !taskParts.length) {
        console.error(formatHelp("work"));
        process.exit(1);
      }
      const t = await startWork(dir, taskParts.join(" "), {
        bg: parsed.flags.has("--bg"),
        ordinary: true,
        codex: parsed.flags.has("--codex"),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        worktree: parsed.flags.has("--worktree") ? true : parsed.flags.has("--no-worktree") ? false : undefined,
        branch,
        role: parsed.flags.has("--no-role") ? "none" : roleArg || "auto",
      });
      if (parsed.flags.has("--json")) {
        printJson(t);
        break;
      }
      console.log(`✅ [${t.id}] ${t.mode} @ ${t.cwd}${t.branch ? ` (${t.branch})` : ""}`);
      if (t.model || t.effort) {
        console.log(`   模型: ${[t.model, t.effort ? `effort=${t.effort}` : ""].filter(Boolean).join(" / ")}`);
      }
      if (t.roleName) console.log(`   角色: ${t.roleName}（${t.roleId}）`);
      if (t.roleNote) console.log(`   ${t.roleName ? "提示" : "没带上角色"}: ${t.roleNote}`);
      break;
    }

    case "tasks": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--running", "--json"],
        valueFlags: ["--role", "--limit"],
        aliases: { "-n": "--limit" },
      });
      const limitRaw = parsed.values.get("--limit");
      const limit = limitRaw !== undefined ? parseInt(limitRaw, 10) : 20;
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new Error(`--limit 需要正整数，收到: ${limitRaw}`);
      }
      const roleFilter = parsed.values.get("--role")?.trim();
      let tasks = loadTasks();
      if (parsed.flags.has("--running")) tasks = tasks.filter((t) => t.status === "running");
      if (roleFilter) tasks = tasks.filter((t) => t.roleId === roleFilter);
      const sliced = tasks.slice(-limit);

      if (parsed.flags.has("--json")) {
        printJson(sliced);
        break;
      }
      if (!sliced.length) {
        console.log("(没有匹配的任务)");
        break;
      }
      for (const t of sliced) {
        const dur = formatDurationCompact(t.startedAt, t.endedAt);
        const roleTag = t.roleId ? ` [${t.roleId}]` : "";
        console.log(`[${t.id}] ${t.status.padEnd(7)} ${t.mode.padEnd(9)} ${dur.padStart(5)}  ${t.project}${roleTag}  ${clipSingleLine(t.title || t.task, 50)}${t.harvested ? "  📝" : ""}`);
      }
      break;
    }

    case "task": {
      const sub = rawRest[0];
      const subRest = rawRest.slice(1);
      if (sub === "show") {
        const parsed = parseCliArgs(subRest, {
          boolFlags: ["--json", "--all-events"],
          valueFlags: ["--tail"],
          aliases: { "-n": "--tail" },
        });
        const id = parsed.positionals[0];
        if (!id) {
          console.error(formatHelp("task"));
          process.exit(1);
        }
        const tailRaw = parsed.values.get("--tail");
        const tail = tailRaw !== undefined ? parseInt(tailRaw, 10) : 12;
        if (!Number.isFinite(tail) || tail < 0) throw new Error(`--tail 需要非负整数，收到: ${tailRaw}`);

        const task = loadTasks().find((x) => x.id === id) ?? null;
        const live: { ok: boolean; data?: any; error?: string } = await daemonFetchJson<any>(`/api/dev/messages?id=${encodeURIComponent(id)}&tail=${tail}`, {
          port: daemonPort,
          timeoutMs: 3_000,
        }).then((data): { ok: boolean; data?: any; error?: string } => ({ ok: true, data }))
          .catch((err): { ok: boolean; data?: any; error?: string } => ({ ok: false, error: err instanceof Error ? err.message : String(err) }));

        if (!task && !live.ok) {
          throw new Error(`任务不存在: ${id}`);
        }
        const digest = live.ok
          ? summarizeTaskMessages(live.data?.messages, { includeAll: parsed.flags.has("--all-events"), limit: Math.max(1, tail || 12) })
          : [];
        const pendingCount = live.ok && Array.isArray(live.data?.pending) ? live.data.pending.length : 0;

        if (parsed.flags.has("--json")) {
          printJson({
            task,
            live: live.ok ? { turn: live.data?.turn, control: live.data?.control, pendingCount, cwd: live.data?.cwd, messages: digest } : { reachable: false, error: live.error },
          });
          break;
        }

        const title = task?.title || clipSingleLine(task?.task, 80) || id;
        console.log(`[${id}] ${title}`);
        if (task) {
          const dur = formatDurationCompact(task.startedAt, task.endedAt);
          const exitStr = task.exitCode !== undefined ? ` (exit=${task.exitCode})` : "";
          console.log(`  状态:   ${task.status}${exitStr} · ${task.mode} · 耗时 ${dur}${live.ok && live.data?.turn ? ` · turn=${live.data.turn}` : ""}`);
          if (task.model || task.effort) {
            console.log(`  模型:   ${[task.model, task.effort ? `effort=${task.effort}` : ""].filter(Boolean).join(" / ")}`);
          }
          if (task.roleId) console.log(`  角色:   ${task.roleName || task.roleId} (${task.roleId})`);
          console.log(`  目录:   ${task.cwd}${task.branch ? `  [${task.branch}]` : ""}`);
        }
        if (pendingCount > 0) {
          console.log(`  ⚠️ 审批: 当前有 ${pendingCount} 条待人工确认请求，请在工作台 / 移动端 / 飞书处理`);
        }
        if (!live.ok) {
          console.log(`  (仅展示本地任务快照；实时对话需 daemon 运行：${live.error})`);
        } else if (!digest.length) {
          console.log("  (暂无可见对话消息)");
        } else {
          console.log("  最近对话:");
          for (const m of digest) {
            const label = m.role === "user" ? "你" : m.role === "assistant" ? "助手" : `${m.role}${m.name ? `:${m.name}` : ""}`;
            console.log(`    [${label}] ${m.text.replace(/\n/g, "\n          ")}`);
          }
        }
        break;
      }

      if (sub === "send") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const [id, ...msgParts] = parsed.positionals;
        let text = msgParts.join(" ").trim();
        if (!text || text === "-") text = await readStdinIfPiped();
        if (!id || !text) {
          console.error(formatHelp("task"));
          process.exit(1);
        }
        const res = await daemonFetchJson<{ ok: boolean; queued?: boolean; msg?: string; commandId?: string; runId?: string }>("/api/dev/send", {
          method: "POST",
          port: daemonPort,
          body: { id, text, clientMutationId: `cli:${crypto.randomUUID()}` },
        });
        if (parsed.flags.has("--json")) {
          printJson(res);
          break;
        }
        console.log(`✅ [${id}] ${res.msg || (res.queued ? "已加入队列" : "已发送")}${res.commandId ? ` (command=${res.commandId})` : ""}`);
        break;
      }

      if (sub === "stop") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const id = parsed.positionals[0];
        if (!id) {
          console.error(formatHelp("task"));
          process.exit(1);
        }
        const res = await daemonFetchJson<{ ok: boolean; msg?: string }>("/api/dev/interrupt", {
          method: "POST",
          port: daemonPort,
          body: { id },
        });
        if (parsed.flags.has("--json")) {
          printJson(res);
          break;
        }
        console.log(`✅ [${id}] ${res.msg || "已请求中断"}`);
        break;
      }

      console.error(formatHelp("task"));
      process.exit(1);
    }

    case "done": {
      const parsed = parseCliArgs(rawRest, { boolFlags: ["--no-harvest"] });
      const id = parsed.positionals[0];
      const t = loadTasks().find((x) => x.id === id);
      if (!t) { console.error(`任务不存在: ${id}`); process.exit(1); }
      updateTask(id, { status: "done", endedAt: t.endedAt || new Date().toISOString() });
      if (!t.harvested && !parsed.flags.has("--no-harvest")) {
        console.log("收割中…");
        const note = await harvestTask({ ...t, status: "done" });
        if (note) { updateTask(id, { harvested: true }); console.log(`📝 ${note}`); }
        else console.log("(没有可收割的过程数据)");
      }
      try {
        const p = await devCliService.writeFlightRecord({ ...t, status: "done" });
        if (p) console.log(`✈️  飞行记录: ${p}`);
      } catch (e) { console.error(`飞行记录失败: ${e}`); }
      break;
    }

    case "role":
    case "roles": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--all", "--json"],
        valueFlags: ["--scope"],
      });
      const scopeFilter = parsed.values.get("--scope")?.trim();
      const { listRoles, roleKindLabel } = await import("./roles.ts");
      let roles = listRoles({ includeArchived: parsed.flags.has("--all") });
      if (scopeFilter) roles = roles.filter((r) => r.scope === scopeFilter);

      if (parsed.flags.has("--json")) {
        printJson(roles);
        break;
      }
      if (!roles.length) {
        console.log("(暂无匹配角色)");
        break;
      }
      for (const r of roles) {
        const scopeTag = r.scope ? `[${r.scope}]` : "[-]";
        const kind = roleKindLabel(r);
        const engineTag = r.engine ? `  engine=${r.engine}${r.model ? `/${r.model}` : ""}` : "";
        const target = r.dirs?.length ? r.dirs[0] : (r.projects?.join(",") || "-");
        const archTag = r.status === "archived" ? " (已归档)" : "";
        console.log(`  ${r.id.padEnd(26)} ${scopeTag.padEnd(9)} ${kind.padEnd(6)}  ${r.name}${archTag}${engineTag}  ${target}`);
      }
      break;
    }

    case "engine": {
      const sub = !rawRest[0] || rawRest[0].startsWith("-") ? "show" : rawRest[0];
      const subRest = sub === "show" && (!rawRest[0] || rawRest[0].startsWith("-")) ? rawRest : rawRest.slice(1);
      const { currentEffectiveEngine } = await import("./engine-router.ts");

      if (sub === "show") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const info = currentEffectiveEngine();
        if (parsed.flags.has("--json")) {
          printJson(info);
          break;
        }
        const activeStr = info.activeEngine.provider
          ? `${info.activeEngine.provider}${info.activeEngine.model ? ` / ${info.activeEngine.model}` : ""}${info.activeEngine.effort ? ` / effort=${info.activeEngine.effort}` : ""}`
          : "auto（未固定，按自动探测路由）";
        console.log(`显式档位: ${activeStr}`);
        console.log(`实际生效: ${formatEngineLine(info.resolved)}`);
        console.log("已检出 CLI:");
        for (const id of VALID_ENGINES) {
          const item = info.detectedClis[id];
          console.log(`  ${item.installed ? "✅" : "· "} ${id.padEnd(10)} ${item.installed ? item.bin : "未安装"}`);
        }
        break;
      }

      if (sub === "set" || sub === "reset") {
        const parsed = parseCliArgs(subRest, {
          boolFlags: ["--json"],
          valueFlags: ["--model", "--effort"],
        });
        const target = sub === "reset" ? "auto" : (parsed.positionals[0] || "").trim();
        if (!target) {
          console.error(formatHelp("engine"));
          process.exit(1);
        }
        const provider = target === "auto" ? "" : target;
        if (provider && !isValidEngine(provider)) {
          throw new Error(`不支持的引擎: ${provider}（可选: ${VALID_ENGINES.join(", ")}, auto）`);
        }
        const model = provider ? (parsed.values.get("--model")?.trim() || "") : "";
        const effort = provider ? (parsed.values.get("--effort")?.trim() || "") : "";

        const { applyConfigPatches, defaultConfigFiles, loadSettings } = await import("./config/index.ts");
        const files = defaultConfigFiles();
        const { snapshot } = loadSettings(files);
        applyConfigPatches({
          sourceDigest: snapshot.sourceDigest,
          patches: [
            { op: "set", path: "/activeEngine/provider", value: provider },
            { op: "set", path: "/activeEngine/model", value: model },
            { op: "set", path: "/activeEngine/effort", value: effort },
          ],
        }, files);

        const next = currentEffectiveEngine();
        if (parsed.flags.has("--json")) {
          printJson({ ok: true, ...next });
          break;
        }
        console.log(`✅ 全局活跃引擎已更新：${formatEngineLine(next.resolved)}（运行中的 daemon 将自动热重载）`);
        break;
      }

      console.error(formatHelp("engine"));
      process.exit(1);
    }

    case "shift":
    case "shifts": {
      const sub = !rawRest[0] || rawRest[0].startsWith("-") ? "list" : rawRest[0];
      const subRest = sub === "list" && (!rawRest[0] || rawRest[0].startsWith("-")) ? rawRest : rawRest.slice(1);
      const { shiftService } = await import("./shift/service.ts");
      const svc = shiftService();

      if (sub === "list") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const jobs = svc.list();
        if (parsed.flags.has("--json")) {
          printJson(jobs);
          break;
        }
        if (!jobs.length) {
          console.log("(暂无 Shift 定时排班)");
          break;
        }
        for (const j of jobs) {
          const stateBadge = j.state.runningTaskId
            ? `RUN(${j.state.runningTaskId})`
            : j.enabled ? "ON " : "OFF";
          const nextAt = j.state.nextRunAtMs ? fmt(new Date(j.state.nextRunAtMs), "datetime") : "-";
          const lastStatus = j.state.lastStatus ? `last=${j.state.lastStatus}` : "last=-";
          const roleStr = j.roleId ? ` role=${j.roleId}` : "";
          console.log(`  [${stateBadge}] ${j.id.padEnd(20)} ${j.name}  | ${formatShiftSchedule(j.schedule)} | next=${nextAt} | ${lastStatus}${roleStr}`);
        }
        break;
      }

      if (sub === "run") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const id = parsed.positionals[0];
        if (!id) { console.error(formatHelp("shift")); process.exit(1); }
        const job = await svc.runNow(id, { manual: true });
        if (parsed.flags.has("--json")) {
          printJson(job);
          break;
        }
        const taskId = job.state.runningTaskId || job.recentRuns.at(-1)?.taskId;
        console.log(`✅ 已触发 Shift「${job.name}」(${job.id})${taskId ? ` → task=${taskId}` : ""}`);
        break;
      }

      if (sub === "history") {
        const parsed = parseCliArgs(subRest, {
          boolFlags: ["--json"],
          valueFlags: ["--limit"],
          aliases: { "-n": "--limit" },
        });
        const id = parsed.positionals[0];
        if (!id) { console.error(formatHelp("shift")); process.exit(1); }
        const job = svc.get(id);
        if (!job) throw new Error(`找不到 Shift「${id}」`);
        const limitRaw = parsed.values.get("--limit");
        const limit = limitRaw !== undefined ? parseInt(limitRaw, 10) : 10;
        if (!Number.isFinite(limit) || limit <= 0) throw new Error(`--limit 需要正整数，收到: ${limitRaw}`);
        const runs = [...job.recentRuns].reverse().slice(0, limit);
        if (parsed.flags.has("--json")) {
          printJson({ id: job.id, name: job.name, runs });
          break;
        }
        console.log(`Shift「${job.name}」(${job.id}) 最近 ${runs.length} 次运行：`);
        if (!runs.length) { console.log("  (暂无运行记录)"); break; }
        for (const r of runs) {
          const mode = r.manual ? "手动" : "定时";
          const detail = r.error ? `错误: ${clipSingleLine(r.error, 80)}` : (r.summary ? clipSingleLine(r.summary, 80) : "");
          console.log(`  [${r.status.padEnd(7)}] ${r.runAt.slice(0, 19).replace("T", " ")} (${mode})${r.taskId ? ` task=${r.taskId}` : ""}${detail ? `  ${detail}` : ""}`);
        }
        break;
      }

      if (sub === "enable" || sub === "disable") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"] });
        const id = parsed.positionals[0];
        if (!id) { console.error(formatHelp("shift")); process.exit(1); }
        const enabled = sub === "enable";
        const updated = svc.update(id, { enabled });
        if (parsed.flags.has("--json")) {
          printJson(updated);
          break;
        }
        const nextAt = updated.state.nextRunAtMs ? `，下次运行：${fmt(new Date(updated.state.nextRunAtMs), "datetime")}` : "";
        console.log(`✅ Shift「${updated.name}」(${updated.id}) 已${enabled ? "启用" : "停用"}${nextAt}`);
        break;
      }

      console.error(formatHelp("shift"));
      process.exit(1);
    }

    case "worktrees": {
      const sub = rawRest[0] === "clean" ? "clean" : "list";
      const names = rawRest.slice(sub === "clean" ? 1 : 0).filter((a) => !a.startsWith("--"));
      const force = rawRest.includes("--force"), withUnmerged = rawRest.includes("--include-unmerged"), keepBranch = rawRest.includes("--keep-branch");
      const wt = await import("./worktrees.ts");
      if (sub === "list") {
        const { root, entries, totalKb } = await wt.listWorktrees();
        const days = wt.worktreeRetentionDays();
        console.log(`worktreeRoot: ${root}（${entries.length} 个，共 ${(totalKb / 1024 / 1024).toFixed(1)}G；自动清理：${days ? `${days} 天没动的「可清理」项` : "关闭"}）`);
        for (const e of entries) {
          console.log(`  ${e.state.padEnd(9)} ${(`${Math.round(e.sizeKb / 1024)}M`).padStart(7)}  ${e.name}${e.branch ? `  [${e.branch}]` : ""}  ${e.reason}`);
        }
        break;
      }
      const r = await wt.cleanupWorktrees({
        ...(names.length ? { names } : { states: withUnmerged ? ["clean", "unmerged"] : ["clean"] }),
        force, keepBranch,
      });
      for (const item of r.results) console.log(`  ${item.ok ? "✅" : "⏭ "} ${item.name}: ${item.msg}`);
      console.log(`释放 ${(r.freedKb / 1024 / 1024).toFixed(1)}G`);
      break;
    }

    case "approvals": {
      const sub = rawRest[0], { clearRules, exportRules, listRules } = await import("./approval.ts");
      if (sub === "export") {
        const { OWNWARD_DIR } = await import("./paths.ts");
        console.log(exportRules(OWNWARD_DIR));
        break;
      }
      if (sub === "clear") {
        if (!rawRest.includes("--yes")) { console.error(`将备份并清空 ${listRules().length} 条自动批准规则；确认请加 --yes`); process.exit(2); }
        const r = clearRules();
        console.log(r.backup ? `已清空 ${r.cleared} 条，备份：${r.backup}` : "规则表不存在");
        break;
      }
      console.error(formatHelp("approvals"));
      process.exit(1);
    }

    case "skills": {
      const sub = rawRest[0] || "list", target = rawRest[1];
      const { scanSkills, syncSkill, unlinkSkill } = await import("./skills/index.ts");
      if (sub === "list") {
        const res = scanSkills();
        for (const s of res.skills) console.log(`  ${s.managed ? "★" : " "} ${s.name.padEnd(28)} [${s.syncedTo.join(",") || "-"}]  ${s.description.slice(0, 60)}`);
        break;
      }
      if (sub === "sync" && target) {
        const s = syncSkill({ name: target });
        console.log(`✅ 已同步 ${s.name} → ${s.syncedTo.join(", ")}`);
        break;
      }
      if (sub === "unlink" && target) {
        unlinkSkill({ name: target });
        console.log(`✅ 已解除链接 ${target}`);
        break;
      }
      console.error(formatHelp("skills"));
      process.exit(1);
    }

    case "plugin":
    case "plugins": {
      const sub = rawRest[0] || "list";
      const arg = rawRest[1];
      const idFlagIdx = rawRest.indexOf("--id");
      const explicitId = idFlagIdx >= 0 ? rawRest[idFlagIdx + 1] : undefined;
      const { linkPlugin, loadPlugins, runPluginMonitorsOnce, togglePlugin, unlinkPlugin } = await import("./plugins/loader.ts");
      const { listRemoteMcpAppStatuses } = await import("./plugins/mcp-oauth.ts");
      if (sub === "list") {
        const plugins = await loadPlugins({ force: true });
        const apps = listRemoteMcpAppStatuses();
        console.log("=== 远程应用连接器 (MCP OAuth) ===");
        for (const a of apps) {
          console.log(`  [${a.status.padEnd(12)}] ${a.id.padEnd(16)} ${a.name}  (${a.mcpUrl})`);
        }
        console.log("\n=== 本地标准插件 (~/.ownward/plugins) ===");
        if (!plugins.length) console.log("  (暂无插件)");
        for (const p of plugins) {
          console.log(`  [${p.state.padEnd(8)}] ${p.manifest.id.padEnd(18)} v${p.manifest.version.padEnd(8)} tools=${p.toolNames.length}  ${p.displayDir}`);
        }
        break;
      }
      if (sub === "link" && arg) {
        const r = await linkPlugin(arg, { id: explicitId, replace: rawRest.includes("--replace") });
        console.log(`✅ 已接入插件 [${r.id}]: ${r.linkPath} → ${r.targetDir}`);
        break;
      }
      if (sub === "unlink" && arg) {
        const ok = await unlinkPlugin(arg, { force: rawRest.includes("--force") });
        console.log(ok ? `✅ 已移除插件 [${arg}]` : `插件不存在: ${arg}`);
        break;
      }
      if ((sub === "enable" || sub === "disable") && arg) {
        await togglePlugin(arg, sub === "enable");
        console.log(`✅ 已${sub === "enable" ? "启用" : "停用"}插件 [${arg}]`);
        break;
      }
      if (sub === "monitors-now") {
        const n = await runPluginMonitorsOnce({ force: true });
        console.log(`✅ 已执行插件监控巡检，发出 ${n} 条通知`);
        break;
      }
      console.error(formatHelp("plugins"));
      process.exit(1);
    }

    case "runner-compact": {
      const parsed = parseCliArgs(rawRest, {
        boolFlags: ["--dry-run", "--delete-orphans", "--no-shard", "--no-legacy-index", "--json"],
        valueFlags: ["--retention-days"],
      });
      const dryRun = parsed.flags.has("--dry-run");
      const deleteOrphans = parsed.flags.has("--delete-orphans");
      const noShard = parsed.flags.has("--no-shard");
      const noLegacy = parsed.flags.has("--no-legacy-index");
      const asJson = parsed.flags.has("--json");
      const rdRaw = parsed.values.get("--retention-days");
      const retentionDays = rdRaw !== undefined ? Math.max(0, Number(rdRaw)) : undefined;
      const { compactRunnerStorage } = await import("./runner/storage-compact.ts");
      const r = await compactRunnerStorage(DATA, {
        dryRun,
        deleteOrphans,
        shardPayloads: !noShard,
        cleanLegacyIndex: !noLegacy,
        ...(retentionDays !== undefined && Number.isFinite(retentionDays) ? { retentionDays } : {}),
      });
      if (asJson) { printJson(r); break; }
      const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;
      console.log(`${dryRun ? "[dry-run] " : ""}Runner 存储整理完成：`);
      console.log(`  1. 热事件归档：归档 ${r.archive.archived} 条（裁冗余 delta ${r.archive.droppedDeltas} 条）/ ${r.archive.sessions.length} 会话，热 journal 余 ${r.archive.kept} 条`);
      console.log(`  2. 历史归档裁 delta：扫描 ${r.archiveDeltas.filesScanned} 个文件，重写 ${r.archiveDeltas.filesRewritten} 个，裁掉 ${r.archiveDeltas.droppedDeltas} 条冗余 delta`);
      console.log(`  3. payloads 分片迁移：发现平铺 ${r.sharding.flatFound} 个，迁入 2-hex 子目录 ${r.sharding.migrated} 个，去重 ${r.sharding.deduplicated} 个，错误 ${r.sharding.errors} 个`);
      console.log(`  4. 孤儿 payload 清理：候选 ${r.orphans.candidates} 个，${deleteOrphans ? `删除 ${r.orphans.removed}` : `隔离 ${r.orphans.quarantined}`} 个，跳过新引用 ${r.orphans.skippedReReferenced} 个，释放 ${mb(r.orphans.bytesFreed)}`);
      console.log(`  5. V3 废弃索引清理：${r.legacyIndex.found ? (r.legacyIndex.removed ? `已删除（释放 ${mb(r.legacyIndex.bytesFreed)}）` : `发现可释放 ${mb(r.legacyIndex.bytesFreed)}`) : "无"}`);
      break;
    }

    case "share":
    case "shares": {
      const sub = !rawRest[0] || rawRest[0].startsWith("-") ? "list" : rawRest[0];
      const subRest = sub === "list" && (!rawRest[0] || rawRest[0].startsWith("-")) ? rawRest : rawRest.slice(1);
      const { deleteShare, formatShareDateInTz, listAdminShares, publishShare, rollbackShare, shareVisibilityLabel, updateShare } = await import("./share.ts");

      if (sub === "list") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--all", "--json"] });
        const includeExpired = parsed.flags.has("--all");
        const { shares } = listAdminShares({ includeExpired });
        if (parsed.flags.has("--json")) {
          printJson(shares);
          break;
        }
        if (!shares.length) { console.log("(暂无分享)"); break; }
        for (const s of shares) {
          const exp = s.expired ? "已过期" : s.expiresAt ? formatShareDateInTz(s.expiresAt) : "永久";
          const code = s.visibility === "passcode" && s.passcode ? `  code=${s.passcode}` : "";
          const hist = s.revisions.length ? `  快照:${s.revisions.length}` : "";
          console.log(`  [${shareVisibilityLabel(s.visibility)} v${s.revision}] ${s.token}  ${s.title}  (${exp}${hist})${code}\n         ${s.url}`);
        }
        break;
      }

      if (sub === "publish" || sub === "create") {
        const parsed = parseCliArgs(subRest, {
          boolFlags: ["--json"],
          valueFlags: ["--title", "--visibility", "--expire", "--passcode", "--entry", "--summary", "--slug"],
          aliases: { "-t": "--title", "-v": "--visibility" },
        });
        const rawPath = parsed.positionals[0];
        if (!rawPath) { console.error(formatHelp("shares")); process.exit(1); }
        const sourcePath = resolve(process.cwd(), rawPath);
        const visRaw = parsed.values.get("--visibility")?.trim();
        if (visRaw && visRaw !== "private" && visRaw !== "passcode" && visRaw !== "link") {
          throw new Error(`--visibility 仅支持 private | passcode | link，收到: ${visRaw}`);
        }
        const expRaw = parsed.values.get("--expire");
        const expiresDays = expRaw !== undefined ? Number(expRaw) : undefined;
        if (expiresDays !== undefined && (!Number.isFinite(expiresDays) || expiresDays < 0)) {
          throw new Error(`--expire 需要非负天数（0 表示永久），收到: ${expRaw}`);
        }
        const r = publishShare({
          sourcePath,
          ...(parsed.values.get("--title") ? { title: parsed.values.get("--title") } : {}),
          ...(visRaw ? { visibility: visRaw as "private" | "passcode" | "link" } : {}),
          ...(expiresDays !== undefined ? { expiresDays } : {}),
          ...(parsed.values.get("--passcode") ? { passcode: parsed.values.get("--passcode") } : {}),
          ...(parsed.values.get("--entry") ? { entry: parsed.values.get("--entry") } : {}),
          ...(parsed.values.get("--summary") ? { summary: parsed.values.get("--summary") } : {}),
          ...(parsed.values.get("--slug") ? { slug: parsed.values.get("--slug") } : {}),
        });
        if (parsed.flags.has("--json")) {
          printJson(r);
          break;
        }
        const expLabel = r.entry.expiresAt ? `有效期至 ${formatShareDateInTz(r.entry.expiresAt)}` : "永久有效";
        const codePart = r.passcode ? `  访问码: ${r.passcode}` : "";
        console.log(`✅ 已发布分享 [${r.visibilityLabel} v${r.revision}] (${expLabel})${codePart}`);
        console.log(`   token: ${r.entry.token}`);
        console.log(`   链接:  ${r.url}`);
        if (r.plainUrl && r.plainUrl !== r.url) console.log(`   纯链:  ${r.plainUrl}`);
        break;
      }

      if (sub === "update") {
        const knownUpdateFlags = new Set(["--json", "--title", "--note", "--entry", "--help", "-h"]);
        const hasLeadingHyphenToken = subRest.length >= 2 && subRest[0]!.startsWith("-") && !knownUpdateFlags.has(subRest[0]!.split("=")[0]!);
        const parsed = parseCliArgs(hasLeadingHyphenToken ? subRest.slice(1) : subRest, {
          boolFlags: ["--json"],
          valueFlags: ["--title", "--note", "--entry"],
        });
        const [token, rawPath] = hasLeadingHyphenToken ? [subRest[0], parsed.positionals[0]] : parsed.positionals;
        if (!token || !rawPath) { console.error(formatHelp("shares")); process.exit(1); }
        const sourcePath = resolve(process.cwd(), rawPath);
        const r = publishShare({
          shareId: token,
          sourcePath,
          ...(parsed.values.get("--title") ? { title: parsed.values.get("--title") } : {}),
          ...(parsed.values.get("--note") ? { changeNote: parsed.values.get("--note") } : {}),
          ...(parsed.values.get("--entry") ? { entry: parsed.values.get("--entry") } : {}),
        });
        if (parsed.flags.has("--json")) {
          printJson(r);
          break;
        }
        console.log(`✅ 已原地更新 [${r.visibilityLabel} v${r.revision}]（历史快照 ${r.revisionsCount} 份）: ${r.url}`);
        break;
      }

      if (sub === "rollback" && subRest[0] && subRest[1]) {
        const rev = Number(subRest[1]);
        const r = rollbackShare(subRest[0], rev);
        if (r.ok === false) { console.error(`❌ ${r.msg}`); process.exit(1); }
        console.log(`✅ 已回滚至 v${r.rolledBackTo}（当前 v${r.revision}，权限与访问码不变）: ${r.share.url}`);
        break;
      }

      if (sub === "visibility" && subRest[0] && (subRest[1] === "private" || subRest[1] === "passcode" || subRest[1] === "link")) {
        const r = updateShare(subRest[0], { visibility: subRest[1] });
        if (r.ok === false) { console.error(`❌ ${r.msg}`); process.exit(1); }
        console.log(`✅ 已切换为 [${r.share.visibilityLabel}]: ${r.share.url}${r.share.passcode ? `  访问码: ${r.share.passcode}` : ""}`);
        break;
      }

      if (sub === "reset-code" && subRest[0]) {
        const r = updateShare(subRest[0], { resetPasscode: true });
        if (r.ok === false) { console.error(`❌ ${r.msg}`); process.exit(1); }
        console.log(`✅ 访问码已重置（旧访客 Cookie 立即失效）: ${r.share.passcode}\n   直达链接: ${r.share.url}`);
        break;
      }

      if (sub === "expire" && subRest[0] && subRest[1]) {
        const rawSpec = subRest[1].trim();
        const lower = rawSpec.toLowerCase();
        const patch = lower === "permanent" || lower === "never" || rawSpec === "0"
          ? { permanent: true }
          : /^\d+$/.test(rawSpec)
            ? { expiresDays: Number(rawSpec) }
            : { expiresAt: rawSpec };
        const r = updateShare(subRest[0], patch);
        if (r.ok === false) { console.error(`❌ ${r.msg}`); process.exit(1); }
        const expLabel = r.share.expiresAt ? `有效期至 ${formatShareDateInTz(r.share.expiresAt)}` : "永久有效";
        console.log(`✅ 有效期已修改（${expLabel}）: ${r.share.url}`);
        break;
      }

      if (sub === "delete" && subRest[0]) {
        const ok = deleteShare(subRest[0]);
        console.log(ok ? `✅ 已删除分享 [${subRest[0]}]` : `分享不存在: ${subRest[0]}`);
        process.exit(ok ? 0 : 1);
      }

      console.error(formatHelp("shares"));
      process.exit(1);
    }

    case "memory": {
      const sub = rawRest[0];
      const subRest = rawRest.slice(1);
      if (sub === "briefing") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--json"], valueFlags: ["--days"] });
        const { buildMemoryBriefing, formatTriageBriefingLine } = await import("./memory-triage.ts");
        const { listMemoryReview } = await import("./today/memory-review.ts");
        const days = parsed.values["--days"] ? Number(parsed.values["--days"]) || undefined : undefined;
        const review = listMemoryReview();
        const pendingByScope: Record<string, number> = {};
        for (const it of review.items) {
          const sk = it.scope || "default";
          pendingByScope[sk] = (pendingByScope[sk] || 0) + 1;
        }
        const { briefing, records } = buildMemoryBriefing({ days, pendingByScope });
        if (parsed.flags.has("--json")) { printJson({ ok: true, briefing, pending: review.items.length, records }); break; }
        console.log(`记忆处理简报（今日 ${briefing.todayDate}）：${formatTriageBriefingLine(briefing.today, review.items.length)}`);
        console.log(`近 ${briefing.windowDays} 天累计：${formatTriageBriefingLine(briefing.recent, review.items.length)}${briefing.recent.undone ? `（已撤销 ${briefing.recent.undone} 条）` : ""}`);
        for (const r of records.slice(0, 15)) {
          console.log(`  [${r.date}] (${r.scope || "default"}) ${r.action}${r.undoneAt ? " [已撤销]" : ""} · ${r.text.slice(0, 72)} (${r.id})`);
        }
        break;
      }
      if (sub === "triage") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--dry-run", "--json"], valueFlags: ["--scope"] });
        const { triagePendingCandidates, formatTriageBriefingLine } = await import("./memory-triage.ts");
        const dryRun = parsed.flags.has("--dry-run");
        const rawScope = String(parsed.values["--scope"] || "").trim();
        const scopes = rawScope && rawScope !== "all" ? [rawScope as import("./paths.ts").Scope] : undefined;
        const res = triagePendingCandidates({ scopes, dryRun });
        if (!dryRun) {
          try { await (await import("./memory.ts")).sweepCandidateReminders(); } catch { /* ignore */ }
        }
        if (parsed.flags.has("--json")) { printJson(res); break; }
        console.log(`${dryRun ? "[演练] " : ""}存量记忆分级处理完成（扫描 ${res.scanned} 条）：${formatTriageBriefingLine(res.summary, res.keptForConfirm.length)}`);
        for (const [sk, st] of Object.entries(res.byScope)) {
          console.log(`  - ${sk}: 扫描 ${st.scanned} 条 → 归档 ${st.summary.archived} / 承诺 ${st.summary.committed} / 合并 ${st.summary.merged} / 忽略 ${st.summary.discarded} / 待确认 ${st.summary.needsConfirm}`);
        }
        break;
      }
      if (sub === "undo") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--restore", "--json"], valueFlags: ["--scope"] });
        const entryId = parsed.positionals[0];
        if (!entryId) { console.error(formatHelp("memory")); process.exit(1); }
        const { WORK_SCOPE } = await import("./paths.ts");
        const { undoMemoryTriageEntry } = await import("./memory-triage.ts");
        const scope = (parsed.values["--scope"] || WORK_SCOPE) as import("./paths.ts").Scope;
        const restoreToPending = parsed.flags.has("--restore");
        const res = undoMemoryTriageEntry(scope, entryId, { restoreToPending });
        if (res.ok) {
          try { await (await import("./memory.ts")).sweepCandidateReminders(); } catch { /* ignore */ }
        }
        if (parsed.flags.has("--json")) { printJson(res); process.exit(res.ok ? 0 : 1); }
        console.log(res.ok ? `✅ ${res.msg}` : `❌ ${(res as { msg: string }).msg}`);
        process.exit(res.ok ? 0 : 1);
      }
      if (sub === "sync-curators") {
        const parsed = parseCliArgs(subRest, { boolFlags: ["--dry-run", "--json"] });
        const { syncCuratorShiftPrompts } = await import("./memory-curator-sync.ts");
        const dryRun = parsed.flags.has("--dry-run");
        const res = syncCuratorShiftPrompts({ dryRun });
        if (parsed.flags.has("--json")) { printJson(res); break; }
        console.log(`${dryRun ? "[演练] " : ""}整理员 Shift 提示词同步（${res.file}）：`);
        for (const r of res.results) {
          console.log(`  - ${r.id}: ${r.found ? (r.changed ? (dryRun ? "待更新" : "已更新") : "无变更") : "未找到"}（${r.reason}）`);
        }
        break;
      }
      console.error(formatHelp("memory"));
      process.exit(1);
    }

    case "stage": {
      const proc = Bun.spawn(["bash", join(import.meta.dir, "..", "scripts", "stage.sh"), ...rawRest], {
        stdio: ["inherit", "inherit", "inherit"],
      });
      process.exit(await proc.exited);
    }

    default:
      console.error(`未知命令: ${cmd}\n`);
      console.log(formatHelp());
      process.exit(1);
  }
} catch (err) {
  failCli(err);
}

// ownward V4 daemon 入口：启动核心 HTTP 工作台、连接器、审批巡检与会话维护循环。
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { openAction, sweepActions } from "./actions.ts";
import { TASK_FAIL, optionsOf } from "./choice-options.ts";
import { applyTaskOutcome, taskInterruptLabel } from "./task-outcome.ts";
import { loadTasks, reapExited, updateTask } from "./dispatch.ts";
import { harvestTask } from "./harvest.ts";
import { runHeartbeat } from "./heartbeat.ts";
import { notify } from "./notify.ts";
import { CrashGuard } from "./crash-guard.ts";
import { broadcastInbox, startServer } from "./server.ts";
import { runTriage } from "./triage.ts";
import { DATA, cfg, ensureDir, log, rotateLogFile, startConfigWatch, taskLink, updateState, workbenchUrl } from "./util.ts";
import { roomRoute, taskRoute } from "./notify-target.ts";
import { ensureCompatibleSchema } from "./storage/schema.ts";
import { recoverClaims } from "./spool.ts";
import { reconcileLegacySessionsLogged } from "./sessions/reconcile-log.ts";
import { recoverDispatchingRuns } from "./runs/repository.ts";
import { effectiveSessionMigrationMode, parseSessionMigrationMode } from "./kernel/sessions/contracts.ts";
import { closeLegacyRunningAtStartup } from "./kernel/sessions/legacy-startup-close.ts";

const PID_FILE = join(DATA, "daemon.pid");

function acquireLock() {
  ensureDir(DATA);
  if (existsSync(PID_FILE)) {
    const old = parseInt(readFileSync(PID_FILE, "utf8"), 10);
    try {
      process.kill(old, 0);
      console.error(`Ownward daemon already running (pid ${old})`);
      process.exit(1);
    } catch { /* stale pid */ }
  }
  writeFileSync(PID_FILE, String(process.pid));
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    markLife("signal(SIGTERM/SIGINT)");
    try {
      const { shiftService } = await import("./shift/service.ts");
      await shiftService().stopAndWait(3_000);
    } catch {}
    try {
      const { stopConnectors } = await import("./connectors.ts");
      await Promise.race([stopConnectors(), Bun.sleep(2_000)]);
    } catch {}
    try { unlinkSync(PID_FILE); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => { void cleanup(); });
  process.on("SIGTERM", () => { void cleanup(); });
}

const LIFE_FILE = join(DATA, "logs", "daemon-life.json");
let lifeStartedAt = "";
let lifeMarked = false;

function markLife(how: string, detail = "") {
  if (lifeMarked) return;
  lifeMarked = true;
  try {
    ensureDir(join(DATA, "logs"));
    writeFileSync(LIFE_FILE, JSON.stringify({
      pid: process.pid, startedAt: lifeStartedAt, exitedAt: new Date().toISOString(),
      how, detail: detail.slice(0, 400),
    }));
  } catch {}
}

function traceLife() {
  let prev: any = null;
  try { prev = JSON.parse(readFileSync(LIFE_FILE, "utf8")); } catch {}
  if (prev) {
    const secs = prev.startedAt
      ? Math.round((Date.parse(prev.exitedAt || new Date().toISOString()) - Date.parse(prev.startedAt)) / 1000) : 0;
    const up = secs >= 3600 ? `${(secs / 3600).toFixed(1)}h` : `${Math.round(secs / 60)}m`;
    const how = prev.how || "未留痕（SIGKILL / OOM / 断电）";
    log(`上一代 daemon pid=${prev.pid} 存活 ${up}，死因=${how}${prev.detail ? " · " + prev.detail : ""}`);
  }
  lifeStartedAt = new Date().toISOString();
  lifeMarked = false;
  try { ensureDir(join(DATA, "logs")); writeFileSync(LIFE_FILE, JSON.stringify({ pid: process.pid, startedAt: lifeStartedAt })); } catch {}

  process.on("uncaughtException", (e: any) => {
    const stack = String(e?.stack || e);
    log(`❌ uncaughtException: ${stack.slice(0, 1500)}`);
    markLife("uncaughtException", stack.split("\n").slice(0, 2).join(" | "));
    process.exit(1);
  });
  process.on("unhandledRejection", (r: any) => {
    const stack = String(r?.stack || r);
    log(`❌ unhandledRejection（已捕获，daemon 继续运行）: ${stack.slice(0, 1500)}`);
    if (lifeMarked) return;
    try {
      ensureDir(join(DATA, "logs"));
      writeFileSync(LIFE_FILE, JSON.stringify({
        pid: process.pid, startedAt: lifeStartedAt,
        lastRejection: { at: new Date().toISOString(), detail: stack.split("\n").slice(0, 2).join(" | ") },
      }));
    } catch {}
  });
  process.on("exit", (code) => markLife(`exit(${code})`));
}

function rotateLog() {
  rotateLogFile(join(DATA, "logs", "daemon-v4.log"));
  rotateLogFile(join(DATA, "logs", "daemon.log"));
}

export interface RunnerStartupGate {
  ok: boolean;
  required: boolean;
  errorCode?: "RUNNER_UNAVAILABLE";
  detail?: string;
}

export async function requireRunnerStartupGate(
  sessionMode: "off" | "runner",
  dataRoot = DATA,
  options: { attempts?: number; delayMs?: number; expectedBuild?: string; requiredProviders?: readonly string[] } = {},
): Promise<RunnerStartupGate> {
  if (sessionMode !== "runner" || process.env.OWNWARD_TEST) return { ok: true, required: false };
  const [{ RunnerClient }, { parseRunnerHealth }] = await Promise.all([import("./runner/client.ts"), import("./runner/health-contract.ts")]);
  const attempts = options.attempts ?? 4, delayMs = options.delayMs ?? 250;
  let detail = "Runner unavailable";
  for (let attempt = 0; attempt < attempts; attempt++) {
    let client: InstanceType<typeof RunnerClient> | undefined;
    try {
      client = new RunnerClient(dataRoot, 1_000);
      const reply = await client.request("ping", {});
      const health = parseRunnerHealth({ ok: true, ...reply.body }, {
        expectedBuild: options.expectedBuild ?? (process.env.OWNWARD_RUNNER_BUILD_IDENTITY || process.env.OWNWARD_BUILD_IDENTITY),
        requiredProviders: options.requiredProviders ?? ["claude", "codex"],
      });
      if (health.draining) throw new Error("Runner draining");
      return { ok: true, required: true };
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error);
    } finally {
      client?.close();
    }
    if (attempt + 1 < attempts) await Bun.sleep(delayMs);
  }
  return { ok: false, required: true, errorCode: "RUNNER_UNAVAILABLE", detail };
}

async function main() {
  let sessionMode: "off" | "runner";
  try {
    sessionMode = parseSessionMigrationMode(cfg.architecture?.sessionRunnerMode);
    effectiveSessionMigrationMode(sessionMode, "__startup_validation__", cfg.architecture?.sessionRunnerTaskIds);
  } catch (e) {
    console.error(`Ownward config gate: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(78);
  }
  try {
    ensureCompatibleSchema(DATA);
  } catch (e) {
    console.error(`Ownward schema gate: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(78);
  }
  startConfigWatch();

  if (process.env.OWNWARD_TEST) {
    reconcileLegacySessionsLogged(DATA, "[startup]");
    try { recoverClaims(DATA); } catch (e) { log(`spool recovery failed: ${e}`); }
    const port = parseInt(process.env.OWNWARD_TEST_PORT || "", 10) || 4519;
    cfg.dashboard = { ...cfg.dashboard, port };
    log(`Ownward V4 daemon starting in TEST mode (port ${port}, sources disabled)`);
    startServer();
    return;
  }

  const requiredProviders = Object.entries(cfg.providers ?? {})
    .filter(([, value]: any) => value?.enabled !== false)
    .map(([id]) => id === "claude-code" ? "claude" : id)
    .filter((id) => id === "claude" || id === "codex");
  const runnerGate = await requireRunnerStartupGate(sessionMode, DATA, { requiredProviders });
  if (sessionMode === "runner") {
    void import("./kernel/sessions/service.ts")
      .then(({ KernelSessionService }) => new KernelSessionService(DATA, { mode: "runner", roots: cfg.architecture?.allowedRoots ?? [], taskIds: cfg.architecture?.sessionRunnerTaskIds ?? [] }).resumePending())
      .catch((error) => log(`session runner bridge recovery unavailable (fail-closed): ${error instanceof Error ? error.message : error}`));
  }

  acquireLock();
  updateState((state) => {
    state.health = {
      ...(state.health || {}),
      runner: runnerGate.ok
        ? { ok: true, at: new Date().toISOString() }
        : { ok: false, degraded: true, errorCode: "RUNNER_UNAVAILABLE", at: new Date().toISOString(), detail: runnerGate.detail },
    };
  });
  if (!runnerGate.ok) {
    log(`Runner unavailable; daemon degraded startup: ${runnerGate.detail}`);
    openAction({
      id: "system:runner-unavailable",
      kind: "decide",
      source: "system",
      title: "Runner 不可用，Session 写操作已暂停",
      reason: "核心工作台和事件源继续运行；修复 ai.ownward.v4.runner 后重试 Session 操作。",
      ref: {},
    });
  }

  reconcileLegacySessionsLogged(DATA, "[startup]");
  try {
    const result = closeLegacyRunningAtStartup(DATA, new Date().toISOString(), (entry) => log(`legacy startup close audit: ${JSON.stringify(entry)}`));
    if (result.closed) log(`legacy startup close: ${result.closed} running task(s) → exited(130)`);
  } catch (e) {
    log(`legacy startup close unavailable (fail-closed): ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const recovered = recoverDispatchingRuns(DATA, "daemon_restarted_during_dispatch");
    if (recovered) log(`run recovery: ${recovered} dispatching run(s) → unknown_outcome`);
  } catch (e) { log(`run dispatch recovery failed: ${e}`); }

  const staging = cfg.prerelease?.enabled === true;
  const crashGuard = new CrashGuard(DATA, "boots-v4.json");
  const boot = crashGuard.begin(false);
  if (boot.shouldRollback) {
    console.error("crash loop detected — exiting cleanly without auto-rollback helper");
    process.exit(1);
  }
  rotateLog();
  log(`Ownward V4 daemon starting (pid ${process.pid})${staging ? " — 预发布模式" : ""}`);
  traceLife();
  recoverClaims(DATA);

  import("./paths.ts").then((m) => m.ensureVault()).catch((e) => log(`ensureVault: ${e}`));
  await import("./plugins/loader.ts").then(async (m) => {
    const list = await m.loadPlugins();
    const ready = list.filter((p) => p.state === "ready");
    if (ready.length) log(`plugins: 已加载 ${ready.length} 个插件（${ready.map((p) => p.manifest.id).join(", ")}）`);
    if (!staging) await m.syncPluginShifts({ plugins: list });
  }).catch((e) => log(`plugins start: ${e}`));
  if (!staging) {
    setInterval(() => {
      void import("./plugins/loader.ts").then((m) => m.runPluginMonitorsOnce()).catch((e) => log(`plugin monitors: ${e}`));
    }, 60_000);
    setInterval(async () => {
      try {
        const { findAttentionMcpApps } = await import("./plugins/mcp-oauth.ts");
        const { notify } = await import("./notify.ts");
        const port = cfg.dashboard?.port || 4517;
        const base = cfg.notify?.workbenchUrl?.trim() || `http://localhost:${port}`;
        for (const app of findAttentionMcpApps()) {
          await notify(`${app.name} 授权已失效，需要重新连接`, {
            source: app.category === "broker" ? "stock" : "system",
            level: "act",
            key: `mcp-oauth-expired:${app.id}`,
            context: [app.lastError || "远程 MCP 访问令牌已过期"],
            route: "/?tab=plugins&item=portfolio",
            link: `${base.replace(/\/+$/, "")}/?tab=plugins&item=portfolio`,
          });
        }
      } catch (e) {
        log(`mcp oauth health sweep: ${e}`);
      }
    }, 30 * 60_000);
  }
  await import("./connectors.ts").then((m) => m.startConnectors()).catch((e) => log(`connectors runtime start: ${e instanceof Error ? e.name : "unknown"}`));

  const triageMs = (cfg.triage.intervalMin || 20) * 60_000;
  if (!staging) setInterval(() => runTriage().catch((e) => log(`triage: ${e}`)), triageMs);

  if (sessionMode === "off") {
    void import("./session-service.ts").then(async (m) => {
      if (await m.sweepLegacyApprovalsIfPresent()) setInterval(() => m.sweepLegacyApprovalsIfPresent(), 60_000);
    }).catch((e) => log(`legacy approval sweep disabled: ${e instanceof Error ? e.name : "unknown"}`));
  }
  if (sessionMode !== "off") {
    void import("./kernel/sessions/approval-sweep.ts").then(async (m) => {
      setInterval(() => void m.sweepRunnerApprovals().catch((e) => log(`approval sweep: ${e instanceof Error ? e.name : "unknown"}`)), 60_000);
      (await import("./kernel/sessions/service.ts")).onRunnerApprovalRequested((root) => { if (root === DATA) m.kickRunnerApprovalSweep(root); });
    }).catch((e) => log(`approval sweep disabled: ${e instanceof Error ? e.name : "unknown"}`));
  }
  // 终态即时收尾（单飞串行，避免终态事件与定时 watchSec 竞态，消除 shift_history 已 ok 但 tasks.json 滞留 running 的 60s 窗口）
  let reapKickRunning = false, reapKickDirty = false;
  const kickReap = () => {
    if (reapKickRunning) { reapKickDirty = true; return; }
    reapKickRunning = true;
    void (async () => {
      try {
        do {
          reapKickDirty = false;
          const reapOne = async (t: ReturnType<typeof reapExited>[number]): Promise<void> => {
            if (t.kind === "org-main" || t.kind === "role-main") return;
            try {
              const { writeFlightRecord } = await import("./flight-record.ts");
              await writeFlightRecord(t);
            } catch (e) { log(`flight-record [${t.id}] failed: ${e}`); }

            const { announceTaskEnd, taskEndLabel } = await import("./task-end-notice.ts");
            const targetRoute = t.roomId ? roomRoute(t.roomId) : taskRoute(t.id);
            const targetUrl = t.roomId ? workbenchUrl(targetRoute) : taskLink(t.id);
            const targetMeta = { taskId: t.id, ...(t.roomId ? { roomId: t.roomId } : {}), route: targetRoute, link: targetUrl };
            await announceTaskEnd(t, (ok) => notify(taskEndLabel(t, ok), ok
              ? { source: "dispatch", level: "fyi", key: `task-end:${t.id}`, ...targetMeta }
              : {
                source: "dispatch", level: "act", key: `task-fail:${t.id}`, ...targetMeta,
                context: [`项目：${t.project}`, `任务：${t.task.split("\n")[0].slice(0, 60)}`, `退出码 ${t.exitCode}${t.branch ? `，分支 ${t.branch}` : ""}`],
                actions: [{ text: t.roomId ? "打开协作室" : "打开任务", url: targetUrl, primary: true }],
              }), updateTask, { log });

            if (applyTaskOutcome(t) === "interrupted") {
              await notify(taskInterruptLabel(t), { source: "dispatch", level: "fyi", key: `task-end:${t.id}`, ...targetMeta }).catch((e) => log(`task-end [${t.id}] 中断播报失败：${e}`));
            }
            if (staging) return;
            try {
              const note = await harvestTask(t);
              if (note) updateTask(t.id, { harvested: true, harvestedAt: new Date().toISOString() });
            } catch (e) { log(`auto-harvest [${t.id}] failed: ${e}`); }
          };
          const finished = reapExited();
          if (finished.length) {
            void import("./work-items.ts").then((m) => m.notifyWorkChanged("reap")).catch(() => {});
          }
          for (const t of finished) {
            try { await reapOne(t); } catch (e) { log(`reap [${t.id}] 收尾失败：${e instanceof Error ? e.message : e}`); }
          }
        } while (reapKickDirty);
      } finally { reapKickRunning = false; }
    })();
  };

  if (sessionMode !== "off") {
    // 任务 turn 到达终态立即保序唤醒：同步收敛 tasks.json，并让 sweepAgentLedger 把 outcome 落进台账，再让 sweepAssistantReports 投影回主对话；
    // 10s / watchSec 定时巡检照常保留作重启/遗漏兜底。
    let reportKickRunning = false, reportKickDirty = false;
    const kickReports = () => {
      if (reportKickRunning) { reportKickDirty = true; return; }
      reportKickRunning = true;
      void (async () => {
        try {
          do {
            reportKickDirty = false;
            await import("./agent-mcp.ts").then((m) => m.sweepAgentLedger()).catch((e) => log(`agent ledger sweep: ${e}`));
            await import("./assistant.ts").then((m) => m.sweepAssistantReports()).catch((e) => log(`assistant reports: ${e}`));
            await import("./rooms/engine.ts").then((m) => m.sweepRoomTurns()).catch((e) => log(`room turns sweep: ${e}`));
          } while (reportKickDirty);
        } finally { reportKickRunning = false; }
      })();
    };
    void import("./kernel/sessions/service.ts").then((m) => {
      m.onRunnerTurnTerminal((root) => {
        if (root !== DATA) return;
        kickReap(); kickReports();
        void Promise.all([import("./delivery-actions.ts"), import("./work-items.ts")]).then(([d, { notifyWorkChanged }]) => {
          if (d.reconcileDeliveryJobs(DATA, { startup: false })) notifyWorkChanged("room");
        }).catch(() => {});
      });
    }).catch((e) => log(`turn terminal hook: ${e}`));
    void import("./rooms/engine.ts").then(async (m) => {
      const { notifyWorkChanged } = await import("./work-items.ts");
      m.onRoomEvent(() => notifyWorkChanged("room"));
    }).catch((e) => log(`room event hook: ${e}`));
    setInterval(() => {
      import("./assistant.ts").then((m) => m.sweepAssistantReports()).catch((e) => log(`assistant reports: ${e}`));
      import("./rooms/engine.ts").then((m) => m.sweepRoomTurns()).catch((e) => log(`room turns sweep: ${e}`));
    }, 10_000);
  }
  {
    const sweepDelivery = (startup = false) => void Promise.all([
      import("./delivery-actions.ts"),
      import("./work-items.ts"),
    ]).then(([m, { notifyWorkChanged }]) => {
      const settled = m.reconcileDeliveryJobs(DATA, { startup });
      if (settled) {
        if (startup) log(`delivery reconcile [startup]: settled ${settled} job(s)`);
        notifyWorkChanged("room");
      }
    }).catch((e) => log(`delivery reconcile: ${e}`));
    void import("./rooms/engine.ts").then(() => sweepDelivery(true)).catch(() => sweepDelivery(true));
    setInterval(() => sweepDelivery(false), 4_000);
  }
  if (cfg.assistant?.lark?.enabled === true) {
    void import("./assistant.ts").then(async (m) => {
      const n = await m.assistantRecoverOrphans();
      if (n) log(`assistant: ${n} 句飞书来的没处理完，已回话请重发`);
    }).catch((e) => log(`assistant recover: ${e}`));
  }
  if (sessionMode !== "off" && !staging) {
    void import("./shift/service.ts").then((m) => {
      m.shiftService().setOnSettled(() => kickReap());
      m.shiftService().start();
    }).catch((e) => log(`shift service start failed: ${e}`));
  }
  if (sessionMode !== "off") setInterval(() => { import("./agent-mcp.ts").then((m) => m.sweepAgentLedger()).catch((e) => log(`agent ledger sweep: ${e}`)); }, 10_000);
  if (sessionMode !== "off") setInterval(() => { import("./pr-watch-runner.ts").then((m) => m.sweepPrWatch()).catch((e) => log(`pr watch sweep: ${e}`)); }, 180_000);
  if (sessionMode !== "off") setInterval(() => { import("./watchdog.ts").then((m) => m.sweepWatchdog()).catch((e) => log(`watchdog sweep: ${e}`)); }, 60_000);
  if (sessionMode !== "off") setInterval(() => { import("./session-compact.ts").then((m) => m.sweepCompaction()).catch((e) => log(`compact sweep: ${e}`)); }, 120_000);

  if (sessionMode !== "off") {
    const archive = () => void import("./runner/journals.ts").then((m) => {
      const r = m.archiveRunnerEvents(DATA);
      if (r.archived) log(`event archive: 归档 ${r.archived} 条${r.droppedDeltas ? `（裁冗余 delta ${r.droppedDeltas} 条）` : ""} / ${r.sessions.length} 个会话，热 journal 余 ${r.kept} 条`);
    }).catch((e) => log(`event archive: ${e instanceof Error ? e.message : "unknown"}`));
    setTimeout(archive, 30_000); setInterval(archive, 86_400_000);

    const sweepUp = () => void import("./session-uploads.ts").then((m) => {
      const n = m.sweepUploads();
      if (n) log(`upload sweep: 清理 ${n} 个过期草稿附件目录`);
    }).catch((e) => log(`upload sweep: ${e instanceof Error ? e.message : "unknown"}`));
    setTimeout(sweepUp, 45_000); setInterval(sweepUp, 86_400_000);

    const prune = () => void import("./kernel/sessions/bridge-store.ts").then((m) => {
      const r = m.pruneBridgeCommands(DATA);
      if (r.pruned) log(`bridge prune: 剪掉 ${r.pruned} 条已终结命令，余 ${r.kept} 条`);
    }).catch((e) => log(`bridge prune: ${e instanceof Error ? e.message : "unknown"}`));
    setTimeout(prune, 45_000); setInterval(prune, 86_400_000);

    const pruneIndex = () => void import("./session-index.ts").then((m) => {
      const n = m.sessionIndex(DATA).pruneOldMessages(30);
      if (n) log(`session index prune: 裁剪 ${n} 条过期消息明细`);
    }).catch((e) => log(`session index prune: ${e instanceof Error ? e.message : "unknown"}`));
    setTimeout(pruneIndex, 60_000); setInterval(pruneIndex, 86_400_000);
  }

  {
    const sweep = () => void import("./worktrees.ts").then(async (m) => {
      const r = await m.sweepWorktrees();
      const done = r.results.filter((x) => x.ok).length;
      const left = Object.entries(r.skipped).map(([s, n]) => `${s} ${n}`).join("、");
      if (done || r.results.length) log(`worktree sweep: 清理 ${done} 个，释放 ${(r.freedKb / 1024 / 1024).toFixed(1)}G${left ? `；未动：${left}` : ""}`);
    }).catch((e) => log(`worktree sweep: ${e instanceof Error ? e.message : "unknown"}`));
    if (!staging) { setTimeout(sweep, 120_000); setInterval(sweep, 86_400_000); }
  }

  setInterval(kickReap, (cfg.dispatch?.watchSec || 60) * 1000);

  setTimeout(() => { import("./session-index.ts").then((m) => m.sweepSessionIndex({ roots: cfg.architecture?.allowedRoots ?? [] })).catch((e) => log(`session index: ${e}`)); }, 15_000);
  setInterval(() => { import("./session-index.ts").then((m) => m.sweepSessionIndex({ maxAgeMs: 4_000, roots: cfg.architecture?.allowedRoots ?? [] })).catch((e) => log(`session index: ${e}`)); }, 5_000);
  setTimeout(() => { import("./usage-stats.ts").then((m) => m.sweepUsage()).catch((e) => log(`usage stats: ${e}`)); }, 20_000);
  setInterval(() => { import("./usage-stats.ts").then((m) => m.sweepUsage({ maxAgeMs: 50_000 })).catch((e) => log(`usage stats: ${e}`)); }, 60_000);
  setTimeout(() => { import("./insights/index.ts").then((m) => m.sweepInsights()).catch((e) => log(`insights: ${e}`)); }, 25_000);
  setInterval(() => { import("./insights/index.ts").then((m) => m.sweepInsights({ maxAgeMs: 50_000 })).catch((e) => log(`insights: ${e}`)); }, 60_000);
  if (!staging) {
    setTimeout(() => { import("./insights/index.ts").then((m) => m.refreshWorktreeSnapshot()).catch((e) => log(`insights worktree: ${e}`)); }, 40_000);
    setInterval(() => { import("./insights/index.ts").then((m) => m.refreshWorktreeSnapshot()).catch((e) => log(`insights worktree: ${e}`)); }, 15 * 60_000);
  }
  setInterval(() => { import("./flight-record.ts").then((m) => m.sweepFlights().catch((e) => log(`flight sweep: ${e}`))); }, 300_000);
  if (!staging) {
    setInterval(() => { import("./memory.ts").then((m) => m.sweepMemoryChores().catch((e) => log(`memory chores: ${e}`))); }, 600_000);
    setInterval(() => { import("./capture.ts").then((m) => m.sweepCapture().catch((e) => log(`capture: ${e}`))); }, 1200_000);
    setInterval(() => { import("./harvest.ts").then((m) => m.sweepHarvest().catch((e) => log(`harvest sweep: ${e}`))); }, 600_000);
    setTimeout(() => { import("./memory.ts").then((m) => m.sweepMemoryChores().catch(() => {})); }, 30_000);
    setInterval(() => { import("./session-cleanup.ts").then((m) => { try { m.sweepDaemonTranscripts(); } catch (e) { log(`session cleanup: ${e}`); } }); }, 6 * 3600_000);
    setTimeout(() => { import("./session-cleanup.ts").then((m) => { try { m.sweepDaemonTranscripts(); } catch (e) { log(`session cleanup: ${e}`); } }); }, 60_000);
  }
  setInterval(() => { import("./vault-sync.ts").then((m) => m.syncVault()).catch((e) => log(`vault sync: ${e}`)); }, 1800_000);
  setInterval(() => { import("./dispatch.ts").then((m) => m.sweepTaskTitles().catch(() => {})); }, 300_000);
  setTimeout(() => { import("./dispatch.ts").then((m) => m.sweepTaskTitles().catch(() => {})); }, 15_000);

  sweepActions();
  setInterval(sweepActions, 60_000);
  const hbMs = (cfg.heartbeat.intervalMin || 45) * 60_000;
  if (!staging) {
    setInterval(() => { import("./calendar.ts").then((m) => m.sweepMeetingReminders()).catch((e) => log(`meeting reminders: ${e}`)); }, 60_000);
    setInterval(() => { import("./git-hygiene.ts").then((m) => m.sweepGitHygieneSchedule()).catch((e) => log(`git-hygiene: ${e}`)); }, 60_000);
    setTimeout(() => { import("./share.ts").then((m) => { const n = m.pruneExpiredShares(); if (n) log(`share prune: 清理 ${n} 个过期分享目录`); }).catch((e) => log(`share prune: ${e}`)); }, 90_000);
    setInterval(() => { import("./share.ts").then((m) => { const n = m.pruneExpiredShares(); if (n) log(`share prune: 清理 ${n} 个过期分享目录`); }).catch((e) => log(`share prune: ${e}`)); }, 86_400_000);
    setTimeout(() => {
      runHeartbeat().catch((e) => log(`heartbeat: ${e}`));
      setInterval(() => { runHeartbeat().catch((e) => log(`heartbeat: ${e}`)); }, hbMs);
    }, 60_000);
  }

  startServer();
  if (sessionMode === "runner") {
    const wakeQueue = () => void import("./breaker-actions.ts").then((m) => m.resumeBackgroundAIQueue())
      .catch((e) => log(`breaker queue wake: ${e instanceof Error ? e.name : "unknown"}`));
    setInterval(wakeQueue, 10_000);
  }
  if (!staging) {
    const reconcileBreaker = () => void Promise.all([import("./breaker-actions.ts"), import("./sessions/repository.ts")]).then(([m, { SessionRepository }]) => {
      const changed = m.sweepBreakerNotices((sessionId) => {
        const session = new SessionRepository(DATA).getById(sessionId);
        const task = session && loadTasks().find((t) => session.taskIds.includes(t.id));
        if (task?.kind === "org-main") return taskLink("assistant");
        return task ? taskLink(task.id) : undefined;
      });
      if (changed) broadcastInbox("actions");
    }).catch((e) => log(`breaker notice sweep: ${e instanceof Error ? e.name : "unknown"}`));
    reconcileBreaker();
    setInterval(reconcileBreaker, 10_000);
  }
  if (!crashGuard.markHealthy(boot.state.generation)) {
    throw new Error("crash guard refused healthy marker for current generation");
  }
  log(staging ? "ready (预发布)" : `ready: triage every ${triageMs / 60000}m, heartbeat every ${hbMs / 60000}m`);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`Ownward startup failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(78);
  });
}

// 统一交付动作卡（单任务 + 协作室）与 HUMAN_VIA 红线 4 守门测试。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Action } from "./actions.ts";
import { builtinChoiceHandlers, type ChoiceDeps } from "./choice-handlers.ts";
import type { WorkTask } from "./dispatch.ts";
import {
  buildDeliveryLaunchdPlist,
  buildDeliveryWrapperScript,
  DELIVER_OPTS_EXISTING_PR_SYNCED,
  DELIVER_OPTS_EXISTING_PR_UPDATE,
  DELIVER_OPTS_GIT,
  DELIVER_OPTS_STAGE,
  DELIVER_OPTS_STAGE_WITH_PR,
  DELIVERY_LAUNCHD_PREFIX,
  deliveryArtifactPaths,
  extractDeliveryFailureHint,
  listDeliveryJobs,
  mapOptionToDeliveryKind,
  onDeliveryRoomEvent,
  openDeliveryCard,
  openRoomHaltCard,
  openRoomPlanCard,
  openRoomQaCard,
  parseLaunchdPrintState,
  reconcileDeliveryJobs,
  runDeliveryAction,
  useDeliveryDepsForTest,
} from "./delivery-actions.ts";
import { extractExistingPrUrl, type RepoStatus } from "./repo-panel.ts";
import { listSessionReceipts } from "./session-receipts.ts";
import { getRoom, readTimeline, saveRoom } from "./rooms/store.ts";
import type { Room, RoomOutboundEvent } from "./rooms/types.ts";

describe("交付动作卡与一键发布执行器", () => {
  let root: string;
  let stageRepo: string;
  let gitRepo: string;
  let tasks: WorkTask[];
  let actions: Action[];
  let repoActs: { id: string; action: string; msg?: string }[];
  let stageSpawns: { branch: string; ship: boolean }[];
  let dirtyCount: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ownward-delivery-test-"));
    stageRepo = join(root, "internal");
    gitRepo = join(root, "ordinary");
    mkdirSync(join(stageRepo, ".git"), { recursive: true });
    mkdirSync(join(stageRepo, "scripts"), { recursive: true });
    writeFileSync(join(stageRepo, "scripts", "stage.sh"), "#!/bin/bash\nexit 0\n");
    mkdirSync(join(gitRepo, ".git"), { recursive: true });

    dirtyCount = 0;
    actions = [];
    repoActs = [];
    stageSpawns = [];
    tasks = [
      {
        id: "t-stage",
        project: "internal",
        projectDir: stageRepo,
        cwd: join(root, "wt-stage"),
        branch: "ownward/t-stage",
        task: "重构协作室",
        title: "重构协作室",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
      {
        id: "t-git",
        project: "ordinary",
        projectDir: gitRepo,
        cwd: join(root, "wt-git"),
        branch: "ownward/t-git",
        task: "普通仓修复",
        title: "普通仓修复",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
      {
        id: "t-main",
        project: "ordinary",
        projectDir: gitRepo,
        cwd: gitRepo,
        branch: "main",
        task: "主干任务",
        mode: "claude-bg",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      },
    ];

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => {
        const t = tasks.find((x) => x.id === id)!;
        return {
          branch: t.branch || "main",
          dirty: dirtyCount,
          ahead: 1,
          behind: 0,
          statusShort: dirtyCount ? " M a.ts" : "",
          diffStat: "1 file changed, 10 insertions(+)",
          recentLog: "abc1234 feat",
          isWorktree: t.cwd !== t.projectDir,
          gitOk: true,
          upstream: false,
          pr: null,
        };
      },
      repoAct: async (id, action, msg) => {
        repoActs.push({ id, action, msg });
        return action === "pr" ? "https://github.com/org/repo/pull/42" : `已推送 ${id}`;
      },
      spawnStage: (input) => {
        stageSpawns.push({ branch: input.branch, ship: input.ship });
        input.onExit(0);
      },
      openAction: (a: any) => { actions.push(a); },
      recordNotice: () => null,
      log: () => {},
    });
  });

  afterEach(() => {
    useDeliveryDepsForTest(null);
    rmSync(root, { recursive: true, force: true });
  });

  test("按仓库能力自动生成选项：含 scripts/stage.sh 给预发布上线，普通仓给提 PR", async () => {
    const r1 = await openDeliveryCard("t-stage");
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.options).toEqual([...DELIVER_OPTS_STAGE]);

    const r2 = await openDeliveryCard("t-git");
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.options).toEqual([...DELIVER_OPTS_GIT]);
  });

  test("红线 4：api / vertical 来源一律 403，拒绝触发交付执行与 choice-handler", async () => {
    for (const via of ["api", "vertical"] as const) {
      const r = await runDeliveryAction({ taskId: "t-stage", action: "stage-ship", via });
      expect(r.ok).toBe(false);
      if (!r.ok) expect((r as { ok: false; status?: number }).status).toBe(403);
    }
    expect(stageSpawns.length).toBe(0);

    const deps: ChoiceDeps = {
      task: (id) => tasks.find((t) => t.id === id),
      applyEvolve: async () => "ok",
      interrupt: async () => {},
      markSeen: async () => ({ marked: [] }),
      resendWake: async () => ({ ok: true, msg: "ok" }),
      restartDaemon: async () => "ok",
      recordNotice: () => {},
      log: () => {},
      clock: () => "12-05 02:00",
      resetBreaker: () => ({ ok: true, msg: "ok" }),
    };
    const deliveryHandler = builtinChoiceHandlers(deps).find((h) => h.name === "delivery")!;
    const card: Action = {
      id: "deliver:t-stage",
      kind: "decide",
      source: "delivery",
      title: "可交付放行",
      reason: "test",
      state: "open",
      createdAt: "",
      updatedAt: "",
      ref: { task_id: "t-stage" },
      options: [...DELIVER_OPTS_STAGE],
    };
    const denied = await deliveryHandler.handle(card, "预发布并上线", { via: "api", settle: () => {} });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect((denied as { ok: false; status?: number }).status).toBe(403);
    const allowed = await deliveryHandler.handle(card, "预发布并上线", { via: "web", settle: () => {} });
    expect(allowed.ok).toBe(true);
    expect(stageSpawns).toEqual([{ branch: "ownward/t-stage", ship: true }]);
  });

  test("受保护主干拒绝交付；脏工作区拦 stage-ship、但 pr 可自动提交并开 PR", async () => {
    const onMain = await runDeliveryAction({ taskId: "t-main", action: "pr", via: "web" });
    expect(onMain.ok).toBe(false);

    dirtyCount = 2;
    const dirtyStage = await runDeliveryAction({ taskId: "t-stage", action: "stage-ship", via: "web" });
    expect(dirtyStage.ok).toBe(false);

    const prRes = await runDeliveryAction({ taskId: "t-git", action: "pr", via: "lark" });
    expect(prRes.ok).toBe(true);
    expect(repoActs.map((x) => x.action)).toEqual(["commit", "pr"]);
    expect(listDeliveryJobs({ taskId: "t-git", dataRoot: root })[0]?.url).toBe("https://github.com/org/repo/pull/42");
  });

  test("独立包装脚本可原子落盘退出码与日志，plist 剔除 OWNWARD_* 环境变量", () => {
    const okStage = join(stageRepo, "scripts", "stage-ok.sh");
    const failStage = join(stageRepo, "scripts", "stage-fail.sh");
    writeFileSync(okStage, "#!/bin/bash\necho \"args:$*\"\nexit 0\n", { mode: 0o755 });
    writeFileSync(failStage, "#!/bin/bash\necho \"boom\" >&2\nexit 7\n", { mode: 0o755 });

    const okPaths = deliveryArtifactPaths("dlv-wrap-ok", root);
    mkdirSync(okPaths.dir, { recursive: true });
    mkdirSync(join(root, "logs"), { recursive: true });
    const okLog = join(root, "logs", "dlv-wrap-ok.log");
    writeFileSync(okPaths.wrapperPath, buildDeliveryWrapperScript({
      jobId: "dlv-wrap-ok",
      projectDir: stageRepo,
      stageScriptPath: okStage,
      branch: "ownward/t-stage",
      ship: true,
      resultPath: okPaths.resultPath,
      logPath: okLog,
      appendLog: true,
    }), { mode: 0o700 });
    const okRun = Bun.spawnSync(["/bin/bash", okPaths.wrapperPath]);
    expect(okRun.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(okPaths.resultPath, "utf8"))).toMatchObject({
      jobId: "dlv-wrap-ok",
      exitCode: 0,
    });
    expect(readFileSync(okLog, "utf8")).toContain("args:--ship --ref ownward/t-stage");

    const failPaths = deliveryArtifactPaths("dlv-wrap-fail", root);
    const failLog = join(root, "logs", "dlv-wrap-fail.log");
    writeFileSync(failPaths.wrapperPath, buildDeliveryWrapperScript({
      jobId: "dlv-wrap-fail",
      projectDir: stageRepo,
      stageScriptPath: failStage,
      branch: "ownward/t-stage",
      ship: false,
      resultPath: failPaths.resultPath,
      logPath: failLog,
      appendLog: true,
    }), { mode: 0o700 });
    const failRun = Bun.spawnSync(["/bin/bash", failPaths.wrapperPath]);
    expect(failRun.exitCode).toBe(7);
    expect(JSON.parse(readFileSync(failPaths.resultPath, "utf8"))).toMatchObject({
      jobId: "dlv-wrap-fail",
      exitCode: 7,
    });
    expect(readFileSync(failLog, "utf8")).toContain("boom");

    const plist = buildDeliveryLaunchdPlist({
      label: `${DELIVERY_LAUNCHD_PREFIX}dlv-wrap-ok`,
      wrapperPath: okPaths.wrapperPath,
      projectDir: stageRepo,
      logPath: okLog,
    });
    expect(plist).toContain(`<string>${DELIVERY_LAUNCHD_PREFIX}dlv-wrap-ok</string>`);
    expect(plist).toContain("<key>KeepAlive</key>\n  <false/>");
    expect(plist).not.toContain("OWNWARD_DATA_ROOT");
    expect(plist).not.toContain("OWNWARD_BUILD_IDENTITY");

    expect(parseLaunchdPrintState("  state = running\n  pid = 4242\n")).toEqual({ state: "running" });
    expect(parseLaunchdPrintState("  state = spawn scheduled\n  runs = 0\n  last exit code = (never exited)\n")).toEqual({ state: "pending" });
    expect(parseLaunchdPrintState("  state = waiting\n  last exit code = (never exited)\n")).toEqual({ state: "pending" });
    expect(parseLaunchdPrintState("  state = not running\n  runs = 0\n")).toEqual({ state: "pending" });
    expect(parseLaunchdPrintState("  state = not running\n  last exit code = 0\n")).toEqual({ state: "exited", exitCode: 0 });
    expect(parseLaunchdPrintState("  state = not running\n  last exit code = 137\n")).toEqual({ state: "exited", exitCode: 137 });
  });

  test("daemon 重启后可按结果文件幂等收口独立 launchd 交付任务、更新协作室并清理临时产物", async () => {
    const roomId = "rm-20261206-abc123";
    const room: Room = {
      id: roomId,
      title: "交付测试室",
      goal: "测试独立交付收口",
      scope: "private",
      project: "internal",
      repoDir: stageRepo,
      stage: "deliver",
      status: "ready_to_deliver",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [{
        seat: "dev",
        roleId: "owner-internal",
        roleName: "ownward Owner",
        mode: "rw",
        status: "done",
        taskId: "t-stage",
        branch: "ownward/t-stage",
      }],
      activeSeat: null,
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: "human",
    };
    saveRoom(room, root);

    const cleaned: string[] = [];
    const emitted: RoomOutboundEvent[] = [];
    const off = onDeliveryRoomEvent((ev) => emitted.push(ev));
    try {
      let launchState: { state: "running" } | { state: "pending" } | { state: "exited"; exitCode?: number } | { state: "missing" } = { state: "pending" };
      useDeliveryDepsForTest({
        dataRoot: root,
        task: (id) => tasks.find((t) => t.id === id),
        repoStatus: async (id) => {
          const t = tasks.find((x) => x.id === id)!;
          return {
            branch: t.branch || "main",
            dirty: 0,
            ahead: 1,
            behind: 0,
            statusShort: "",
            diffStat: "1 file changed",
            recentLog: "abc1234 feat",
            isWorktree: true,
            gitOk: true,
            upstream: false,
            pr: null,
          };
        },
        detachMode: "launchd",
        inspectLaunchdJob: () => launchState,
        cleanupLaunchdJob: (label) => cleaned.push(label),
        spawnStage: ({ jobId, dataRoot: dRoot }) => {
          const p = deliveryArtifactPaths(jobId, dRoot);
          mkdirSync(p.dir, { recursive: true });
          writeFileSync(p.wrapperPath, "#!/bin/bash\n");
          writeFileSync(p.plistPath, "<plist/>\n");
          // 模拟进程由独立 launchd 托管，不走进程内 onExit
        },
        openAction: (a: any) => { actions.push(a); },
        recordNotice: () => null,
        log: () => {},
      });

      const started = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage-ship", via: "web" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const job = started.job;
      expect(job.launchdLabel).toBe(`${DELIVERY_LAUNCHD_PREFIX}${job.id}`);
      expect(job.resultPath).toBeTruthy();

      // 刚 bootstrap 处于 pending (spawn scheduled) 宽限期内，以及进入 running 后均不得误杀
      expect(reconcileDeliveryJobs(root)).toBe(0);
      expect(listDeliveryJobs({ roomId, dataRoot: root })[0]?.status).toBe("running");
      launchState = { state: "running" };
      expect(reconcileDeliveryJobs(root)).toBe(0);
      expect(listDeliveryJobs({ roomId, dataRoot: root })[0]?.status).toBe("running");

      // 模拟生产 daemon 已重启，独立 launchd 任务完成后写入结果文件
      launchState = { state: "exited", exitCode: 0 };
      writeFileSync(job.resultPath!, JSON.stringify({
        jobId: job.id,
        exitCode: 0,
        endedAt: "2026-12-06T15:00:00Z",
      }));

      expect(reconcileDeliveryJobs(root, { startup: true })).toBe(1);
      // 再次巡检严格幂等
      expect(reconcileDeliveryJobs(root)).toBe(0);

      const settledJob = listDeliveryJobs({ roomId, dataRoot: root })[0]!;
      expect(settledJob.status).toBe("succeeded");
      expect(settledJob.endedAt).toBe("2026-12-06T15:00:00Z");
      expect(cleaned).toEqual([`${DELIVERY_LAUNCHD_PREFIX}${job.id}`]);

      const artifacts = deliveryArtifactPaths(job.id, root);
      expect(existsSync(artifacts.resultPath)).toBe(false);
      expect(existsSync(artifacts.wrapperPath)).toBe(false);
      expect(existsSync(artifacts.plistPath)).toBe(false);

      const finalRoom = getRoom(roomId, root)!;
      expect(finalRoom.stage).toBe("done");
      expect(finalRoom.status).toBe("done");
      const receipts = readTimeline(roomId, { dataRoot: root }).filter((e) => e.type === "verify_receipt");
      expect(receipts.length).toBe(1);
      expect(receipts[0]?.meta?.verdict).toBe("pass");
      expect(emitted.some((e) => e.type === "timeline" && e.status === "done")).toBe(true);
    } finally {
      off();
    }
  });

  test("同步 bootstrap 失败返回 500；仅预发布成功回 ready_to_deliver；旧任务与非 deliver 房间不被误覆盖；越界路径与非法 label 不执行清理", async () => {
    const roomId = "rm-20261206-ghi789";
    const mkRoom = (stage: Room["stage"], status: Room["status"]): Room => ({
      id: roomId,
      title: "边界测试室",
      goal: "测试边界条件",
      scope: "private",
      project: "internal",
      repoDir: stageRepo,
      stage,
      status,
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [{
        seat: "dev",
        roleId: "owner-internal",
        roleName: "ownward Owner",
        mode: "rw",
        status: "done",
        taskId: "t-stage",
        branch: "ownward/t-stage",
      }],
      activeSeat: null,
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: "human",
    });

    // 1. 同步 bootstrap 失败必须返回 ok: false (500)
    saveRoom(mkRoom("deliver", "ready_to_deliver"), root);
    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => ({
        branch: tasks.find((x) => x.id === id)!.branch || "main",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "abc",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      spawnStage: ({ onExit }) => { onExit(1, "启动独立预发布任务失败（launchctl bootstrap 退出码 1）"); },
      openAction: (a: any) => { actions.push(a); },
      recordNotice: () => null,
      log: () => {},
    });
    const failedLaunch = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage-ship", via: "web" });
    expect(failedLaunch.ok).toBe(false);
    if (!failedLaunch.ok) expect((failedLaunch as { ok: false; status?: number }).status).toBe(500);

    // 2. 仅预发布 (stage) 成功回到 ready_to_deliver
    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => ({
        branch: tasks.find((x) => x.id === id)!.branch || "main",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "abc",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      spawnStage: ({ onExit }) => { onExit(0); },
      openAction: (a: any) => { actions.push(a); },
      recordNotice: () => null,
      log: () => {},
    });
    const stageOnly = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage", via: "web" });
    expect(stageOnly.ok).toBe(true);
    expect(getRoom(roomId, root)?.stage).toBe("deliver");
    expect(getRoom(roomId, root)?.status).toBe("ready_to_deliver");

    // 3. 退回 dev + waiting_human 的房间不得被滞后的旧交付任务覆盖；越界 resultPath 与非法 label 被安全忽略
    saveRoom(mkRoom("dev", "waiting_human"), root);
    const outsideFile = join(root, "keep-me.json");
    writeFileSync(outsideFile, JSON.stringify({ exitCode: 0 }));
    const cleanedLabels: string[] = [];
    useDeliveryDepsForTest({
      dataRoot: root,
      detachMode: "launchd",
      inspectLaunchdJob: () => ({ state: "exited", exitCode: 1 }),
      cleanupLaunchdJob: (l) => cleanedLabels.push(l),
      log: () => {},
    });
    const olderPaths = deliveryArtifactPaths("dlv-older-1", root);
    mkdirSync(olderPaths.dir, { recursive: true });
    writeFileSync(olderPaths.resultPath, JSON.stringify({ jobId: "dlv-older-1", exitCode: 0 }));
    writeFileSync(join(root, "rooms", "delivery-jobs.json"), JSON.stringify([
      {
        id: "dlv-older-1",
        taskId: "t-stage",
        roomId,
        action: "stage-ship",
        branch: "ownward/t-stage",
        status: "running",
        startedAt: "2026-12-06T12:00:00.000Z",
        summary: "old",
        logPath: join(root, "logs", "dlv-older-1.log"),
        resultPath: olderPaths.resultPath,
        launchdLabel: "com.apple.not-ownward",
        via: "web",
      },
      {
        id: "dlv-evil-path",
        taskId: "t-stage",
        action: "stage-ship",
        branch: "ownward/t-stage",
        status: "running",
        startedAt: "2026-12-06T12:00:00.000Z",
        summary: "evil",
        logPath: join(root, "logs", "dlv-evil-path.log"),
        resultPath: outsideFile,
        launchdLabel: "com.apple.Finder",
        via: "web",
      },
    ], null, 2));

    expect(reconcileDeliveryJobs(root, { startup: true })).toBe(2);
    expect(getRoom(roomId, root)?.stage).toBe("dev");
    expect(getRoom(roomId, root)?.status).toBe("waiting_human");
    expect(cleanedLabels).toEqual([]);
    expect(existsSync(outsideFile)).toBe(true);
  });

  test("daemon 启动时清理旧版孤儿 running 交付任务，且不覆盖已切回研发运行中的协作室状态", () => {
    const roomId = "rm-20261206-def456";
    const room: Room = {
      id: roomId,
      title: "活跃研发室",
      goal: "测试孤儿清理保护",
      scope: "private",
      project: "internal",
      repoDir: stageRepo,
      stage: "dev",
      status: "running",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [{
        seat: "dev",
        roleId: "owner-internal",
        roleName: "ownward Owner",
        mode: "rw",
        status: "running",
        taskId: "t-stage",
        branch: "ownward/t-stage",
      }],
      activeSeat: "dev",
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: "human",
    };
    saveRoom(room, root);

    // 写入旧版 daemon 遗留的无 launchdLabel、无 resultPath 的 running 交付任务
    writeFileSync(join(root, "rooms", "delivery-jobs.json"), JSON.stringify([
      {
        id: "dlv-legacy-orphan",
        taskId: "t-stage",
        roomId,
        action: "stage-ship",
        branch: "ownward/t-stage",
        status: "running",
        startedAt: "2026-12-06T13:40:52.014Z",
        summary: "已启动 预发布并上线 (stage --ship)",
        logPath: join(root, "logs", "dlv-legacy-orphan.log"),
        via: "web",
      },
    ], null, 2));

    expect(reconcileDeliveryJobs(root, { startup: true })).toBe(1);
    const settled = listDeliveryJobs({ dataRoot: root })[0]!;
    expect(settled.status).toBe("failed");
    expect(settled.summary).toContain("daemon 重启中断");

    // 不得覆盖当前正在运行的 dev 阶段
    const afterRoom = getRoom(roomId, root)!;
    expect(afterRoom.stage).toBe("dev");
    expect(afterRoom.status).toBe("running");
  });

  test("独立 launchd 任务无结果文件异常退出时按失败收口；缺失状态受宽限期保护", () => {
    const cleaned: string[] = [];
    let probe: { state: "running" } | { state: "exited"; exitCode?: number } | { state: "missing" } = { state: "missing" };
    useDeliveryDepsForTest({
      dataRoot: root,
      detachMode: "launchd",
      inspectLaunchdJob: () => probe,
      cleanupLaunchdJob: (label) => cleaned.push(label),
      log: () => {},
    });

    const startedAt = "2026-12-06T14:00:00.000Z";
    mkdirSync(join(root, "rooms"), { recursive: true });
    writeFileSync(join(root, "rooms", "delivery-jobs.json"), JSON.stringify([
      {
        id: "dlv-crash-1",
        taskId: "t-stage",
        action: "stage-ship",
        branch: "ownward/t-stage",
        status: "running",
        startedAt,
        summary: "running",
        logPath: join(root, "logs", "dlv-crash-1.log"),
        resultPath: deliveryArtifactPaths("dlv-crash-1", root).resultPath,
        launchdLabel: `${DELIVERY_LAUNCHD_PREFIX}dlv-crash-1`,
        via: "web",
      },
    ], null, 2));

    // 15 秒宽限期内非 startup 巡检不误杀
    expect(reconcileDeliveryJobs(root, { nowMs: Date.parse(startedAt) + 5_000 })).toBe(0);

    // 进程异常退出且未写结果文件 → 立即按失败收口
    probe = { state: "exited", exitCode: 137 };
    expect(reconcileDeliveryJobs(root, { nowMs: Date.parse(startedAt) + 6_000 })).toBe(1);
    const settled = listDeliveryJobs({ dataRoot: root })[0]!;
    expect(settled.status).toBe("failed");
    expect(settled.summary).toContain("未写入结果文件");
    expect(cleaned).toEqual([`${DELIVERY_LAUNCHD_PREFIX}dlv-crash-1`]);
  });

  test("stage.sh 语法有效、inside_prod_daemon 准确识别且 schedule_deferred_install 无未绑定变量", () => {
    const scriptPath = join(import.meta.dir, "..", "scripts", "stage.sh");
    const syntax = Bun.spawnSync(["bash", "-n", scriptPath]);
    expect(syntax.exitCode).toBe(0);

    // 外部普通 shell 不应命中 inside_prod_daemon
    const outside = Bun.spawnSync(["bash", "-c", `
      OWNWARD_STAGE_PROD_ROOT="$1" OWNWARD_DAEMON_LABEL="ai.ownward.test.nonexistent.daemon" XPC_SERVICE_NAME="" source "$2"
      if inside_prod_daemon; then exit 10; else exit 0; fi
    `, "_", stageRepo, scriptPath]);
    expect(outside.exitCode).toBe(0);

    // XPC_SERVICE_NAME 匹配时直接命中 inside_prod_daemon（覆盖 double-fork / reparented 进程）
    const byXpc = Bun.spawnSync(["bash", "-c", `
      export XPC_SERVICE_NAME="ai.ownward.test.daemon.xpc"
      OWNWARD_STAGE_PROD_ROOT="$1" OWNWARD_DAEMON_LABEL="ai.ownward.test.daemon.xpc" source "$2"
      if inside_prod_daemon; then exit 0; else exit 12; fi
    `, "_", stageRepo, scriptPath]);
    expect(byXpc.exitCode).toBe(0);

    // 祖先命令包含 $PROD/src/daemon.ts 时必须命中 inside_prod_daemon
    mkdirSync(join(stageRepo, "src"), { recursive: true });
    const fakeDaemon = join(stageRepo, "src", "daemon.ts");
    writeFileSync(fakeDaemon, `#!/bin/bash
      OWNWARD_STAGE_PROD_ROOT="${stageRepo}" OWNWARD_DAEMON_LABEL="ai.ownward.test.nonexistent.daemon" XPC_SERVICE_NAME="" source "${scriptPath}"
      if inside_prod_daemon; then exit 0; else exit 11; fi
    `, { mode: 0o755 });
    const inside = Bun.spawnSync(["/bin/bash", fakeDaemon]);
    expect(inside.exitCode).toBe(0);

    // 相对路径 src/daemon.ts 且 cwd == $PROD 时命中；位于 $DEV/src/daemon.ts 时不误判
    const devRepo = join(root, "dev");
    mkdirSync(join(devRepo, "src"), { recursive: true });
    const fakeDevDaemon = join(devRepo, "src", "daemon.ts");
    writeFileSync(fakeDevDaemon, `#!/bin/bash
      OWNWARD_STAGE_PROD_ROOT="${stageRepo}" OWNWARD_STAGE_DEV_ROOT="${devRepo}" OWNWARD_DAEMON_LABEL="ai.ownward.test.nonexistent.daemon" XPC_SERVICE_NAME="" source "${scriptPath}"
      if inside_prod_daemon; then exit 13; else exit 0; fi
    `, { mode: 0o755 });
    const insideDev = Bun.spawnSync(["/bin/bash", fakeDevDaemon], { cwd: devRepo });
    expect(insideDev.exitCode).toBe(0);

    const relProd = Bun.spawnSync(["/bin/bash", "src/daemon.ts"], { cwd: stageRepo });
    expect(relProd.exitCode).toBe(0);

    // schedule_deferred_install 实际生成脚本与 plist（mock launchctl），严防 set -u unbound variable
    const mockBin = join(root, "mock-bin");
    mkdirSync(mockBin, { recursive: true });
    writeFileSync(join(mockBin, "launchctl"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    const deferredLog = join(root, "deferred.log");
    const deferredRun = Bun.spawnSync(["bash", "-c", `
      export PATH="$3:$PATH"
      OWNWARD_STAGE_PROD_ROOT="$1" OWNWARD_STAGE_DEV_ROOT="$2" source "$4"
      mkdir -p "$STATE"
      schedule_deferred_install "" 0 "$5"
      bash -n "$STATE/deferred-promote.sh"
      test -f "$STATE/promote.plist"
    `, "_", stageRepo, devRepo, mockBin, scriptPath, deferredLog]);
    expect(deferredRun.exitCode).toBe(0);
    expect(readFileSync(join(devRepo, "data", "staging", "deferred-promote.sh"), "utf8")).toContain("bash install.sh");
  });

  test("重复挂交付卡与协作室决策卡一律传 revive: true，已 resolved 的同 taskId 卡片可真实复活并重新推送待拍板 Decision", async () => {
    const calls: { id: string; revive?: boolean }[] = [];
    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => ({
        branch: tasks.find((x) => x.id === id)!.branch || "main",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "abc",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      openAction: (a: any, opts?: { revive?: boolean }) => { calls.push({ id: a.id, revive: opts?.revive }); },
      log: () => {},
    });

    await openDeliveryCard("t-stage", { summary: "第二轮迭代完成" });
    openRoomPlanCard("rm-20261206-abc123", "t-stage", "第二轮方案");
    openRoomQaCard("rm-20261206-abc123", "t-stage", "第二轮验收");
    openRoomHaltCard("rm-20261206-abc123", "t-stage", "再次熔断");
    expect(calls).toEqual([
      { id: "deliver:t-stage", revive: true },
      { id: "room-plan:rm-20261206-abc123", revive: true },
      { id: "room-qa:rm-20261206-abc123", revive: true },
      { id: "room-halt:rm-20261206-abc123", revive: true },
    ]);

    // 真实隔离数据目录端到端验证：actions.ts openAction(revive: true) + ApprovalService 拍板桥同毫秒复活
    const isoData = mkdtempSync(join(tmpdir(), "ownward-delivery-revive-"));
    const actionsMod = JSON.stringify(join(import.meta.dir, "actions.ts"));
    const approvalMod = JSON.stringify(join(import.meta.dir, "kernel", "approval", "service.ts"));
    const script = `
      import { listActions, openAction, resolveActionExact } from ${actionsMod};
      import { ApprovalService } from ${approvalMod};
      const id = "deliver:20261206-q4st";
      const svc = new ApprovalService(process.env.OWNWARD_DATA_ROOT, {
        actions: {
          list: async () => listActions(true),
          choose: async () => ({ status: 200, body: { ok: true, msg: "ok" } }),
          shelve: () => true,
        },
        sessionOfTask: async (tid) => tid,
        notifier: { send: async () => ({ ok: true }) },
      });
      const base = {
        id,
        kind: "decide",
        source: "delivery",
        title: "可交付放行：第一轮",
        reason: "第一轮摘要",
        ref: { task_id: "20261206-q4st" },
        options: ["预发布并上线", "暂不发布"],
      };
      openAction(base, { revive: true });
      await svc.syncAction(listActions(true).find((x) => x.id === id));
      resolveActionExact(id, "option:预发布并上线");
      await svc.syncAction(listActions(true).find((x) => x.id === id));
      const settled = svc.list({ taskId: "20261206-q4st" })[0];
      // 同一任务第二轮再次调用 openAction(..., { revive: true })
      openAction({ ...base, title: "可交付放行：第二轮", reason: "第二轮实验室开关摘要" }, { revive: true });
      const revivedAction = listActions(true).find((x) => x.id === id);
      await svc.syncAction(revivedAction);
      const revivedDecision = svc.list({ taskId: "20261206-q4st" })[0];
      console.log(JSON.stringify({
        settledState: settled?.state,
        revivedActionState: revivedAction?.state,
        revivedActionReason: revivedAction?.reason,
        revivedActionUpdatedLater: revivedAction.updatedAt > (settled.outcome?.at || settled.requestedAt),
        revivedDecisionState: revivedDecision?.state,
        revivedDecisionQuestion: revivedDecision?.subject?.question,
      }));
    `;
    try {
      const runRes = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, OWNWARD_DATA_ROOT: isoData, OWNWARD_CONFIG_ROOT: isoData },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(runRes.exitCode).toBe(0);
      const out = JSON.parse(Buffer.from(runRes.stdout).toString("utf8").trim().split("\n").pop()!);
      expect(out).toEqual({
        settledState: "decided",
        revivedActionState: "open",
        revivedActionReason: "第二轮实验室开关摘要",
        revivedActionUpdatedLater: true,
        revivedDecisionState: "pending",
        revivedDecisionQuestion: "第二轮实验室开关摘要",
      });
    } finally {
      rmSync(isoData, { recursive: true, force: true });
    }
  });

  test("异步发布失败自动提取日志错误行、写任务 Notice、发失败提醒、支持防重并在重启/成功后清除 lastError", async () => {
    const notices: string[] = [];
    const failureAlerts: { taskId: string; summary: string; branch: string }[] = [];
    const workSignals: string[] = [];
    let pendingExit: ((code: number) => void) | null = null;
    let lastLogPath = "";

    const roomId = "rm-20261206-fbc999";
    saveRoom({
      id: roomId,
      title: "冲突回执验证室",
      goal: "验证失败提示与清理",
      scope: "private",
      project: "internal",
      repoDir: stageRepo,
      stage: "deliver",
      status: "ready_to_deliver",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [{
        seat: "dev",
        roleId: "owner-internal",
        roleName: "ownward Owner",
        mode: "rw",
        status: "done",
        taskId: "t-stage",
        branch: "ownward/t-stage",
      }],
      activeSeat: null,
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: "human",
    }, root);

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      repoStatus: async (id) => ({
        branch: tasks.find((x) => x.id === id)!.branch || "main",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "abc",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      spawnStage: (input) => {
        lastLogPath = input.logPath;
        pendingExit = (code) => input.onExit(code);
      },
      recordNotice: (input: any) => { notices.push(input.text); return null; },
      notifyFailure: (input) => { failureAlerts.push({ taskId: input.taskId, summary: input.summary, branch: input.branch }); },
      notifyWorkChanged: (reason) => { workSignals.push(reason); },
      log: () => {},
    });

    // 1. 启动中防重：同一任务重复触发返回 409
    const r1 = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage-ship", via: "web" });
    expect(r1.ok).toBe(true);
    const dup = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage-ship", via: "web" });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect((dup as { ok: false; status?: number }).status).toBe(409);

    // 2. 写入含 ❌ 冲突文件的日志并触发退出码 1
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(
      lastLogPath,
      "\n== 1/6 同步 dev 分支\n   ❌ ownward/t-stage 与最新 master 存在代码冲突（冲突文件：web/public/i18n-en.js）：请在该分支 worktree 执行 git rebase master 解决冲突后重跑\n",
    );
    expect(extractDeliveryFailureHint(lastLogPath)).toContain("冲突文件：web/public/i18n-en.js");
    pendingExit!(1);

    const failedJob = listDeliveryJobs({ taskId: "t-stage", dataRoot: root })[0]!;
    expect(failedJob.status).toBe("failed");
    expect(failedJob.summary).toContain("冲突文件：web/public/i18n-en.js");
    expect(getRoom(roomId, root)?.lastError).toContain("冲突文件：web/public/i18n-en.js");
    expect(failureAlerts.length).toBe(1);
    expect(failureAlerts[0]!.summary).toContain("web/public/i18n-en.js");
    expect(notices.some((n) => n.includes("冲突文件：web/public/i18n-en.js"))).toBe(true);
    expect(workSignals).toContain("delivery-settled");

    // 3. 重新启动预发布立即清除旧 lastError，成功收口保持无 lastError
    const r2 = await runDeliveryAction({ taskId: "t-stage", roomId, action: "stage-ship", via: "web" });
    expect(r2.ok).toBe(true);
    expect(getRoom(roomId, root)?.lastError).toBeUndefined();
    pendingExit!(0);
    expect(getRoom(roomId, root)?.status).toBe("done");
    expect(getRoom(roomId, root)?.lastError).toBeUndefined();
  });

  test("stage.sh sync_dev_branch 遇到代码冲突时报错包含具体冲突文件名并自动 abort 保持 dev 干净", () => {
    const scriptPath = join(import.meta.dir, "..", "scripts", "stage.sh");
    const prodRepo = join(root, "prod-conflict");
    const devRepo = join(root, "dev-conflict");
    mkdirSync(prodRepo, { recursive: true });
    const git = (cwd: string, args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@e.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@e.com" },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${Buffer.from(r.stderr).toString("utf8")}`);
    };
    git(prodRepo, ["init", "-b", "master"]);
    writeFileSync(join(prodRepo, "i18n-en.js"), "a\n");
    git(prodRepo, ["add", "i18n-en.js"]);
    git(prodRepo, ["commit", "-m", "base"]);
    git(prodRepo, ["branch", "dev"]);
    git(prodRepo, ["worktree", "add", devRepo, "dev"]);

    // 特性分支改同一行
    git(prodRepo, ["checkout", "-b", "ownward/feat-conflict"]);
    writeFileSync(join(prodRepo, "i18n-en.js"), "feat\n");
    git(prodRepo, ["commit", "-am", "feat"]);

    // master 改同一行制造冲突
    git(prodRepo, ["checkout", "master"]);
    writeFileSync(join(prodRepo, "i18n-en.js"), "master\n");
    git(prodRepo, ["commit", "-am", "master"]);

    const runRes = Bun.spawnSync(["bash", "-c", `
      OWNWARD_STAGE_PROD_ROOT="$1" OWNWARD_STAGE_DEV_ROOT="$2" source "$3"
      sync_dev_branch "ownward/feat-conflict" 0
    `, "_", prodRepo, devRepo, scriptPath], { stdout: "pipe", stderr: "pipe" });

    expect(runRes.exitCode).not.toBe(0);
    const stderr = Buffer.from(runRes.stderr).toString("utf8");
    expect(stderr).toContain("存在代码冲突");
    expect(stderr).toContain("冲突文件：i18n-en.js");
    // abort 后 dev 工作区必须干净（不留未合并冲突态）
    const status = Bun.spawnSync(["git", "-C", devRepo, "status", "--short"], { stdout: "pipe" });
    expect(Buffer.from(status.stdout).toString("utf8").trim()).toBe("");
  });

  test("已有打开的 PR 时：openDeliveryCard 自动切换选项，runDeliveryAction 幂等推送并复用 PR 不再报 already exists", async () => {
    expect(extractExistingPrUrl(
      'a pull request for branch "fix/dev/daily-audit-20261208-inspection-fixes" into branch "main" already exists:\nhttps://github.com/example/service-standard/pull/251\n',
    )).toBe("https://github.com/example/service-standard/pull/251");
    expect(extractExistingPrUrl("normal error without already-exists marker https://github.com/a/b/pull/1")).toBeNull();
    expect(mapOptionToDeliveryKind("更新已有 PR")).toBe("pr");
    expect(mapOptionToDeliveryKind("确认已有 PR")).toBe("pr");

    const prUrl = "https://github.com/example/service-standard/pull/251";
    const subscribed: Array<{ taskId: string; url: string }> = [];
    let curPr: { number: number; state: string; url: string; isDraft: boolean; title: string } | null = {
      number: 251,
      state: "OPEN",
      url: prUrl,
      isDraft: false,
      title: "fix: 巡检规则修复",
    };
    let curAhead = 0;
    let curUpstream = true;
    let curDirty = 0;
    let prActThrow = false;

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => tasks.find((t) => t.id === id),
      tasks: () => tasks,
      repoStatus: async (id) => {
        const t = tasks.find((x) => x.id === id)!;
        return {
          branch: t.branch || "main",
          dirty: curDirty,
          ahead: curAhead,
          behind: 0,
          statusShort: curDirty ? " M a.go" : "",
          diffStat: "2 files changed, 20 insertions(+)",
          recentLog: "15dbb87f fix: guard",
          isWorktree: true,
          gitOk: true,
          upstream: curUpstream,
          pr: curPr,
        };
      },
      repoAct: async (id, action, msg) => {
        repoActs.push({ id, action, msg });
        if (action === "pr" && prActThrow) {
          throw new Error(`a pull request for branch "fix/dev/daily-audit-20261208-inspection-fixes" into branch "main" already exists:\n${prUrl}\n`);
        }
        return action === "pr" ? prUrl : `已推送 ${id}`;
      },
      openAction: (a: any) => { actions.push(a); },
      subscribePr: (taskId, url) => { subscribed.push({ taskId, url }); },
      recordNotice: () => null,
      log: () => {},
    });

    // 1. 纯 Git 仓已有 OPEN PR 且已全部推送：openDeliveryCard 给出「确认已有 PR / 暂不发布」并附 PR 提示
    const cardSynced = await openDeliveryCard("t-git");
    expect(cardSynced.ok).toBe(true);
    if (cardSynced.ok) {
      expect(cardSynced.options).toEqual([...DELIVER_OPTS_EXISTING_PR_SYNCED]);
      expect(cardSynced.prUrl).toBe(prUrl);
    }
    expect(actions.at(-1)?.reason).toContain("PR #251");

    // 2. 纯 Git 仓已有 OPEN PR 但仍有未推送提交：给出「更新已有 PR / 仅推送分支 / 暂不发布」
    curAhead = 2;
    const cardUpdate = await openDeliveryCard("t-git");
    expect(cardUpdate.ok).toBe(true);
    if (cardUpdate.ok) expect(cardUpdate.options).toEqual([...DELIVER_OPTS_EXISTING_PR_UPDATE]);

    // 3. 含 scripts/stage.sh 的仓已有 OPEN PR：保留预发布上线并把 PR 按钮切换为「更新已有 PR」
    const cardStagePr = await openDeliveryCard("t-stage");
    expect(cardStagePr.ok).toBe(true);
    if (cardStagePr.ok) expect(cardStagePr.options).toEqual([...DELIVER_OPTS_STAGE_WITH_PR]);

    // 4. 点选旧卡上的「提交并开 PR」且分支已干净同步：无需调 gh pr create，直接幂等复用 PR #251 并落盘成功回执
    curAhead = 0;
    curDirty = 0;
    curUpstream = true;
    repoActs.length = 0;
    const reuseClean = await runDeliveryAction({
      taskId: "t-git",
      action: "pr",
      via: "web",
      choiceLabel: "提交并开 PR",
      decisionId: "t-git:action:deliver:t-git",
      actionId: "deliver:t-git",
    });
    expect(reuseClean.ok).toBe(true);
    if (reuseClean.ok) {
      expect(reuseClean.url).toBe(prUrl);
      expect(reuseClean.msg).toContain("已复用已有 PR");
    }
    expect(repoActs).toEqual([]);
    expect(subscribed).toEqual([{ taskId: "t-git", url: prUrl }]);
    const receipt = listSessionReceipts({ taskIds: ["t-git"], dataRoot: root }).at(-1)!;
    expect(receipt.status).toBe("pr_opened");
    expect(receipt.prUrl).toBe(prUrl);

    // 5. 已有 OPEN PR 且工作区仍有未提交改动：自动 commit + push 更新原 PR 并复用链接
    curDirty = 1;
    curAhead = 0;
    repoActs.length = 0;
    const reuseDirty = await runDeliveryAction({ taskId: "t-git", action: "pr", via: "web", choiceLabel: "更新已有 PR" });
    expect(reuseDirty.ok).toBe(true);
    expect(repoActs.map((x) => x.action)).toEqual(["commit", "push"]);

    // 6. 竞态兜底：repoStatus 未查到 PR，但 repoAct("pr") 抛出 GitHub already exists 报错 → 自动补推并幂等复用 PR
    curPr = null;
    curDirty = 0;
    curAhead = 1;
    prActThrow = true;
    repoActs.length = 0;
    const raceRecover = await runDeliveryAction({ taskId: "t-git", action: "pr", via: "web", choiceLabel: "提交并开 PR" });
    expect(raceRecover.ok).toBe(true);
    if (raceRecover.ok) {
      expect(raceRecover.url).toBe(prUrl);
      expect(raceRecover.job.status).toBe("succeeded");
    }
    expect(repoActs.map((x) => x.action)).toEqual(["pr", "push"]);
  });

  test("父子协作任务同仓同分支交付卡去重与联动收敛；不同仓库分支互不误伤；父任务空分支拒挂重复卡", async () => {
    const otherRepo = join(root, "other-repo");
    mkdirSync(join(otherRepo, ".git"), { recursive: true });
    const sharedBranch = "fix/dev/shared-fix";
    const parentTask: WorkTask = {
      id: "t-parent",
      project: "ordinary",
      projectDir: gitRepo,
      cwd: join(root, "wt-parent"),
      branch: sharedBranch,
      task: "父任务巡检修Bug",
      title: "父任务巡检修Bug",
      mode: "agy-bg",
      startedAt: new Date().toISOString(),
      status: "exited",
      exitCode: 0,
    };
    const childSameBranch: WorkTask = {
      id: "t-child-same",
      project: "ordinary",
      projectDir: gitRepo,
      cwd: join(root, "wt-child-same"),
      branch: sharedBranch,
      task: "子任务同分支修Bug",
      title: "子任务同分支修Bug",
      mode: "agy-bg",
      startedAt: new Date().toISOString(),
      status: "exited",
      exitCode: 0,
      delegation: { parentTaskId: "t-parent", rootTaskId: "t-parent", depth: 1, purpose: "work" },
    };
    const childOtherRepo: WorkTask = {
      id: "t-child-other",
      project: "other-repo",
      projectDir: otherRepo,
      cwd: join(root, "wt-child-other"),
      branch: "ownward/t-child-other",
      task: "跨仓子任务修Bug",
      title: "跨仓子任务修Bug",
      mode: "agy-bg",
      startedAt: new Date().toISOString(),
      status: "exited",
      exitCode: 0,
      delegation: { parentTaskId: "t-parent", rootTaskId: "t-parent", depth: 1, purpose: "work" },
    };
    const familyTasks = [parentTask, childSameBranch, childOtherRepo];
    const openActs: Action[] = [];
    const resolvedActs: Array<{ id: string; resolution: string }> = [];
    const notices: Array<{ taskId: string | null; text: string }> = [];
    const statusByTask = new Map<string, RepoStatus>([
      ["t-parent", {
        branch: sharedBranch, dirty: 0, ahead: 1, behind: 0, statusShort: "", diffStat: "1 file changed", recentLog: "aaa1111 fix",
        isWorktree: true, gitOk: true, upstream: false, localAhead: 1, pr: null,
      }],
      ["t-child-same", {
        branch: sharedBranch, dirty: 0, ahead: 1, behind: 0, statusShort: "", diffStat: "1 file changed", recentLog: "aaa1111 fix",
        isWorktree: true, gitOk: true, upstream: false, localAhead: 1, pr: null,
      }],
      ["t-child-other", {
        branch: "ownward/t-child-other", dirty: 0, ahead: 1, behind: 0, statusShort: "", diffStat: "2 files changed", recentLog: "bbb2222 fix",
        isWorktree: true, gitOk: true, upstream: false, localAhead: 1, pr: null,
      }],
    ]);

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => familyTasks.find((t) => t.id === id),
      tasks: () => familyTasks,
      repoStatus: async (id) => statusByTask.get(id)!,
      repoAct: async (id, action) => (action === "pr"
        ? (id === "t-child-other" ? "https://github.com/org/other/pull/99" : "https://github.com/org/ordinary/pull/251")
        : `已推送 ${id}`),
      openAction: (a: any) => {
        const next: Action = {
          ...a,
          state: "open",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        const idx = openActs.findIndex((x) => x.id === next.id);
        if (idx >= 0) openActs[idx] = next;
        else openActs.push(next);
      },
      listActions: () => openActs.filter((a) => a.state === "open"),
      resolveAction: (id, resolution) => {
        const hit = openActs.find((x) => x.id === id && x.state === "open");
        if (!hit) return false;
        hit.state = "resolved";
        hit.resolution = resolution;
        resolvedActs.push({ id, resolution });
        return true;
      },
      recordNotice: (n: any) => { notices.push({ taskId: n.taskId, text: n.text }); return null; },
      log: () => {},
    });

    // 1. 子任务先挂出交付卡 → 父任务对同仓同分支再调 openDeliveryCard 时自动去重复用子任务卡，不建第二张卡
    const childCard = await openDeliveryCard("t-child-same");
    expect(childCard.ok).toBe(true);
    expect(openActs.filter((a) => a.state === "open").map((a) => a.id)).toEqual(["deliver:t-child-same"]);

    const dupParentCard = await openDeliveryCard("t-parent");
    expect(dupParentCard.ok).toBe(true);
    if (dupParentCard.ok) {
      expect(dupParentCard.deduplicated).toBe(true);
      expect(dupParentCard.actionId).toBe("deliver:t-child-same");
      expect(dupParentCard.reusedFromTaskId).toBe("t-child-same");
    }
    expect(openActs.filter((a) => a.state === "open").map((a) => a.id)).toEqual(["deliver:t-child-same"]);

    // 2. 假设历史状态或并发下父/子/跨仓子同时各挂了一张 open 卡：
    //    在子任务上执行「提交并开 PR」后，同仓同分支的父任务卡自动 synced-pr 收敛，跨仓子任务卡不受影响
    openActs.push({
      id: "deliver:t-parent",
      kind: "decide",
      source: "delivery",
      title: "可交付放行：父任务巡检修Bug",
      reason: "test",
      ref: { task_id: "t-parent" },
      options: [...DELIVER_OPTS_GIT],
      state: "open",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await openDeliveryCard("t-child-other");
    expect(openActs.filter((a) => a.state === "open").map((a) => a.id).sort()).toEqual([
      "deliver:t-child-other",
      "deliver:t-child-same",
      "deliver:t-parent",
    ]);

    const childPr = await runDeliveryAction({ taskId: "t-child-same", action: "pr", via: "web", choiceLabel: "提交并开 PR" });
    expect(childPr.ok).toBe(true);
    expect(resolvedActs).toEqual([{ id: "deliver:t-parent", resolution: "synced-pr" }]);
    expect(openActs.find((a) => a.id === "deliver:t-child-other")?.state).toBe("open");
    expect(notices.some((n) => n.taskId === "t-parent" && n.text.includes("pull/251"))).toBe(true);

    // 3. 子任务已开完 PR 且父任务同分支无新增本地改动：父任务再调 openDeliveryCard 直接去重跳过
    openActs.forEach((a) => { if (a.id === "deliver:t-child-same") a.state = "resolved"; });
    statusByTask.set("t-parent", {
      branch: sharedBranch, dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "1 file changed", recentLog: "aaa1111 fix",
      isWorktree: true, gitOk: true, upstream: true, localAhead: 1,
      pr: { number: 251, state: "OPEN", url: "https://github.com/org/ordinary/pull/251", isDraft: false, title: "fix" },
    });
    const afterDoneParent = await openDeliveryCard("t-parent");
    expect(afterDoneParent.ok).toBe(true);
    if (afterDoneParent.ok) {
      expect(afterDoneParent.deduplicated).toBe(true);
      expect(afterDoneParent.options).toEqual([]);
      expect(afterDoneParent.prUrl).toBe("https://github.com/org/ordinary/pull/251");
    }

    // 4. 父任务自己在独立空分支完全无代码改动（而跨仓子任务有交付卡）：拒绝在父任务挂空卡
    statusByTask.set("t-parent", {
      branch: "ownward/t-parent", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "0000000 base",
      isWorktree: true, gitOk: true, upstream: true, localAhead: 0, pr: null,
    });
    const emptyParent = await openDeliveryCard("t-parent");
    expect(emptyParent.ok).toBe(false);
    if (!emptyParent.ok) expect((emptyParent as { ok: false; msg: string }).msg).toContain("无独立代码改动");
  });
});

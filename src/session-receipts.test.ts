// 会话内交付/拍板回执（session-receipts.ts）全链路测试：
// 覆盖日志解析（进行中/等 Runner 空闲/延迟 promote/上线/仅预发布/失败）、持久化折叠、历史 decision+job 配对去重、
// 时间戳稳定插入、/compact 后保留与不污染 Runner journal。
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Decision } from "./kernel/approval/decision.ts";
import { decisionStore } from "./kernel/approval/store.ts";
import type { DevMsg } from "./kernel/sessions/types.ts";
import type { DeliveryJob } from "./rooms/types.ts";
import {
  buildDeliveryReceipt,
  buildSignoffReceipt,
  deliveryKindFromOption,
  inspectDeliveryLog,
  listSessionReceipts,
  mergeReceiptsIntoMessages,
  projectSessionReceipts,
  recordSignoffReceiptIfNeeded,
  resetSessionReceiptStoreForTest,
  upsertSessionReceipt,
} from "./session-receipts.ts";

describe("session-receipts: 交付与拍板回执持久化与投影", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ownward-receipts-test-"));
  });

  afterEach(() => {
    resetSessionReceiptStoreForTest(root);
    rmSync(root, { recursive: true, force: true });
  });

  test("inspectDeliveryLog 准确解析运行中阶段、等待 Runner 空闲与上线终态", () => {
    const logPath = join(root, "dlv-run.log");
    writeFileSync(logPath, [
      "== 1/6 同步 dev 分支",
      "   ✅ dev @ da8f295a fix: modal",
      "== 2/6 验证门（verify.sh）",
      "   ✅ verify.sh 六步全绿",
    ].join("\n"));
    const running = inspectDeliveryLog(logPath, { action: "stage-ship", status: "running", branch: "ownward/t1" });
    expect(running.latestStage).toBe("2/6 验证门（verify.sh）");
    expect(running.waitingIdle).toBeUndefined();
    expect(running.commitSha).toBe("da8f295a");

    writeFileSync(logPath, [
      "== 1/3 合入生产 master 并 push",
      "   ✅ master @ 7eda0fa3 chore(stage): merge ownward/t1 onto master",
      "   ✅ 已推送 origin/master",
      "== 2/3 等生产 Runner 空闲（install.sh 升级 Runner 前只给 60s 排空）",
      "   · 生产还有 2 个轮次在跑，等它们结束…",
    ].join("\n"));
    const waiting = inspectDeliveryLog(logPath, { action: "stage-ship", status: "running", branch: "ownward/t1" });
    expect(waiting.waitingIdle).toBe(true);
    expect(waiting.activeRuns).toBe(2);
    expect(waiting.targetBranch).toBe("master");
    expect(waiting.commitSha).toBe("7eda0fa3");
    expect(waiting.pushed).toBe(true);

    writeFileSync(logPath, [
      "== 1/3 合入生产 master 并 push",
      "   ✅ master @ 7eda0fa3 chore(stage): merge ownward/t1 onto master",
      "   ✅ 已推送 origin/master",
      "== 2/3 等生产 Runner 空闲（install.sh 升级 Runner 前只给 60s 排空）",
      "   ✅ 生产 Runner 空闲",
      "== 3/3 生产发布（install.sh：前端构建 + 配对升级 Runner & daemon，失败自动回滚）",
      "INSTALL_EXIT 0",
      "   ✅ 已回收 4519 预发布实例",
      "   ✅ 生产已发布：7eda0fa3 chore(stage): merge ownward/t1 onto master",
    ].join("\n"));
    const shipped = inspectDeliveryLog(logPath, { action: "stage-ship", status: "succeeded", branch: "ownward/t1" });
    expect(shipped.waitingIdle).toBeUndefined();
    expect(shipped.targetBranch).toBe("master");
    expect(shipped.commitSha).toBe("7eda0fa3");
    expect(shipped.pushed).toBe(true);
    expect(shipped.deployed).toBe(true);
  });

  test("inspectDeliveryLog 支持延迟 promote（ai.ownward.staging.promote）从等待空闲到升级完成/失败", () => {
    const logPath = join(root, "dlv-deferred.log");
    const deferredLog = join(root, "install-20261208.log");
    writeFileSync(deferredLog, "[deferred-promote] waiting for production Runner activeRuns === 0 ...\n");
    writeFileSync(logPath, [
      "== 1/3 合入生产 master 并 push",
      "   ✅ master @ 9988aabb chore(stage): merge ownward/t2 onto master",
      "   ✅ 已推送 origin/master",
      "== 2/3 检测到当前处于生产 Runner 进程树内（免死锁/免自杀移交）",
      "   ✅ 已移交独立 launchd 任务 ai.ownward.staging.promote：待生产 Runner 空闲后自动排空升级生产服务并回收预发布",
      `   · 升级日志：${deferredLog}`,
    ].join("\n"));

    const job: DeliveryJob = {
      id: "dlv-def-1",
      taskId: "t2",
      action: "stage-ship",
      branch: "ownward/t2",
      status: "succeeded",
      startedAt: "2026-12-08T01:00:00.000Z",
      endedAt: "2026-12-08T01:02:00.000Z",
      summary: "预发布并上线 (stage --ship) 已完成",
      logPath,
      via: "web",
    };

    const rWait = buildDeliveryReceipt(job, { liveInspect: true });
    expect(rWait.status).toBe("waiting_idle");
    expect(rWait.targetBranch).toBe("master");
    expect(rWait.commitSha).toBe("9988aabb");
    expect(rWait.pushed).toBe(true);
    expect(rWait.deployed).toBe(false);

    writeFileSync(deferredLog, "[deferred-promote] done\nINSTALL_EXIT 0\n");
    const rDone = buildDeliveryReceipt(job, { liveInspect: true });
    expect(rDone.status).toBe("shipped");
    expect(rDone.deployed).toBe(true);

    writeFileSync(deferredLog, "boom\nINSTALL_EXIT 1\n");
    const rFail = buildDeliveryReceipt(job, { liveInspect: true });
    expect(rFail.status).toBe("failed");
    expect(rFail.deployed).toBe(false);
    expect(rFail.failureStage).toBe("延迟升级生产（install.sh）");
  });

  test("inspectDeliveryLog 准确提取仅预发布地址、失败阶段及合入后等待超时状态", () => {
    const stageLog = join(root, "dlv-stage.log");
    writeFileSync(stageLog, [
      "== 1/6 同步 dev 分支",
      "   ✅ dev @ 11223344 feat: preview",
      "✅ 预发布验证全绿：11223344 feat: preview",
      "   预览地址：http://127.0.0.1:4519 （左上角挂「预发布」标）；确认无误后执行 own stage promote 上生产",
    ].join("\n"));
    const staged = buildDeliveryReceipt({
      id: "dlv-stage-1",
      taskId: "t3",
      action: "stage",
      branch: "ownward/t3",
      status: "succeeded",
      startedAt: "2026-12-08T02:00:00.000Z",
      endedAt: "2026-12-08T02:03:00.000Z",
      summary: "预发布 (:4519) 已完成",
      logPath: stageLog,
      via: "web",
    }, { liveInspect: true });
    expect(staged.status).toBe("staged");
    expect(staged.targetBranch).toBe("dev");
    expect(staged.commitSha).toBe("11223344");
    expect(staged.previewUrl).toBe("http://127.0.0.1:4519");
    expect(staged.deployed).toBe(false);

    const failLog = join(root, "dlv-fail.log");
    writeFileSync(failLog, [
      "== 1/3 合入生产 master 并 push",
      "   ✅ master @ aabbccdd chore(stage): merge ownward/t4 onto master",
      "   ✅ 已推送 origin/master",
      "== 2/3 等生产 Runner 空闲（install.sh 升级 Runner 前只给 60s 排空）",
      "   ❌ 生产 Runner 15 分钟仍未空闲：代码已合入并 push，稍后执行 own stage promote 即可完成重启",
    ].join("\n"));
    const failed = buildDeliveryReceipt({
      id: "dlv-fail-1",
      taskId: "t4",
      action: "stage-ship",
      branch: "ownward/t4",
      status: "failed",
      startedAt: "2026-12-08T03:00:00.000Z",
      endedAt: "2026-12-08T03:15:00.000Z",
      summary: "预发布并上线失败",
      logPath: failLog,
      via: "mobile",
    }, { liveInspect: true });
    expect(failed.status).toBe("failed");
    expect(failed.failureStage).toBe("2/3 等生产 Runner 空闲（install.sh 升级 Runner 前只给 60s 排空）");
    expect(failed.targetBranch).toBe("master");
    expect(failed.commitSha).toBe("aabbccdd");
    expect(failed.pushed).toBe(true);
    expect(failed.deployed).toBe(false);
    expect(failed.errorSummary).toContain("代码已合入并 push");
  });

  test("历史 Decision + DeliveryJob 自动配对去重，且兼容暂不发布 / 搁置带理由 / 非交付拍板", () => {
    mkdirSync(join(root, "rooms"), { recursive: true });
    const logPath = join(root, "dlv-hist.log");
    writeFileSync(logPath, "✅ master @ 7eda0fa3 merge\n✅ 已推送 origin/master\nINSTALL_EXIT 0\n✅ 生产已发布：7eda0fa3 merge\n");

    const jobs: DeliveryJob[] = [
      {
        id: "dlv-hist-1",
        taskId: "t-hist",
        action: "stage-ship",
        branch: "ownward/t-hist",
        status: "succeeded",
        startedAt: "2026-12-07T08:55:16.360Z",
        endedAt: "2026-12-07T09:02:07.000Z",
        summary: "预发布并上线 (stage --ship) 已完成",
        logPath,
        via: "web",
      },
      {
        id: "dlv-hist-pr",
        taskId: "t-pr",
        action: "pr",
        branch: "ownward/t-pr",
        status: "succeeded",
        startedAt: "2026-12-07T14:09:30.740Z",
        endedAt: "2026-12-07T14:09:36.510Z",
        summary: "已提交并创建 PR：https://github.com/org/repo/pull/241",
        url: "https://github.com/org/repo/pull/241",
        via: "mobile",
      },
    ];
    writeFileSync(join(root, "rooms", "delivery-jobs.json"), JSON.stringify(jobs, null, 2));

    const ds = decisionStore(root);
    // 配对历史交付放行卡（与 dlv-hist-1 相差 170ms，必须合并成 1 条，绝不重复）
    ds.append({
      id: "t-hist:action:deliver:t-hist",
      taskId: "t-hist",
      sessionId: "sess-hist",
      requestId: "action:deliver:t-hist",
      runId: "",
      kind: "signoff",
      origin: "action",
      actionId: "deliver:t-hist",
      gate: "other",
      subject: { toolName: "拍板", brief: "可交付放行：优化配置审阅及全站弹窗", options: [{ label: "预发布并上线" }] },
      policy: null,
      state: "decided",
      requestedAt: "2026-12-07T08:38:13.000Z",
      outcome: { by: "human", choice: "answer", answer: "预发布并上线", at: "2026-12-07T08:55:16.530Z", via: "web" },
    });
    // 搁置带理由
    ds.append({
      id: "t-shelve:action:deliver:t-shelve",
      taskId: "t-shelve",
      sessionId: "t-shelve",
      requestId: "action:deliver:t-shelve",
      runId: "",
      kind: "signoff",
      origin: "action",
      actionId: "deliver:t-shelve",
      gate: "other",
      subject: { toolName: "拍板", brief: "可交付放行：重构", options: [{ label: "预发布并上线" }, { label: "暂不发布" }] },
      policy: null,
      state: "decided",
      requestedAt: "2026-12-07T10:00:00.000Z",
      outcome: { by: "human", choice: "deny", answer: "先等 QA 补测", at: "2026-12-07T10:05:00.000Z", via: "web" },
    });
    // 暂不发布
    ds.append({
      id: "t-skip:action:deliver:t-skip",
      taskId: "t-skip",
      sessionId: "t-skip",
      requestId: "action:deliver:t-skip",
      runId: "",
      kind: "signoff",
      origin: "action",
      actionId: "deliver:t-skip",
      gate: "other",
      subject: { toolName: "拍板", brief: "可交付放行：试探分支", options: [{ label: "预发布并上线" }, { label: "暂不发布" }] },
      policy: null,
      state: "decided",
      requestedAt: "2026-12-07T11:00:00.000Z",
      outcome: { by: "human", choice: "answer", answer: "暂不发布", at: "2026-12-07T11:02:00.000Z", via: "lark" },
    });

    const hist = projectSessionReceipts({ taskIds: ["t-hist"], sessionIds: ["sess-hist"], dataRoot: root });
    expect(hist.length).toBe(1);
    expect(hist[0]!.status).toBe("shipped");
    expect(hist[0]!.title).toBe("可交付放行：优化配置审阅及全站弹窗");
    expect(hist[0]!.choiceLabel).toBe("预发布并上线");
    expect(hist[0]!.commitSha).toBe("7eda0fa3");
    expect(hist[0]!.targetBranch).toBe("master");
    expect(hist[0]!.pushed).toBe(true);
    expect(hist[0]!.deployed).toBe(true);

    const pr = projectSessionReceipts({ taskIds: ["t-pr"], dataRoot: root });
    expect(pr.length).toBe(1);
    expect(pr[0]!.status).toBe("pr_opened");
    expect(pr[0]!.prUrl).toBe("https://github.com/org/repo/pull/241");

    // 失败的 PR 作业即便报错文本中含 PR URL，也不在失败回执中误挂 prUrl（避免展示误导性已开 PR 链接）
    const failedPrReceipt = buildDeliveryReceipt({
      id: "dlv-pr-fail",
      taskId: "t-pr-fail",
      action: "pr",
      branch: "fix/dup",
      status: "failed",
      startedAt: "2026-12-09T02:33:27.000Z",
      endedAt: "2026-12-09T02:33:31.000Z",
      summary: 'a pull request already exists: https://github.com/org/repo/pull/251',
      via: "web",
    });
    expect(failedPrReceipt.status).toBe("failed");
    expect(failedPrReceipt.prUrl).toBeUndefined();
    expect(deliveryKindFromOption("更新已有 PR")).toBe("pr");
    expect(deliveryKindFromOption("确认已有 PR")).toBe("pr");

    const shelved = projectSessionReceipts({ taskIds: ["t-shelve"], dataRoot: root });
    expect(shelved.length).toBe(1);
    expect(shelved[0]!.status).toBe("shelved");
    expect(shelved[0]!.reason).toBe("先等 QA 补测");

    const skipped = projectSessionReceipts({ taskIds: ["t-skip"], dataRoot: root });
    expect(skipped.length).toBe(1);
    expect(skipped[0]!.status).toBe("skipped");
    expect(skipped[0]!.via).toBe("lark");
  });

  test("持久化 session-receipts.jsonl 重载后保留、recordSignoffReceiptIfNeeded 与交付作业不重复", () => {
    upsertSessionReceipt({
      id: "dlv-new-1",
      kind: "delivery",
      taskId: "t-new",
      jobId: "dlv-new-1",
      action: "stage-ship",
      title: "交付放行",
      choiceLabel: "预发布并上线",
      actedAt: "2026-12-08T04:00:00.000Z",
      status: "running",
      branch: "ownward/t-new",
      via: "web",
    }, root);

    const dec: Decision = {
      id: "t-new:action:deliver:t-new",
      taskId: "t-new",
      sessionId: "t-new",
      requestId: "action:deliver:t-new",
      runId: "",
      kind: "signoff",
      origin: "action",
      actionId: "deliver:t-new",
      gate: "other",
      subject: { toolName: "拍板", brief: "可交付放行：新特性", options: [{ label: "预发布并上线" }] },
      policy: null,
      state: "decided",
      requestedAt: "2026-12-08T03:59:00.000Z",
      outcome: { by: "human", choice: "answer", answer: "预发布并上线", at: "2026-12-08T04:00:00.200Z", via: "web" },
      rememberLimit: "none",
      risky: false,
    };
    recordSignoffReceiptIfNeeded(dec, root);

    resetSessionReceiptStoreForTest(root);
    const reloaded = listSessionReceipts({ taskIds: ["t-new"], dataRoot: root });
    expect(reloaded.length).toBe(1);
    expect(reloaded[0]!.id).toBe("dlv-new-1");
    expect(reloaded[0]!.title).toBe("可交付放行：新特性");
    expect(reloaded[0]!.decisionId).toBe(dec.id);

    // 非交付拍板照常记一条 decided 回执
    const roomDec: Decision = {
      ...dec,
      id: "t-new:action:room-plan:rm-1",
      requestId: "action:room-plan:rm-1",
      actionId: "room-plan:rm-1",
      subject: { toolName: "拍板", brief: "方案与验收清单待确认", options: [{ label: "批准并转研发开工" }] },
      outcome: { by: "human", choice: "answer", answer: "批准并转研发开工", at: "2026-12-08T03:50:00.000Z", via: "web" },
    };
    const rRoom = buildSignoffReceipt(roomDec);
    expect(rRoom?.status).toBe("decided");
    recordSignoffReceiptIfNeeded(roomDec, root);
    expect(listSessionReceipts({ taskIds: ["t-new"], dataRoot: root }).length).toBe(2);
  });

  test("mergeReceiptsIntoMessages 按 actedAt 稳定插回展示流，/compact 后依然精准归位且不改写原消息顺序", () => {
    const msgs: DevMsg[] = [
      { role: "user", text: "修弹窗", ts: "2026-12-07T08:00:00.000Z" },
      { role: "assistant", text: "请在请求坞点选交付动作", ts: "2026-12-07T08:38:00.000Z" },
      { role: "user", text: "/compact", ts: "2026-12-07T08:41:00.000Z" },
      { role: "system", name: "compact", text: "上下文已压缩", ts: "2026-12-07T08:42:00.000Z" },
    ];
    const rBeforeCompact = {
      id: "r1",
      kind: "delivery" as const,
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "仅放预发布",
      actedAt: "2026-12-07T08:39:00.000Z",
      status: "staged" as const,
      previewUrl: "http://127.0.0.1:4519",
    };
    const rAfterCompact = {
      id: "r2",
      kind: "delivery" as const,
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "预发布并上线",
      actedAt: "2026-12-07T08:55:16.360Z",
      status: "shipped" as const,
      targetBranch: "master",
      commitSha: "7eda0fa3",
      pushed: true,
      deployed: true,
    };

    const merged = mergeReceiptsIntoMessages(msgs, [rAfterCompact, rBeforeCompact]);
    expect(merged.map((m) => (m.name === "delivery-receipt" ? m.receipt!.id : m.text))).toEqual([
      "修弹窗",
      "请在请求坞点选交付动作",
      "r1",
      "/compact",
      "上下文已压缩",
      "r2",
    ]);
    // 原始消息数组未被修改
    expect(msgs.length).toBe(4);
  });

  test("端到端：ApprovalService.decide(signoff) → runDeliveryAction → 运行中/等待空闲/上线全状态只留一条回执", async () => {
    const { ApprovalService } = await import("./kernel/approval/service.ts");
    const { runDeliveryAction, useDeliveryDepsForTest } = await import("./delivery-actions.ts");
    const stageRepo = join(root, "repo-internal");
    mkdirSync(join(stageRepo, ".git"), { recursive: true });
    mkdirSync(join(stageRepo, "scripts"), { recursive: true });
    writeFileSync(join(stageRepo, "scripts", "stage.sh"), "#!/bin/bash\nexit 0\n");

    let logPath = "";
    let finishStage: ((code: number) => void) | null = null;
    let actionState: "open" | "resolved" | "dismissed" = "open";
    const action = {
      id: "deliver:t-e2e",
      kind: "decide" as const,
      source: "delivery",
      title: "可交付放行：端到端回执测试",
      reason: "分支 ownward/t-e2e 已就绪",
      state: actionState,
      createdAt: "2026-12-08T05:00:00.000Z",
      updatedAt: "2026-12-08T05:00:00.000Z",
      ref: { task_id: "t-e2e" },
      options: ["预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"],
    };

    useDeliveryDepsForTest({
      dataRoot: root,
      task: (id) => id === "t-e2e" ? {
        id: "t-e2e",
        project: "internal",
        projectDir: stageRepo,
        cwd: join(root, "wt-e2e"),
        branch: "ownward/t-e2e",
        task: "端到端回执测试",
        title: "端到端回执测试",
        mode: "claude-bg",
        startedAt: "2026-12-08T04:50:00.000Z",
        status: "exited",
        exitCode: 0,
      } : undefined,
      repoStatus: async () => ({
        branch: "ownward/t-e2e",
        dirty: 0,
        ahead: 1,
        behind: 0,
        statusShort: "",
        diffStat: "1 file changed",
        recentLog: "deadbeef feat: e2e",
        isWorktree: true,
        gitOk: true,
        upstream: false,
        pr: null,
      }),
      spawnStage: (input) => {
        logPath = input.logPath;
        mkdirSync(join(root, "logs"), { recursive: true });
        writeFileSync(logPath, "== 2/6 验证门（verify.sh）\n");
        finishStage = (code) => input.onExit(code);
      },
      recordNotice: () => null,
      notifyWorkChanged: () => {},
      log: () => {},
    });

    try {
      const svc = new ApprovalService(root, {
        sessionOfTask: () => "t-e2e",
        actions: {
          list: () => [{ ...action, state: actionState }],
          async choose(_actionId, option, via) {
            const res = await runDeliveryAction({
              taskId: "t-e2e",
              action: option === "预发布并上线" ? "stage-ship" : "stage",
              via,
              decisionId: "t-e2e:action:deliver:t-e2e",
              actionId: action.id,
              choiceLabel: option,
              title: action.title,
            });
            if (res.ok) actionState = "resolved";
            return { status: res.ok ? 200 : 409, body: { ok: res.ok, msg: res.msg } };
          },
          shelve: () => { actionState = "dismissed"; return true; },
        },
      });
      await svc.syncAction(action);
      await svc.decide("t-e2e:action:deliver:t-e2e", { choice: "answer", answer: "预发布并上线" }, "web");

      // 1. 刚点完：只有 1 条回执（无重复），状态 running 且实时读出日志阶段
      let list = projectSessionReceipts({ taskIds: ["t-e2e"], dataRoot: root });
      expect(list.length).toBe(1);
      expect(list[0]!.status).toBe("running");
      expect(list[0]!.choiceLabel).toBe("预发布并上线");
      expect(list[0]!.phase).toBe("2/6 验证门（verify.sh）");

      // 2. 推进到等待 Runner 空闲
      writeFileSync(logPath, "== 1/3 合入生产 master 并 push\n✅ master @ cafebabe merge\n✅ 已推送 origin/master\n== 2/3 等生产 Runner 空闲\n· 生产还有 1 个轮次在跑，等它们结束…\n");
      list = projectSessionReceipts({ taskIds: ["t-e2e"], dataRoot: root });
      expect(list[0]!.status).toBe("waiting_idle");
      expect(list[0]!.phase).toContain("1 个轮次在跑");
      expect(list[0]!.commitSha).toBe("cafebabe");

      // 3. 终态上线成功
      writeFileSync(logPath, "== 1/3 合入生产 master 并 push\n✅ master @ cafebabe merge\n✅ 已推送 origin/master\n== 3/3 生产发布\nINSTALL_EXIT 0\n✅ 生产已发布：cafebabe merge\n");
      finishStage!(0);
      list = projectSessionReceipts({ taskIds: ["t-e2e"], dataRoot: root });
      expect(list.length).toBe(1);
      expect(list[0]!.status).toBe("shipped");
      expect(list[0]!.targetBranch).toBe("master");
      expect(list[0]!.commitSha).toBe("cafebabe");
      expect(list[0]!.pushed).toBe(true);
      expect(list[0]!.deployed).toBe(true);
    } finally {
      useDeliveryDepsForTest(null);
    }
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { isArchived } from "./archived-sessions.ts";
import { loadTasksAt, mutateTasksAt, type WorkTask } from "./dispatch.ts";
import { buildReportDraftCard } from "./lark-cards.ts";
import {
  approveReportDraftWrite,
  evaluateWriteTaskOutcome,
  findFreshDraftForShift,
  getReportDraft,
  listReportDrafts,
  parseDraftKey,
  parseDraftMarkdown,
  reconcileReportDrafts,
  routeReportDrafts,
  saveReportDraft,
  skipReportDraft,
} from "./report-drafts.ts";
import { ShiftService, useShiftServiceForTest } from "./shift/service.ts";
import { routeShifts } from "./shift/routes.ts";
import { saveShifts } from "./shift/store.ts";
import { loadSeenStore } from "./work-items.ts";

const SAMPLE_DRAFT = `# 2026-12-03 日会周表待确认草稿

- **在线文档**：[示例团队周表](https://example.feishu.cn/wiki/DEMO1234567890)

| 目标区域 | 日期 | 差异判定 |
| :--- | :--- | :--- |
| 周四 · 结果 | 2026-12-03 | **空栏待填** |
| 周五 · 计划 | 2026-12-04 | **空栏待填** |

## 二、待确认草稿正文

### 2026-12-03（周四）结果

1. 完成示例模块接口改造并解除创建阻塞。
2. 跟进数据迁移脚本收尾验证。

### 2026-12-04（周五）计划

1. 核实新接口上线覆盖效果。
2. 复核定时巡检双端修复运行情况。
`;

describe("report-drafts", () => {
  let root: string;
  let dataRoot: string;
  let runsRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ownward-drafts-test-"));
    dataRoot = join(root, "data");
    runsRoot = join(root, "runs");
    mkdirSync(join(runsRoot, "work-daily-curator", "2026-12-03"), { recursive: true });
    writeFileSync(join(runsRoot, "work-daily-curator", "2026-12-03", "draft.md"), SAMPLE_DRAFT, "utf8");
    mkdirSync(dataRoot, { recursive: true });
    saveShifts([
      {
        id: "work-daily-curator",
        name: "记忆整理员（工作）｜每日归档与日会周表草稿",
        enabled: true,
        schedule: { kind: "cron", expr: "0 2 * * *", tz: "Asia/Shanghai" },
        prompt: "test",
        roleId: "memory-curator-work",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: null, consecutiveErrors: 0 },
        recentRuns: [
          {
            runAt: new Date().toISOString(),
            scheduledFor: new Date().toISOString(),
            endedAt: new Date().toISOString(),
            taskId: "20261204-vgmq",
            status: "ok",
            summary: "已落盘草稿",
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ], dataRoot);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("解析差异摘要、文档链接与正文预览", () => {
    const parsed = parseDraftMarkdown(SAMPLE_DRAFT);
    expect(parsed.docUrl).toBe("https://example.feishu.cn/wiki/DEMO1234567890");
    expect(parsed.diffSummary).toBe("2 处空栏待填");
    expect(parsed.preview).toContain("2026-12-03（周四）结果");
    expect(parsed.preview).toContain("完成示例模块接口改造");
    expect(parseDraftKey("work-daily-curator:2026-12-03")).toEqual({ jobId: "work-daily-curator", date: "2026-12-03" });
    expect(parseDraftKey("../evil:2026-12-03")).toBeNull();
  });

  test("列表、读取、保存、跳过与停用 Shift 过滤", () => {
    const list = listReportDrafts({ runsRoot, dataRoot });
    expect(list.length).toBe(1);
    expect(list[0]).toMatchObject({
      id: "work-daily-curator:2026-12-03",
      title: "日会周表草稿 · 2026-12-03",
      status: "pending",
      diffSummary: "2 处空栏待填",
      sourceTaskId: "20261204-vgmq",
    });

    const saved = saveReportDraft("work-daily-curator", "2026-12-03", `${SAMPLE_DRAFT}\n3. 补充项\n`, { runsRoot, dataRoot });
    expect(saved.content).toContain("3. 补充项");
    expect(readFileSync(saved.filePath, "utf8")).toContain("3. 补充项");

    skipReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot });
    expect(listReportDrafts({ runsRoot, dataRoot })).toEqual([]);
    expect(listReportDrafts({ runsRoot, dataRoot, includeClosed: true })[0]?.status).toBe("skipped");
  });

  test("人工确认写入派发任务并标为 writing；HTTP 写路由校验 humanWriteDenial", async () => {
    let dispatchedPrompt = "";
    const res = await approveReportDraftWrite("work-daily-curator", "2026-12-03", {
      runsRoot,
      dataRoot,
      dispatchFn: async (opts: any) => {
        dispatchedPrompt = opts.prompt;
        return { id: "20261204-wr01", status: "running" } as any;
      },
    });
    expect(res.ok).toBe(true);
    expect(res.taskId).toBe("20261204-wr01");
    expect(dispatchedPrompt).toContain("人工审阅已确认");
    expect(dispatchedPrompt).toContain("直接执行");
    expect(dispatchedPrompt).toContain("二次确认");
    expect(dispatchedPrompt).toContain("REPORT_WRITE_BLOCKED:");
    expect(dispatchedPrompt).toContain("REPORT_WRITE_FAILED:");
    expect(getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })?.status).toBe("writing");

    // 同草稿在写入中重复点击写入，幂等复用现有写入任务，绝不重复派发
    let dupDispatched = 0;
    const dup = await approveReportDraftWrite("work-daily-curator", "2026-12-03", {
      runsRoot,
      dataRoot,
      dispatchFn: async () => { dupDispatched++; return { id: "dup", status: "running" } as any; },
    });
    expect(dup.taskId).toBe("20261204-wr01");
    expect(dupDispatched).toBe(0);

    const denied = await routeReportDrafts(
      new Request("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip", { method: "POST" }),
      new URL("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip"),
      { runsRoot, dataRoot, humanWriteDenial: () => "仅允许人工触发" },
    );
    expect(denied?.status).toBe(403);
  });

  test("写入任务以 Runner 正常态 exited + exitCode=0 结束时自动完成草稿卡与写入任务卡，且不影响仅查看/生成任务", async () => {
    const mkTask = (id: string, patch: Partial<WorkTask> = {}): WorkTask => ({
      id,
      project: "report-drafts",
      projectDir: runsRoot,
      cwd: runsRoot,
      task: "write",
      mode: "agy-bg",
      engine: true,
      startedAt: "2026-12-04T01:18:00.000Z",
      status: "running",
      ...patch,
    });
    const sourceTask = mkTask("20261204-vgmq", { status: "exited", exitCode: 0, endedAt: "2026-12-04T00:08:00.000Z", shiftJobId: "work-daily-curator" });
    const writeTask = mkTask("20261204-wr01", { status: "running" });
    mutateTasksAt(dataRoot, () => [sourceTask, writeTask]);

    await approveReportDraftWrite("work-daily-curator", "2026-12-03", {
      runsRoot,
      dataRoot,
      nowMs: Date.parse("2026-12-04T01:18:18.000Z"),
      dispatchFn: async () => writeTask,
    });
    // 仍在运行中：保持 writing，不提前完成
    expect(reconcileReportDrafts({ runsRoot, dataRoot }).changed).toBe(false);
    expect(getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })?.status).toBe("writing");

    // 模拟 Runner 正常结束（tasks.json 中 status="exited", exitCode=0）并落盘核验回执
    const endedIso = "2026-12-04T01:21:56.000Z";
    const flightFile = join(root, "flight-wr01.md");
    writeFileSync(flightFile, "# 飞行记录\n\n## 结论\n已完成已审阅草稿的飞书安全局部写入与在线回读核验。\n", "utf8");
    writeFileSync(
      join(runsRoot, "work-daily-curator", "2026-12-03", "write-receipt.json"),
      JSON.stringify({ status: "verified", verified_at: endedIso }),
      "utf8",
    );
    mutateTasksAt(dataRoot, (tasks) => tasks.map((t) => (
      t.id === "20261204-wr01" ? { ...t, status: "exited", exitCode: 0, uncertain: false, endedAt: endedIso, flightPath: flightFile } : t
    )));

    const rec = reconcileReportDrafts({ runsRoot, dataRoot, nowMs: Date.parse("2026-12-04T01:22:00.000Z") });
    expect(rec.changed).toBe(true);
    expect(rec.completedTaskIds).toEqual(["20261204-wr01"]);
    expect(rec.failed).toEqual([]);

    // 草稿卡自动置为 written 并移出今日页待审列表
    expect(listReportDrafts({ runsRoot, dataRoot })).toEqual([]);
    const detail = getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot });
    expect(detail?.status).toBe("written");
    expect(detail?.lastError).toBeUndefined();

    // 仅写入任务卡被自动标 done + 已读 + 归档；来源 Shift 任务不被误动
    const tasksAfter = loadTasksAt(dataRoot);
    expect(tasksAfter.find((t) => t.id === "20261204-wr01")?.status).toBe("done");
    expect(tasksAfter.find((t) => t.id === "20261204-vgmq")?.status).toBe("exited");
    const seen = loadSeenStore(dataRoot);
    expect(seen.seen["20261204-wr01"]).toBeGreaterThanOrEqual(Date.parse(endedIso));
    expect(isArchived("20261204-wr01", Date.parse(endedIso), dataRoot)).toBe(true);
    expect(isArchived("20261204-vgmq", Date.parse("2026-12-04T00:08:00.000Z"), dataRoot)).toBe(false);

    // 已写入完成后的陈旧重复点击不会重复派发；但编辑保存新草稿后恢复待审允许重写
    let dispatchedAgain = 0;
    const already = await approveReportDraftWrite("work-daily-curator", "2026-12-03", {
      runsRoot,
      dataRoot,
      dispatchFn: async () => { dispatchedAgain++; return mkTask("dup"); },
    });
    expect(already.ok).toBe(true);
    expect(already.msg).toContain("已写入飞书");
    expect(dispatchedAgain).toBe(0);

    const edited = saveReportDraft("work-daily-curator", "2026-12-03", `${SAMPLE_DRAFT}\n3. 修订后再写\n`, { runsRoot, dataRoot });
    expect(edited.status).toBe("pending");
  });

  test("写入失败、中断、待确认或退出码 0 但回报冲突/失败时绝不误标完成，保留报错与写入任务", async () => {
    const baseTask: WorkTask = {
      id: "20261204-fail",
      project: "report-drafts",
      projectDir: runsRoot,
      cwd: runsRoot,
      task: "write",
      mode: "agy-bg",
      engine: true,
      startedAt: "2026-12-04T01:18:00.000Z",
      endedAt: "2026-12-04T01:20:00.000Z",
      status: "exited",
    };

    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 1 })).toMatchObject({ kind: "failed", error: "写入任务执行失败（退出码 1）" });
    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 130 })).toMatchObject({ kind: "failed", error: "写入任务已中断（退出码 130），未自动完成" });
    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 143 })).toMatchObject({ kind: "failed", error: "写入任务已中断（退出码 143），未自动完成" });
    expect(evaluateWriteTaskOutcome({ ...baseTask, uncertain: true, exitCode: undefined })).toMatchObject({ kind: "failed" });
    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 0 }, { finalText: "REPORT_WRITE_BLOCKED: 周一结果栏已有手填内容且存在冲突" })).toEqual({
      kind: "failed",
      error: "周一结果栏已有手填内容且存在冲突",
      exitedZero: true,
    });
    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 0 }, { finalText: "REPORT_WRITE_FAILED: 飞书 user token 已过期" })).toEqual({
      kind: "failed",
      error: "飞书 user token 已过期",
      exitedZero: true,
    });
    expect(evaluateWriteTaskOutcome({ ...baseTask, exitCode: 0 }, { finalText: "全程只读核查，未执行任何飞书写入，请先确认。" })).toMatchObject({
      kind: "failed",
      exitedZero: true,
    });

    // 端到端验证：退出码 0 但回报 REPORT_WRITE_BLOCKED 时回到 pending + 保留 lastError + 不归档任务卡
    const flightFile = join(root, "flight-blocked.md");
    writeFileSync(flightFile, "# 飞行记录\n\n## 结论\nREPORT_WRITE_BLOCKED: 在线目标栏已有冲突手填内容\n", "utf8");
    const blockedTask: WorkTask = { ...baseTask, id: "20261204-blk1", status: "running" };
    mutateTasksAt(dataRoot, () => [blockedTask]);
    await approveReportDraftWrite("work-daily-curator", "2026-12-03", {
      runsRoot,
      dataRoot,
      dispatchFn: async () => blockedTask,
    });
    mutateTasksAt(dataRoot, () => [{ ...blockedTask, status: "exited", exitCode: 0, flightPath: flightFile }]);

    const rec = reconcileReportDrafts({ runsRoot, dataRoot });
    expect(rec.changed).toBe(true);
    expect(rec.completedTaskIds).toEqual([]);
    expect(rec.failed).toEqual([
      {
        id: "work-daily-curator:2026-12-03",
        title: "日会周表草稿 · 2026-12-03",
        taskId: "20261204-blk1",
        error: "在线目标栏已有冲突手填内容",
        exitedZero: true,
      },
    ]);
    const list = listReportDrafts({ runsRoot, dataRoot });
    expect(list.length).toBe(1);
    expect(list[0]).toMatchObject({
      status: "pending",
      writeTaskId: "20261204-blk1",
      lastError: "在线目标栏已有冲突手填内容",
    });
    expect(loadTasksAt(dataRoot).find((t) => t.id === "20261204-blk1")?.status).toBe("exited");
    expect(isArchived("20261204-blk1", Date.parse(baseTask.endedAt!), dataRoot)).toBe(false);

    // write-receipt.json 显式记录 conflict 时同样不误标完成
    writeFileSync(
      join(runsRoot, "work-daily-curator", "2026-12-03", "write-receipt.json"),
      JSON.stringify({ status: "conflict", reason: "目标单元格已被修改" }),
      "utf8",
    );
    expect(
      evaluateWriteTaskOutcome(
        { ...baseTask, exitCode: 0 },
        { draftFilePath: join(runsRoot, "work-daily-curator", "2026-12-03", "draft.md") },
      ),
    ).toEqual({ kind: "failed", error: "目标单元格已被修改", exitedZero: true });
  });

  test("历史被 exited=0 误判卡在 pending 的草稿记录自动自愈为 written 并收口，但写后被人工修改过的不误自愈", () => {
    const draftFile = join(runsRoot, "work-daily-curator", "2026-12-03", "draft.md");
    const endedAt = "2026-12-15T01:21:56.328Z";
    const endedDate = new Date(Date.parse(endedAt) - 10_000);
    utimesSync(draftFile, endedDate, endedDate);

    mutateTasksAt(dataRoot, () => [{
      id: "20261215-lh7s",
      project: "report-drafts",
      projectDir: runsRoot,
      cwd: runsRoot,
      task: "write",
      mode: "agy-bg",
      engine: true,
      startedAt: "2026-12-15T01:18:18.040Z",
      endedAt,
      status: "exited",
      exitCode: 0,
      uncertain: false,
    }]);
    writeFileSync(
      join(dataRoot, "report-drafts-state.json"),
      JSON.stringify({
        version: 1,
        records: {
          "work-daily-curator:2026-12-03": {
            status: "pending",
            writeTaskId: "20261215-lh7s",
            approvedAt: "2026-12-15T01:18:18.171Z",
            updatedAt: "2026-12-15T01:22:48.384Z",
            lastError: "写入任务未成功结束（状态：exited，退出码 0）",
          },
        },
      }),
      "utf8",
    );

    const rec = reconcileReportDrafts({ runsRoot, dataRoot, nowMs: Date.parse("2026-12-15T10:00:00.000Z") });
    expect(rec.changed).toBe(true);
    expect(rec.completedTaskIds).toEqual(["20261215-lh7s"]);
    expect(listReportDrafts({ runsRoot, dataRoot })).toEqual([]);
    expect(getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })?.status).toBe("written");
    expect(loadTasksAt(dataRoot).find((t) => t.id === "20261215-lh7s")?.status).toBe("done");
    expect(isArchived("20261215-lh7s", Date.parse(endedAt), dataRoot)).toBe(true);

    // 若草稿文件在任务结束后被用户重新编辑过，则保持 pending 不误自愈
    writeFileSync(
      join(dataRoot, "report-drafts-state.json"),
      JSON.stringify({
        version: 1,
        records: {
          "work-daily-curator:2026-12-03": {
            status: "pending",
            writeTaskId: "20261215-lh7s",
            approvedAt: "2026-12-15T01:18:18.171Z",
            updatedAt: "2026-12-15T01:22:48.384Z",
            lastError: "写入任务未成功结束（状态：exited，退出码 0）",
          },
        },
      }),
      "utf8",
    );
    const newer = new Date(Date.parse(endedAt) + 60_000);
    utimesSync(draftFile, newer, newer);
    expect(reconcileReportDrafts({ runsRoot, dataRoot, nowMs: Date.parse("2026-12-15T10:00:00.000Z") }).changed).toBe(false);
    expect(getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })?.status).toBe("pending");
  });

  test("daemon 接线：reap 收尾与启动时主动调用 reconcileReportDrafts 并推送 SSE", () => {
    const daemon = readFileSync(join(import.meta.dir, "daemon.ts"), "utf8");
    expect(daemon).toContain("reconcileReportDrafts({ dataRoot: DATA })");
    expect(daemon).toContain('broadcastInbox("report-drafts")');
    expect(daemon).toContain('notifyWorkChanged("report-drafts")');
  });

  test("Shift 完成落盘新草稿时触发飞书预览卡（带在 App 打开深链）与通知流，但不占主助手事项卡", async () => {
    const cards: any[] = [];
    const mainPosts: string[] = [];
    const announcements: { title: string; body: string; isError: boolean }[] = [];
    const nowMs = Date.now();
    const svc = new ShiftService({
      root: dataRoot,
      runsRoot,
      now: () => nowMs,
      launchIsolated: async () => ({
        taskId: "20261204-run1",
        mutationId: "dispatch:20261204-run1",
        immediateResult: { ok: true, summary: "已生成草稿" },
      }),
      postMain: async (text) => { mainPosts.push(text); },
      announce: async (title, body, isError) => { announcements.push({ title, body, isError }); },
      sendDraftCard: async (draft) => { cards.push(draft); },
    });

    // 通过 tick 触发一次 scheduled 运行（先放一个已到期的 at/cron 任务）
    const fresh = findFreshDraftForShift("work-daily-curator", nowMs - 10_000, { runsRoot, dataRoot });
    expect(fresh?.id).toBe("work-daily-curator:2026-12-03");

    // 构造飞书预览卡验证包含草稿正文与 ownward://today?draft=... 按钮
    const card = buildReportDraftCard({
      jobId: fresh!.jobId,
      date: fresh!.date,
      title: fresh!.title,
      diffSummary: fresh!.diffSummary,
      preview: fresh!.preview,
      docUrl: fresh!.docUrl,
    });
    expect(card.header.title.content).toBe("📋 日会周表草稿 · 2026-12-03");
    const md = (card.elements[0] as any).text.content as string;
    expect(md).toContain("2 处空栏待填");
    expect(md).toContain("完成示例模块接口改造");
    const actions = (card.elements[1] as any).actions as any[];
    expect(actions.some((b) => b.text.content === "在 App 打开" && b.url === "ownward://today?draft=work-daily-curator%3A2026-12-03")).toBe(true);
    expect(actions.some((b) => b.text.content === "打开工作台" && String(b.url).includes("tab=today&draft=work-daily-curator%3A2026-12-03"))).toBe(true);

    // 触发一次真实 scheduled tick 验证 deliverOutcome 走到 sendDraftCard
    saveShifts([{
      ...svc.list()[0]!,
      state: { nextRunAtMs: nowMs - 1000, consecutiveErrors: 0 },
    }], dataRoot);
    await svc.tick();
    expect(cards.length).toBe(1);
    expect(cards[0].id).toBe("work-daily-curator:2026-12-03");
    expect(announcements.length).toBe(1);
    expect(announcements[0]?.title).toBe("日会周表草稿 · 2026-12-03");
    expect(announcements[0]?.isError).toBe(false);
    expect(mainPosts).toEqual([]);
  });

  test("GET /api/shifts 为有近期草稿的 Shift 附带 latestDraft（含已跳过状态）供三端直达看草稿", async () => {
    const svc = new ShiftService({ root: dataRoot, runsRoot });
    useShiftServiceForTest(svc);
    try {
      const res1 = await routeShifts(new Request("http://127.0.0.1:4517/api/shifts"), new URL("http://127.0.0.1:4517/api/shifts"));
      expect(res1?.status).toBe(200);
      const body1 = await res1!.json() as { ok: boolean; shifts: Array<{ id: string; latestDraft?: { jobId: string; date: string; status: string; title: string } }> };
      expect(body1.ok).toBe(true);
      expect(body1.shifts[0]?.latestDraft).toMatchObject({
        jobId: "work-daily-curator",
        date: "2026-12-03",
        status: "pending",
        title: "日会周表草稿 · 2026-12-03",
      });

      skipReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot });
      const res2 = await routeShifts(new Request("http://127.0.0.1:4517/api/shifts"), new URL("http://127.0.0.1:4517/api/shifts"));
      const body2 = await res2!.json() as { ok: boolean; shifts: Array<{ id: string; latestDraft?: { status: string } }> };
      expect(body2.shifts[0]?.latestDraft?.status).toBe("skipped");
    } finally {
      useShiftServiceForTest(null);
    }
  });

  test("损坏的 report-drafts-state.json 显式报错且绝不静默清空覆盖原文件", async () => {
    const stateFile = join(dataRoot, "report-drafts-state.json");
    for (const bad of ["{corrupt-json", JSON.stringify({ version: 1, records: [] })]) {
      writeFileSync(stateFile, bad, "utf8");
      expect(() => listReportDrafts({ runsRoot, dataRoot })).toThrow(/report-drafts 状态文件/);
      expect(() => getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })).toThrow(/report-drafts 状态文件/);
      expect(() => skipReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })).toThrow(/report-drafts 状态文件/);
      await expect(approveReportDraftWrite("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })).rejects.toThrow(/report-drafts 状态文件/);

      const getRes = await routeReportDrafts(
        new Request("http://127.0.0.1:4517/api/report-drafts"),
        new URL("http://127.0.0.1:4517/api/report-drafts"),
        { runsRoot, dataRoot },
      );
      expect(getRes?.status).toBe(500);
      expect((await getRes!.json() as { ok: boolean }).ok).toBe(false);

      const skipRes = await routeReportDrafts(
        new Request("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip", { method: "POST" }),
        new URL("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip"),
        { runsRoot, dataRoot, humanWriteDenial: () => null },
      );
      expect(skipRes?.status).toBe(400);
      expect(readFileSync(stateFile, "utf8")).toBe(bad);
    }
  });
});

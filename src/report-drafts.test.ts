import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildReportDraftCard } from "./lark-cards.ts";
import {
  approveReportDraftWrite,
  findFreshDraftForShift,
  getReportDraft,
  listReportDrafts,
  parseDraftKey,
  parseDraftMarkdown,
  routeReportDrafts,
  saveReportDraft,
  skipReportDraft,
} from "./report-drafts.ts";
import { ShiftService, useShiftServiceForTest } from "./shift/service.ts";
import { routeShifts } from "./shift/routes.ts";
import { saveShifts } from "./shift/store.ts";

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
    expect(getReportDraft("work-daily-curator", "2026-12-03", { runsRoot, dataRoot })?.status).toBe("writing");

    const denied = await routeReportDrafts(
      new Request("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip", { method: "POST" }),
      new URL("http://127.0.0.1:4517/api/report-drafts/work-daily-curator/2026-12-03/skip"),
      { runsRoot, dataRoot, humanWriteDenial: () => "仅允许人工触发" },
    );
    expect(denied?.status).toBe(403);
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

// 运行洞察后台全量单测：
// 覆盖 insights.sqlite 增量摄取、压实/裁剪跨窗口留存、隐私脱敏、4 大统计维度、Worktree 异步缓存、损坏自愈、GET /api/insights 与 ownward_insights MCP 工具。
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendLedger } from "../agent-mcp.ts";
import { logDecision } from "../approval.ts";
import { appendAsk } from "../ask-ledger.ts";
import { DecisionStore } from "../kernel/approval/store.ts";
import { createTopic, recordTopicVerification } from "../orchestrator/topics.ts";
import { RunnerCommandJournal, RunnerEventJournal } from "../runner/journals.ts";
import { RunRepository } from "../runs/repository.ts";
import { SessionIndexStore } from "../session-index.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { saveShifts } from "../shift/store.ts";
import { resetUsageStatsForTest, sweepUsage } from "../usage-stats.ts";
import {
  computeInsights,
  insightsStore,
  parseInsightsDays,
  resetInsightsStoreForTest,
  resetInsightsSweepsForTest,
  sweepInsights,
} from "./index.ts";
import { appendCompactEvent, appendMcpCall } from "./mcp-log.ts";
import { getWorktreeInsights, WORKTREE_CACHE_KEY } from "./worktree-cache.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) {
    resetInsightsStoreForTest(r);
    resetInsightsSweepsForTest(r);
    resetUsageStatsForTest(r);
    rmSync(r, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ownward-insights-"));
  roots.push(root);
  return {
    root,
    commands: new RunnerCommandJournal(root),
    events: new RunnerEventJournal(root),
  };
}

const NOW = new Date("2026-12-05T06:00:00.000Z");
const daysAgo = (d: number, mins = 0) => new Date(NOW.getTime() - d * 86_400_000 + mins * 60_000).toISOString();

let seq = 0;
function emitTurn(
  f: ReturnType<typeof fixture>,
  sessionId: string,
  at: string,
  opts: { providerId?: string; model?: string; ctxTokens?: number; ctxWindow?: number; durationMs?: number; compactOk?: boolean } = {},
) {
  const n = ++seq;
  const providerId = opts.providerId ?? "claude";
  const commandId = `ic-${n}`;
  const runId = `ir-${n}`;
  const base = { commandId, runId, sessionId, providerId };
  f.commands.accept({ ...base, kind: "start-run", input: JSON.stringify({ text: "secret prompt body" }) }, at);
  f.events.append({ ...base, eventId: `ie-${n}-s`, type: "started", at });
  if (opts.ctxTokens) {
    f.events.append({
      ...base,
      eventId: `ie-${n}-req`,
      type: "usage",
      at,
      payload: JSON.stringify({ scope: "request", inputTokens: opts.ctxTokens, outputTokens: 100, contextTokens: opts.ctxTokens, model: opts.model ?? "claude-opus-4-6" }),
    });
  }
  f.events.append({
    ...base,
    eventId: `ie-${n}-turn`,
    type: "usage",
    at,
    payload: JSON.stringify({
      scope: "turn",
      inputTokens: 12_000,
      outputTokens: 600,
      cacheReadTokens: 8_000,
      cacheCreateTokens: 500,
      contextWindow: opts.ctxWindow ?? 200_000,
      model: opts.model ?? "claude-opus-4-6",
      costUsd: 0.25,
      durationMs: opts.durationMs ?? 4_000,
    }),
  });
  if (opts.compactOk) {
    f.events.append({
      ...base,
      eventId: `ie-${n}-cmp`,
      type: "provider-notice",
      at,
      payload: JSON.stringify({ category: "compact_ok", text: "Compacted" }),
    });
  }
  f.events.append({ ...base, eventId: `ie-${n}-end`, type: "completed", at });
  return { commandId, runId };
}

describe("parseInsightsDays", () => {
  test("校验范围 1..90，默认与非法回退 7", () => {
    expect(parseInsightsDays(null)).toBe(7);
    expect(parseInsightsDays("")).toBe(7);
    expect(parseInsightsDays("7")).toBe(7);
    expect(parseInsightsDays("14")).toBe(14);
    expect(parseInsightsDays("30")).toBe(30);
    expect(parseInsightsDays("90")).toBe(90);
    expect(parseInsightsDays("0")).toBe(7);
    expect(parseInsightsDays("91")).toBe(7);
    expect(parseInsightsDays("bad")).toBe(7);
  });
});

describe("sweepInsights + computeInsights 全维度统计与隐私边界", () => {
  test("聚合 4 大维度：角色健康与休眠、单轮/多轮摩擦与审批 P50/P90、总管编排与 MCP 调用、Shift/引擎/Worktree，且绝不泄露敏感正文", async () => {
    const f = fixture();
    const secretPrompt = "SUPER_SECRET_PASSWORD_12345_NEVER_EXPOSE";
    const secretBash = "git push origin main --token=SECRET_TOKEN_XYZ";

    // 1. tasks.json + sessions
    const repo = new SessionRepository(f.root);
    repo.reserve({ taskId: "t-single", providerId: "claude", cwd: f.root });
    repo.reserve({ taskId: "t-multi", providerId: "agy", cwd: f.root });
    const tasks = [
      { id: "t-single", project: "ownward", projectDir: f.root, cwd: f.root, task: secretPrompt, title: "修登录跳转", mode: "claude-bg", engine: true, roleId: "owner-web", roleName: "Web Owner", status: "done", startedAt: daysAgo(1), endedAt: daysAgo(1, 2) },
      { id: "t-multi", project: "ownward", projectDir: f.root, cwd: f.root, task: secretPrompt, title: "重构调度流水线并加指标告警支持超长标题截断检查", mode: "agy-bg", engine: true, roleId: "owner-core", roleName: "Core Owner", status: "done", startedAt: daysAgo(2), endedAt: daysAgo(2, 10), lastCompactAt: daysAgo(2, 5), lastCompactCtx: 185_000 },
      { id: "org-1", kind: "org-main", project: "vault", projectDir: f.root, cwd: f.root, task: "main", mode: "claude-bg", engine: true, status: "running", startedAt: daysAgo(5) },
    ];
    writeFileSync(join(f.root, "tasks.json"), JSON.stringify(tasks));

    // 2. Runner events (turns, peak context, compact_ok) + runs.jsonl
    const r1 = emitTurn(f, "t-single", daysAgo(1), { providerId: "claude", model: "claude-opus-4-6", ctxTokens: 45_000, ctxWindow: 200_000, durationMs: 3_000 });
    const r2a = emitTurn(f, "t-multi", daysAgo(2), { providerId: "agy", model: "gemini-2.5-pro", ctxTokens: 160_000, ctxWindow: 1_000_000, durationMs: 5_000 });
    const r2b = emitTurn(f, "t-multi", daysAgo(2, 4), { providerId: "agy", model: "gemini-2.5-pro", ctxTokens: 240_000, ctxWindow: 1_000_000, durationMs: 7_000, compactOk: true });

    const runRepo = new RunRepository(f.root);
    const appendRunLifecycle = (idPrefix: string, atStart: string, atEnd: string, rec: { commandId: string; runId: string }, taskId: string, providerId: string, terminal: "run-completed" | "run-failed") => {
      runRepo.append({ schemaVersion: 1, eventId: `${idPrefix}-acc`, type: "command-accepted", at: atStart, commandId: rec.commandId, runId: rec.runId, taskId, sessionId: taskId, providerId });
      runRepo.append({ schemaVersion: 1, eventId: `${idPrefix}-st`, type: "run-started", at: atStart, commandId: rec.commandId, runId: rec.runId, taskId, sessionId: taskId, providerId });
      runRepo.append({ schemaVersion: 1, eventId: `${idPrefix}-end`, type: terminal, at: atEnd, commandId: rec.commandId, runId: rec.runId, taskId, sessionId: taskId, providerId, ...(terminal === "run-failed" ? { reason: "exit 1" } : {}) });
    };
    appendRunLifecycle("re1", daysAgo(1), daysAgo(1, 1), r1, "t-single", "claude", "run-completed");
    appendRunLifecycle("re2", daysAgo(2), daysAgo(2, 1), r2a, "t-multi", "agy", "run-completed");
    appendRunLifecycle("re3", daysAgo(2, 4), daysAgo(2, 5), r2b, "t-multi", "agy", "run-failed");

    // 3. sessions-v4.sqlite（人机追问 + 手动 /compact）
    const sIdx = new SessionIndexStore(join(f.root, "index", "sessions-v4.sqlite"));
    sIdx.upsert(
      { key: "runner:t-single", kind: "runner", sessionId: "t-single", taskId: "t-single", providerId: "claude", signature: "sig-1", source: "", msgs: 2, userMsgs: 1, lastText: "done", lastRole: "assistant", lastAt: Date.parse(daysAgo(1)), turn: "idle", pending: [] },
      [
        { role: "user", text: secretPrompt, ts: daysAgo(1) },
        { role: "assistant", text: "done", ts: daysAgo(1, 1) },
      ],
    );
    sIdx.upsert(
      { key: "runner:t-multi", kind: "runner", sessionId: "t-multi", taskId: "t-multi", providerId: "agy", signature: "sig-2", source: "", msgs: 7, userMsgs: 4, lastText: "ok", lastRole: "assistant", lastAt: Date.parse(daysAgo(2, 6)), turn: "idle", pending: [] },
      [
        { role: "user", text: secretPrompt, ts: daysAgo(2) },
        { role: "assistant", text: "first", ts: daysAgo(2, 1) },
        { role: "user", text: "补测一下边界", ts: daysAgo(2, 2) },
        { role: "user", text: "/compact", ts: daysAgo(2, 3) },
        { role: "user", text: "再改一下文案", ts: daysAgo(2, 4) },
      ],
    );
    sIdx.close();

    // 4. Decisions (policy auto + human web 10s + human lark 60s + signoff) + approval-audit fallback
    const dStore = new DecisionStore(f.root);
    dStore.append({
      id: "t-single:req-auto",
      taskId: "t-single",
      sessionId: "t-single",
      requestId: "req-auto",
      runId: r1.runId,
      kind: "bash",
      subject: { toolName: "Bash", command: "bun test", brief: "Bash: bun test" },
      policy: { verdict: "allow", why: "workspace test" },
      state: "decided",
      requestedAt: daysAgo(1),
      outcome: { by: "policy", choice: "allow", at: daysAgo(1) },
    });
    dStore.append({
      id: "t-multi:req-push-1",
      taskId: "t-multi",
      sessionId: "t-multi",
      requestId: "req-push-1",
      runId: r2a.runId,
      kind: "bash",
      subject: { toolName: "Bash", command: secretBash, brief: `Bash: ${secretBash}` },
      policy: { verdict: "ask", why: "git push" },
      state: "decided",
      requestedAt: daysAgo(2, 1),
      outcome: { by: "human", choice: "allow", via: "web", at: new Date(Date.parse(daysAgo(2, 1)) + 10_000).toISOString() },
    });
    dStore.append({
      id: "t-multi:req-push-2",
      taskId: "t-multi",
      sessionId: "t-multi",
      requestId: "req-push-2",
      runId: r2b.runId,
      kind: "bash",
      subject: { toolName: "Bash", command: secretBash, brief: `Bash: ${secretBash}` },
      policy: { verdict: "ask", why: "git push" },
      state: "decided",
      requestedAt: daysAgo(2, 2),
      outcome: { by: "human", choice: "deny", via: "lark", at: new Date(Date.parse(daysAgo(2, 2)) + 60_000).toISOString() },
    });
    logDecision({
      taskId: "t-single",
      requestId: "req-old-audit",
      decisionId: "t-single:req-old-audit",
      toolName: "Read",
      pattern: "Read",
      kind: "tool",
      decision: "auto-allow",
      by: "rule",
    }, f.root);

    // 5. Orchestrator ledgers + MCP metadata log + compact log
    appendLedger({ ev: "requested", id: "mr-1", roleId: "owner-web", mainTaskId: "org-1", kind: "start", text: "go", at: daysAgo(1) }, f.root);
    appendLedger({ ev: "requested", id: "mr-2", roleId: "owner-core", mainTaskId: "org-1", kind: "continue", text: "more", at: daysAgo(2) }, f.root);
    appendLedger({ ev: "requested", id: "mr-3", roleId: "owner-core", mainTaskId: "org-1", kind: "start", text: "review", delegationPurpose: "review", at: daysAgo(2) }, f.root);
    appendAsk({
      ev: "asked",
      id: "ask-1",
      orgTaskId: "org-1",
      userMsgId: "u-1",
      questions: [{ id: "q1", question: "选哪个方案？", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }],
      modelInput: true,
      at: daysAgo(1),
    }, f.root);
    const tp = createTopic({ title: "重构专题", goal: "完成调度与监控重构", masterTaskId: "t-multi", dir: f.root }, f.root);
    recordTopicVerification(tp.id, { taskId: "t-multi", passed: true, gitClean: true, commitsAhead: 1, changedFiles: 3, conflictFiles: [], exitCode: 0, notes: ["ok"], verifiedAt: daysAgo(1) }, f.root);

    appendMcpCall({ at: daysAgo(1), tool: "list_roles", callerKind: "org-main", taskId: "org-1", roleId: "", ok: true, durationMs: 12 }, f.root);
    appendMcpCall({ at: daysAgo(1), tool: "list_tasks", callerKind: "org-main", taskId: "org-1", roleId: "", ok: true, durationMs: 28 }, f.root);
    appendMcpCall({ at: daysAgo(1), tool: "dispatch_task", callerKind: "org-main", taskId: "org-1", roleId: "", ok: false, durationMs: 120 }, f.root);
    appendCompactEvent({ at: daysAgo(2, 4), taskId: "t-multi", ctxTokens: 195_000, source: "auto" }, f.root);

    // 6. Shifts
    saveShifts([
      {
        id: "shf-daily",
        name: "每日巡检",
        enabled: true,
        schedule: { kind: "cron", expr: "0 9 * * *" },
        prompt: secretPrompt,
        roleId: "owner-web",
        sessionTarget: "isolated",
        delivery: "announce",
        state: { nextRunAtMs: null, consecutiveErrors: 0, lastStatus: "ok", lastRunAtMs: Date.parse(daysAgo(1)) },
        recentRuns: [
          { runAt: daysAgo(1), scheduledFor: daysAgo(1), status: "ok", taskId: "t-single" },
          { runAt: daysAgo(2), scheduledFor: daysAgo(2), status: "error", error: "timeout" },
          { runAt: daysAgo(3), scheduledFor: daysAgo(3), status: "ok" },
        ],
        createdAt: daysAgo(10),
        updatedAt: daysAgo(1),
      },
    ], f.root);

    // 7. 预置脱敏 Worktree 快照
    await getWorktreeInsights({
      root: f.root,
      refresh: true,
      waitMs: 500,
      scanner: async () => ({
        root: "/Users/alice/.ownward-worktrees",
        totalKb: 512_000,
        entries: [
          { name: "ownward-20261204-a1", path: "/Users/alice/.ownward-worktrees/ownward-20261204-a1", projectDir: "/Users/alice/workspace/ownward", branch: "ownward/a1", dirty: 0, unmergedCommits: 0, sizeKb: 400_000, lastActiveAt: Date.parse(daysAgo(1)), tasks: [], state: "clean", removable: true, reason: "clean", pinned: false },
          { name: "ownward-20261205-b2", path: "/Users/alice/.ownward-worktrees/ownward-20261205-b2", projectDir: "/Users/alice/workspace/ownward", branch: "ownward/b2", dirty: 3, unmergedCommits: 1, sizeKb: 112_000, lastActiveAt: Date.parse(daysAgo(0)), tasks: [{ id: "t-multi", title: "x", status: "running" }], state: "dirty", removable: false, reason: "dirty", pinned: false },
        ],
      }),
    });

    await sweepUsage({ root: f.root });
    const sweepReport = await sweepInsights({ root: f.root });
    expect(sweepReport.decisions).toBeGreaterThanOrEqual(3);
    expect(sweepReport.shiftRuns).toBe(3);
    expect(sweepReport.friction).toBe(2);
    expect(sweepReport.mcpCalls).toBe(3);

    const mockRoles: any[] = [
      { id: "owner-web", name: "Web Owner", type: "project", origin: "user", status: "active" },
      { id: "owner-core", name: "Core Owner", type: "project", origin: "user", status: "active" },
      { id: "owner-dormant", name: "休眠专家", type: "domain", origin: "domain", status: "active" },
    ];

    const res = await computeInsights({ root: f.root, days: 7, now: NOW, skipWorktrees: true, rolesOverride: mockRoles, sweepReport });
    expect(res.ok).toBe(true);
    expect(res.days).toBe(7);
    expect(res.dailyActivity).toHaveLength(7);

    // 维度 1：角色健康度（2 活跃 + 1 休眠）
    expect(res.totals.activeRoles).toBe(2);
    expect(res.roleHealth.dormantCount).toBe(1);
    const dormant = res.roleHealth.roles.find((r) => r.roleId === "owner-dormant");
    expect(dormant).toMatchObject({ status: "dormant", tasks: 0, turns: 0 });
    const core = res.roleHealth.roles.find((r) => r.roleId === "owner-core");
    expect(core).toMatchObject({ status: "active", tasks: 1, turns: 2, avgDurationMs: 6000 });

    // 维度 2：单轮/多轮摩擦、审批 P50/P90、上下文热点
    expect(res.friction.singleTurnTasks).toBe(1);
    expect(res.friction.multiTurnTasks).toBe(1);
    expect(res.friction.singleTurnRatePct).toBe(50);
    expect(res.friction.totalCompactions).toBeGreaterThanOrEqual(1);
    expect(res.orchestration.approvalLatency.humanWaitP50Ms).toBe(10_000);
    expect(res.orchestration.approvalLatency.humanWaitP90Ms).toBe(60_000);
    const pushHotspot = res.friction.approvalHotspots.find((h) => h.label.includes("git push"));
    expect(pushHotspot).toMatchObject({ humanCount: 2, denyCount: 1, risky: true });
    const ctxTop = res.friction.contextHotspots.find((c) => c.taskId === "t-multi");
    expect(ctxTop).toMatchObject({ userFollowUps: 2, peakContextTokens: 240_000, contextWindow: 1_000_000, peakUsagePct: 24, hasCompact: true, highFollowUp: true });
    expect(ctxTop!.headline.length).toBeLessThanOrEqual(25);
    expect(ctxTop!.route).toBe("?tab=work&item=t-multi");

    // 维度 3：编排动作 + MCP 实时明细（含只读查询）
    expect(res.orchestration.actions.some((a) => a.key === "readonly_queries" && a.value === 2)).toBe(true);
    expect(res.orchestration.mcpTools.find((m) => m.tool === "dispatch_task")).toMatchObject({ calls: 1, errors: 1, errorRatePct: 100 });

    // 维度 4：引擎可靠性 + Shift + Worktree 缓存
    const agyEng = res.delivery.engines.find((e) => e.providerId === "agy");
    expect(agyEng).toMatchObject({ turns: 2, completedRuns: 1, failedRuns: 1, successRatePct: 50 });
    expect(res.delivery.shifts.totalRuns).toBe(3);
    expect(res.delivery.shifts.okRuns).toBe(2);
    expect(res.delivery.shifts.errorRuns).toBe(1);
    expect(res.delivery.worktrees.summary).toMatchObject({ totalCount: 2, reclaimableCount: 1, reclaimableKb: 400_000 });
    expect(res.delivery.worktrees.entries[0]?.projectName).toBe("ownward");

    // 隐私脱敏断言：全 JSON 序列化不得包含敏感原文、完整带 token 命令或绝对用户主目录
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain("SECRET_TOKEN_XYZ");
    expect(serialized).not.toContain("/Users/alice/");
  });

  test("增量留存与损坏自愈：decisions.jsonl 压实与 sessions-v4.sqlite 裁剪后历史不丢；库损坏自动重建", async () => {
    const f = fixture();
    const dStore = new DecisionStore(f.root);
    dStore.append({
      id: "t1:old-1",
      taskId: "t1",
      sessionId: "t1",
      requestId: "old-1",
      runId: "r1",
      kind: "tool",
      subject: { toolName: "Edit", brief: "Edit a.ts" },
      policy: { verdict: "allow", why: "ok" },
      state: "decided",
      requestedAt: daysAgo(12),
      outcome: { by: "policy", choice: "allow", at: daysAgo(12) },
    });
    const sIdx = new SessionIndexStore(join(f.root, "index", "sessions-v4.sqlite"));
    sIdx.upsert(
      { key: "runner:t1", kind: "runner", sessionId: "t1", taskId: "t1", providerId: "claude", signature: "s1", source: "", msgs: 4, userMsgs: 3, lastText: "ok", lastRole: "assistant", lastAt: Date.parse(daysAgo(12)), turn: "idle", pending: [] },
      [
        { role: "user", text: "第一问", ts: daysAgo(12) },
        { role: "user", text: "第二问", ts: daysAgo(12, 1) },
        { role: "user", text: "第三问", ts: daysAgo(12, 2) },
      ],
    );
    await sweepInsights({ root: f.root });
    expect(insightsStore(f.root).decisionsInWindow("2026-11-01", "2026-12-31")).toHaveLength(1);
    expect(insightsStore(f.root).allTaskFriction().find((x) => x.taskId === "t1")?.userAskCount).toBe(3);

    // 模拟 decisions.jsonl 压实清空 + sessions-v4.sqlite 裁剪 messages
    dStore.compact(NOW.getTime(), new Set(), 0);
    expect(dStore.list()).toHaveLength(0);
    sIdx.pruneOldMessages(1, NOW.getTime());
    sIdx.close();

    // 再次增量 sweep：历史计数完好保留
    await sweepInsights({ root: f.root });
    expect(insightsStore(f.root).decisionsInWindow("2026-11-01", "2026-12-31")).toHaveLength(1);
    expect(insightsStore(f.root).allTaskFriction().find((x) => x.taskId === "t1")?.userAskCount).toBe(3);

    // 损坏自愈：把 insights.sqlite 写坏后 sweep 自动重建且不抛
    resetInsightsStoreForTest(f.root);
    resetInsightsSweepsForTest(f.root);
    mkdirSync(join(f.root, "index"), { recursive: true });
    writeFileSync(join(f.root, "index", "insights.sqlite"), "CORRUPTED_NOT_SQLITE".repeat(50));
    const healed = await sweepInsights({ root: f.root });
    expect(healed.error).toBeUndefined();
    const db = new Database(join(f.root, "index", "insights.sqlite"), { readonly: true });
    expect(db.query<{ value: string }, []>("select value from meta where key = 'schema'").get()?.value).toBe("1");
    db.close();
  });

  test("Worktree 缓存 key 持久化可读", () => {
    const f = fixture();
    insightsStore(f.root).setCache(WORKTREE_CACHE_KEY, { scannedAt: NOW.toISOString(), summary: { totalCount: 0 }, entries: [] }, NOW.getTime());
    expect(insightsStore(f.root).getCache(WORKTREE_CACHE_KEY)?.updatedAt).toBe(NOW.getTime());
  });
});

describe("GET /api/insights 与 ownward_insights MCP 工具（子进程隔离 OWNWARD_DATA_ROOT）", () => {
  test("GET /api/insights 支持 days=7/14/30 且只读 MCP 工具返回同构数据", async () => {
    const f = fixture();
    emitTurn(f, "t-http", new Date().toISOString(), { providerId: "claude", ctxTokens: 60_000 });
    writeFileSync(join(f.root, "tasks.json"), JSON.stringify([
      { id: "t-http", project: "demo", projectDir: f.root, cwd: f.root, task: "hello", title: "测试任务", mode: "claude-bg", engine: true, status: "done", startedAt: new Date().toISOString() },
    ]));
    const script = `
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "../workbench.ts"))});
      const { findAgentTool, loadAgentTools } = await import(${JSON.stringify(join(import.meta.dir, "../agent-tool-registry.ts"))});
      const get = async (path) => { const url = new URL("http://localhost" + path); const r = await handleWorkbench(new Request(url), url); return { status: r.status, body: await r.json() }; };
      const r7 = await get("/api/insights");
      const r14 = await get("/api/insights?days=14");
      const rBad = await get("/api/insights?days=999");
      await loadAgentTools();
      const tool = findAgentTool("ownward_insights", "org-main");
      const mcpRes = await tool.handler({ mainTask: {}, sessionLive: false, kind: "org-main" }, { days: 30 });
      console.log(JSON.stringify({
        s7: r7.status, d7: r7.body.days, tasks7: r7.body.totals?.totalTasks,
        s14: r14.status, d14: r14.body.days, len14: r14.body.dailyActivity?.length,
        sBad: rBad.status, dBad: rBad.body.days,
        mcpReadOnly: tool.annotations?.readOnlyHint === true,
        mcpDays: mcpRes.days, mcpOk: mcpRes.ok,
      }));
    `;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("OWNWARD_")) env[k] = v;
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: import.meta.dir,
      env: { ...env, OWNWARD_DATA_ROOT: f.root },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out).toEqual({
      s7: 200,
      d7: 7,
      tasks7: 1,
      s14: 200,
      d14: 14,
      len14: 14,
      sBad: 200,
      dBad: 7,
      mcpReadOnly: true,
      mcpDays: 30,
      mcpOk: true,
    });
  }, 30_000);
});

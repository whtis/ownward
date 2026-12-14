// 用量台账：journal 的 turn 级 usage → usage.sqlite（增量 / 幂等 / 归档 / 重写后全量重扫 / 坏行），以及 /api/stats 的统计口径
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendLedger } from "./agent-mcp.ts";
import { archiveRunnerEvents, runnerBlobPath, RunnerCommandJournal, RunnerEventJournal } from "./runner/journals.ts";
import { SessionRepository } from "./sessions/repository.ts";
import { parseStatsDays, resetUsageStatsForTest, shiftDay, sweepUsage, usageStats, usageStore, UsageStore } from "./usage-stats.ts";
import { fmt } from "./util.ts";

const roots: string[] = [];
afterEach(() => {
  const toRemove = roots.splice(0);
  for (const r of toRemove) resetUsageStatsForTest(r);
  Bun.gc(true);
  for (const r of toRemove) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
function fixture() { const root = mkdtempSync(join(tmpdir(), "ownward-usage-")); roots.push(root); return { root, commands: new RunnerCommandJournal(root), events: new RunnerEventJournal(root) }; }

/** 当地正午附近的「现在」：往前挪整天也落不到别的日子上 */
const NOW = new Date("2026-11-06T04:00:00.000Z");
const daysAgo = (n: number, minute = 0) => new Date(NOW.getTime() - n * 86_400_000 + minute * 60_000).toISOString();
let seq = 0;
/** 一条命令 = 一轮：started → 若干 usage → completed，全走真实写入类 */
function turn(f: ReturnType<typeof fixture>, sessionId: string, at: string, usages: unknown[], providerId = "claude") {
  const n = ++seq, commandId = `c${n}`, runId = `r${n}`, base = { commandId, runId, sessionId, providerId };
  f.commands.accept({ ...base, kind: "start-run", input: JSON.stringify({ text: `q${n}` }) }, at);
  f.events.append({ ...base, eventId: `e${n}-start`, type: "started", at });
  usages.forEach((u, i) => f.events.append({ ...base, eventId: `e${n}-u${i}`, type: "usage", at, payload: JSON.stringify(u) }));
  f.events.append({ ...base, eventId: `e${n}-done`, type: "completed", at });
  return usages.map((_, i) => `e${n}-u${i}`);
}
const request = (model = "claude-opus-5") => ({ scope: "request", inputTokens: 9_999, outputTokens: 9, contextTokens: 9_999, directInputTokens: 1, cacheReadTokens: 9_000, cacheCreateTokens: 998, model });
const detailed = (input: number, output: number, cost: number, model = "claude-opus-5", models?: unknown[]) => ({
  scope: "turn", inputTokens: input, outputTokens: output, contextTokens: input, directInputTokens: input - 30, cacheReadTokens: 20, cacheCreateTokens: 10, model, costUsd: cost, durationMs: 1500, durationApiMs: 1200, numTurns: 1,
  ...(models ? { models } : {}),
});
const legacy = (input: number, output: number) => ({ scope: "turn", inputTokens: input, outputTokens: output, contextTokens: input, contextWindow: 1_000_000 });
const codex = (input: number, cached: number, output: number) => ({ inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 3, contextTokens: input });
function rows(root: string) { const s = (usageStore(root) as any).db.prepare("select * from turns order by eventId"); try { return s.all() as any[]; } finally { s.finalize(); } }
function modelRows(root: string) { const s = (usageStore(root) as any).db.prepare("select * from turn_models order by eventId, model"); try { return s.all() as any[]; } finally { s.finalize(); } }

describe("sweepUsage", () => {
  test("只收 turn 级：request 级忽略、codex 无 scope 当一轮、老 payload model 空串 cost null；models 展开入库时 inputTokens 加回缓存", async () => {
    const f = fixture();
    const [, claudeTurn] = turn(f, "s-claude", daysAgo(0), [request(), detailed(1_000, 50, 0.12, "claude-opus-5", [
      { model: "claude-opus-5", inputTokens: 970, cacheReadTokens: 20, cacheCreateTokens: 10, outputTokens: 40, costUsd: 0.1 },
      { model: "claude-haiku-5-5", inputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 10, costUsd: 0.02 },
    ])]);
    const [oldTurn] = turn(f, "s-old", daysAgo(1), [legacy(500, 5)]);
    const [codexTurn] = turn(f, "s-codex", daysAgo(1), [codex(300, 200, 7)], "codex");
    const report = await sweepUsage({ root: f.root });
    expect(report).toMatchObject({ added: 3, scanned: 4, archive: true, full: false });
    const byId = new Map(rows(f.root).map((r) => [r.eventId, r]));
    expect(byId.size).toBe(3);
    expect(byId.get(claudeTurn)).toMatchObject({ day: fmt(new Date(daysAgo(0)), "date"), sessionId: "s-claude", providerId: "claude", model: "claude-opus-5", inputTokens: 1_000, cacheReadTokens: 20, cacheCreateTokens: 10, outputTokens: 50, costUsd: 0.12, durationMs: 1500 });
    expect(byId.get(oldTurn)).toMatchObject({ model: "", inputTokens: 500, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 5, costUsd: null, durationMs: null });
    expect(byId.get(codexTurn)).toMatchObject({ providerId: "codex", model: "", inputTokens: 300, cacheReadTokens: 200, cacheCreateTokens: 0, outputTokens: 7, costUsd: null });
    expect(modelRows(f.root)).toEqual([
      { eventId: claudeTurn, model: "claude-haiku-5-5", inputTokens: 5, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 10, costUsd: 0.02 },
      { eventId: claudeTurn, model: "claude-opus-5", inputTokens: 1_000, cacheReadTokens: 20, cacheCreateTokens: 10, outputTokens: 40, costUsd: 0.1 },
    ]);
  });

  test("重复 sweep 幂等且只是一次 stat；新追加的接着读；坏行 / 末尾半行跳过不抛", async () => {
    const f = fixture();
    turn(f, "s1", daysAgo(0), [legacy(10, 1)]);
    expect((await sweepUsage({ root: f.root })).added).toBe(1);
    const idle = await sweepUsage({ root: f.root });
    expect(idle).toMatchObject({ added: 0, scanned: 0, full: false, archive: false });
    turn(f, "s1", daysAgo(0, 5), [legacy(20, 2)]);
    expect(await sweepUsage({ root: f.root })).toMatchObject({ added: 1, scanned: 1, full: false });
    // 换一个句柄（daemon 重启）：偏移从 meta 里接着用，不重读
    resetUsageStatsForTest(f.root);
    expect(await sweepUsage({ root: f.root })).toMatchObject({ added: 0, scanned: 0, full: false, archive: false });
    appendFileSync(join(f.root, "runner", "events.jsonl"), "not json\n{\"eventId\":\"half");
    const bad = await sweepUsage({ root: f.root });
    expect(bad).toMatchObject({ added: 0, full: false, skipped: 1 });
    expect(rows(f.root)).toHaveLength(2);
  });

  test("归档把热 journal 重写后偏移对不上：全量重扫（幂等）；建库时把 archive/ 里的会话事件扫进来", async () => {
    const f = fixture();
    turn(f, "s-old", daysAgo(10), [legacy(100, 1)]);
    turn(f, "s-new", daysAgo(0), [legacy(200, 2)]);
    expect((await sweepUsage({ root: f.root })).added).toBe(2);
    expect(archiveRunnerEvents(f.root, { now: NOW }).archived).toBeGreaterThan(0);   // 10 天前那轮搬进 archive/，events.jsonl 被重写变短
    turn(f, "s-new", daysAgo(0, 1), [legacy(300, 3)]);
    const after = await sweepUsage({ root: f.root });
    expect(after).toMatchObject({ full: true, added: 1, archive: false });
    expect(rows(f.root).map((r) => r.inputTokens).sort((a, b) => a - b)).toEqual([100, 200, 300]);

    // 另起一个数据根：先归档再建库——archive/ 里的那轮也要在
    const g = fixture();
    turn(g, "s-old", daysAgo(10), [legacy(100, 1)]);
    turn(g, "s-new", daysAgo(0), [legacy(200, 2)]);
    archiveRunnerEvents(g.root, { now: NOW });
    expect(await sweepUsage({ root: g.root })).toMatchObject({ archive: true, added: 2 });
    expect(await sweepUsage({ root: g.root })).toMatchObject({ archive: false, added: 0, scanned: 0 });
  });

  test("看过但不收的 request 级事件记进 seen：全量重扫不再读它们的 payload；超过保留期的 seen 随重扫删掉", async () => {
    const f = fixture();
    // sweepUsage 的保留期按真实时钟判断，归档和事件也必须使用同一时基，避免固定样例日过期。
    const now = new Date(), at = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
    const [oldReq] = turn(f, "s-old", at(11), [request(), legacy(100, 1)]);
    const [newReq] = turn(f, "s-new", at(0), [request("claude-sonnet-5"), legacy(200, 2)]);
    expect(await sweepUsage({ root: f.root })).toMatchObject({ added: 2, scanned: 4 });
    const seen = () => { const s = (usageStore(f.root) as any).db.prepare("select eventId from seen order by eventId"); try { return (s.all() as any[]).map((r) => r.eventId); } finally { s.finalize(); } };
    expect(seen()).toEqual([oldReq, newReq].sort());
    // 删掉热 journal 里那条 request 级的 blob：重扫要是还去读它，skipped 就会 +1
    const reqEvent = f.events.readStrict().find((e) => e.eventId === newReq)!;
    const reqBlob = runnerBlobPath(f.root, "payloads", reqEvent.payloadSha256!);
    expect(reqBlob).toBeTruthy(); rmSync(reqBlob);
    archiveRunnerEvents(f.root, { now });   // 11 天前那轮归档，热 journal 重写 → 下一次全量重扫
    expect(await sweepUsage({ root: f.root })).toMatchObject({ full: true, added: 0, skipped: 0 });
    expect(seen()).toEqual([newReq]);              // 11 天前的 seen 已经用不上了
  });

  test("sweepUsage 读取 2-hex 分片 payload 并校验 sha256（篡改或缺失计入 skipped）", async () => {
    const f = fixture();
    const [shardedId] = turn(f, "s-shard", daysAgo(0), [detailed(400, 20, 0.04, "claude-opus-5")]);
    const [tamperedId] = turn(f, "s-tamper", daysAgo(0, 1), [detailed(600, 30, 0.06, "claude-sonnet-5")]);
    const tamperedEvent = f.events.readStrict().find((e) => e.eventId === tamperedId)!;
    writeFileSync(runnerBlobPath(f.root, "payloads", tamperedEvent.payloadSha256!), JSON.stringify({ tampered: true }));
    expect(await sweepUsage({ root: f.root })).toMatchObject({ added: 1, skipped: 1 });
    const byId = new Map(rows(f.root).map((r) => [r.eventId, r]));
    expect(byId.get(shardedId)?.inputTokens).toBe(400);
    expect(byId.has(tamperedId)).toBe(false);
  });

  test("时区变了：day 列全不对，删库重建", async () => {
    const f = fixture();
    turn(f, "s1", daysAgo(0), [legacy(10, 1)]);
    await sweepUsage({ root: f.root });
    expect(usageStore(f.root).count()).toBe(1);
    resetUsageStatsForTest(f.root);
    const other = new UsageStore(join(f.root, "index", "usage.sqlite"), "Pacific/Kiritimati");
    try { expect(other.count()).toBe(0); expect(other.getMeta("tz")).toBe("Pacific/Kiritimati"); expect(other.getMeta("archive")).toBeUndefined(); } finally { other.close(); }
  });

  test("库坏了：删库重建再扫一遍，不抛", async () => {
    const f = fixture();
    turn(f, "s1", daysAgo(0), [legacy(10, 1)]);
    mkdirSync(join(f.root, "index"), { recursive: true });
    writeFileSync(join(f.root, "index", "usage.sqlite"), "this is not a sqlite file at all".repeat(100));
    expect((await sweepUsage({ root: f.root })).added).toBe(1);
    expect(rows(f.root)).toHaveLength(1);
  });
});

describe("usageStats", () => {
  test("parseStatsDays：取整、1..90、缺省与非法当 7", () => {
    expect(parseStatsDays(null)).toBe(7);
    expect(parseStatsDays("")).toBe(7);
    expect(parseStatsDays("1")).toBe(1);
    expect(parseStatsDays("90")).toBe(90);
    expect(parseStatsDays("30.9")).toBe(30);
    expect(parseStatsDays("0")).toBe(7);
    expect(parseStatsDays("91")).toBe(7);
    expect(parseStatsDays("-3")).toBe(7);
    expect(parseStatsDays("abc")).toBe(7);
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
  });

  test("byDay 补 0 行升序；byRole / byModel / byKind / topSessions 按 input+output 降序；任务 / 咨询 / 派发按本地日落窗口", async () => {
    const f = fixture(), today = fmt(NOW, "date");
    const cwd = f.root;
    // 会话 ↔ 任务：普通任务走会话仓库的 taskIds（交接后会话 id ≠ 任务 id），主会话按 id 直接对上
    const repo = new SessionRepository(f.root);
    repo.reserve({ taskId: "t-erp", providerId: "claude", cwd });
    const handed = repo.handoff({ taskId: "t-erp", expectedSessionId: "t-erp", providerId: "claude", model: "opus" }).current;
    expect(handed.id).not.toBe("t-erp");
    const tasks = [
      { id: "t-erp", kind: undefined, roleId: "domain-erp", roleName: "ERP", title: "查客户", task: "查客户原文", startedAt: daysAgo(1) },
      { id: "t-own", roleId: "owner-ownward", roleName: "ownward Owner", task: "x".repeat(120), startedAt: daysAgo(0) },
      { id: "t-old", roleId: "domain-erp", roleName: "ERP", task: "窗口外", startedAt: daysAgo(30) },
      { id: "m-erp", kind: "role-main", roleId: "domain-erp", roleName: "ERP", task: "主会话", startedAt: daysAgo(2) },
      { id: "org", kind: "org-main", task: "Ownward 主会话", startedAt: daysAgo(3) },
    ];
    writeFileSync(join(f.root, "tasks.json"), JSON.stringify(tasks));
    turn(f, handed.id, daysAgo(1), [request(), detailed(5_000, 500, 0.5, "claude-opus-5", [{ model: "claude-opus-5", inputTokens: 4_970, cacheReadTokens: 20, cacheCreateTokens: 10, outputTokens: 500, costUsd: 0.5 }])]);
    turn(f, "t-own", daysAgo(0), [legacy(1_000, 10)]);
    turn(f, "t-own", daysAgo(0, 3), [legacy(1_000, 10)]);
    turn(f, "m-erp", daysAgo(2), [detailed(3_000, 100, 0.2, "claude-sonnet-5")]);
    turn(f, "org", daysAgo(3), [codex(100, 50, 5)], "codex");
    turn(f, "ghost", daysAgo(0), [legacy(50, 1)]);           // 任务已删 / 不是任务：other
    turn(f, "t-own", daysAgo(9), [legacy(99_999, 1)]);       // 7 天窗口外
    appendLedger({ ev: "requested", id: "req-1", roleId: "domain-erp", mainTaskId: "m-erp", kind: "start", text: "去查", at: daysAgo(2) }, f.root);
    appendLedger({ ev: "task", id: "req-1", taskId: "t-erp", mutationId: "m", at: daysAgo(2) }, f.root);
    appendLedger({ ev: "requested", id: "req-2", roleId: "domain-erp", mainTaskId: "m-erp", kind: "continue", text: "再查", at: daysAgo(12) }, f.root);
    await sweepUsage({ root: f.root });

    const s = await usageStats({ root: f.root, days: 7, now: NOW });
    expect(s).toMatchObject({ days: 7, to: today, from: shiftDay(today, -6), generatedAt: NOW.toISOString() });
    expect(s.byDay.map((d) => d.day)).toEqual(Array.from({ length: 7 }, (_, i) => shiftDay(today, i - 6)));
    expect(s.byDay.find((d) => d.day === shiftDay(today, -5))).toEqual({ day: shiftDay(today, -5), turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 0, costUsd: null, tasks: 0, sessions: 0 });
    expect(s.byDay.find((d) => d.day === today)).toMatchObject({ turns: 3, inputTokens: 2_050, outputTokens: 21, costUsd: null, tasks: 1, sessions: 2 });
    expect(s.byDay.find((d) => d.day === shiftDay(today, -1))).toMatchObject({ turns: 1, inputTokens: 5_000, cacheReadTokens: 20, cacheCreateTokens: 10, costUsd: 0.5, tasks: 1, sessions: 1 });

    expect(s.totals).toEqual({ turns: 6, inputTokens: 10_150, cacheReadTokens: 20 + 20 + 50, cacheCreateTokens: 20, outputTokens: 626, costUsd: 0.7, sessions: 5, tasks: 2, consults: 0, dispatches: 1 });
    expect(s.byRole.map((r) => [r.roleId, r.roleName, r.turns, r.tasks])).toEqual([
      ["domain-erp", "ERP", 2, 1],           // t-erp 5500 + m-erp 3100；role-main 不算任务数
      ["owner-ownward", "ownward Owner", 2, 1],
      ["", "", 2, 0],                        // org-main（没角色）+ ghost
    ]);
    expect(s.byModel.map((m) => [m.model, m.turns, m.inputTokens, m.costUsd])).toEqual([
      ["claude-opus-5", 1, 5_000, 0.5],
      ["claude-sonnet-5", 1, 3_000, 0.2],
      ["", 4, 2_150, null],
    ]);
    expect(s.byKind.map((k) => [k.kind, k.turns, k.sessions])).toEqual([["task", 3, 2], ["role-main", 1, 1], ["org-main", 1, 1], ["other", 1, 1]]);
    expect(s.topSessions.map((t) => [t.sessionId, t.taskId, t.kind, t.roleName, t.title])).toEqual([
      [handed.id, "t-erp", "task", "ERP", "查客户"],
      ["m-erp", "m-erp", "role-main", "ERP", "主会话"],
      ["t-own", "t-own", "task", "ownward Owner", "x".repeat(80)],
      ["org", "org", "org-main", "", "Ownward 主会话"],
      ["ghost", "", "other", "", ""],
    ]);
    expect(s.topSessions[2].lastAt).toBe(daysAgo(0, 3));
    expect(s.coverage).toEqual({ turns: 5, turnsWithModel: 2, turnsWithCost: 2, firstDetailedAt: daysAgo(2) });   // 只看 Claude：org 那轮 codex 不算

    // 会话仓库里有任务、tasks.json 里那条已经删了：归 task（角色 / 标题空），不归 other；other 只留仓库里也没任务的
    repo.reserve({ taskId: "t-deleted", providerId: "claude", cwd });
    turn(f, "t-deleted", daysAgo(0, 7), [legacy(40, 1)]);
    await sweepUsage({ root: f.root });
    const d = await usageStats({ root: f.root, days: 7, now: NOW });
    expect(d.byKind.map((k) => [k.kind, k.turns, k.sessions])).toEqual([["task", 4, 3], ["role-main", 1, 1], ["org-main", 1, 1], ["other", 1, 1]]);
    expect(d.topSessions.find((t) => t.sessionId === "t-deleted")).toMatchObject({ taskId: "t-deleted", kind: "task", roleName: "", title: "" });
    expect(d.byRole.find((r) => r.roleId === "")).toMatchObject({ turns: 3, tasks: 0 });

    // days=1 只剩今天（含上面补的 t-deleted 那轮）；days=30 把 9 天前那轮和 30 天前那个任务都框进来（30 天前恰好是窗口外一天）
    const one = await usageStats({ root: f.root, days: 1, now: NOW });
    expect(one.byDay.map((d) => d.day)).toEqual([today]);
    expect(one.totals).toMatchObject({ turns: 4, tasks: 1, consults: 0, dispatches: 0 });
    const month = await usageStats({ root: f.root, days: 30, now: NOW });
    expect(month.byDay).toHaveLength(30);
    expect(month.totals).toMatchObject({ turns: 8, tasks: 2, consults: 0, dispatches: 2 });
  });
});

describe("GET /api/stats（子进程：DATA 来自 OWNWARD_DATA_ROOT）", () => {
  test("days 走 query 参数（缺省 / 非法当 7）；台账打不开回 500 信封", async () => {
    const f = fixture();
    turn(f, "s1", new Date().toISOString(), [legacy(10, 1)]);
    const script = `
      const { handleWorkbench } = await import(${JSON.stringify(join(import.meta.dir, "workbench.ts"))});
      const get = async (path) => { const url = new URL("http://localhost" + path); const r = await handleWorkbench(new Request(url), url); return { status: r.status, body: await r.json() }; };
      const out = {};
      for (const q of ["", "?days=2", "?days=abc", "?days=91"]) { const r = await get("/api/stats" + q); out[q] = { status: r.status, days: r.body.days, rows: r.body.byDay?.length, turns: r.body.totals?.turns }; }
      // 让台账文件位置变成目录：打不开、也删不掉 → 统计失败，回 500 信封
      const { resetUsageStatsForTest } = await import(${JSON.stringify(join(import.meta.dir, "usage-stats.ts"))});
      const { rmSync, mkdirSync, writeFileSync } = await import("fs");
      resetUsageStatsForTest(); const file = process.env.OWNWARD_DATA_ROOT + "/index/usage.sqlite";
      for (const s of ["", "-wal", "-shm"]) rmSync(file + s, { force: true }); mkdirSync(file); writeFileSync(file + "/x", "x");
      out.broken = await get("/api/stats?days=3");
      console.log(JSON.stringify(out));`;
    const env: Record<string, string> = {}; for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("OWNWARD_")) env[k] = v;
    const proc = Bun.spawn([process.execPath, "--eval", script], { cwd: import.meta.dir, env: { ...env, OWNWARD_DATA_ROOT: f.root }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stderr).toBe(0);
    const out = JSON.parse(stdout.trim().split("\n").at(-1)!);
    expect(out[""]).toEqual({ status: 200, days: 7, rows: 7, turns: 1 });
    expect(out["?days=2"]).toEqual({ status: 200, days: 2, rows: 2, turns: 1 });
    expect(out["?days=abc"]).toMatchObject({ status: 200, days: 7 });
    expect(out["?days=91"]).toMatchObject({ status: 200, days: 7 });
    expect(out.broken).toEqual({ status: 500, body: { ok: false, msg: "用量统计暂时算不出来，稍后再试", errorCode: "USAGE_STATS_FAILED" } });
  }, 30_000);
});

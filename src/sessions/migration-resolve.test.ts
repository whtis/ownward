import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { applyResolvedMigration, decideResolutions, explainLegacyMigration, formatExplain, parseResolveFile } from "./migration-resolve.ts";
import { createReconcileLogger, RECONCILE_RELOG_MS, reconcileFailureFingerprint } from "./reconcile-log.ts";
import { migrateLegacySessions, readMigrationResolutions, SessionMigrationBlockedError, SessionRepositoryError } from "./repository.ts";

const roots: string[] = [];
const fresh = () => { const r = mkdtempSync(join(tmpdir(), "ownward-migrate-resolve-")); roots.push(r); return r; };
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
function json(root: string, rel: string, value: unknown) {
  const file = join(root, rel); mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}
const row = (over: Record<string, unknown>) => ({ previousRefs: [], cwd: "/repo", control: "ownward", recoverable: true, source: "native",
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", ...over });

/** 生产里见到的三种形状：
 *  handoff  —— legacy 没有 ref，task 已交接到 `<id>:handoff:<uuid>` 后继，原 session 还占着同 id（多命中）
 *  cb       —— codebuddy 任务被 legacy 当成 claude，没 ref（provider 冲突）
 *  fresh    —— legacy 带着 repository 不认识的 ref，且比 repository 新（需要人看）
 *  stale    —— legacy 带着 repository 不认识的 ref，repository 因一次无关写入 updatedAt 更新——仍要人看，不能按时间自动丢 ref
 *  solo     —— legacy 只多了 task 关联（同 id、无 ref），repository 更新（保留最新）
 *  另有一条 ok 是正常可前推的 legacy，用来确认解决冲突后其余迁移照常写入。 */
function fixture(root: string) {
  json(root, "tasks.json", [
    { id: "handoff", mode: "claude-bg", cwd: "/handoff", startedAt: "2026-09-01T00:00:00.000Z", endedAt: "2026-09-02T00:00:00.000Z" },
    { id: "cb", mode: "codebuddy-bg", cwd: "/cb", startedAt: "2026-09-03T00:00:00.000Z", endedAt: "2026-09-03T01:00:00.000Z" },
    { id: "fresh", mode: "claude-bg", cwd: "/fresh", startedAt: "2026-10-01T00:00:00.000Z", endedAt: "2026-10-05T00:00:00.000Z" },
    { id: "ok", mode: "claude-bg", cwd: "/ok", startedAt: "2026-09-04T00:00:00.000Z" },
    { id: "stale", mode: "claude-bg", cwd: "/stale", startedAt: "2026-08-01T00:00:00.000Z", endedAt: "2026-08-02T00:00:00.000Z" },
    { id: "solo", mode: "claude-bg", cwd: "/solo", startedAt: "2026-08-10T00:00:00.000Z" },
  ]);
  json(root, "tasks/stale.session.json", { toolSessionId: "stale-legacy-ref" });
  json(root, "tasks/fresh.session.json", { toolSessionId: "legacy-only-ref" });
  json(root, "tasks/ok.session.json", { toolSessionId: "ok-ref" });
  json(root, "kernel/sessions.json", { schemaVersion: 1, sessions: [
    row({ id: "handoff", providerId: "claude", nativeRef: "pred-ref", taskIds: [], updatedAt: "2026-09-01T01:00:00.000Z" }),
    row({ id: "handoff:handoff:2a6d723c", providerId: "codex", nativeRef: "00000000-0000-4000-8000-0000000000aa", taskIds: ["handoff"], updatedAt: "2026-09-10T00:00:00.000Z" }),
    row({ id: "cb", providerId: "codebuddy", nativeRef: "cb-ref", taskIds: ["cb"], updatedAt: "2026-09-03T00:30:00.000Z" }),
    row({ id: "fresh", providerId: "codex", nativeRef: "00000000-0000-4000-8000-0000000000bb", taskIds: ["fresh"], updatedAt: "2026-10-02T00:00:00.000Z" }),
    row({ id: "stale", providerId: "codex", nativeRef: "00000000-0000-4000-8000-0000000000cc", taskIds: ["stale"], updatedAt: "2026-09-20T00:00:00.000Z" }),
    row({ id: "solo", providerId: "claude", nativeRef: "solo-ref", taskIds: ["other-task"], updatedAt: "2026-09-25T00:00:00.000Z" }),
  ] });
}

describe("sessions-migrate --explain", () => {
  test("每条冲突列出 legacy、命中的 repository session 与建议；汇总按原因与建议计数；只读", () => {
    const root = fresh(); fixture(root);
    const before = readFileSync(join(root, "kernel/sessions.json"), "utf8");
    const explain = explainLegacyMigration(root);
    expect(readFileSync(join(root, "kernel/sessions.json"), "utf8")).toBe(before);
    expect(existsSync(join(root, "kernel/session-migration-resolutions.json"))).toBe(false);

    const byKey = Object.fromEntries(explain.conflicts.map((c) => [c.key, c]));
    expect(Object.keys(byKey).sort()).toEqual(["cb", "fresh", "handoff", "solo", "stale"]);
    expect(byKey.handoff).toMatchObject({ reason: "legacy identity 同时命中多个 repository session", suggestion: "archive-legacy", legacyAddsInfo: false,
      legacy: { providerId: "claude", nativeRef: null, taskIds: ["handoff"], lastActivityAt: "2026-09-02T00:00:00.000Z" } });
    expect(byKey.handoff.hits.map((h) => [h.id, h.matchedBy, h.archived])).toEqual([["handoff", ["id"], false], ["handoff:handoff:2a6d723c", ["task"], false]]);
    expect(byKey.cb).toMatchObject({ reason: "repository 与 legacy 的 provider/nativeRef 冲突", suggestion: "archive-legacy" });
    expect(byKey.cb.hits[0]).toMatchObject({ id: "cb", providerId: "codebuddy", nativeRef: "cb-ref", lastActivityAt: "2026-09-03T00:30:00.000Z" });
    expect(byKey.fresh).toMatchObject({ suggestion: "needs-human", legacyAddsInfo: true });
    expect(byKey.stale).toMatchObject({ suggestion: "needs-human", legacyAddsInfo: true, legacyNewRef: true });
    expect(byKey.solo).toMatchObject({ suggestion: "keep-newest", legacyAddsInfo: true, legacyNewRef: false });
    expect(explain.summary).toEqual({ total: 5,
      byReason: { "legacy identity 同时命中多个 repository session": 1, "repository 与 legacy 的 provider/nativeRef 冲突": 4 },
      bySuggestion: { "keep-newest": 1, "archive-legacy": 2, "needs-human": 2 } });

    const text = formatExplain(explain);
    expect(text).toContain("冲突 5 条（有冲突时整批不写）");
    expect(text).toMatch(/\[\d\/5\] legacy handoff — legacy identity 同时命中多个 repository session/);
    expect(text).toContain("命中 #2  id=handoff:handoff:2a6d723c tasks=handoff codex ref=00000000… 最后活动 2026-09-10 00:00Z 未归档 关联=task");
    expect(text).toContain("建议     需要人看：");
    expect(text).toContain("建议     保留最新：repository 更新（2026-09-25 00:00Z ≥ 2026-08-10 00:00Z）");
    expect(text).toContain("建议     需要人看：legacy 带着 repository 不认识的原生会话 ref（stale-le…）");
    expect(text).toContain("汇总：5 条冲突（repository 与 legacy 的 provider/nativeRef 冲突 ×4；legacy identity 同时命中多个 repository session ×1）；建议 保留最新 1 / 归档 legacy 2 / 需要人看 2");
    expect(text).not.toContain("/handoff"); // 不打印 cwd 这类本机路径
    expect(formatExplain(explain, { limit: 1 })).toContain("……其余 4 条省略");
  });
});

describe("sessions-migrate --apply --resolve", () => {
  test("keep-newest：legacy 带新 nativeRef 的（不论哪边时间新）一律不自动处理，整批拒绝、一个文件都不写", () => {
    const root = fresh(); fixture(root);
    const before = readFileSync(join(root, "kernel/sessions.json"), "utf8");
    const decisions = decideResolutions(explainLegacyMigration(root).conflicts, "keep-newest");
    expect(decisions.filter((d) => !d.resolved).map((d) => d.key).sort()).toEqual(["fresh", "stale"]);
    expect(decisions.find((d) => d.key === "solo")).toMatchObject({ resolved: true });
    expect(() => applyResolvedMigration(root, { strategy: "keep-newest" })).toThrow(/还有 2 条冲突没有处理方式/);
    expect(readFileSync(join(root, "kernel/sessions.json"), "utf8")).toBe(before);
    expect(existsSync(join(root, "kernel/session-migration-resolutions.json"))).toBe(false);
    expect(existsSync(join(root, "backups"))).toBe(false);
  });

  test("keep-newest + 逐 key 文件：先备份再落盘，repository 已有 session 不动，其余 legacy 照常前推，之后 reconcile 不再冲突", () => {
    const root = fresh(); fixture(root);
    const before = readFileSync(join(root, "kernel/sessions.json"), "utf8");
    const file = parseResolveFile(JSON.stringify({ fresh: "archive-legacy", stale: "archive-legacy" }));
    const result = applyResolvedMigration(root, { strategy: "keep-newest", file, now: new Date("2026-11-04T12:34:56.000Z") });
    expect(result.decisions.map((d) => [d.key, d.strategy, d.resolved]).sort()).toEqual([["cb", "keep-newest", true], ["fresh", "archive-legacy", true], ["handoff", "keep-newest", true], ["solo", "keep-newest", true], ["stale", "archive-legacy", true]]);
    expect(result.backupDir).toBe(join(root, "backups", "sessions-migrate-20261104T123456-000"));
    expect(readFileSync(join(result.backupDir, "kernel/sessions.json"), "utf8")).toBe(before);
    expect(result.report).toMatchObject({ wrote: true, plannedCreates: 1, resolvedSkipped: 5, conflicts: [] });
    const rows = JSON.parse(readFileSync(join(root, "kernel/sessions.json"), "utf8")).sessions;
    const prior = JSON.parse(before).sessions;
    for (const s of prior) expect(rows.find((r: any) => r.id === s.id)).toMatchObject({ providerId: s.providerId, nativeRef: s.nativeRef, taskIds: s.taskIds });
    expect(rows.find((r: any) => r.id === "ok")).toMatchObject({ nativeRef: "ok-ref", taskIds: ["ok"] });
    expect([...readMigrationResolutions(root).keys()].sort()).toEqual(["cb", "fresh", "handoff", "solo", "stale"]);
    expect(migrateLegacySessions(root, { dryRun: false }).conflicts).toEqual([]);
  });

  test("archive-legacy：全部冲突归档；legacy 身份之后变了（新 task 并进来）冲突重新冒出", () => {
    const root = fresh(); fixture(root);
    const result = applyResolvedMigration(root, { strategy: "archive-legacy", now: new Date("2026-11-04T00:00:00.000Z") });
    expect(result.decisions.every((d) => d.strategy === "archive-legacy" && d.resolved)).toBe(true);
    expect(result.report.conflicts).toEqual([]);
    expect(readdirSync(join(root, "backups"))).toEqual(["sessions-migrate-20261104T000000-000"]);
    // fresh 的 legacy meta 换了 ref → 指纹失效，冲突回来给人看
    json(root, "tasks/fresh.session.json", { toolSessionId: "another-legacy-ref" });
    expect(migrateLegacySessions(root, { dryRun: true }).conflicts.map((c) => c.key)).toEqual(["fresh"]);
    // 第二次 apply：已有的 resolutions 文件也进备份
    const again = applyResolvedMigration(root, { strategy: "archive-legacy", now: new Date("2026-11-05T00:00:00.000Z") });
    expect(again.backedUp.sort()).toEqual(["kernel/session-migration-resolutions.json", "kernel/sessions.json"]);
  });

  test("resolve-file 校验：非法策略直接拒；leave 的那条保留冲突", () => {
    expect(() => parseResolveFile("{\"x\": \"drop\"}")).toThrow(SessionRepositoryError);
    expect(() => parseResolveFile("[1]")).toThrow(SessionRepositoryError);
    const root = fresh(); fixture(root);
    const decisions = decideResolutions(explainLegacyMigration(root).conflicts, "archive-legacy", { cb: "leave" });
    expect(decisions.find((d) => d.key === "cb")).toMatchObject({ resolved: false, strategy: "leave" });
    // 不在冲突列表的 key（拼错）直接报错，不静默忽略
    expect(() => decideResolutions(explainLegacyMigration(root).conflicts, "archive-legacy", { "freshh": "archive-legacy" })).toThrow(/不在当前冲突列表.*freshh/);
    expect(() => applyResolvedMigration(root, { strategy: "archive-legacy", file: { nope: "archive-legacy" } })).toThrow(SessionRepositoryError);
    expect(existsSync(join(root, "backups"))).toBe(false);
  });

  test("同一毫秒再跑：备份目录已存在就拒绝，不覆盖", () => {
    const root = fresh(); fixture(root);
    const now = new Date("2026-11-04T01:02:03.456Z");
    mkdirSync(join(root, "backups", "sessions-migrate-20261104T010203-456"), { recursive: true });
    expect(() => applyResolvedMigration(root, { strategy: "archive-legacy", now })).toThrow(/备份目录已存在/);
    expect(existsSync(join(root, "kernel/session-migration-resolutions.json"))).toBe(false);
  });

  test("copy-forward 写入失败（写锁被活进程占着）：resolutions 退回原样，sessions.json 不变", () => {
    for (const hadResolutions of [false, true]) {
      const root = fresh(); fixture(root);
      if (hadResolutions) json(root, "kernel/session-migration-resolutions.json", { schemaVersion: 1, resolutions: [] });
      const resolutionsBefore = hadResolutions ? readFileSync(join(root, "kernel/session-migration-resolutions.json"), "utf8") : null;
      const sessionsBefore = readFileSync(join(root, "kernel/sessions.json"), "utf8");
      writeFileSync(join(root, "kernel/.sessions.write.lock"), JSON.stringify({ pid: process.pid, token: "held", at: Date.now() }));
      expect(() => applyResolvedMigration(root, { strategy: "archive-legacy" })).toThrow(/正由其他进程写入/);
      expect(readFileSync(join(root, "kernel/sessions.json"), "utf8")).toBe(sessionsBefore);
      if (resolutionsBefore === null) expect(existsSync(join(root, "kernel/session-migration-resolutions.json"))).toBe(false);
      else expect(readFileSync(join(root, "kernel/session-migration-resolutions.json"), "utf8")).toBe(resolutionsBefore);
    }
  });
});

describe("reconcile 失败日志去重", () => {
  const blocked = (n: number, reason = "legacy identity 同时命中多个 repository session") =>
    new SessionMigrationBlockedError(`session migration 拒绝部分写入：0 invalid, ${n} conflict`, Array.from({ length: n }, (_, i) => ({ key: `k${i}`, reason })), []);

  test("同一指纹只记一次；指纹变了再记；成功后复位并说明压掉几次；非冲突错误每次都记", () => {
    const lines: string[] = [], logger = createReconcileLogger((line) => lines.push(line));
    logger.failure("[startup]", blocked(31));
    logger.failure("[t1]", blocked(31));
    logger.failure("[t2]", blocked(31));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("session repository reconcile failed [startup]");
    logger.failure("[t3]", blocked(32)); // 多了一条新冲突
    expect(lines).toHaveLength(2);
    logger.failure("[t4]", new SessionRepositoryError("sessions.json 正由其他进程写入，请稍后 reconcile"));
    logger.failure("[t5]", new SessionRepositoryError("sessions.json 正由其他进程写入，请稍后 reconcile"));
    expect(lines).toHaveLength(4);
    logger.failure("[t6]", blocked(32));
    logger.ok();
    expect(lines.at(-1)).toContain("recovered（上次记录后同样的失败又出现过 1 次");
    logger.ok();
    logger.failure("[t7]", blocked(32));
    expect(lines).toHaveLength(6);
  });

  test("指纹含 key 集合：数目与原因不变、换了一条 key 也要重记；与顺序无关", () => {
    const a = new SessionMigrationBlockedError("x", [{ key: "a", reason: "r1" }, { key: "b", reason: "r2" }], []);
    const sameReordered = new SessionMigrationBlockedError("y", [{ key: "b", reason: "r2" }, { key: "a", reason: "r1" }], []);
    const swapped = new SessionMigrationBlockedError("z", [{ key: "a", reason: "r1" }, { key: "c", reason: "r2" }], []);
    expect(reconcileFailureFingerprint(a)).toBe(reconcileFailureFingerprint(sameReordered));
    expect(reconcileFailureFingerprint(a)).not.toBe(reconcileFailureFingerprint(swapped));
    expect(reconcileFailureFingerprint(new Error("other"))).toBeNull();
    const lines: string[] = [], logger = createReconcileLogger((line) => lines.push(line));
    logger.failure("[t1]", a); logger.failure("[t2]", swapped);
    expect(lines).toHaveLength(2);
  });

  test("同一指纹每 6 小时重记一次，带上压掉的次数", () => {
    let t = Date.parse("2026-11-04T00:00:00Z");
    const lines: string[] = [], logger = createReconcileLogger((line) => lines.push(line), () => t);
    logger.failure("[a]", blocked(31));
    t += 3600_000; logger.failure("[b]", blocked(31)); logger.failure("[c]", blocked(31));
    expect(lines).toHaveLength(1);
    t += RECONCILE_RELOG_MS; logger.failure("[d]", blocked(31));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("[d]");
    expect(lines[1]).toContain("又出现 2 次");
    logger.failure("[e]", blocked(31));
    expect(lines).toHaveLength(2);
  });

  test("migrateLegacySessions --apply 被冲突拦下时抛 SessionMigrationBlockedError，带结构化冲突", () => {
    const root = fresh(); fixture(root);
    let caught: unknown;
    try { migrateLegacySessions(root, { dryRun: false }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(SessionMigrationBlockedError);
    expect((caught as SessionMigrationBlockedError).conflicts).toHaveLength(5);
    expect(String(caught)).toContain("拒绝部分写入");
  });
});

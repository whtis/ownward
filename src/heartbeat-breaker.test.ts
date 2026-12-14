import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerClient } from "./runner/client.ts";
import { RunnerServer } from "./runner/server.ts";
import { withRunnerFileLock } from "./runner/durable-journal.ts";
import {
  BREAKER_MAX_ATTEMPTS, BREAKER_RETRY_MS, breakerReason, classifyProviderError, createBreaker, getBreakerIncident,
  type Breaker,
} from "./heartbeat-breaker.ts";

const roots: string[] = [];
const mk = (): Breaker => {
  const d = mkdtempSync(join(tmpdir(), "ownward-breaker-"));
  roots.push(d);
  return createBreaker(d);
};
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("错误分类", () => {
  test("组织停用 / 401 / 403 / 认证失效 / 配置缺失都是确定性", () => {
    for (const s of [
      "API Error: 400 This organization has been disabled. An organization admin can appeal",
      "401 unauthorized",
      "403 forbidden",
      "not logged in, run /login",
      "api key revoked",
      "command not found: claude",
      "config missing: config.json",
    ]) expect(classifyProviderError(s)).toBe("deterministic");
  });
  test("额度 / 限流 / 超时 / 5xx / 网络错误是可恢复", () => {
    for (const s of [
      "hit your 5-hour limit", "429 too many requests", "timed out", "overload 529",
      "fetch failed", "",
    ]) expect(classifyProviderError(s)).toBe("transient");
  });
  test("原因文案说人话，不把原始 400 甩给用户", () => {
    expect(breakerReason("400 This organization has been disabled", "deterministic")).toBe("组织级停用（需管理员申诉）");
    expect(breakerReason("401 unauthorized", "deterministic")).toBe("登录认证失效");
    expect(breakerReason("429 too many requests", "transient")).toBe("请求频率受限");
  });
});

describe("熔断行为", () => {
  test("确定性错误首次即断，不再产生第 2 次尝试", () => {
    const b = mk();
    expect(b.gate("heartbeat")).toBe("go");
    const r = b.noteFailure("heartbeat", "400 This organization has been disabled");
    expect(r.class).toBe("deterministic");
    expect(r.attempts).toBe(1);
    expect(r.pausedAt).toBeTruthy();
    expect(r.resumeAfter).toBe("");
    expect(r.recovery).toBe("manual");
    expect(b.gate("heartbeat")).toBe("paused");
  });

  test("瞬时错误 3 次才断，期间按 5 分钟退避", () => {
    const b = mk();
    const t0 = Date.now();
    expect(b.noteFailure("heartbeat", "429 rate limit", t0).pausedAt).toBe("");
    expect(b.gate("heartbeat", t0 + 1000)).toBe("wait");
    expect(b.gate("heartbeat", t0 + BREAKER_RETRY_MS + 1)).toBe("go");
    expect(b.noteFailure("heartbeat", "429 rate limit", t0 + BREAKER_RETRY_MS + 1).attempts).toBe(2);
    const third = b.noteFailure("heartbeat", "429 rate limit", t0 + 2 * BREAKER_RETRY_MS + 1);
    expect(third.attempts).toBe(BREAKER_MAX_ATTEMPTS);
    expect(third.pausedAt).toBeTruthy();
    expect(b.gate("heartbeat")).toBe("paused");
  });

  test("确定性错误会覆盖此前的瞬时计数", () => {
    const b = mk();
    b.noteFailure("heartbeat", "timed out");
    const r = b.noteFailure("heartbeat", "organization has been disabled");
    expect(r.class).toBe("deterministic");
    expect(r.attempts).toBe(1);
    expect(r.pausedAt).toBeTruthy();
  });

  test("确定性错误是账号级故障：一处拉闸，所有 source 都停（含独立进程的 runner）", () => {
    const b = mk();
    b.noteFailure("heartbeat", "400 This organization has been disabled");
    expect(b.gate("heartbeat")).toBe("paused");
    expect(b.gate("runner")).toBe("paused");
    expect(b.gate("routine:r1")).toBe("paused");
    expect(b.globalPause()?.reason).toBe("组织级停用（需管理员申诉）");
  });
  test("瞬时错误不全局联动；手动 reset 清全量后全部恢复", () => {
    const b = mk();
    b.noteFailure("routine:r1", "429 rate limit");
    expect(b.gate("runner")).toBe("go");
    expect(b.globalPause()).toBeNull();
    b.noteFailure("runner", "401 unauthorized");
    expect(b.gate("heartbeat")).toBe("paused");
    expect(b.paused().length).toBeGreaterThanOrEqual(1);
    expect(b.reset()).toBeGreaterThanOrEqual(1);
    expect(b.gate("runner")).toBe("go");
    expect(b.gate("heartbeat")).toBe("go");
    expect(b.globalPause()).toBeNull();
  });
  test("成功后清记录；手动 reset 可恢复；瞬时错误按 source 互不影响", () => {
    const b = mk();
    b.noteFailure("heartbeat", "timed out");
    b.noteFailure("routine:r1", "timed out");
    expect(b.paused()).toHaveLength(0);
    expect(b.gate("routine:r1")).toBe("wait");
    expect(b.gate("heartbeat")).toBe("wait");
    expect(b.reset("heartbeat")).toBe(1);
    expect(b.gate("heartbeat")).toBe("go");
    expect(b.gate("routine:r1")).toBe("wait");
    b.noteSuccess("routine:r1");
    expect(b.state()).toEqual({});
  });

  test("落盘可跨实例读取（重启后仍暂停）", () => {
    const d = mkdtempSync(join(tmpdir(), "ownward-breaker-"));
    roots.push(d);
    createBreaker(d).noteFailure("heartbeat", "401 unauthorized");
    expect(createBreaker(d).gate("heartbeat")).toBe("paused");
    expect(readFileSync(join(d, "breaker.json"), "utf8")).toContain("登录认证失效");
  });

  test("breaker.json 坏了按无记录处理，不把后台任务永久挡住", () => {
    const d = mkdtempSync(join(tmpdir(), "ownward-breaker-"));
    roots.push(d);
    writeFileSync(join(d, "breaker.json"), "{ 半截");
    expect(createBreaker(d).gate("heartbeat")).toBe("go");
  });

  test("已有固定 Heartbeat 卡可以恢复对应旧暂停，不能恢复新版暂停", () => {
    const b = mk(), t = Date.now();
    const { incidentId: _id, ...legacy } = b.noteFailure("heartbeat", "401 unauthorized", t);
    writeFileSync(join(roots.at(-1)!, "breaker.json"), JSON.stringify({ heartbeat: legacy }));
    const updatedAt = new Date(t + 1).toISOString();
    const id = b.legacyHeartbeatIncident(updatedAt);
    expect(id).toBe(b.incident("runner")?.incidentId);
    expect(id).toMatch(/^legacy-/);
    expect(b.legacyHeartbeatIncident(new Date(t - 1).toISOString())).toBeUndefined();
    expect(b.resetPaused(id)).toEqual({ cleared: 1, incidentIds: [id!] });
    b.noteFailure("heartbeat", "401 unauthorized", t);
    expect(b.legacyHeartbeatIncident(updatedAt)).toBeUndefined();
    expect(b.resetPaused(id)).toBeNull();
  });

  test("安全投影不写文件，序列化时省略原始错误，且只显示 Runner 实际闸口", () => {
    const data = mkdtempSync(join(tmpdir(), "ownward-incident-"));
    roots.push(data);
    const dir = join(data, "heartbeat"), b = createBreaker(dir);
    expect(getBreakerIncident(data)).toBeNull();
    expect(existsSync(dir)).toBe(false);
    const at = Date.now();
    b.noteFailure("heartbeat", "429 rate limit", at);
    expect(getBreakerIncident(data)).toBeNull();
    b.noteFailure("runner", "429 rate limit secret=private", at, { sessionId: "s-1", commandId: "cmd-1" });
    expect(getBreakerIncident(data)).toEqual({ status: "wait", incidentId: expect.any(String), reason: "请求频率受限", retryAt: new Date(at + BREAKER_RETRY_MS).toISOString(), sessionId: "s-1", commandId: "cmd-1" });
    expect(b.incident("runner", at + BREAKER_RETRY_MS)).toBeNull();
  });

  test("并发来源共享锁，旧暂停标识不会清新暂停或其他来源", () => {
    const b = mk(), writer = createBreaker(roots.at(-1)!);
    const t = Date.now();
    const original = b.noteFailure("runner", "401 unauthorized", t);
    writer.noteSuccess("runner");
    expect(writer.noteFailure("heartbeat", "401 unauthorized", t).incidentId).toBe(original.incidentId);
    expect(writer.claimPausedNotice(original.incidentId!)).toBe(true);
    expect(b.claimPausedNotice(original.incidentId!)).toBe(false);
    const root = roots.at(-1)!;
    const script = `import { createBreaker } from ${JSON.stringify(join(import.meta.dir, "heartbeat-breaker.ts"))};
      try { createBreaker(${JSON.stringify(root)}).resetPaused(${JSON.stringify(original.incidentId)}); }
      catch (e) { if (e.code === "RUNNER_JOURNAL_BUSY") console.log(e.code); else throw e; }`;
    withRunnerFileLock(join(root, "breaker.json"), () => {
      const child = Bun.spawnSync([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.stdout.toString().trim()).toBe("RUNNER_JOURNAL_BUSY");
      expect(writer.incident("runner")?.incidentId).toBe(original.incidentId);
    });
    expect(b.resetPaused(original.incidentId!)).toEqual({ cleared: 1, incidentIds: [original.incidentId!] });
    writer.noteFailure("routine:r1", "timed out", t);
    const next = writer.noteFailure("runner", "401 unauthorized", t);
    expect(next.incidentId).not.toBe(original.incidentId);
    expect(b.resetPaused(original.incidentId!)).toBeNull();
    expect(b.resetPaused(next.incidentId!)).toEqual({ cleared: 1, incidentIds: [next.incidentId!] });
    expect(b.gate("routine:r1", t)).toBe("wait");
  });

  test("退避到期后才接收的命令才能推进尝试次数", () => {
    const b = mk(), writer = createBreaker(roots.at(-1)!);
    const now = Date.now(), retryAt = now + BREAKER_RETRY_MS;
    const iso = (at: number) => new Date(at).toISOString();
    const first = b.noteFailure("runner", "429 rate limit", now, { commandId: "first", acceptedAt: iso(now) });
    const delayedFailure = writer.noteFailure("runner", "429 rate limit", retryAt + 1, { commandId: "overlap", acceptedAt: iso(retryAt - 1) });
    expect(delayedFailure).toEqual(first);
    const retry = b.noteFailure("runner", "429 rate limit", retryAt + 2, { commandId: "retry", acceptedAt: iso(retryAt) });
    expect(retry).toMatchObject({ attempts: 2, commandId: "retry", resumeAfter: iso(retryAt + 2 + BREAKER_RETRY_MS), pausedAt: "" });
    expect(retry.incidentId).not.toBe(first.incidentId);
  });

  test.each([
    [{ category: "rate_limited", message: "Try again in 401 seconds" }, "wait", "请求频率受限"],
    [{ category: "api_error", error: { status: 401, message: "Unauthorized secret=data" } }, "paused", "登录认证失效"],
    [{ category: "auth_expired", tail: "Credentials have expired" }, "paused", "登录认证失效"],
  ] as const)("Runner 按结构化 provider notice 落盘并关联对应会话 %j", async (notice, status, reason) => {
    const b = mk(), data = roots.at(-1)!;
    const server = new RunnerServer(data, () => ({
      async *execute({ commandId, sessionId, runId, providerId }) {
        const base = { at: new Date().toISOString(), commandId, sessionId, runId, providerId };
        yield { ...base, eventId: "started", type: "started" };
        yield { ...base, eventId: "notice", type: "provider-notice", payload: JSON.stringify(notice) };
        yield { ...base, eventId: "notice-again", type: "provider-notice", payload: JSON.stringify(notice) };
        yield { ...base, eventId: "failure", type: "failed", reason: "provider_result_error" };
      },
    }), { breaker: b });
    server.start();
    const client = new RunnerClient(data);
    try {
      const first = { commandId: "command", kind: "start-run", runId: "run", sessionId: "session", providerId: "fake", input: "hello" };
      expect((await client.request("submit", first)).kind).toBe("accepted");
      await client.queryCommand(first.commandId);
      expect(b.state().runner.attempts).toBe(1);
      expect(b.incident("runner")).toMatchObject({ status, reason, sessionId: "session", commandId: "command" });
      expect((await client.request("submit", first)).body).toMatchObject({ commandId: "command", appended: false });
      expect(await client.request("submit", { ...first, commandId: "second" }).then(() => null, (err) => err)).toMatchObject({ code: "RUNNER_BREAKER_PAUSED" });
    } finally { client.close(); server.stop(); }
  });

  test("心跳关闭也在持久暂停上开卡并留 feed；重启和先放着不会重复播报", async () => {
    const data = mkdtempSync(join(tmpdir(), "ownward-breaker-notice-"));
    roots.push(data);
    const command = `
      import { cfg, DATA } from ${JSON.stringify(join(import.meta.dir, "util.ts"))};
      import { breaker } from ${JSON.stringify(join(import.meta.dir, "heartbeat-breaker.ts"))};
      import { sweepBreakerNotices } from ${JSON.stringify(join(import.meta.dir, "breaker-actions.ts"))};
      import { listActions, resolveActionExact } from ${JSON.stringify(join(import.meta.dir, "actions.ts"))};
      import { readFeed } from ${JSON.stringify(join(import.meta.dir, "feed.ts"))};
      cfg.heartbeat.enabled = false;
      cfg.notify.macos = false;
      cfg.notify.lark = false;
      const mode = process.env.CREATE_BREAKER;
      if (mode === "runner") breaker.noteFailure("runner", "401 unauthorized SECRET", undefined, { sessionId: "S1", commandId: "C1" });
      if (mode === "heartbeat") {
        const now = Date.now();
        for (let attempt = 0; attempt < 3; attempt++) breaker.noteFailure("heartbeat", "timed out", now - (2 - attempt) * ${BREAKER_RETRY_MS});
      }
      const link = "http://localhost:4517/?tab=work&item=work-1";
      const changed = sweepBreakerNotices((id) => id === "S1" ? link : undefined);
      if (mode) resolveActionExact(listActions(false)[0].id, "option:later");
      console.log(JSON.stringify({ changed, actions: listActions(true), feed: readFeed() }));
    `;
    const run = async (mode = "") => {
      const p = Bun.spawn([process.execPath, "-e", command], { env: {
        ...process.env, CREATE_BREAKER: mode, OWNWARD_DATA_ROOT: data, OWNWARD_CONFIG_ROOT: data,
      }, stdout: "pipe", stderr: "pipe" });
      const [raw, error, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect(status, error).toBe(0);
      return JSON.parse(raw.trim().split("\n").at(-1)!);
    };
    const first = await run("runner"), restart = await run();
    const link = "http://localhost:4517/?tab=work&item=work-1";
    expect(first).toMatchObject({ changed: true, actions: [{ state: "resolved", ref: { url: link } }], feed: [{ kind: "notify", channels: [], link }] });
    expect(first.feed).toHaveLength(1);
    expect(JSON.stringify(first)).not.toContain("SECRET");
    expect(restart).toEqual({ ...first, changed: false });
    const b = createBreaker(join(data, "heartbeat"));
    b.reset();
    const next = await run("runner");
    expect(next.actions).toHaveLength(2);
    expect(next.feed).toHaveLength(2);
    b.reset();
    const local = await run("heartbeat");
    expect(local.actions).toContainEqual(expect.objectContaining({ title: "Heartbeat 已暂停", reason: "请求超时。修复上游后再恢复这项后台任务。" }));
    expect(b.incident("runner")).toBeNull();
  });

  test("原始错误截断到 500 字，不把整段 CLI 输出写进状态文件", () => {
    const b = mk();
    const r = b.noteFailure("heartbeat", "x".repeat(2000));
    expect(r.rawError.length).toBe(500);
  });
});

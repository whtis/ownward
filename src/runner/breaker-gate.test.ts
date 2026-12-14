// 批 0 验收：账号级熔断时 runner 不再拉起新会话，且控制类命令仍放行。
// 用真实的 unix socket + RunnerClient，避免只测一个纯函数就宣称「守卫生效」。
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { realCommandDeps } from "../command-report.ts";
import { KernelSessionService } from "../kernel/sessions/service.ts";
import { RunnerSessionConsumer } from "../kernel/sessions/runner-consumer.ts";
import { SessionRunnerBridgeStore } from "../kernel/sessions/bridge-store.ts";
import { parseQueued, SessionInputQueueStore } from "../kernel/sessions/input-queue.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerClient } from "./client.ts";
import { ensureRunnerCapability } from "./capability.ts";
import { RunnerServer } from "./server.ts";
import { createBreaker } from "../heartbeat-breaker.ts";
import type { RunnerProvider } from "./server.ts";

const roots: string[] = [];
const root = () => { const d = mkdtempSync(join(tmpdir(), "ownward-runner-breaker-")); roots.push(d); ensureRunnerCapability(d); return d; };
afterEach(() => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** 队列式 provider：记录 execute 被调用次数，正常 yield 一条 completed。 */
function fixture() {
  let executions = 0;
  const provider: RunnerProvider = {
    id: "fake",
    async *execute(command) {
      executions++;
      const base = { eventId: `${command.commandId}:done`, type: "completed", at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId } as const;
      yield base as any;
    },
  };
  return { provider, get executions() { return executions; } };
}

const submitBody = (commandId: string) => ({
  commandId, kind: "start-run", runId: `run-${commandId}`, sessionId: `session-${commandId}`,
  providerId: "fake", input: JSON.stringify({ prompt: "hello" }),
});

/** RunnerClient 对 kind=error 的响应是 reject，不是 resolve。 */
const gated = async (client: RunnerClient, body: Record<string, unknown>) => {
  try { await client.request("submit", body); return null; }
  catch (e) { return e as Error & { code?: string }; }
};

describe("runner 熔断守卫", () => {
  test("全局熔断时拒绝 start-run：返回 RUNNER_BREAKER_PAUSED，不落 journal、不碰 provider", async () => {
    const r = root(), f = fixture(), b = createBreaker(join(r, "heartbeat"));
    // 模拟 daemon 侧 Heartbeat 撞到组织停用（另一个进程写同一份 breaker.json）
    b.noteFailure("heartbeat", "API Error: 400 This organization has been disabled");
    const server = new RunnerServer(r, () => f.provider, { breaker: b });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      const err = await gated(client, submitBody("c-gated"));
      expect(err?.code).toBe("RUNNER_BREAKER_PAUSED");
      expect(String(err?.message)).toContain("组织级停用");
      expect(f.executions).toBe(0);
      expect(existsSync(join(r, "runner", "commands.jsonl"))).toBe(false);
    } finally { client.close(); server.stop(); }
  });

  test("熔断期间同一命令仍返回原回执，不重复执行", async () => {
    const r = root(), f = fixture(), breaker = createBreaker(join(r, "heartbeat"));
    const server = new RunnerServer(r, () => f.provider, { breaker });
    server.start();
    const client = new RunnerClient(r, 3_000), command = submitBody("c-receipt");
    try {
      expect(await client.request("submit", command)).toMatchObject({ kind: "accepted", body: { commandId: command.commandId, appended: true } });
      breaker.noteFailure("runner", "401 unauthorized");
      expect(await client.request("submit", command)).toMatchObject({ kind: "accepted", body: { commandId: command.commandId, appended: false } });
      expect((await gated(client, { ...command, input: JSON.stringify({ prompt: "different" }) }))?.code).toBe("RUNNER_COMMAND_CONFLICT");
      expect((await gated(client, submitBody("c-fresh")))?.code).toBe("RUNNER_BREAKER_PAUSED");
      expect(f.executions).toBe(1);
    } finally { client.close(); server.stop(); }
  });

  test("人工 reset 后同一命令可正常派发", async () => {
    const r = root(), f = fixture(), b = createBreaker(join(r, "heartbeat"));
    b.noteFailure("heartbeat", "401 unauthorized");
    expect(b.gate("runner")).toBe("paused");
    b.reset();
    const server = new RunnerServer(r, () => f.provider, { breaker: b });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      const env = await client.request("submit", submitBody("c-resumed"));
      expect(env.kind).toBe("accepted");
      await Bun.sleep(50);
      expect(f.executions).toBe(1);
    } finally { client.close(); server.stop(); }
  });

  test("瞬时错误不全局拉闸，runner 照常派发", async () => {
    const r = root(), f = fixture(), b = createBreaker(join(r, "heartbeat"));
    b.noteFailure("heartbeat", "429 too many requests");
    expect(b.gate("runner")).toBe("go");
    const server = new RunnerServer(r, () => f.provider, { breaker: b });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      const env = await client.request("submit", submitBody("c-transient"));
      expect(env.kind).toBe("accepted");
    } finally { client.close(); server.stop(); }
  });

  test("熔断期间控制类命令（add-dir）仍放行，人还能收拾残局", async () => {
    const r = root(), f = fixture(), b = createBreaker(join(r, "heartbeat"));
    b.noteFailure("heartbeat", "400 This organization has been disabled");
    const server = new RunnerServer(r, () => f.provider, { breaker: b });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      const env = await client.request("submit", { ...submitBody("c-add-dir"), kind: "add-dir" });
      expect(env.kind).toBe("accepted");
    } finally { client.close(); server.stop(); }
  });

  test("熔断拒绝的并发重试只提交一次，解除后只执行一次原消息", async () => {
    const r = root(), breaker = createBreaker(join(r, "heartbeat")), seen: string[] = [];
    const dir = join(r, "repo");
    mkdirSync(dir);
    new SessionRepository(r).reserve({ taskId: "task", providerId: "claude", cwd: dir });
    const bridge = new SessionRunnerBridgeStore(r), queue = new SessionInputQueueStore(r);
    const provider: RunnerProvider = {
      async *execute(command, input) {
        seen.push(JSON.parse(input).text);
        const base = { at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:started`, type: "started" };
        yield { ...base, eventId: `${command.commandId}:done`, type: "completed" };
      },
    };
    const server = new RunnerServer(r, () => provider, { breaker });
    let submits = 0;
    const submitting = Promise.withResolvers<void>(), unblockSubmit = Promise.withResolvers<void>();
    const polled: string[] = [];
    class CountingConsumer extends RunnerSessionConsumer {
      override async submit(...args: Parameters<RunnerSessionConsumer["submit"]>) {
        if (++submits === 1) {
          submitting.resolve();
          await unblockSubmit.promise;
        }
        return super.submit(...args);
      }
      override async syncCommand(...args: Parameters<RunnerSessionConsumer["syncCommand"]>) {
        polled.push(args[1]);
        return super.syncCommand(...args);
      }
    }
    server.start();
    try {
      const service = new KernelSessionService(r, {}, new CountingConsumer(r));
      const item = { text: "已经排队的追问", clientMutationId: "follow-up", solo: true };
      breaker.noteFailure("runner", "401 unauthorized");
      const first = service.send("task", item);
      const second = service.send("task", item);
      const pending = Promise.allSettled([first, second]);
      await submitting.promise;
      try { await service.state("task"); } finally { unblockSubmit.resolve(); }
      const results = await pending;
      const rejection = { status: "rejected", reason: { code: "RUNNER_BREAKER_PAUSED", outcomeUnknown: false } };
      expect(results).toMatchObject([rejection, rejection]);
      expect(submits).toBe(1);
      expect(bridge.list("task")).toMatchObject([{ terminal: true, errorCode: "RUNNER_BREAKER_PAUSED" }]);
      expect(polled).toEqual([]);
      const queued = parseQueued(item.text, [], item.clientMutationId, true);
      queue.push("task", queued);
      await service.state("task");
      expect(queue.list("task")).toEqual([queued]);
      expect(submits).toBe(1);
      breaker.reset();
      await service.state("task");
      for (let i = 0; i < 100 && bridge.list("task").filter((c) => c.terminal).length < 2; i++) await Bun.sleep(10);
      const [rejected, accepted] = bridge.list("task");
      expect(accepted).toMatchObject({ terminal: true, clientMutationId: item.clientMutationId });
      expect(accepted?.commandId).not.toBe(rejected.commandId);
      const deps = await realCommandDeps(r);
      expect(deps.command("task", item.clientMutationId)?.commandId).toBe(accepted?.commandId);
      expect(seen).toEqual([item.text]);
      expect(queue.list("task")).toEqual([]);
    } finally { server.stop(); }
  });

  test("轮询持有旧快照时，保留其他进程已记录的拒收终态", async () => {
    const r = root(), repo = new SessionRepository(r), bridge = new SessionRunnerBridgeStore(r);
    const dir = join(r, "repo");
    mkdirSync(dir);
    const session = repo.reserve({ taskId: "task", providerId: "claude", cwd: dir });
    // 模拟独立 CLI 已落 bridge、还在等提交 RPC。它的提交状态不在 daemon 的内存里。
    const { command } = bridge.reserve({ taskId: "task", sessionId: session.id, providerId: "claude", kind: "start-run", serializedInput: "{}", clientMutationId: "follow-up" });
    const queried = Promise.withResolvers<void>(), unblockQuery = Promise.withResolvers<void>();
    let queries = 0;
    class StaleConsumer extends RunnerSessionConsumer {
      override async syncCommand() {
        queries++;
        queried.resolve();
        await unblockQuery.promise;
        return [];
      }
    }
    const service = new KernelSessionService(r, {}, new StaleConsumer(r));
    const state = service.state("task");
    await queried.promise;
    bridge.abandon(command.commandId, "RUNNER_BREAKER_PAUSED");
    unblockQuery.resolve();
    await state;
    expect(queries).toBe(1);
    expect(bridge.list(session.id)).toMatchObject([{ terminal: true, errorCode: "RUNNER_BREAKER_PAUSED" }]);
    expect((await realCommandDeps(r)).command(session.id, "follow-up")).toMatchObject({ commandId: command.commandId, disposition: "rejected" });
  });

  test("Runner 拒收的新消息不盖过上一轮的未知结果", async () => {
    const r = root(), breaker = createBreaker(join(r, "heartbeat"));
    const dir = join(r, "repo");
    mkdirSync(dir);
    new SessionRepository(r).reserve({ taskId: "task", providerId: "claude", cwd: dir });
    const provider: RunnerProvider = {
      async *execute(command) {
        const base = { at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:started`, type: "started" };
        yield { ...base, eventId: `${command.commandId}:unknown`, type: "unknown-outcome", reason: "runner_lost_ownership" };
      },
    };
    const server = new RunnerServer(r, () => provider, { breaker });
    server.start();
    try {
      const service = new KernelSessionService(r, {});
      await service.send("task", { text: "上一轮结果未知" });
      const handoff = () => service.handoff("task", { providerId: "codex" });
      expect(await handoff().then(() => null, (err) => err)).toMatchObject({ code: "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED" });
      breaker.noteFailure("runner", "401 unauthorized");
      expect(await service.send("task", { text: "没被 Runner 接收的追问" }).then(() => null, (err) => err)).toMatchObject({ code: "RUNNER_BREAKER_PAUSED" });
      breaker.reset();
      expect(await handoff().then(() => null, (err) => err)).toMatchObject({ code: "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED" });
    } finally { server.stop(); }
  });

  test("并行已接收的 429 轮次只消耗一次退避尝试", async () => {
    const r = root(), breaker = createBreaker(join(r, "heartbeat"));
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const provider: RunnerProvider = {
      async *execute(command) {
        const { commandId, runId, sessionId, providerId } = command;
        const base = { at: new Date().toISOString(), commandId, runId, sessionId, providerId };
        yield { ...base, eventId: `${commandId}:started`, type: "started" };
        await (commandId === "first" ? first.promise : second.promise);
        yield { ...base, eventId: `${commandId}:notice`, type: "provider-notice", payload: JSON.stringify({ category: "rate_limited" }) };
        yield { ...base, eventId: `${commandId}:failed`, type: "failed", reason: "provider_result_error" };
      },
    };
    const server = new RunnerServer(r, () => provider, { breaker });
    server.start();
    const client = new RunnerClient(r, 3_000);
    const waitForFailure = async (id: string) => {
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline) {
        const { body } = await client.queryCommand(id);
        if ((body.events as { type: string }[]).at(-1)?.type === "failed") return;
        await Bun.sleep(5);
      }
      throw new Error(`Runner command did not fail: ${id}`);
    };
    try {
      expect((await client.request("submit", submitBody("first"))).kind).toBe("accepted");
      expect((await client.request("submit", submitBody("second"))).kind).toBe("accepted");
      first.resolve();
      await waitForFailure("first");
      const record = breaker.state().runner;
      expect(record).toMatchObject({ attempts: 1, commandId: "first" });
      second.resolve();
      await waitForFailure("second");
      expect(breaker.state().runner).toEqual(record);
    } finally { first.resolve(); second.resolve(); client.close(); server.stop(); }
  });

  test("说到认证的后台完成通知不触发全局熔断", async () => {
    const r = root(), breaker = createBreaker(join(r, "heartbeat"));
    const provider: RunnerProvider = {
      async *execute(command) {
        const base = { at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:started`, type: "started" };
        yield { ...base, eventId: `${command.commandId}:notice`, type: "provider-notice", payload: JSON.stringify({ category: "background_task", message: "Background task completed: Verify authentication baseline" }) };
        yield { ...base, eventId: `${command.commandId}:done`, type: "completed" };
      },
    };
    const server = new RunnerServer(r, () => provider, { breaker });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      await client.request("submit", submitBody("c-background"));
      const history = await client.queryCommand("c-background");
      expect(history.body.events).toMatchObject([{ type: "dispatching" }, { type: "started" }, { type: "provider-notice" }, { type: "completed" }]);
      expect(breaker.globalPause()).toBeNull();
      expect((await client.request("submit", submitBody("c-next"))).kind).toBe("accepted");
    } finally { client.close(); server.stop(); }
  });

  test.each([
    { category: "api_error", result: "API Error: 400 This organization has been disabled" },
    { category: "compact_failed", error: "API Error: 400 This organization has been disabled" },
  ])("$category 里的确定性错误会触发全局熔断", async (notice) => {
    const r = root(), b = createBreaker(join(r, "heartbeat"));
    let executions = 0;
    const provider: RunnerProvider = {
      id: "fake",
      async *execute(command) {
        executions++;
        const base = { at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
        yield { ...base, eventId: `${command.commandId}:notice`, type: "provider-notice", payload: JSON.stringify(notice) } as any;
        yield { ...base, eventId: `${command.commandId}:done`, type: "completed" } as any;
      },
    };
    const server = new RunnerServer(r, () => provider, { breaker: b });
    server.start();
    const client = new RunnerClient(r, 3_000);
    try {
      expect((await client.request("submit", submitBody("c-notice"))).kind).toBe("accepted");
      await Bun.sleep(80);
      expect(executions).toBe(1);
      expect(b.globalPause()?.reason).toBe("组织级停用（需管理员申诉）");
      const next = await gated(client, submitBody("c-after"));
      expect(next?.code).toBe("RUNNER_BREAKER_PAUSED");
      expect(executions).toBe(1);   // 第二条根本没派发出去
    } finally { client.close(); server.stop(); }
  });
});

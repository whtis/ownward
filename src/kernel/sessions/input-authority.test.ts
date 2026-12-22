import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerClient } from "../../runner/client.ts";
import { RunnerServer } from "../../runner/server.ts";
import { ensureRunnerCapability } from "../../runner/capability.ts";
import { RunnerCommandJournal } from "../../runner/journals.ts";
import { SessionRepository } from "../../sessions/repository.ts";
import { SessionRunnerBridgeStore } from "./bridge-store.ts";
import { RunnerSessionConsumer } from "./runner-consumer.ts";
import { KernelSessionService } from "./service.ts";
import { noticeService } from "../approval/notices.ts";

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function seed() {
  const root = mkdtempSync(join(tmpdir(), "ow-input-auth-"));
  roots.push(root);
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  ensureRunnerCapability(root);
  const repo = new SessionRepository(root);
  repo.reserve({ taskId: "task", cwd, providerId: "claude" });
  return { root, repo };
}

// 让另一个进程在受控时点写同一仓库。固定执行顺序，不依赖 sleep 或调度速度。
function otherProcess(root: string, code: string) {
  const script = `
    import { SessionRepository } from ${JSON.stringify(join(import.meta.dir, "../../sessions/repository.ts"))};
    const repo = new SessionRepository(process.env.OWNWARD_DATA_ROOT);
    ${code}
  `;
  const proc = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root, HOME: root, OWNWARD_V4_OVERLAY: "", OWNWARD_CONFIG_OVERLAY: "" },
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}

// 仅替换 socket，真实运行 RunnerClient 的帧排队、背压处理、错误分类。
function fakeSocket(root: string, write: () => number, timeoutMs?: number) {
  const client = new RunnerClient(root, timeoutMs);
  const transport = client as unknown as { socket: { write(): number; close(): void }; flush(): void };
  transport.socket = { write, close() {} };
  const service = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => client));
  return { service, client, drain: () => transport.flush() };
}

describe("跨进程输入权", () => {
  test("零字节背压直到超时，确定未发出，释放决定与命令", async () => {
    const { root } = seed(), notices = noticeService(root);
    const note = notices.record({ taskId: "task", kind: "note", text: "排队前的决定" });
    const { service } = fakeSocket(root, () => 0, 20);
    await expect(service.send("task", { text: "背压" })).rejects.toMatchObject({ code: "RUNNER_REQUEST_NOT_SENT", outcomeUnknown: false });
    expect(new SessionRunnerBridgeStore(root).list("task")).toMatchObject([{ terminal: true, disposition: "rejected" }]);
    expect(notices.get(note.id)?.consumedAt).toBeUndefined();
  });

  test("同一连接断开，区分前一个已部分写出的帧和仍在等待的后续帧", async () => {
    const { root } = seed();
    let written = 0;
    const { client } = fakeSocket(root, () => written++ ? 0 : 1);
    const results = Promise.allSettled([client.request("ping", {}), client.request("ping", {})]);
    await Promise.resolve();
    client.close();
    expect(await results).toMatchObject([
      { status: "rejected", reason: { code: "RUNNER_REQUEST_OUTCOME_UNKNOWN" } },
      { status: "rejected", reason: { code: "RUNNER_REQUEST_NOT_SENT" } },
    ]);
  });

  test("首次 socket.write 抛错，不能断言未送出", async () => {
    const { root } = seed();
    const { service } = fakeSocket(root, () => { throw new Error("写入中断"); });
    await expect(service.send("task", { text: "开始" })).rejects.toMatchObject({ code: "RUNNER_REQUEST_OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(new SessionRunnerBridgeStore(root).list("task")).toMatchObject([{ terminal: false }]);
  });

  for (const change of ["控制权往返", "重置历史"] as const) {
    test(`接力判忙期间${change}，旧请求不能建立新会话`, async () => {
      const { root, repo } = seed(), service = new KernelSessionService(root);
      const attempt = service.handoff("task", { providerId: "agy" });
      otherProcess(root, change === "控制权往返"
        ? 'repo.setControl("task", "observing"); repo.setControl("task", "ownward");'
        : 'repo.resetHistory("task", "new-history");');
      await expect(attempt).rejects.toMatchObject({ code: "SESSION_HANDOFF_STALE" });
      expect(repo.list()).toHaveLength(1);
      expect(new SessionRunnerBridgeStore(root).list()).toHaveLength(0);
    });
  }

  test("接力连接期间释放输入权，回滚到原引擎后仍需重新接管", async () => {
    const { root, repo } = seed();
    let resume!: () => void, connected!: () => void;
    const gate = new Promise<void>(r => { resume = r; }), ready = new Promise<void>(r => { connected = r; });
    class DelayedClient extends RunnerClient {
      override async connect() { await super.connect(); connected(); await gate; }
    }
    const server = new RunnerServer(root, () => ({ async *execute() { throw new Error("不应执行"); } }));
    server.start();
    try {
      const service = new KernelSessionService(root, {}, new RunnerSessionConsumer(root, () => new DelayedClient(root)));
      const attempt = service.handoff("task", { providerId: "agy" });
      await ready;
      const previous = repo.getById("task")!;
      expect(await new KernelSessionService(root).acquireControl("task", "observing")).toMatchObject({ released: true });
      resume();
      await expect(attempt).rejects.toMatchObject({ code: "SESSION_CONTROL_REQUIRED" });
      const restored = repo.getByTaskId("task")!;
      expect(restored).toMatchObject({ providerId: "claude", control: "observing" });
      expect(restored.controlVersion).not.toBe(previous.controlVersion);
      await expect(service.send("task", { text: "未接管" })).rejects.toMatchObject({ code: "SESSION_CONTROL_REQUIRED" });
      expect(new RunnerCommandJournal(root).readStrict()).toEqual([]);
    } finally { resume(); server.stop(); }
  });

  test("迟到的释放失败不覆盖另一进程后来取得和释放的输入权", async () => {
    const { root, repo } = seed();
    const runner = new RunnerSessionConsumer(root);
    runner.releaseSession = async () => {
      otherProcess(root, 'repo.setControl("task", "ownward"); repo.setControl("task", "observing");');
      throw new Error("旧 RPC 失败");
    };
    await expect(new KernelSessionService(root, {}, runner).acquireControl("task", "observing")).rejects.toThrow("旧 RPC 失败");
    expect(repo.getByTaskId("task")!.control).toBe("observing");
  });

  test("接力回滚时不能把只读任务挂回仍在运行的共享会话", () => {
    const { root, repo } = seed();
    for (const taskId of ["task", "other"]) repo.bind({ taskId, cwd: join(root, "repo"), providerId: "claude", nativeRef: "shared" });
    const { current } = repo.handoff({ taskId: "task", expectedSessionId: "task", providerId: "agy" });
    repo.setControl(current.id, "observing");
    expect(() => repo.rollbackHandoff(current.id)).toThrow("SESSION_HANDOFF_CONTROL_CONFLICT");
    expect(repo.getByTaskId("task")).toMatchObject({ id: current.id, control: "observing" });
    expect(repo.getByTaskId("other")).toMatchObject({ id: "task", control: "ownward" });
  });

  test("旧记录无需迁移，释放后再接管生成新版本，重复接管保持版本", () => {
    const { root, repo } = seed();
    const file = join(root, "kernel", "sessions.json");
    const old = JSON.parse(readFileSync(file, "utf8"));
    delete old.sessions[0].controlVersion;
    writeFileSync(file, JSON.stringify(old));
    expect(repo.getById("task")?.controlVersion).toBeUndefined();
    const released = repo.setControl("task", "observing");
    const acquired = repo.bind({ taskId: "task", providerId: "claude", cwd: join(root, "repo"), nativeRef: "restored", control: "ownward" });
    expect(acquired.controlVersion).toBeDefined();
    expect(acquired.controlVersion).not.toBe(released.controlVersion);
    expect(repo.setControl("task", "ownward").controlVersion).toBe(acquired.controlVersion);
    expect(JSON.parse(readFileSync(file, "utf8")).schemaVersion).toBe(1);
  });

  for (const action of ["释放再接管", "切换引擎"] as const) {
    test(`第一次写入返回 0，另一个进程${action}，drain 不写旧帧并退还决定`, async () => {
      const { root } = seed();
      const notices = noticeService(root), note = notices.record({ taskId: "task", kind: "note", text: "请留意" });
      let writes = 0;
      const { service, drain } = fakeSocket(root, () => {
        if (++writes === 1) return 0;
        throw new Error("不允许继续写旧帧");
      });
      const sent = service.send("task", { text: "开始" });
      while (!writes) await Bun.sleep(1);
      otherProcess(root, action === "释放再接管"
        ? 'repo.setControl("task", "observing"); repo.setControl("task", "ownward");'
        : 'repo.handoff({ taskId: "task", expectedSessionId: "task", providerId: "agy" });');
      drain();
      await expect(sent).rejects.toMatchObject({ code: "SESSION_RUN_CHANGED", outcomeUnknown: false });
      expect(writes).toBe(1);
      expect(notices.get(note.id)?.consumedAt).toBeUndefined();
      expect(new SessionRunnerBridgeStore(root).list("task")).toMatchObject([{ disposition: "rejected" }]);
      expect(new RunnerCommandJournal(root).readStrict()).toEqual([]);
    });
  }

  test("第一次实际写入与切换输入权互斥，部分写入后允许完成帧，传输失败按未知结果处理", async () => {
    const { root, repo } = seed();
    let writes = 0, blocked = false;
    const { service, drain } = fakeSocket(root, () => {
      if (++writes === 1) {
        try { otherProcess(root, 'repo.setControl("task", "observing");'); }
        catch (error) { blocked = String(error).includes("正由其他进程写入"); }
        return 1;
      }
      throw new Error("模拟部分写入后断线");
    });
    const sent = service.send("task", { text: "开始", clientMutationId: "unknown" });
    while (!writes) await Bun.sleep(1);
    expect(blocked).toBeTrue();
    repo.setControl("task", "observing");
    drain();
    await expect(sent).rejects.toMatchObject({ code: "RUNNER_REQUEST_OUTCOME_UNKNOWN", outcomeUnknown: true });
    expect(writes).toBe(2);
    expect(new SessionRunnerBridgeStore(root).list("task")).toMatchObject([{ terminal: false }]);
  });
});

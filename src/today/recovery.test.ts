import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Action 和配置在模块首次导入时绑定 DATA。每例单独运行，Runner 也只监听临时目录里的 socket。
async function isolated(script: string) {
  const root = mkdtempSync(join(tmpdir(), "ow-recovery-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import assert from "node:assert/strict";
      import { DATA, cfg, loadState } from "../util.ts";
      import { openAction, listActions, setActionState } from "../actions.ts";
      import { recordRunnerStartup, sweepRecoveredAlerts, recheckRunnerAlert, projectRecoveredAlerts } from "./recovery.ts";
      import { RunnerServer } from "../runner/server.ts";
      assert.equal(DATA, process.env.OWNWARD_DATA_ROOT);
      const get = (id) => projectRecoveredAlerts(listActions()).find(a => a.id === id);
      const raw = (id) => listActions().find(a => a.id === id);
      const server = new RunnerServer(DATA, () => { throw Error("不应发起派发"); });
      ${script}
    `], {
      cwd: import.meta.dir,
      env: { PATH: process.env.PATH, HOME: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root },
      stdout: "pipe", stderr: "pipe",
    });
    const [status, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    expect(status, stdout + stderr).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Runner 仅在完整探活通过时收起原卡，覆盖启动、定期、人工检查及再次故障", async () => {
  await isolated(`
    import { RunnerClient } from "../runner/client.ts";
    const id = "system:runner-unavailable";
    const fail = () => recordRunnerStartup({ required: true, ok: false });
    cfg.providers = { codex: { enabled: true } };
    fail();
    openAction({ id: id + ":other", kind: "decide", source: "system", title: "", reason: "", ref: {} });
    assert.equal((await recheckRunnerAlert()).ok, false);
    server.start();
    const client = new RunnerClient(DATA, 1000);
    try {
      assert.equal(await sweepRecoveredAlerts(), false); // 缺配置的引擎
      server.registerProvider({ id: "codex" });
      await client.request("quiesce", {});
      assert.equal(await sweepRecoveredAlerts(), false);
      assert.equal(get(id).state, "open");
      await client.request("resume", {});
      assert.equal(await sweepRecoveredAlerts(), true);
      assert.equal(loadState().health.runner.ok, true);
      assert.equal(get(id).resolution, "runner_recovered");
      assert.equal(raw(id).state, "open");
      assert.equal(await sweepRecoveredAlerts(), false);
      fail();
      assert.equal(get(id).state, "open");
      setActionState(id, "snoozed", 60);
      assert.equal((await recheckRunnerAlert()).resolved, true);
      assert.equal(get(id).title, "Runner 已恢复");
      assert.equal(raw(id).state, "snoozed");
      fail();
      recordRunnerStartup({ ok: true, required: false });
      assert.equal(get(id).state, "snoozed"); // 同一系统提醒尊重用户选择的推迟时间
      recordRunnerStartup({ ok: true, required: true });
      assert.equal(get(id).resolution, "runner_recovered");
      assert.equal(get(id + ":other").state, "open");
      setActionState(id, "dismissed");
      fail(); // 已恢复后再次发生故障
      assert.equal(get(id).state, "open");
      setActionState(id, "dismissed");
      fail(); // 同一故障持续到下次启动
      assert.equal(get(id).state, "dismissed");
    } finally { client.close(); server.stop(); }
  `);
});

test("定时任务恢复要求同排班、后续正式成功、原失败与运行日志吻合，保留其他提醒", async () => {
  await isolated(`
    import { saveShifts } from "../shift/store.ts";
    import { writeFileSync } from "fs";
    import { join } from "path";
    const at = s => new Date(1700000000000 + s * 1000).toISOString();
    const make = (taskId, status, start) => ({
      taskId, status, runAt: at(start), scheduledFor: at(start), endedAt: at(start + 3),
    });
    const first = make("old", "error", 1), last = make("new", "ok", 10);
    const job = { id: "job", name: "每日报表", schedule: { kind: "every", everyMs: 60000 },
      recentRuns: [first, last], state: { lastStatus: "ok", consecutiveErrors: 0 } };
    const task = (id, end, exitCode) => ({
      id, shiftJobId: job.id, runId: id, commandId: id, endedAt: at(end), status: "exited", exitCode,
    });
    const old = task("old", 3, 1), next = task("new", 12, 0);
    const event = (id, type, s) => ({
      schemaVersion: 1, eventId: crypto.randomUUID(), type, at: at(s), taskId: id,
      commandId: id, runId: id, sessionId: id, providerId: "codex",
    });
    const failed = [event("old","command-accepted",2), event("old","run-failed",3)];
    const succeeded = [event("new","command-accepted",11), event("new","run-completed",12)];
    const run = (jobs = [job], tasks = [old, next], events = [...failed, ...succeeded]) => {
      saveShifts(jobs);
      writeFileSync(join(DATA,"tasks.json"), JSON.stringify(tasks));
      writeFileSync(join(DATA,"runs.jsonl.tmp"), events.map(e => JSON.stringify(e)).join("\\n") + "\\n");
      require("fs").renameSync(join(DATA,"runs.jsonl.tmp"), join(DATA,"runs.jsonl"));
      return sweepRecoveredAlerts();
    };
    for (const id of ["old", "old2"]) openAction({ id: "task-fail:" + id, kind: "decide", source: "dispatch",
      title: "任务失败 [internal]", reason: "", ref: { task_id: id } });
    openAction({ id: "runner-uncertain:old", kind: "decide", source: "dispatch", title: "", reason: "", ref: { task_id: "old" } });
    for (const recentRuns of [
      [first], [first, {...last, manual:true}], [{...first, manual:true},last],
      [first, {...last, summary: "SHIFT_ERROR: 仍有故障"}],
      [first, {...last, status:"running"}], [first, last, make("again","error",20)],
      [first, {...last, scheduledFor:first.scheduledFor}], [{...first, endedAt:at(2)},last],
    ]) assert.equal(await run([{...job,recentRuns}]),false);
    assert.equal(await run([{...job,recentRuns:[first]},{...job,id:"other",recentRuns:[last]}]),false);
    assert.equal(await run([job],[{...old,shiftJobId:"other"},next]),false);
    assert.equal(await run([job],[{...old,uncertain:true},next]),false);
    assert.equal(await run([job],[old,{...next,commandId:"different"}]),false);
    assert.equal(await run([job],[old,next],[...failed,succeeded[0],event("new","run-unknown-outcome",12)]),false);
    assert.equal(await run([job],[old,next],[...failed,...succeeded,{...event("old","run-failed",20),runId:"followup"}]),false);
    const before = await Bun.file(join(DATA,"actions.json")).text();
    assert.equal(await run(),true);
    assert.equal(await Bun.file(join(DATA,"actions.json")).text(),before);
    const resolved = get("task-fail:old");
    assert.equal(resolved.resolution,"shift_recovered");
    assert.ok(resolved.title.includes(job.name));
    assert.ok(resolved.reason.includes("new"));
    assert.equal(resolved.ref.task_id,"old");
    assert.equal(get("task-fail:old2").state,"open");
    assert.equal(get("runner-uncertain:old").state,"open");
    assert.equal(await run(),false);
    assert.equal(raw(resolved.id).state,"open");
    const rawItem = raw(resolved.id);
    for (const change of [{ id:"task-fail:old2" },{ ref:{task_id:"old2"} },{ updatedAt:at(30) },{ state:"snoozed" }]) {
      const changed = { ...rawItem, ...change };
      assert.deepEqual(projectRecoveredAlerts([changed]),[changed]);
    }
    assert.deepEqual(projectRecoveredAlerts([rawItem],Date.parse(resolved.updatedAt)+86400000),[]);
    writeFileSync(join(DATA,"runs.jsonl"),"broken");
    assert.equal(await sweepRecoveredAlerts(),false); // 已核实的失败不再翻查全日志
    setActionState(resolved.id,"dismissed");
    assert.equal(get(resolved.id).state,"dismissed");
  `);
});

test("原命令查询超过 100 个事件、同会话后续成功、离线及归档均不误报或重试", async () => {
  await isolated(`
    import { routeSessionGateway } from "../gateway/routes.ts";
    import { RunnerCommandJournal, RunnerEventJournal, archiveRunnerEvents } from "../runner/journals.ts";
    const commands = new RunnerCommandJournal(DATA), events = new RunnerEventJournal(DATA);
    const query = async id => {
      const url = new URL("http://localhost/api/system/session-command?id=" + id);
      return (await routeSessionGateway(new Request(url), url)).json();
    };
    server.start();
    try {
      for (const id of ["original", "later"]) {
        const identity = { commandId: id, runId: id, sessionId: "same", providerId: "codex" };
        commands.accept({ ...identity, kind: "start-run", input: "test" });
        const emit = (type, extra={}) => events.append({ ...identity, eventId: crypto.randomUUID(), type, at: new Date().toISOString(), ...extra });
        emit("dispatching");
        emit("started");
        if (id === "original") {
          for (let i = 0; i < 101; i++) emit("delta", { payload: "text" });
          emit("unknown-outcome", { reason:"runner_lost_ownership" });
        } else emit("completed");
      }
      assert.deepEqual(await query("original"), {
        ok: true, commandId:"original", terminal:true, outcome:"unknown-outcome", errorCode:"runner_lost_ownership", stale:false,
      });
      assert.equal((await query("later")).outcome,"completed");
      assert.equal((await query("missing")).ok,false);
      assert.equal(commands.readStrict().length,2);
    } finally { server.stop(); }
    archiveRunnerEvents(DATA, { retentionDays: 1, now: new Date(Date.now() + 2 * 86400000) });
    const result = await query("original");
    assert.equal(result.stale,true);
    assert.equal(result.outcome,"unknown-outcome");
  `);
});

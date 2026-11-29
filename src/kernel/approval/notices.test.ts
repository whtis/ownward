// 决定回传（V3 P1.3）：人的决定记成 Notice → agent 下一轮首条消息最前面带上 → 消费一次、发送被拒退回。
// 发送链照 service.test.ts 起真 RunnerServer + 假 Provider：Provider 记下每一轮收到的原文，Kernel 走的是真协议。
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionRepository } from "../../sessions/repository.ts";
import { RunnerCommandJournal } from "../../runner/journals.ts";
import { RunnerServer, type RunnerProvider } from "../../runner/server.ts";
import { readRunJournalStrict, reduceRuns, RunRepository } from "../../runs/repository.ts";
import { KernelSessionService } from "../sessions/service.ts";
import { SessionRunnerBridgeStore } from "../sessions/bridge-store.ts";
import { ApprovalService } from "./service.ts";
import { decisionStore } from "./store.ts";
import { NoticeService, noticeService } from "./notices.ts";
import { DECISIONS_OPEN, splitDecisions, wrapDecisions } from "./notice-envelope.ts";
import { splitEnvelopes, stripRoleContext, wrapRoleContext } from "../../role-context.ts";
import { DATA } from "../../util.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const RETRY = "用户在 11-04 17:02 让「实现」这一段从头重来：换个思路，别改接口";

/** 一个会话 + 真 Runner。hold() 之后发出的那一轮挂住，直到 unhold() */
function harness() {
  const root = mkdtempSync(join(tmpdir(), "ownward-notices-")), cwd = join(root, "repo"); mkdirSync(cwd);
  new SessionRepository(root).reserve({ taskId: "task", providerId: "claude", cwd, access: "workspace" });
  const inputs: string[] = [];
  let gate: Promise<void> | null = null, open: () => void = () => {};
  const ev = (command: any, type: string) => ({ eventId: `${command.commandId}:${type}`, type, at: new Date().toISOString(), commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId }) as any;
  const provider: RunnerProvider = { async *execute(command, input) {
    if (command.kind === "start-run" || command.kind === "resume-run" || command.kind === "send-input") inputs.push(String(JSON.parse(input).text));
    yield ev(command, "started");
    if (gate) await gate;
    yield ev(command, "completed");
  } };
  let server = new RunnerServer(root, () => provider); server.start();
  cleanups.push(() => { open(); server.stop(); rmSync(root, { recursive: true, force: true }); });
  const sessions = new KernelSessionService(root, { mode: "runner", roots: [root] });
  const notices = new NoticeService(root);
  const idle = async () => { for (let i = 0; i < 400; i++) { const runs = reduceRuns(readRunJournalStrict(root)); if (runs.length && runs.every((r) => r.status === "completed")) return; await Bun.sleep(10); } throw new Error("轮次没结束"); };
  const waitInputs = async (n: number) => { for (let i = 0; i < 400 && inputs.length < n; i++) await Bun.sleep(10); expect(inputs).toHaveLength(n); };
  return {
    root, sessions, notices, inputs, idle, waitInputs,
    hold() { gate = new Promise((r) => { open = r; }); },
    unhold() { gate = null; open(); },
    stop() { server.stop(); },
    restart() { server = new RunnerServer(root, () => provider); server.start(); },
  };
}

describe("决定回传：记录 → 下一轮告诉 agent", () => {
  test("① retry 记一条 notice；下一次 send 的 Runner 输入最前面带【用户的决定】，notice 变 consumed（绑 commandId），再发一次不再带", async () => {
    // 产生点：retryPipeline（数据在 DATA：任务注册表只有一份）
    const { addTask, removeTask } = await import("../../dispatch.ts");
    const { retryPipeline, markReleased } = await import("../../pipeline-runner.ts");
    const id = `notice-retry-${Date.now().toString(36)}`, dir = mkdtempSync(join(tmpdir(), "ownward-notices-task-"));
    cleanups.push(() => { removeTask(id); rmSync(dir, { recursive: true, force: true }); });
    addTask({ id, project: "p", projectDir: dir, cwd: dir, task: "x", mode: "claude-bg", engine: true, startedAt: new Date().toISOString(), status: "running", pipeline: { kind: "coding", status: "waiting", note: "「实现」没跑完", runs: [{ stage: "implement", n: 1, startedAt: new Date().toISOString(), outcome: "failed", endedAt: new Date().toISOString() }] } } as any);
    expect(retryPipeline(id, { reason: "换个思路，别改接口" }).ok).toBe(true);
    const recorded = noticeService(DATA).list({ taskId: id });
    expect(recorded).toEqual([expect.objectContaining({ kind: "retry", source: "web", taskId: id })]);
    expect(recorded[0].text).toMatch(/^用户在 \d\d-\d\d \d\d:\d\d 让「实现」这一段从头重来：换个思路，别改接口$/);
    expect(recorded[0].consumedAt).toBeUndefined();
    // 已上线也记（只认人点的，git 自动判的不算人的决定）
    const { loadTasks, updateTask } = await import("../../dispatch.ts");
    const p = loadTasks().find((t) => t.id === id)!.pipeline!; Object.assign(p, { status: "done" }); updateTask(id, { pipeline: p });
    expect(markReleased(id).ok).toBe(true);
    expect(noticeService(DATA).list({ taskId: id }).map((n) => n.kind)).toEqual(["retry", "released"]);

    // 发送链：同样的一条 retry 记在 Runner 会话上
    const h = harness();
    h.notices.record({ taskId: "task", kind: "retry", text: RETRY });
    const r1 = await h.sessions.send("task", { text: "继续" });
    await h.waitInputs(1);
    expect(h.inputs[0]).toBe(`${DECISIONS_OPEN}\n- ${RETRY}\n【/用户的决定】\n\n继续`);
    const [n] = h.notices.list();
    expect(n).toMatchObject({ kind: "retry", consumedBy: { commandId: (r1 as any).commandId } });
    expect(typeof n.consumedAt).toBe("string");
    await h.idle();
    await h.sessions.send("task", { text: "再来一句" });
    await h.waitInputs(2);
    expect(h.inputs[1]).toBe("再来一句");
    // 重启：新实例从 notices.jsonl 读回同样的消费状态
    expect(new NoticeService(h.root).list({ consumed: false })).toEqual([]);
  });

  test("② 发送被 Runner 确定拒绝：notice 退回未消费；客户端按同一 clientMutationId 重发时照样带上（不丢、只带一次）", async () => {
    const h = harness();
    h.notices.record({ taskId: "task", kind: "note", text: "用户在 11-04 17:05 补充：客户只要 CSV" });
    h.stop();
    const err = await h.sessions.send("task", { text: "导出一下", clientMutationId: "m-export" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.outcomeUnknown).toBe(false);                            // 确定没送到（socket 都不在）
    expect(h.notices.list({ consumed: false }).map((n) => n.kind)).toEqual(["note"]);
    // 真的是「先记消费、被拒再退回」，不是压根没取
    expect(readFileSync(h.notices.file, "utf8").trim().split("\n").map((l) => JSON.parse(l).op)).toEqual(["create", "consume", "release"]);
    // 被拒的那条 Runner 没收过：同一 identity 重发，这次才取（取到的是刚退回的那条）
    h.restart();
    const again = await h.sessions.send("task", { text: "导出一下", clientMutationId: "m-export" });
    expect(again).toMatchObject({ queued: false });
    await h.waitInputs(1);
    expect(h.inputs[0]).toBe(`${DECISIONS_OPEN}\n- 用户在 11-04 17:05 补充：客户只要 CSV\n【/用户的决定】\n\n导出一下`);
    expect(h.notices.list({ consumed: false })).toEqual([]);
    expect(h.notices.list()[0].consumedBy).toMatchObject({ commandId: (again as any).commandId });
  });

  test("③ 会话在跑时记的 notice：不插队，随队列消息在下一轮一起发出", async () => {
    const h = harness();
    h.hold();
    await h.sessions.send("task", { text: "第一件" });
    await h.waitInputs(1);
    h.notices.record({ taskId: "task", kind: "note", text: "用户在 11-04 17:06 补充：先别动数据库" });
    const queued = await h.sessions.send("task", { text: "第二件" });
    expect(queued).toMatchObject({ queued: true });
    expect(h.notices.list({ consumed: false })).toHaveLength(1);      // 排队时不取
    h.unhold();
    await h.waitInputs(2);
    expect(h.inputs[0]).toBe("第一件");
    expect(h.inputs[1]).toBe(`${DECISIONS_OPEN}\n- 用户在 11-04 17:06 补充：先别动数据库\n【/用户的决定】\n\n第二件`);
    expect(h.notices.list({ consumed: false })).toEqual([]);
  });

  test("reclaim：绑 commandId 的消费，run 失败且没开始 / 超时没有下文 → 退回重带；流水线 mutationId 绑的从不被抢走", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-reclaim-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { takeTurnNotices } = await import("../sessions/turn-notices.ts");
    const svc = new NoticeService(root), t0 = Date.now();
    svc.record({ taskId: "task", kind: "retry", text: "流水线那条" });
    svc.takeFor({ taskIds: ["task"] }, { mutationId: "pipeline:task:3" });
    svc.record({ taskId: "task", kind: "note", text: "丢了的那条" });
    svc.takeFor({ taskIds: ["task"] }, { commandId: "c-lost", runId: "r-lost" });
    svc.record({ taskId: "task", kind: "note", text: "被拒的那条" });
    svc.takeFor({ taskIds: ["task"] }, { commandId: "c-failed", runId: "r-failed" });
    const runs = new RunRepository(root), base = { schemaVersion: 1 as const, taskId: "task", sessionId: "task", providerId: "claude" };
    runs.append({ ...base, eventId: "acc", type: "command-accepted", at: new Date(t0).toISOString(), commandId: "c-failed", runId: "r-failed" });
    runs.append({ ...base, eventId: "disp", type: "run-dispatching", at: new Date(t0).toISOString(), commandId: "c-failed", runId: "r-failed" } as any);
    runs.append({ ...base, eventId: "fail", type: "run-failed", at: new Date(t0).toISOString(), commandId: "c-failed", runId: "r-failed" } as any);
    // 刚消费：没有 run 的那条还在宽限里，不退；失败没开始的退回
    expect(takeTurnNotices(root, { taskIds: ["task"] }, "x", { commandId: "c-new" }, t0)?.notices.map((n) => n.text)).toEqual(["被拒的那条"]);
    // 20 分钟后：没有下文的都退回（c-lost，和刚才那次也没留下 run 的 c-new）；流水线那一段跑得再久也不动
    expect(takeTurnNotices(root, { taskIds: ["task"] }, "x", { commandId: "c-later" }, t0 + 20 * 60_000)?.notices.map((n) => n.text)).toEqual(["丢了的那条", "被拒的那条"]);
    expect(svc.list().find((n) => n.text === "流水线那条")?.consumedBy).toEqual({ mutationId: "pipeline:task:3" });
  });

  test("reclaim（评审第 10 条）：没 started 的任何终态都退回；24h 窗口外的不退", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-reclaim2-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { takeTurnNotices } = await import("../sessions/turn-notices.ts");
    const svc = new NoticeService(root), t0 = Date.now();
    const runs = new RunRepository(root), base = { schemaVersion: 1 as const, taskId: "task", sessionId: "task", providerId: "claude" };
    for (const [c, type] of [["c-int", "run-interrupted"], ["c-unk", "run-unknown-outcome"], ["c-ok", "run-completed"]] as const) {
      svc.record({ taskId: "task", kind: "note", text: `${c} 那条` });
      svc.takeFor({ taskIds: ["task"] }, { commandId: c, runId: `r-${c}` });
      runs.append({ ...base, eventId: `${c}:acc`, type: "command-accepted", at: new Date(t0).toISOString(), commandId: c, runId: `r-${c}` });
      runs.append({ ...base, eventId: `${c}:disp`, type: "run-dispatching", at: new Date(t0).toISOString(), commandId: c, runId: `r-${c}` } as any);
      if (c === "c-ok") runs.append({ ...base, eventId: `${c}:start`, type: "run-started", at: new Date(t0).toISOString(), commandId: c, runId: `r-${c}` } as any);
      runs.append({ ...base, eventId: `${c}:end`, type, at: new Date(t0).toISOString(), commandId: c, runId: `r-${c}` } as any);
    }
    // interrupted / unknown_outcome 从没开始：当没送到；真跑过的不动
    expect(takeTurnNotices(root, { taskIds: ["task"] }, "x", { commandId: "c-new" }, t0)?.notices.map((n) => n.text).sort()).toEqual(["c-int 那条", "c-unk 那条"]);
    // 窗口外：c-new 消费后从没留下 run，但已经过了 24h —— 不再退回
    svc.record({ taskId: "task", kind: "note", text: "后来的" });
    expect(takeTurnNotices(root, { taskIds: ["task"] }, "x", { commandId: "c-late" }, t0 + 25 * 3600_000)?.notices.map((n) => n.text)).toEqual(["后来的"]);
  });

  test("评审第 15 条：输入已带决定信封时并进同一层，不叠第二层；老数据叠了两层也全拆开", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-env-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { takeTurnNotices } = await import("../sessions/turn-notices.ts");
    const { wrapDecisions, DECISIONS_OPEN } = await import("./notice-envelope.ts");
    const svc = new NoticeService(root);
    svc.record({ taskId: "task", kind: "note", text: "后补的一句" });
    const already = wrapDecisions(["流水线带的那条"], "实现这一段");
    const r = takeTurnNotices(root, { taskIds: ["task"] }, already, { commandId: "c1" })!;
    expect(r.text.split(DECISIONS_OPEN).length - 1).toBe(1);
    expect(splitEnvelopes(r.text)).toEqual({ decisions: ["流水线带的那条", "后补的一句"], rest: "实现这一段" });
    const doubled = wrapDecisions(["外层"], wrapDecisions(["内层"], "原话"));
    expect(splitEnvelopes(doubled)).toEqual({ decisions: ["外层", "内层"], rest: "原话" });
    expect(stripRoleContext(doubled)).toBe("原话");
  });

  test("斜杠命令独占一帧：不带决定，留给下一条正常的话", async () => {
    const h = harness();
    h.notices.record({ taskId: "task", kind: "note", text: "用户在 11-04 17:07 补充：x" });
    await h.sessions.send("task", { text: "/compact" });
    await h.waitInputs(1);
    expect(h.inputs[0]).toBe("/compact");
    expect(h.notices.list({ consumed: false })).toHaveLength(1);
  });

  test("④ 拒绝审批带理由 → deny-reason notice（挂 decisionId）；不带理由、提问的跳过都不产生", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-deny-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const answered: unknown[] = [];
    const svc = new ApprovalService(root, { sessions: () => ({ respondApproval: async (...a: unknown[]) => { answered.push(a); }, setAccess: async () => undefined as any }) });
    const pending = (requestId: string, kind: "bash" | "question" = "bash") => decisionStore(root).append({ id: `task:${requestId}`, taskId: "task", sessionId: "sess", requestId, runId: "run", kind, subject: kind === "question" ? { toolName: "AskUserQuestion", brief: "选哪个", question: "选哪个" } : { toolName: "Bash", command: "psql prod -c 'drop table x'", brief: "psql prod -c 'drop table x'" }, policy: { verdict: "ask", why: "写生产库" }, state: "pending", requestedAt: new Date().toISOString() });
    pending("r1"); pending("r2"); pending("r3", "question");
    await svc.decide("task:r1", { choice: "deny", answer: "别动生产库，先在 staging 试" }, "lark");
    await svc.decide("task:r2", { choice: "deny" }, "web");
    await svc.decide("task:r3", { choice: "deny", answer: "随便" }, "web");
    const notices = new NoticeService(root).list();
    expect(notices).toEqual([expect.objectContaining({ id: "deny:task:r1", kind: "deny-reason", decisionId: "task:r1", taskId: "task", sessionId: "sess", source: "lark" })]);
    expect(notices[0].text).toContain("拒绝了「psql prod -c 'drop table x'」，理由：别动生产库，先在 staging 试");
    expect(answered).toHaveLength(3);
  });

  test("⑤ /api/actions/choose：先记 notice 再回调扩展；扩展回调失败卡留着、notice 仍在，再点同一项不重记", async () => {
    const { openAction, listActions } = await import("../../actions.ts");
    const { chooseActionOption } = await import("../../workbench.ts");
    const id = `test:choose-${Date.now().toString(36)}`, taskId = `choose-task-${Date.now().toString(36)}`;
    openAction({ id, kind: "decide", source: "fake-vertical", title: "要不要发周报", reason: "x", ref: { task_id: taskId }, options: ["发", "不发"] } as any);
    const order: string[] = [];
    const forward = async () => { order.push(`forward:${noticeService(DATA).list({ taskId }).length}`); return new Response("no", { status: 500 }); };
    const r = await chooseActionOption({ id, option: "发" }, { isVertical: () => true, forward });
    expect(r.status).toBe(502);
    expect(order).toEqual(["forward:1"]);                              // 回调扩展时 notice 已经在了
    const kept = noticeService(DATA).list({ taskId });
    expect(kept).toEqual([expect.objectContaining({ kind: "choice", id: `choice:${id}:发` })]);
    expect(kept[0].text).toContain("在「要不要发周报」上选了「发」");
    expect(listActions(true).find((a) => a.id === id)?.state).toBe("open");
    // 再点同一项：扩展这回收下了，卡关掉；notice 不记第二条
    const ok = await chooseActionOption({ id, option: "发" }, { isVertical: () => true, forward: async () => new Response("{}", { status: 200 }) });
    expect(ok).toMatchObject({ status: 200, body: { ok: true, noticeId: `choice:${id}:发` } });
    expect(noticeService(DATA).list({ taskId })).toHaveLength(1);
    expect(listActions(true).find((a) => a.id === id)?.state).toBe("resolved");
  });

  test("⑥ 投影：带信封的首条消息在会话里拆成 system(name=decision) + 用户原话；标题取用剥掉信封", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-proj-")), cwd = join(root, "repo"); mkdirSync(cwd); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    new SessionRepository(root).reserve({ taskId: "task", providerId: "claude", cwd });
    const role = wrapRoleContext({ id: "owner-x", name: "x Owner", projects: ["x"] }, "SECRET_ROLE_MEMORY");
    const text = wrapDecisions([RETRY], role + "修登录页闪退"), input = JSON.stringify({ text, images: [] });
    new RunnerCommandJournal(root).accept({ commandId: "c1", kind: "start-run", runId: "r1", sessionId: "task", providerId: "claude", input });
    new RunRepository(root).append({ schemaVersion: 1, eventId: "a1", type: "command-accepted", at: "2026-11-04T09:02:00.000Z", commandId: "c1", runId: "r1", taskId: "task", sessionId: "task", providerId: "claude" });
    new SessionRunnerBridgeStore(root).reserve({ taskId: "task", sessionId: "task", providerId: "claude", kind: "start-run", serializedInput: input, identity: { commandId: "c1", runId: "r1" } });
    const state = await new KernelSessionService(root, { mode: "runner" }).state("task");
    expect(state.messages.map((m) => [m.role, m.name ?? null, m.text])).toEqual([
      ["system", "decision", `已告诉 agent：${RETRY}`],
      ["system", "role", "已带上角色「x Owner」的记忆（项目：x）"],
      ["user", null, "修登录页闪退"],
    ]);
    expect(JSON.stringify(state)).not.toContain(DECISIONS_OPEN);
    // cc-sessions / transcript-history / session-cleanup 取标题都走 stripRoleContext：两层信封、任意顺序都剥掉
    expect(stripRoleContext(text)).toBe("修登录页闪退");
    expect(stripRoleContext(role + wrapDecisions([RETRY], "修登录页闪退"))).toBe("修登录页闪退");
    expect(splitEnvelopes(text)).toMatchObject({ decisions: [RETRY], role: { id: "owner-x" }, rest: "修登录页闪退" });
    // 拆不动的原样返回（宁可露出原文也不吞掉用户的话）；正文里的换行 / 结尾标记不会拆出半截
    expect(splitDecisions(`${DECISIONS_OPEN}\n- 没有结尾`)).toBeNull();
    expect(splitDecisions(wrapDecisions(["a\nb", "x【/用户的决定】y"], "原话"))).toEqual({ lines: ["a b", "x【/用户的决定_】y"], rest: "原话" });
    expect(wrapDecisions([], "原话")).toBe("原话");
  });

  test("⑦ 流水线下一段的指令带上决定（绑 mutationId）；发不出去退回，重发时照样带上", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-notices-pipe-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { advancePipeline } = await import("../../pipeline-runner.ts");
    const { pipelineConfig } = await import("../../pipeline.ts");
    const conf = pipelineConfig({ enabled: true, roles: ["erp"] });
    const task: any = { id: "pipe-t", task: "给客户列表加分页", cwd: "/w", branch: "ownward/pipe-t", startHead: "abc", pipeline: { kind: "coding", status: "running", runs: [{ stage: "implement", n: 2, startedAt: new Date().toISOString() }] } };
    const svc = new NoticeService(root);
    svc.record({ taskId: "pipe-t", kind: "retry", text: RETRY });
    const sent: { text: string; mutationId: string }[] = [];
    let fail = 1;
    const io: any = {
      deps: {}, now: () => Date.now(), noticesRoot: root,
      save: (_t: any, p: any) => { task.pipeline = p; },
      async start(_t: any, _stage: any, _sc: any, text: string, mutationId: string) { if (fail-- > 0) throw new Error("Runner 拒收"); sent.push({ text, mutationId }); },
      review: async () => "", ship: async () => ({ ok: true, note: "" }), announce: () => {},
    };
    await advancePipeline(task, conf, io);                               // 第一次发不出去
    expect(sent).toEqual([]);
    expect(svc.list({ consumed: false })).toHaveLength(1);              // 退回了
    await advancePipeline(task, conf, io);                               // 第二次发出
    expect(sent).toHaveLength(1);
    expect(sent[0].text.startsWith(`${DECISIONS_OPEN}\n- ${RETRY}\n【/用户的决定】\n\n【编码流水线 · 实现】`)).toBe(true);
    expect(svc.list()[0]).toMatchObject({ consumedBy: { mutationId: sent[0].mutationId } });
    // 同一个 mutationId 再取（崩溃后按 mutationId 重发）：原样再带一次，不多不少
    expect(svc.takeFor({ taskIds: ["pipe-t"] }, { mutationId: sent[0].mutationId }).map((n) => n.text)).toEqual([RETRY]);
    expect(svc.takeFor({ taskIds: ["pipe-t"] }, { mutationId: "another" })).toEqual([]);
  });
});

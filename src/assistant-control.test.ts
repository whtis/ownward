import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { projectAssistantControl } from "./assistant-control.ts";
import { judgeCommand, realCommandDeps } from "./command-report.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "./kernel/sessions/bridge-store.ts";
import { SessionInputQueueStore, parseQueued } from "./kernel/sessions/input-queue.ts";
import { SessionRepository } from "./sessions/repository.ts";
import type { RunnerEventRecord } from "./runner/journals.ts";

const now = Date.UTC(2026, 10, 26, 3);
const command: BridgeCommand = {
  commandId: "turn-a", runId: "run-a", sessionId: "org", taskId: "main", providerId: "claude", kind: "send-input",
  inputHash: "hash", cursor: 0, terminal: false, clientMutationId: "assistant:old", createdAt: new Date(now - 360_000).toISOString(),
};
const queued = parseQueued("still queued", [], "assistant:next", true);
const projection = { commands: [command], queued: [queued], events: [], now };
const expectedQueue = [{ queueId: queued.id, messageId: "next" }];

test("assistant distinguishes an empty Runner from unavailable ownership and a live turn", () => {
  expect(projectAssistantControl({ ...projection, activeIds: new Set() })).toEqual({ queued: expectedQueue, stalled: { commandId: "turn-a", messageId: "old" } });
  expect(projectAssistantControl({ ...projection, activeIds: null })).toEqual({ queued: expectedQueue });
  const approval: RunnerEventRecord = {
    ...command, schemaVersion: 1, eventId: "request", sequence: 1, type: "approval-requested", approvalRequestId: "ask-a", at: new Date(now).toISOString(),
  };
  expect(projectAssistantControl({ ...projection, activeIds: new Set(["turn-a"]), events: [approval] })).toEqual({
    queued: expectedQueue,
    active: {
      commandId: "turn-a",
      messageId: "old",
      sessionId: "org",
      waiting: true,
      startedAt: command.createdAt,
      lastEventAt: approval.at,
      phase: "waiting",
    },
  });
  expect(projectAssistantControl({ ...projection, activeIds: new Set(["turn-a"]), events: [{ ...approval, type: "completed" }] })).toEqual({ queued: expectedQueue });
});

test("projectAssistantControl projects live tool steps, thinking phase, errors, vault-relative paths, usage, and streaming deltas", () => {
  const payloads = new Map<string, unknown>();
  const ev = (seq: number, type: RunnerEventRecord["type"], offsetSec: number, body?: unknown, extra: Partial<RunnerEventRecord> = {}): RunnerEventRecord => {
    const ref = body === undefined ? undefined : `payloads/${seq}.blob`;
    if (ref) payloads.set(ref, body);
    return {
      ...command,
      schemaVersion: 1,
      eventId: `ev-${seq}`,
      sequence: seq,
      type,
      at: new Date(now - 120_000 + offsetSec * 1000).toISOString(),
      ...(ref ? { payloadRef: ref } : {}),
      ...extra,
    };
  };
  const readPayload = (e: RunnerEventRecord) => (e.payloadRef ? payloads.get(e.payloadRef) : null);
  const receipt = (cmdId: string, reqId: string) => ({
    schemaVersion: 1 as const,
    acceptedAt: new Date(now - 100_000).toISOString(),
    commandId: cmdId,
    kind: "approval-response" as const,
    runId: command.runId,
    sessionId: command.sessionId,
    providerId: command.providerId,
    approvalRequestId: reqId,
  });

  // 1) 工具正在执行（含同名 message-completed + approval-requested 去重，vault 路径裁剪）
  const baseEvents: RunnerEventRecord[] = [
    ev(1, "started", 0),
    ev(2, "usage", 10, { scope: "request", contextTokens: 166_125, model: "gemini-4-neon" }),
    ev(3, "message-completed", 11, { role: "assistant", thinking: ["先查角色"], tools: [{ id: "t1", name: "mcp__ownward__list_roles", input: {} }] }),
    ev(4, "approval-requested", 11, { kind: "tool", toolName: "mcp__ownward__list_roles", input: {} }, { approvalRequestId: "r1" }),
    ev(1, "completed", 12, undefined, { commandId: "appr-1" }),
    ev(5, "message-completed", 12, { role: "tool-result", results: [{ name: "mcp__ownward__list_roles", content: "{}" }] }),
    ev(6, "message-completed", 30, {
      role: "assistant",
      tools: [{ id: "t2", name: "Read", input: { file_path: "/vault/work-log/private/roles/domain-toolchain/README.md" } }],
    }),
  ];
  const toolPhase = projectAssistantControl({
    commands: [command],
    queued: [],
    activeIds: new Set(["turn-a"]),
    events: baseEvents,
    receipts: [receipt("appr-1", "r1")],
    now,
    readPayload,
    vaultRoot: "/vault/work-log",
    meta: { effort: "xhigh" },
  });
  expect(toolPhase.active).toMatchObject({
    waiting: false,
    phase: "tool",
    currentTool: { tool: "Read", detail: "private/roles/domain-toolchain/README.md" },
    stepCount: 2,
    model: "gemini-4-neon",
    effort: "xhigh",
    contextTokens: 166_125,
    startedAt: baseEvents[0]!.at,
    lastEventAt: baseEvents[6]!.at,
  });
  expect(toolPhase.active?.recentSteps?.map((s) => [s.tool, s.detail ?? ""])).toEqual([
    ["list_roles", ""],
    ["Read", "private/roles/domain-toolchain/README.md"],
  ]);

  // 2) 工具报错后回到深度思考，错误计数保留（规则 12：失败不折没）
  const errEvents = [
    ...baseEvents,
    ev(7, "message-completed", 31, { role: "tool", error: true, content: ["file does not exist"] }),
  ];
  const thinkingPhase = projectAssistantControl({
    commands: [command],
    queued: [],
    activeIds: new Set(["turn-a"]),
    events: errEvents,
    receipts: [receipt("appr-1", "r1")],
    now,
    readPayload,
    vaultRoot: "/vault/work-log",
  });
  expect(thinkingPhase.active).toMatchObject({
    phase: "thinking",
    stepCount: 2,
    errorCount: 1,
    lastEventAt: errEvents[7]!.at,
  });
  expect(thinkingPhase.active?.currentTool).toBeUndefined();
  expect(thinkingPhase.active?.recentSteps?.[1]?.error).toBe(true);

  // 3) 流式 delta 到达后切到 responding 并透出最新片段
  const deltaEvents = [
    ...errEvents,
    ev(8, "delta", 55, { text: "已交给 本机与工具链" }),
    ev(9, "delta", 56, { text: "（任务 20261208-69df）处理" }),
  ];
  const respPhase = projectAssistantControl({
    commands: [command],
    queued: [],
    activeIds: new Set(["turn-a"]),
    events: deltaEvents,
    receipts: [receipt("appr-1", "r1")],
    now,
    readPayload,
    vaultRoot: "/vault/work-log",
  });
  expect(respPhase.active).toMatchObject({
    phase: "responding",
    partial: "已交给 本机与工具链（任务 20261208-69df）处理",
  });
});

test("an unsent reply is still pending while a rejected queue batch awaits restoration", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-as-queue-"));
  try {
    const task = { id: "task" } as Parameters<typeof judgeCommand>[1];
    const session = new SessionRepository(root).reserve({ taskId: task.id, providerId: "claude", cwd: root });
    const store = new SessionInputQueueStore(root), bridge = new SessionRunnerBridgeStore(root);
    const row = parseQueued("排队消息", [], "assistant:queued", true);
    store.push(session.id, row);
    store.beginBatch(session.id, "queued-command");
    const { command } = bridge.reserve({ taskId: task.id, sessionId: session.id, providerId: "claude", kind: "start-run", serializedInput: "{}",
      clientMutationId: row.clientMutationId, identity: { commandId: "queued-command", runId: "queued-run" } });
    bridge.abandon(command.commandId, "RUNNER_BREAKER_PAUSED");
    const deps = await realCommandDeps(root);
    const outcome = () => judgeCommand(deps, task, "assistant:queued", 360_000);
    expect(await outcome()).toBeNull();
    store.settleBatch(session.id, command.commandId, true);
    expect(await outcome()).toBeNull();
    expect(store.list(session.id).map((m) => m.id)).toEqual([row.id]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("paused org-main can withdraw its exact unsent message and drain an old reservation without dispatching it", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-as-control-"));
  const importPath = (file: string) => JSON.stringify(join(import.meta.dir, file));
  const script = `
    import { expect, test } from "bun:test";
    import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "fs";
    import { join } from "path";
    import { cfg, DATA } from ${importPath("util.ts")};
    import { createBreaker } from ${importPath("heartbeat-breaker.ts")};
    import { SessionRunnerBridgeStore } from ${importPath("kernel/sessions/bridge-store.ts")};
    import { SessionInputQueueStore, parseQueued } from ${importPath("kernel/sessions/input-queue.ts")};
    import { ensureRunnerCapability } from ${importPath("runner/capability.ts")};
    import { RunnerServer } from ${importPath("runner/server.ts")};
    import { RunnerCommandJournal, RunnerEventJournal } from ${importPath("runner/journals.ts")};
    import { assistantSend, PAYLOAD_TEXT } from ${importPath("assistant.ts")};
    import { SessionRepository } from ${importPath("sessions/repository.ts")};
    test("isolated assistant API", async () => {
    const portReservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    cfg.dashboard = { port: portReservation.port, listen: "all" };
    portReservation.stop(true);
    cfg.assistant = { mode: "session" };
    cfg.activeEngine = { provider: "claude", model: "opus", effort: "" };
    cfg.notify = { macos: false, lark: false };
    cfg.verticals = { dev: { enabled: false }, strategy: { enabled: false }, externalPaths: [] };
    writeFileSync(join(DATA, "tasks.json"), JSON.stringify(["org", "card-org", "other-task"].map(id => ({ id, kind: id === "other-task" ? undefined : "org-main", ...(id === "card-org" && { orgCardKey: "card" }), mode: "claude-bg", model: "opus", status: "done", cwd: DATA }))));
    const session = new SessionRepository(DATA).reserve({ taskId: "org", providerId: "claude", cwd: DATA });
    const bridge = new SessionRunnerBridgeStore(DATA);
    const { command } = bridge.reserve({ taskId: "org", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "{}", clientMutationId: "assistant:old" });
    const bridgePath = join(DATA, "session-runner-bridge.json");
    const raw = JSON.parse(readFileSync(bridgePath, "utf8"));
    raw.commands[0].createdAt = new Date(Date.now() - 360_000).toISOString();
    writeFileSync(bridgePath, JSON.stringify(raw));
    const queue = new SessionInputQueueStore(DATA), queued = parseQueued("还在排队的话", [], "assistant:next", true);
    queue.push(session.id, queued);
    mkdirSync(join(DATA, "assistant"));
    const thread = join(DATA, "assistant", "thread.jsonl");
    const at = new Date().toISOString();
    const answers = { askId: "ask-1", picks: [{ id: "scope", labels: ["网页"] }] };
    const ask = { id: "ask-1", modelInput: true, questions: [{ id: "scope", question: "改哪端？", options: [{ label: "网页", description: "仅网页" }, { label: "全部", description: "三端" }] }] };
    writeFileSync(thread, [
      { id: "old", role: "user", text: "旧请求", ts: at },
      { id: "old-reply", role: "assistant", error: true, replyTo: "old", text: "旧请求失败", ts: at },
      { id: "ask-msg", role: "assistant", replyTo: "old", text: "有一个问题", ts: at, askUser: ask },
      { id: "next", role: "user", text: queued.text, ts: new Date(Date.now() + 1).toISOString(), answers },
    ].map((row) => JSON.stringify(row)).join("\\n") + "\\n");
    const breaker = createBreaker(join(DATA, "heartbeat"));
    breaker.noteFailure("runner", "401 unauthorized");
    ensureRunnerCapability(DATA);
    let executed = 0;
    const runner = new RunnerServer(DATA, () => ({ async *execute(command) {
      executed++;
      const identity = { commandId: command.commandId, runId: command.runId, sessionId: command.sessionId, providerId: command.providerId };
      yield { ...identity, eventId: command.commandId + ":start", type: "started", at: new Date().toISOString() };
      yield { ...identity, eventId: command.commandId + ":done", type: "completed", at: new Date().toISOString() };
    } }), { breaker });
    runner.start();
    const { startServer } = await import(${importPath("server.ts")});
    const server = startServer(), base = "http://127.0.0.1:" + server.port;
    const token = readFileSync(join(DATA, "secrets", "api-token.txt"), "utf8").trim();
    const auth = { authorization: "Bearer " + token };
    const snapshot = () => fetch(base + "/api/assistant", { headers: auth }).then((r) => r.json());
    const post = async (path, body, headers = auth) => {
      const r = await fetch(base + path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const control = "/api/assistant/control", send = "/api/assistant/send";
    const commands = new RunnerCommandJournal(DATA), events = new RunnerEventJournal(DATA);
    const waitFor = async (read) => {
      for (let i = 0; i < 200; i++) {
        const item = await read();
        if (item) return item;
        await Bun.sleep(10);
      }
      throw new Error("assistant fixture state did not settle");
    };
    try {
      const cardSession = new SessionRepository(DATA).reserve({ taskId: "card-org", providerId: "claude", cwd: DATA });
      const otherSession = new SessionRepository(DATA).reserve({ taskId: "other-task", providerId: "claude", cwd: DATA });
      const cardQueued = parseQueued("本卡追加", [], "assistant:card-msg", true);
      const otherQueued = parseQueued("普通会话", [], "assistant:other-msg", true);
      queue.push(cardSession.id, cardQueued);
      queue.push(otherSession.id, otherQueued);
      const concurrent = await snapshot();
      expect(concurrent.controls.flatMap(c => c.queued).map(q => q.queueId).sort()).toEqual([queued.id, cardQueued.id].sort());
      expect(await post(control, { action: "withdraw", target: otherQueued.id })).toMatchObject({ status: 409 });
      expect(await post(control, { action: "withdraw", target: cardQueued.id })).toMatchObject({ status: 200 });
      expect(queue.list(otherSession.id)).toEqual([otherQueued]);
      expect(queue.list(cardSession.id)).toEqual([]);
      queue.remove(otherSession.id, otherQueued.id);
      const before = await snapshot();
      expect(before.control).toEqual({ queued: [{ queueId: queued.id, messageId: "next" }], stalled: { commandId: command.commandId, messageId: "old" } });
      expect(before.breaker).toMatchObject({ status: "paused", reason: "登录认证失效" });
      expect(before.messages.find((m) => m.id === "ask-msg").askUser.answer.msgId).toBe("next");
      expect(await post(control, { action: "withdraw", target: queued.id }, {})).toMatchObject({ status: 403, body: { errorCode: "HUMAN_ONLY" } });
      expect(await post(control, { action: "stop", target: command.commandId })).toMatchObject({ status: 409, body: { errorCode: "SESSION_RUN_CHANGED" } });
      expect(await post(control, { action: "resolve", target: command.commandId })).toMatchObject({ status: 400 });
      expect(await post(control, { action: "withdraw", target: "wrong-id" })).toMatchObject({ status: 409, body: { errorCode: "ASSISTANT_TURN_CHANGED" } });
      expect(await post(control, { action: "withdraw", target: queued.id })).toMatchObject({ status: 200, body: { ok: true } });
      expect(await post(control, { action: "withdraw", target: queued.id })).toMatchObject({ status: 409 });
      expect(await post(control, { action: "resolve", target: command.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).toMatchObject({ status: 200, body: { ok: true } });
      expect(await post("/api/action", { action: "breaker-reset", incidentId: before.breaker.incidentId })).toMatchObject({ status: 200, body: { ok: true } });
      const after = await snapshot();
      expect(after.control).toBeUndefined();
      expect(after.breaker).toBeUndefined();
      expect(after.messages.filter((m) => m.replyTo === "old").map((m) => m.id)).toEqual(["old-reply", "ask-msg"]);
      expect(after.messages.find((m) => m.id === "ask-msg").askUser.answer).toBeUndefined();
      expect(after.messages.find((m) => m.id === "next").delivery).toBe("withdrawn");
      expect(after.messages.filter((m) => m.replyTo === "next")).toMatchObject([{ text: "已撤回排队消息", delivery: "withdrawn" }]);
      expect(queue.list(session.id)).toEqual([]);
      expect(bridge.list(session.id)).toMatchObject([{ commandId: command.commandId, terminal: true, disposition: "unknown-outcome" }]);
      expect(commands.readStrict()).toEqual([]);
      expect(executed).toBe(0);

      const sentAnswer = await post(send, { text: "", clientMutationId: "new-answer", answers });
      expect(sentAnswer.status).toBe(200);
      expect(typeof sentAnswer.body.id).toBe("string");
      expect(sentAnswer.body.id).not.toBe("next");
      expect((await snapshot()).messages.find((m) => m.id === "ask-msg").askUser.answer.msgId).toBe(sentAnswer.body.id);
      const complete = (messageId) => waitFor(() => {
        const cmd = bridge.list(session.id).find((entry) => entry.clientMutationId === "assistant:" + messageId);
        return cmd?.terminal && events.readStrict().some((row) => row.commandId === cmd.commandId && row.type === "completed");
      });
      await complete(sentAnswer.body.id);

      // Admission and async delivery use the same assistantSend path as HTTP. Trip
      // after admission, before the async handler can issue the Runner command.
      const full = "字".repeat(PAYLOAD_TEXT) + "必须保留的结尾";
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==";
      const accepted = assistantSend(full, "race", undefined, [{ media_type: "image/png", data: png }]);
      expect(accepted.ok).toBe(true);
      expect(typeof accepted.id).toBe("string");
      breaker.noteFailure("runner", "401 unauthorized");
      const rejected = await waitFor(async () => {
        const state = await snapshot();
        return state.messages.some((m) => m.replyTo === accepted.id && m.delivery === "breaker-rejected") && state;
      });
      const original = rejected.messages.find((m) => m.id === accepted.id);
      expect(original.delivery).toBe("breaker-rejected");
      expect(original.text).not.toBe(full);
      expect(original.images).toHaveLength(1);
      expect(executed).toBe(1);
      expect(await post(send, { text: original.text, resendOf: original.id })).toMatchObject({ status: 400, body: { errorCode: "RUNNER_BREAKER_PAUSED" } });
      expect(await post("/api/action", { action: "breaker-reset", incidentId: rejected.breaker.incidentId })).toMatchObject({ status: 200 });
      const retried = await post(send, { text: original.text, resendOf: original.id, clientMutationId: "retry-1" });
      expect(retried.status).toBe(200);
      expect(typeof retried.body.id).toBe("string");
      const secondClick = await post(send, { text: original.text, resendOf: original.id, clientMutationId: "retry-2" });
      expect(secondClick.body.id).toBe(retried.body.id);
      const stored = readFileSync(thread, "utf8").trim().split("\\n").map((line) => JSON.parse(line));
      expect(stored.filter((m) => m.resendOf === original.id)).toMatchObject([{ id: retried.body.id, text: full, images: original.images }]);
      await complete(retried.body.id);
      expect(executed).toBe(2);

      // 两个显式新建的会话共用默认引擎，实际 Runner 命令必须分属不同 session。
      const { useOrgMainDepsForTest } = await import(${importPath("org-main.ts")});
      useOrgMainDepsForTest({
        vaultRoot: () => DATA, grant: async () => {},
        createSession: async input => new SessionRepository(DATA).reserve(input),
      });
      const startA = { newThread: true, clientMutationId: "open-a", text: "甲", images: [{ media_type: "image/png", data: png }] };
      const [a, b] = await Promise.all([post(send, startA), post(send, { newThread: true, clientMutationId: "open-b", text: "乙" })]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const aId = a.body.id, bId = b.body.id;
      expect(aId).not.toBe(bId);
      expect((await post(send, startA)).body.id).toBe(aId);
      for (const body of [{ newThread: "true" }, { newThread: true, threadId: aId }, { newThread: true, resendOf: aId },
          { newThread: true, answers }, { newThread: true, text: "/clear" }, { threadId: bId, resendOf: aId }]) {
        expect((await post(send, { text: "错误归属", ...body })).status).toBe(400);
      }
      const sessionFor = messageId => waitFor(() => bridge.list().find(c => c.terminal && c.clientMutationId === "assistant:" + messageId)?.sessionId);
      const [sessionA, sessionB] = await Promise.all([sessionFor(aId), sessionFor(bId)]);
      expect(new Set([session.id, sessionA, sessionB]).size).toBe(3);
      const { resolveDecisionNotifyTarget } = await import(${importPath("kernel/approval/service.ts")});
      const taskA = bridge.list(sessionA).find(c => c.clientMutationId === "assistant:" + aId).taskId;
      expect(await resolveDecisionNotifyTarget({ id: "approval-a", taskId: taskA, sessionId: sessionA }))
        .toMatchObject({ threadId: aId, itemId: "as:" + aId });
      const follow = await post(send, { threadId: bId, text: "继续乙" });
      expect(await sessionFor(follow.body.id)).toBe(sessionB);
      const byThread = id => fetch(base + "/api/assistant?threadId=" + id, { headers: auth }).then(r => r.json());
      const question = { id: "ask-a", role: "assistant", replyTo: aId, ts: at, text: "选择", askUser: { ...ask, id: "q-a" } };
      appendFileSync(thread, JSON.stringify(question) + "\\n");
      expect((await byThread("q-a")).messages[0].id).toBe(aId);
      const choice = { answers: { ...answers, askId: "q-a" } };
      expect((await post(send, { ...choice, threadId: bId })).status).toBe(400);
      const answered = await post(send, choice);
      expect(await sessionFor(answered.body.id)).toBe(sessionA);
      const retry = await post(send, { resendOf: aId, text: "重发甲" });
      expect(await sessionFor(retry.body.id)).toBe(sessionA);
      const messagesA = (await byThread(aId)).messages;
      expect(messagesA.filter(m => m.role === "user").map(m => m.id)).toEqual([aId, answered.body.id, retry.body.id]);
      expect(messagesA.find(m => m.id === retry.body.id)).toMatchObject({ threadId: aId, isolated: true, images: messagesA[0].images });
      expect((await byThread(bId)).messages.filter(m => m.role === "user").map(m => m.id)).toEqual([bId, follow.body.id]);
      const stageQueued = (threadId, sessionId, id) => {
        const row = parseQueued(id, [], "assistant:" + id, true);
        appendFileSync(thread, JSON.stringify({ id, role: "user", ts: at, text: id, threadId, isolated: true }) + "\\n");
        queue.push(sessionId, row);
        return row;
      };
      const rowA = stageQueued(aId, sessionA, "queue-a");
      const rowB = stageQueued(bId, sessionB, "queue-b");
      expect((await byThread(aId)).control.queued).toEqual([{ queueId: rowA.id, messageId: "queue-a" }]);
      expect((await byThread(bId)).control.queued).toEqual([{ queueId: rowB.id, messageId: "queue-b" }]);
      expect((await post(control, { action: "withdraw", target: rowA.id })).status).toBe(200);
      expect(queue.list(sessionA)).toEqual([]);
      expect(queue.list(sessionB)).toEqual([rowB]);
      queue.remove(sessionB, rowB.id);
      useOrgMainDepsForTest(null);

      const { command: durable } = bridge.reserve({ taskId: "org", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "{}", clientMutationId: "assistant:durable" });
      const identity = { commandId: durable.commandId, runId: durable.runId, sessionId: durable.sessionId, providerId: durable.providerId };
      commands.accept({ ...identity, kind: durable.kind, input: "{}" });
      events.append({ ...identity, eventId: "manual-start", type: "started", at });
      events.append({ ...identity, eventId: "manual-terminal", type: "completed", at });
      runner.stop();
      expect(await post(control, { action: "resolve", target: durable.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).toMatchObject({ status: 200, body: { msg: "已同步轮次结果" } });
      expect(bridge.list(session.id).find((m) => m.commandId === durable.commandId)).toMatchObject({ terminal: true });
      const { command: offline } = bridge.reserve({ taskId: "org", sessionId: session.id, providerId: "claude", kind: "send-input", serializedInput: "{}", clientMutationId: "assistant:offline" });
      const latestBridge = JSON.parse(readFileSync(bridgePath, "utf8"));
      latestBridge.commands.find((entry) => entry.commandId === offline.commandId).createdAt = new Date(Date.now() - 360_000).toISOString();
      writeFileSync(bridgePath, JSON.stringify(latestBridge));
      expect((await snapshot()).control?.stalled).toEqual({ commandId: offline.commandId, messageId: "offline" });
      expect(await post(control, { action: "resolve", target: offline.commandId, confirm: "MARK_UNKNOWN_OUTCOME" })).toMatchObject({ status: 200, body: { ok: true } });
    } finally { server.stop(true); runner.stop(); }
    });
  `;
  try {
    const testScript = join(root, "fixture.test.ts");
    await Bun.write(testScript, script);
    const proc = Bun.spawn([process.execPath, "test", testScript], {
      env: { ...process.env, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(code, stdout + stderr).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15_000);

test("主会话保留最近说明，区分正在调用、连续完成、嵌套失败与待审批", async () => {
  const { callAgentTool } = await import("./assistant-tools.ts");
  const events: RunnerEventRecord[] = [];
  const bodies: unknown[] = [];
  const add = (body: unknown, type: RunnerEventRecord["type"] = "message-completed", commandId = command.commandId) => {
    const n = bodies.push(body);
    events.push({ ...command, commandId, schemaVersion: 1, eventId: "e" + n, sequence: n, at: new Date(now + n).toISOString(),
      type, payloadRef: String(n), ...(type === "approval-requested" ? { approvalRequestId: "approve" } : {}) });
  };
  const view = () => projectAssistantControl({ ...projection, activeIds: new Set([command.commandId]), events, readPayload: e => bodies[Number(e.payloadRef) - 1] }).active;
  add({ role: "assistant", text: "正在核对会话" });
  add({ role: "thinking", type: "reasoning", item: { text: "内部推理" } });
  add({ role: "assistant", text: "其他轮" }, "message-completed", "other");
  const caller: Parameters<typeof callAgentTool>[0] = { ...command, kind: "org-main", sessionLive: true,
    mainTask: { id: "main", kind: "org-main" } as import("./agent-tool-registry.ts").ToolCaller["mainTask"] };
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const result = callAgentTool(caller, { name: "clawd_sessions", kinds: ["org-main"], description: "test",
    inputSchema: { type: "object", properties: {} }, handler: async () => { await pending; return {}; } }, {});
  try {
    expect(view()).toMatchObject({ phase: "tool", currentTool: { tool: "clawd_sessions" }, lastProgress: "正在核对会话",
      runningTools: [{ tool: "clawd_sessions" }], lastEventAt: events[1]!.at });
    add({ kind: "tool", toolName: "clawd_sessions" }, "approval-requested");
    expect(view()?.phase).toBe("waiting");
    expect(view()?.runningTools).toBeUndefined();
    events.pop();
  } finally { finish(); await result; }
  const call = (history: unknown) => ({ role: "tool", type: "mcp_tool_call", item: { tool: "clawd_sessions",
    result: { content: [{ type: "text", text: JSON.stringify({ history }) }] } } });
  add(call({ messages: [] }));
  add(call({ error: "history timeout" }));
  expect(view()).toMatchObject({ phase: "thinking", stepCount: 2, errorCount: 1, lastProgress: "正在核对会话" });
  expect(view()?.runningTools).toBeUndefined();
  expect(JSON.stringify(view())).not.toMatch(/内部推理|其他轮|history timeout/);
});

test("工具并行返回时将完整历史读取失败记在对应步骤，不因截断猜测错误", () => {
  const payloads = [
    { role: "assistant", tools: ["one", "two"].map(id => ({ id, name: "mcp__ownward__clawd_sessions" })) },
    { role: "tool-result", results: [
      { name: "mcp__ownward__clawd_sessions", callId: "two", content: '{"history":{"error":' },
      { name: "mcp__ownward__clawd_sessions", callId: "one", content: '{"history":{"error":"timeout"}}' },
    ] },
  ];
  const events: RunnerEventRecord[] = payloads.map((_, i) => ({ ...command, schemaVersion: 1, eventId: "e" + i, sequence: i + 1,
    type: "message-completed", at: new Date(now + i).toISOString(), payloadRef: String(i) }));
  const result = projectAssistantControl({ ...projection, activeIds: new Set([command.commandId]), events, readPayload: e => payloads[Number(e.payloadRef)] });
  expect(result.active?.errorCount).toBe(1);
  expect(result.active?.recentSteps?.map(s => !!s.error)).toEqual([true, false]);
});

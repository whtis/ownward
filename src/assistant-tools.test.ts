import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { AgentToolDef, ToolCaller } from "./agent-tool-registry.ts";
import { callAgentTool, getActiveAssistantTools, hasAssistantToolError } from "./assistant-tools.ts";

const who: ToolCaller = {
  mainTask: { id: "main", kind: "org-main" } as ToolCaller["mainTask"],
  kind: "org-main", sessionLive: true, sessionId: "s", runId: "r", commandId: "c",
};
const tool = (name: string, handler: AgentToolDef["handler"]): AgentToolDef => ({
  name, handler, description: "", inputSchema: {}, kinds: ["org-main"], annotations: { readOnlyHint: true },
});
const active = () => getActiveAssistantTools("s", "r", "c");
const history = { session: { sessionId: "x" }, liveRuntime: null, history: { messages: [{ text: "error" }] } };

test("同轮并发查询合并，进度不含参数或结果，完成后复用相同参数的快照", async () => {
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const read = tool("clawd_sessions", async () => { calls++; await gate.promise; return history; });
  const a = callAgentTool(who, read, { sessionId: "x", historyLimit: 15 });
  const b = callAgentTool(who, read, { historyLimit: 15, sessionId: "x" });
  expect(active()).toEqual([{ tool: "clawd_sessions", startedAt: expect.any(String) }]);
  expect(getActiveAssistantTools("s", "r", "other")).toEqual([]);
  active()[0].tool = "changed";
  expect(active()[0].tool).toBe("clawd_sessions");
  gate.resolve();
  expect(await a).toEqual(await b);
  expect(active()).toEqual([]);
  expect(await callAgentTool(who, read, { sessionId: "x", historyLimit: 15 })).toEqual({ text: JSON.stringify(history), ok: true });
  expect(calls).toBe(1);
  await callAgentTool(who, read, { sessionId: "x", historyLimit: 50 });
  expect(calls).toBe(2);
});

test("超时、嵌套错误、实时运行态和不完整结果不复用，异常不残留调用", async () => {
  const partial = { ...history, history: { error: "history:read 超时" } };
  const envelope = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }, { type: "text", text: "排队提示" }] });
  expect(hasAssistantToolError("clawd_sessions", envelope(partial))).toBe(true);
  expect(hasAssistantToolError("clawd_sessions", envelope(history))).toBe(false);
  expect(hasAssistantToolError("clawd_sessions", { isError: true })).toBe(true);
  const results = [partial, { ...history, ok: false }, { ...history, liveRuntime: {} },
    { ...history, history: null }, { ...history, pad: "x".repeat(65536) }, history];
  const read = tool("clawd_sessions", async () => {
    const row = results.shift();
    if (!row) throw new Error("unexpected retry");
    return row;
  });
  const query = () => callAgentTool(who, read, { sessionId: "x" });
  for (const expected of [...results]) expect(JSON.parse((await query()).text)).toEqual(expected);
  expect(JSON.parse((await query()).text)).toEqual(history);
  let attempts = 0;
  const broken = tool("clawd_sessions", async () => { attempts++; throw new Error("offline"); });
  for (let i = 0; i < 2; i++) await expect(callAgentTool(who, broken, { sessionId: "x" })).rejects.toThrow("offline");
  expect(attempts).toBe(2);
  expect(active()).toEqual([]);
});

test("授权、身份、工具定义、参数与轮次分别隔离；实时状态/列表/写调用不合并", async () => {
  let calls = 0;
  const read = tool("clawd_personas", async () => { calls++; return { personaId: "x" }; });
  const args = { personaId: "x" };
  const query = (caller = who, def = read) => callAgentTool(caller, def, args);
  await query();
  await query();
  expect(calls).toBe(1);
  for (const patch of [{ sessionId: "s2" }, { runId: "r2" }, { commandId: "c2" }, { mainTask: { ...who.mainTask, id: "other" } }]) {
    await query({ ...who, ...patch });
  }
  expect(calls).toBe(5);
  await query(who, { ...read });
  expect(calls).toBe(6);
  for (const patch of [{ kind: "task" as const }, { sessionLive: false }, { commandId: "" }, { runId: "" }, { sessionId: "" }]) {
    const before = calls;
    await Promise.all([query({ ...who, ...patch }), query({ ...who, ...patch })]);
    expect(calls - before).toBe(2);
  }
  for (const patch of [{ name: "clawd_status" }, { name: "list_roles" }, { name: "clawd_rpc_read" },
    { annotations: {} }, { annotations: { readOnlyHint: true, destructiveHint: true } }]) {
    const before = calls, def = { ...read, ...patch };
    await Promise.all([query(who, def), query(who, def)]);
    expect(calls - before).toBe(2);
  }
  const sessions = { ...read, name: "clawd_sessions" };
  for (const input of [{ onlyRunning: true }, { sessionId: "x", includeHistory: false }, { sessionId: "x", refresh: true }]) {
    const before = calls;
    await Promise.all([callAgentTool(who, sessions, input), callAgentTool(who, sessions, input)]);
    expect(calls - before).toBe(2);
  }
});

test("写入前后使读快照失效，晚回包不能复活旧值；时间和数量有上限", async () => {
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const read = tool("clawd_personas", async (_, args) => {
    const n = ++calls;
    if (n === 1) await gate.promise;
    return { personaId: args.personaId, n };
  });
  const query = (personaId = "x") => callAgentTool(who, read, { personaId }).then(r => JSON.parse(r.text).n);
  const old = query();
  await callAgentTool(who, { ...tool("update", async () => ({})), annotations: {} }, {});
  expect(await query()).toBe(2);
  gate.resolve();
  expect(await old).toBe(1);
  expect(await query()).toBe(2);
  try {
    setSystemTime(Date.now() + 16_000);
    expect(await query()).toBe(3);
    for (let i = 0; i < 32; i++) await query(String(i));
    expect(await query()).toBe(36);
  } finally { setSystemTime(); }
});

test("真实 MCP 网关每次鉴权，快照不含队列提示，写调用不追加提示", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-assistant-tools-"));
  try {
    // 隔离进程，避免向测试宿主或用户本机的插件注册表写入替代工具。
    const script = `
      import { mkdirSync, readFileSync, writeFileSync } from "fs";
      import { DATA } from "./util.ts";
      import { addTask } from "./dispatch.ts";
      import { createNewSessionService } from "./session-service.ts";
      import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
      import { parseQueued, SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";
      import { agentToolsFile } from "./agent-tools.ts";
      import { grantAgentTools, handleAgentMcp } from "./agent-mcp.ts";
      import { loadAgentTools, registerAgentTool } from "./agent-tool-registry.ts";
      import { getActiveAssistantTools } from "./assistant-tools.ts";
      addTask({ id: "main", kind: "org-main", status: "running", engine: true, mode: "codex-bg", projectDir: DATA, cwd: DATA });
      const { id } = await createNewSessionService([DATA]).create(
        { taskId: "main", providerId: "codex", cwd: DATA, control: "ownward" }, { roots: [DATA], access: "workspace" });
      await loadAgentTools();
      let count = 0, visible;
      const base = { kinds: ["org-main"], description: "fixture", inputSchema: { type: "object", properties: {} } };
      registerAgentTool({ ...base, name: "clawd_personas", annotations: { readOnlyHint: true }, handler: async c => {
        visible = getActiveAssistantTools(id, c.runId, c.commandId);
        return { personaId: "x", count: ++count };
      } });
      registerAgentTool({ ...base, name: "write_fixture", handler: async () => ({ ok: true }) });
      grantAgentTools(id, DATA, true, { kind: "org-main" });
      const { token } = JSON.parse(readFileSync(agentToolsFile(DATA, id), "utf8"));
      const { command } = new SessionRunnerBridgeStore(DATA).reserve({ taskId: "main", sessionId: id,
        providerId: "codex", kind: "send-input", serializedInput: "a", clientMutationId: "assistant:a" });
      async function rpc(name = "clawd_personas", auth = token) {
        const res = await handleAgentMcp(new Request("http://localhost/mcp/agent", { method: "POST",
          headers: { authorization: "Bearer " + auth },
          body: JSON.stringify({ method: "tools/call", id: 1, params: { name, arguments: { personaId: "x" } } }) }));
        return res.ok ? (await res.json()).result.content : res.status;
      }
      const first = await rpc(), unauthorized = await rpc(undefined, token + "bad");
      mkdirSync(DATA + "/assistant", { recursive: true });
      const messages = [{ id: "a", role: "user", text: "hello" }, { id: "b", role: "user", threadId: "a", text: "private-text" }];
      writeFileSync(DATA + "/assistant/thread.jsonl", messages.map(m => JSON.stringify(m)).join("\\n"));
      const q = new SessionInputQueueStore(DATA), row = { ...parseQueued("private-text", [], "assistant:b", true), taskId: "main" };
      q.push(id, row);
      const queued = await rpc(), write = await rpc("write_fixture");
      q.remove(id, row.id);
      const again = await rpc(), finished = getActiveAssistantTools(id, command.runId, command.commandId);
      console.log(JSON.stringify({ count, first, unauthorized, queued, write, again, visible, finished }));
    `;
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("OWNWARD_")));
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...env, HOME: root, OWNWARD_DATA_ROOT: root, OWNWARD_CONFIG_ROOT: root, OWNWARD_PLUGINS_ROOT: join(root, "plugins"), OWNWARD_SOURCE_ROOT: join(import.meta.dir, "..") },
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(await proc.exited, err).toBe(0);
    const result = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result.unauthorized).toBe(401);
    expect(result.count).toBe(2);
    expect(result.first).toEqual([result.queued[0]]);
    expect(result.queued[1].text).toContain("后续消息排队");
    expect(JSON.stringify(result)).not.toContain("private-text");
    expect(result.write).toHaveLength(1);
    expect(result.again).toHaveLength(1);
    expect(result.visible).toEqual([{ tool: "clawd_personas", startedAt: expect.any(String) }]);
    expect(result.finished).toEqual([]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

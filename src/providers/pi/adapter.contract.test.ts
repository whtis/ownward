import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createBreaker } from "../../heartbeat-breaker.ts";
import { wrapRoleContext } from "../../role-context.ts";
import { RunnerClient } from "../../runner/client.ts";
import { RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer } from "../../runner/server.ts";
import { assertProviderOptions, PI_EFFORTS } from "../../session-options.ts";
import { PiRunnerProvider } from "./adapter.ts";
import { buildPiArgs, PI_PROVIDER_CAPABILITIES, parsePiOptions, parsePiSendInput, parsePiStartInput } from "./protocol.ts";

const roots: string[] = [], providers: PiRunnerProvider[] = [];
afterEach(async () => { for (const p of providers.splice(0)) await p.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const opts = { access: "standard" as const, extraDirs: [] as string[], model: "demo/model-alpha", effort: "low" as const };
const NATIVE = "019ffae9-ad07-7ef0-ab0a-761b9a426650", OLD_NATIVE = "019ffae9-ad07-7ef0-ab0a-761b9a426651";
const cmd = [process.execPath, join(import.meta.dir, "testing", "fake-pi.ts")];
const body = (id: string, text: string, sessionId = `session-${id}`, options = opts) => ({ commandId: id, kind: "start-run", runId: `run-${id}`, sessionId, providerId: "pi", input: JSON.stringify({ text, cwd: tmpdir(), images: [], options }) });

async function fixture(extra = {}, withBreaker = false, env: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "ownward-pi-provider-")); roots.push(data);
  const p = new PiRunnerProvider(cmd, { ...process.env, NODE_ENV: "test", OWNWARD_PI_FAKE: "1", ...env }, { dataRoot: data, ...extra }); providers.push(p);
  const breaker = createBreaker(join(data, "heartbeat"));
  const server = new RunnerServer(data, (id) => { if (id !== "pi") throw new Error("unregistered"); return p; }, withBreaker ? { breaker } : {});
  server.start();
  return { data, p, server, client: new RunnerClient(data), breaker };
}
async function untilEvent(c: RunnerClient, id: string, type: string, timeout = 2_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => x.type === type)) return; await Bun.sleep(5); } throw new Error(`timeout ${id} ${type}`); }
async function terminal(c: RunnerClient, id: string, timeout = 2_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))) return e; await Bun.sleep(10); } throw new Error(`timeout ${id}`); }
const payloads = (data: string, events: any[]) => { const j = new RunnerEventJournal(data); return events.filter((e) => e.payloadRef).map((e) => JSON.parse(j.readPayload(e)!)); };
const textOf = (data: string, events: any[]) => JSON.stringify(payloads(data, events));
function allDiskText(root: string): string {
  let text = "";
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    try { text += readFileSync(join(root, rel), "utf8"); } catch {}
  }
  return text;
}

describe("pi Runner Provider contract", () => {
  test("能力集含 set-options 且与 argv/options 校验一致", () => {
    expect([...PI_PROVIDER_CAPABILITIES]).toEqual(["stream", "resume", "interrupt", "tools", "set-options", "new-session", "fork"]);
    const plainArgs = buildPiArgs(["pi"], { sessionId: NATIVE, text: "hello", options: opts });
    expect(plainArgs).toEqual(["pi", "-p", "--mode", "json", "--session-id", NATIVE, "--model", "demo/model-alpha", "--thinking", "low", "--", "hello"]);
    expect(buildPiArgs(["pi"], { sessionId: NATIVE, text: "--model evil", options: opts }).slice(-2)).toEqual(["--", "--model evil"]);
    const forkArgs = buildPiArgs(["pi"], { sessionId: "new-id", text: "after fork", options: { access: "bypass", extraDirs: [] }, forkFrom: OLD_NATIVE, noShell: true });
    expect(forkArgs).toEqual(["pi", "-p", "--mode", "json", "--session-id", "new-id", "--fork", OLD_NATIVE, "--no-builtin-tools", "--", "after fork"]);
    expect([...PI_EFFORTS]).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    for (const effort of PI_EFFORTS) expect(parsePiOptions({ ...opts, effort })).toMatchObject({ effort });
    expect(parsePiOptions({ ...opts, model: "demo/model@256k" })).toMatchObject({ model: "demo/model@256k" });
    expect(() => parsePiOptions({ ...opts, effort: "ultra" })).toThrow("effort 非法");
    expect(() => parsePiOptions({ ...opts, effort: "HIGH" })).toThrow("effort 非法");
    expect(() => assertProviderOptions("pi", "demo/model-alpha", "off")).not.toThrow();
    expect(() => assertProviderOptions("pi", undefined, "ultra")).toThrow("effort 非法");
    for (const bad of ["", "--fork", "-x", "a b"]) expect(() => parsePiStartInput(JSON.stringify({ text: "x", cwd: tmpdir(), images: [], options: opts, forkFrom: bad }))).toThrow();
    expect(() => parsePiOptions({ ...opts, home: { kind: "default" } })).toThrow("options 含未知字段");
    expect(() => parsePiSendInput(JSON.stringify({ text: "x", images: [], nativeRef: NATIVE }))).toThrow("必须同时提供");
  });

  test("start 全链路：started/session-updated/delta/message-completed/usage/completed，turn usage 带 model 与峰值 contextTokens", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("start", "hello"));
      const events = await terminal(client, "start");
      expect(events.map((x) => x.type)).toEqual(["dispatching", "started", "session-updated", "delta", "message-completed", "usage", "usage", "completed"]);
      const ref = events.find((x) => x.type === "session-updated")?.nativeRef;
      expect(ref).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(events)).not.toContain("reply:hello");
      const values = payloads(data, events);
      expect(JSON.stringify(values)).toContain("reply:hello");
      const request = values.find((v: any) => v.scope === "request"), turn = values.find((v: any) => v.scope === "turn");
      expect(request).toMatchObject({ inputTokens: 130, outputTokens: 7, cacheReadTokens: 100, contextTokens: 130, model: "demo/model-alpha" });
      expect(turn).toMatchObject({ inputTokens: 130, outputTokens: 7, cacheReadTokens: 100, contextTokens: 130, model: "demo/model-alpha", numTurns: 1 });
      expect(turn.costUsd).toBeGreaterThan(0);
    } finally { client.close(); server.stop(); }
  });

  test("84KB system 帧与 agent_end.messages[] 一个字都不进 journal", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("bomb", "SYSTEM_BOMB"));
      const events = await terminal(client, "bomb");
      expect(events.at(-1)?.type).toBe("completed");
      expect(allDiskText(data)).not.toContain("SUPER_SECRET_SYSTEM_PROMPT");
      const journal = new RunnerEventJournal(data);
      const refs = journal.readStrict().filter((e) => e.payloadRef);
      expect(Math.max(0, ...refs.map((e) => e.payloadBytes ?? 0))).toBeLessThan(8 * 1024);
      const metrics = (await client.request("ping", {})).body.providerMetrics as any;
      expect(metrics.pi).toMatchObject({ systemFramesSkipped: 4, agentEndFramesDropped: 1, droppedFrames: 0 });
    } finally { client.close(); server.stop(); }
  });

  test("工具轮：thinking + toolCall 投影，turn usage 累加 inputTokens 但 contextTokens 保持单轮峰值并带 model", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("tool", "TOOLCALL"));
      const events = await terminal(client, "tool"), values = payloads(data, events);
      const messages = values.filter((v: any) => v?.role);
      expect(messages.find((m: any) => m.role === "assistant" && m.tools?.length)).toMatchObject({ thinking: ["需要跑一条命令"], tools: [{ id: "call_1", name: "bash", input: { command: "echo ok" } }] });
      expect(messages.find((m: any) => m.role === "tool-result")).toEqual({ role: "tool-result", results: [{ callId: "call_1", name: "bash", outcome: "ok", content: "TOOL_OUTPUT_OK\n" }] });
      expect(messages.some((m: any) => m.role === "assistant" && m.text === "TOOL_PROBE_OK")).toBe(true);
      const deltas = values.filter((v: any) => v?.role === "assistant" && typeof v.text === "string" && v.thinking === undefined && v.tools === undefined);
      expect(deltas.map((d: any) => d.text).join("")).toBe("TOOL_PROBE_OK");
      const turns = values.filter((v: any) => v?.scope === "turn");
      expect(turns).toHaveLength(1);
      // 两轮输入分别是 2100 与 5020：总 inputTokens=7120，峰值 contextTokens=5020（绝不是 7120）
      expect(turns[0]).toMatchObject({ numTurns: 2, inputTokens: 7120, outputTokens: 17, cacheReadTokens: 7000, contextTokens: 5020, model: "demo/model-alpha" });
      expect(JSON.stringify(values)).not.toContain("SUPER_SECRET_SYSTEM_PROMPT");
    } finally { client.close(); server.stop(); }
  });

  test("续聊与恢复三元组漂移 fail closed；首帧前失败不污染 s.nativeRef", async () => {
    const { data, p, server, client } = await fixture(); try {
      // 首帧前失败：不写未确认的 nativeRef
      await client.request("submit", body("fail-early", "MODEL_NOT_FOUND", "clean-fail"));
      expect((await terminal(client, "fail-early")).at(-1)).toMatchObject({ type: "failed", reason: "provider_exit", exitCode: 1 });
      expect((p as any).sessions.get("clean-fail")?.nativeRef).toBeUndefined();

      await client.request("submit", body("base", "one", "shared"));
      const first = await terminal(client, "base"), ref = first.find((e) => e.type === "session-updated")!.nativeRef!;
      await client.request("submit", { commandId: "send", kind: "send-input", runId: "r-send", sessionId: "shared", providerId: "pi", input: JSON.stringify({ text: "two", images: [] }) });
      const second = await terminal(client, "send"), reply = textOf(data, second);
      expect(second.find((e) => e.type === "session-updated")?.nativeRef).toBe(ref);
      expect(reply).toContain(`--session-id|${ref}`);
      expect(reply).toContain("reply:two");
      await client.request("submit", { commandId: "recover", kind: "send-input", runId: "r-recover", sessionId: "shared", providerId: "pi", input: JSON.stringify({ text: "three", images: [], cwd: tmpdir(), options: opts, nativeRef: ref }) });
      expect((await terminal(client, "recover")).at(-1)).toMatchObject({ type: "completed" });
      for (const [id, input] of [["bad-ref", { text: "x", images: [], cwd: tmpdir(), options: opts, nativeRef: OLD_NATIVE }], ["bad-options", { text: "x", images: [], cwd: tmpdir(), options: { ...opts, effort: "max" }, nativeRef: ref }]] as const) {
        await client.request("submit", { commandId: id, kind: "send-input", runId: `r-${id}`, sessionId: "shared", providerId: "pi", input: JSON.stringify(input) });
        const events = await terminal(client, id);
        expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" });
        expect(events.some((e) => e.type === "started")).toBe(false);
      }
    } finally { client.close(); server.stop(); }
  });

  test("fork / new-session / set-options 全路径", async () => {
    const { data, server, client } = await fixture(); try {
      const start = body("fork", "after fork", "forked");
      start.input = JSON.stringify({ text: "after fork", cwd: tmpdir(), images: [], options: opts, forkFrom: OLD_NATIVE });
      await client.request("submit", start);
      const fEvents = await terminal(client, "fork"), fRef = fEvents.find((e) => e.type === "session-updated")!.nativeRef!;
      expect(fEvents.at(-1)?.type).toBe("completed");
      expect(fRef).not.toBe(OLD_NATIVE);
      expect(textOf(data, fEvents)).toContain(`--fork|${OLD_NATIVE}`);

      await client.request("submit", { commandId: "opts", kind: "set-options", runId: "r-opts", sessionId: "forked", providerId: "pi", input: JSON.stringify({ model: "demo/model-beta", effort: "off" }) });
      expect((await terminal(client, "opts")).at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { commandId: "after-opts", kind: "send-input", runId: "r-ao", sessionId: "forked", providerId: "pi", input: JSON.stringify({ text: "two", images: [] }) });
      const aoText = textOf(data, await terminal(client, "after-opts"));
      expect(aoText).toContain("--model|demo/model-beta");
      expect(aoText).toContain("--thinking|off");

      await client.request("submit", { commandId: "new", kind: "new-session", runId: "r-new", sessionId: "forked", providerId: "pi", input: "{}" });
      expect(payloads(data, await terminal(client, "new"))).toEqual([{ nativeRef: null }]);
      await client.request("submit", { commandId: "fresh", kind: "send-input", runId: "r-fresh", sessionId: "forked", providerId: "pi", input: JSON.stringify({ text: "three", images: [] }) });
      const nextRef = (await terminal(client, "fresh")).find((e) => e.type === "session-updated")!.nativeRef!;
      expect(nextRef).not.toBe(fRef);

      await client.request("submit", { commandId: "cold-new", kind: "new-session", runId: "r-cn", sessionId: "never-seen", providerId: "pi", input: "{}" });
      expect((await terminal(client, "cold-new")).map((e) => e.type)).toEqual(["dispatching", "started", "session-updated", "completed"]);
      await client.request("submit", { commandId: "ghost", kind: "set-options", runId: "r-ghost", sessionId: "never", providerId: "pi", input: JSON.stringify({ model: "demo/model-alpha" }) });
      expect((await terminal(client, "ghost")).at(-1)).toMatchObject({ type: "completed" });
    } finally { client.close(); server.stop(); }
  });

  test("add-dir / set-access / approval-response 显式 unsupported", async () => {
    const { server, client } = await fixture(); try {
      for (const [id, kind, input] of [["dir", "add-dir", JSON.stringify({ dir: tmpdir() })], ["access", "set-access", JSON.stringify({ access: "bypass" })]] as const) {
        await client.request("submit", { commandId: id, kind, runId: `r-${id}`, sessionId: "s", providerId: "pi", input });
        expect((await terminal(client, id)).at(-1)).toMatchObject({ type: "failed", reason: "unsupported_command" });
      }
      await client.request("approval-response", { commandId: "approval", runId: "r-approval", sessionId: "s", providerId: "pi", approvalRequestId: "req", input: "{}" });
      expect((await terminal(client, "approval")).at(-1)).toMatchObject({ type: "failed", reason: "unsupported_command" });
    } finally { client.close(); server.stop(); }
  });

  test("stopReason=error 落 api_error notice 并终结为 failed(provider_result_error)，绝不伪装成 completed", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("err", "ERR_STOP"));
      const events = await terminal(client, "err"), values = payloads(data, events);
      expect(values).toContainEqual(expect.objectContaining({ category: "api_error", message: "upstream 500" }));
      expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_result_error" });
    } finally { client.close(); server.stop(); }
  });

  test("坏 JSON / 巨型半行 / EOF / aborted / interrupt（首帧前后）", async () => {
    const tiny = await fixture({ maxStdoutBufferBytes: 1024 });
    try {
      for (const [id, text, reason] of [["eof", "EOF", "provider_exit"], ["bad", "BAD_LINES", "provider_protocol_error"], ["giant", "GIANT_HALF", "provider_protocol_error"]] as const) {
        await tiny.client.request("submit", body(id, text));
        tiny.client.close();
        const again = new RunnerClient(tiny.data);
        expect((await terminal(again, id)).at(-1)?.reason).toBe(reason);
        again.close();
      }
    } finally { tiny.client.close(); tiny.server.stop(); }

    const normal = await fixture();
    try {
      await normal.client.request("submit", body("aborted", "ABORTED", "aborted-session"));
      expect((await terminal(normal.client, "aborted")).at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });

      await normal.client.request("submit", body("silent", "SILENT_LONG", "silent-session"));
      for (const end = Date.now() + 2_000; Date.now() < end && !(normal.p as any).sessions.get("silent-session")?.turn?.proc;) await Bun.sleep(5);
      await normal.client.request("interrupt", { commandId: "silent-stop", runId: "run-silent", sessionId: "silent-session", providerId: "pi" });
      expect((await terminal(normal.client, "silent-stop")).at(-1)?.type).toBe("completed");
      const sEvents = await terminal(normal.client, "silent");
      expect(sEvents.at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });
      expect(sEvents.filter((e) => e.type === "started")).toHaveLength(1);
      expect((normal.p as any).sessions.get("silent-session")?.nativeRef).toBeUndefined();
    } finally { normal.client.close(); normal.server.stop(); }
  });

  test("LINGER 清理窗口、noShell、extraDirs、shutdown 与 ping metrics", async () => {
    const { data, server, client } = await fixture(); try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guard.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      await client.request("submit", body("guard", "guarded", "guard"));
      expect(textOf(data, await terminal(client, "guard"))).toContain("--no-builtin-tools");

      const extra = body("extra", "with-dirs", "extra-session", { ...opts, extraDirs: [tmpdir()] });
      await client.request("submit", extra);
      const notices = payloads(data, await terminal(client, "extra")).filter((v: any) => v?.category === "provider_warning");
      expect(notices).toHaveLength(1);
      expect(notices[0].message).toContain("pi 没有额外目录协议");

      await client.request("submit", body("linger", "LINGER", "window"));
      expect((await terminal(client, "linger")).at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { ...body("after", "second", "window"), kind: "send-input", input: JSON.stringify({ text: "second", images: [] }) });
      const afterEvents = await terminal(client, "after", 6_000);
      expect(afterEvents.at(-1)).toMatchObject({ type: "completed" });
      expect(textOf(data, afterEvents)).toContain("reply:second");

      await client.request("submit", body("shutdown", "LONG", "shutdown-session"));
      await untilEvent(client, "shutdown", "started");
      await server.shutdown(20);
      const e = new RunnerEventJournal(data).readStrict().filter((x) => x.commandId === "shutdown");
      expect(e.filter((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))).toHaveLength(1);
      expect(e.at(-1)?.type).toBe("unknown-outcome");
    } finally { client.close(); }
  });

  test("Worker readHistory：剥离角色信封、跳过 system 帧、768KB 裁剪、拒绝越界 nativeRef", async () => {
    const home = mkdtempSync(join(tmpdir(), "ownward-pi-home-")); roots.push(home);
    const dir = join(home, ".pi", "agent", "sessions", "--tmp-proj--"); mkdirSync(dir, { recursive: true });
    const line = (v: unknown) => JSON.stringify(v);
    writeFileSync(join(dir, `2026-12-03T14-20-20-268Z_${NATIVE}.jsonl`), [
      line({ type: "session", version: 3, id: NATIVE, timestamp: "2026-12-03T14:20:20.268Z", cwd: "/tmp" }),
      line({ type: "message", id: "a", parentId: null, timestamp: "2026-12-03T14:20:20.300Z", message: { role: "system", content: "", sections: { preamble: "SUPER_SECRET_SYSTEM_PROMPT" }, timestamp: 1 } }),
      line({ type: "message", id: "b", parentId: "a", timestamp: "2026-12-03T14:20:21.000Z", message: { role: "user", content: [{ type: "text", text: `${wrapRoleContext({ id: "dev", name: "研发", projects: ["ownward"] }, "核心记忆")}\n记住 42` }], timestamp: 2 } }),
      line({ type: "message", id: "c", parentId: "b", timestamp: "2026-12-03T14:20:22.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "记下了" }, { type: "text", text: "好，记住 42" }], timestamp: 3 } }),
      line({ type: "message", id: "d", parentId: "c", timestamp: "2026-12-03T14:20:23.000Z", message: { role: "toolResult", content: [{ type: "text", text: "忽略我" }], timestamp: 4 } }),
      "",
    ].join("\n"));
    const provider = new PiRunnerProvider(cmd, { ...process.env, NODE_ENV: "test", OWNWARD_PI_FAKE: "1", HOME: home }); providers.push(provider);
    expect(await provider.readHistory({ nativeRef: NATIVE })).toEqual([
      { role: "user", text: "记住 42", ts: "2026-12-03T14:20:21.000Z" },
      { role: "assistant", text: "好，记住 42", ts: "2026-12-03T14:20:22.000Z" },
    ]);
    // 找不到时返回标准 history marker（与 Claude / Codex / AGY 一致）
    expect((await provider.readHistory({ nativeRef: OLD_NATIVE }))[0]).toMatchObject({ role: "system", name: "history" });
    // 非法/路径穿越 nativeRef 同步抛出拒绝
    expect(() => provider.readHistory({ nativeRef: "../etc/passwd" })).toThrow("nativeRef");
  });

  test("假 pi 非 test 双门拒绝 + Provider import boundary", async () => {
    const p = Bun.spawn(cmd, { env: { ...process.env, NODE_ENV: "production" }, stderr: "pipe", stdout: "ignore" });
    expect(await p.exited).not.toBe(0);
    expect(await new Response(p.stderr).text()).toContain("test 双门");

    const glob = new Bun.Glob("**/*.ts"), forbidden = /(actions|notify|dispatch|repo-panel|flight-record|lark|workbench|sessions\/repository|runs\/repository)\.ts/;
    for await (const file of glob.scan({ cwd: import.meta.dir })) {
      const source = await Bun.file(join(import.meta.dir, file)).text();
      expect(source.match(/from\s+["']([^"']+)["']/g)?.some((line) => forbidden.test(line))).not.toBe(true);
    }
  });
});

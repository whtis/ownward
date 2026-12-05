import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createBreaker } from "../../heartbeat-breaker.ts";
import { RunnerClient } from "../../runner/client.ts";
import { RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer } from "../../runner/server.ts";
import { PiRunnerProvider } from "./adapter.ts";
import { buildPiArgs, PI_PROVIDER_CAPABILITIES, parsePiOptions, parsePiSendInput, parsePiStartInput } from "./protocol.ts";
import { assertProviderOptions, PI_EFFORTS } from "../../session-options.ts";

const roots: string[] = [], providers: PiRunnerProvider[] = [];
afterEach(async () => { for (const p of providers.splice(0)) await p.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const opts = { access: "standard" as const, extraDirs: [] as string[], model: "magpie/auto/gpt-5.6-sol", effort: "low" as const };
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
/** 等到某条 command 出现指定事件。别用固定 sleep：机器忙时假 pi 还没吐第一帧，interrupt 先到 → interrupted 落在 started 之前被 journal 拒 */
async function untilEvent(c: RunnerClient, id: string, type: string, timeout = 2_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => x.type === type)) return; await Bun.sleep(5); } throw new Error(`timeout ${id} ${type}`); }
async function terminal(c: RunnerClient, id: string, timeout = 2_000) { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await c.queryCommand(id)).body.events as any[]; if (e.some((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))) return e; await Bun.sleep(10); } throw new Error(`timeout ${id}`); }
const payloads = (data: string, events: any[]) => { const j = new RunnerEventJournal(data); return events.filter((e) => e.payloadRef).map((e) => JSON.parse(j.readPayload(e)!)); };
const textOf = (data: string, events: any[]) => JSON.stringify(payloads(data, events));
/** 把 dataRoot 下所有文件连起来：system prompt 的巨帧只要落过盘就一定能在这里查到 */
function allDiskText(root: string): string {
  let text = "";
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    try { text += readFileSync(join(root, rel), "utf8"); } catch { /* 读不到：跳过 */ }
  }
  return text;
}

describe("pi Runner Provider contract", () => {
  test("能力集与 argv：--session-id 同时覆盖 start/resume，fork / thinking / noShell 各就各位", () => {
    expect([...PI_PROVIDER_CAPABILITIES]).toEqual(["stream", "resume", "interrupt", "tools", "new-session", "model", "effort", "fork"]);
    const plainArgs = buildPiArgs(["pi"], { sessionId: NATIVE, text: "hello", options: opts });
    expect(plainArgs).toEqual(["pi", "-p", "--mode", "json", "--session-id", NATIVE, "--model", "magpie/auto/gpt-5.6-sol", "--thinking", "low", "--", "hello"]);
    // 正文在 option terminator 之后：正文里写 "--model x" 不能被当成参数
    expect(buildPiArgs(["pi"], { sessionId: NATIVE, text: "--model evil", options: opts }).slice(-2)).toEqual(["--", "--model evil"]);
    const forkArgs = buildPiArgs(["pi"], { sessionId: "new-id", text: "after fork", options: { access: "bypass", extraDirs: [] }, forkFrom: OLD_NATIVE, noShell: true });
    expect(forkArgs).toEqual(["pi", "-p", "--mode", "json", "--session-id", "new-id", "--fork", OLD_NATIVE, "--no-builtin-tools", "--", "after fork"]);
    // 比 claude 多一档 off；claude 的档位集合不含它
    expect([...PI_EFFORTS]).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    for (const effort of PI_EFFORTS) expect(parsePiOptions({ ...opts, effort })).toMatchObject({ effort });
    expect(() => parsePiOptions({ ...opts, effort: "ultra" })).toThrow("effort 非法");
    expect(() => parsePiOptions({ ...opts, effort: "HIGH" })).toThrow("effort 非法");
    expect(() => assertProviderOptions("pi", "magpie/auto/gpt-5.6-sol", "off")).not.toThrow();
    expect(() => assertProviderOptions("pi", "magpie/auto/gpt-5.6-sol", "ultra")).toThrow("effort 非法");
    for (const bad of ["", "--fork", "-x", "a b"]) expect(() => parsePiStartInput(JSON.stringify({ text: "x", cwd: tmpdir(), images: [], options: opts, forkFrom: bad }))).toThrow();
    expect(() => parsePiOptions({ ...opts, home: { kind: "default" } })).toThrow("options 含未知字段");
    // 恢复续聊三元组必须一次给全
    expect(() => parsePiSendInput(JSON.stringify({ text: "x", images: [], nativeRef: NATIVE }))).toThrow("必须同时提供");
  });

  test("start 全链路：started/session-updated/delta/message-completed/usage/completed，正文只进 blob", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("start", "hello"));
      const events = await terminal(client, "start");
      expect(events.map((x) => x.type)).toEqual(["dispatching", "started", "session-updated", "delta", "message-completed", "usage", "usage", "completed"]);
      const ref = events.find((x) => x.type === "session-updated")?.nativeRef;
      expect(ref).toBeString();
      expect(ref).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.stringify(events)).not.toContain("reply:hello");
      const values = payloads(data, events);
      expect(JSON.stringify(values)).toContain("reply:hello");
      // request 级给上下文占用（Kernel 的 ctx 尺子只认 scope=request + contextTokens>0），turn 级进用量台账
      const request = values.find((v: any) => v.scope === "request"), turn = values.find((v: any) => v.scope === "turn");
      expect(request).toMatchObject({ inputTokens: 130, outputTokens: 7, cacheReadTokens: 100, contextTokens: 130, model: "magpie/auto/gpt-5.6-sol" });
      expect(turn).toMatchObject({ inputTokens: 130, outputTokens: 7, cacheReadTokens: 100, numTurns: 1 });
      expect(turn.costUsd).toBeGreaterThan(0);
    } finally { client.close(); server.stop(); }
  });

  // 最大的坑：system 帧（message_start/message_end）带完整 system prompt，实测单帧 84KB；agent_end.messages[]
  // 也是同一份。整帧落盘会撑爆 journal、吃光 payload blob 预算，还会让 maxInvalidLines 误触。
  test("84KB system 帧与 agent_end.messages[] 一个字都不进 journal", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("bomb", "SYSTEM_BOMB"));
      const events = await terminal(client, "bomb");
      expect(events.at(-1)?.type).toBe("completed");
      // 磁盘上（journal 记录 + payload blob + inputs）一处都不能有
      expect(allDiskText(data)).not.toContain("SUPER_SECRET_SYSTEM_PROMPT");
      const journal = new RunnerEventJournal(data);
      const refs = journal.readStrict().filter((e) => e.payloadRef);
      expect(Math.max(0, ...refs.map((e) => e.payloadBytes ?? 0))).toBeLessThan(8 * 1024);
      const metrics = (await client.request("ping", {})).body.providerMetrics as any;
      expect(metrics.pi).toMatchObject({ systemFramesSkipped: 4, agentEndFramesDropped: 1, droppedFrames: 0 });
    } finally { client.close(); server.stop(); }
  });

  test("工具轮：thinking + toolCall 投影成 assistant 帧，工具结果进 journal，两轮 usage 累加", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("tool", "TOOLCALL"));
      const events = await terminal(client, "tool"), values = payloads(data, events);
      const messages = values.filter((v: any) => v?.role);
      expect(messages.find((m: any) => m.role === "assistant" && m.tools?.length)).toMatchObject({ thinking: ["需要跑一条命令"], tools: [{ id: "call_1", name: "bash", input: { command: "echo ok" } }] });
      expect(messages.find((m: any) => m.role === "tool-result")).toEqual({ role: "tool-result", results: [{ name: "bash", content: "TOOL_OUTPUT_OK\n" }] });
      expect(messages.some((m: any) => m.role === "assistant" && m.text === "TOOL_PROBE_OK")).toBe(true);
      // delta 只送正文：thinking_delta / toolcall_delta 不进 delta
      const deltas = values.filter((v: any) => v?.role === "assistant" && typeof v.text === "string" && v.thinking === undefined && v.tools === undefined);
      expect(deltas.map((d: any) => d.text).join("")).toBe("TOOL_PROBE_OK");
      const turns = values.filter((v: any) => v?.scope === "turn");
      expect(turns).toHaveLength(1);
      expect(turns[0]).toMatchObject({ numTurns: 2, inputTokens: 7120, outputTokens: 17, cacheReadTokens: 7000 });
      // 工具轮的 system 帧同样被丢掉
      expect(JSON.stringify(values)).not.toContain("SUPER_SECRET_SYSTEM_PROMPT");
    } finally { client.close(); server.stop(); }
  });

  test("续聊：send-input 沿用同一 pi session id（pi 侧自己续上文），恢复三元组漂移 fail closed", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("base", "one", "shared"));
      const first = await terminal(client, "base"), ref = first.find((e) => e.type === "session-updated")!.nativeRef!;
      await client.request("submit", { commandId: "send", kind: "send-input", runId: "r-send", sessionId: "shared", providerId: "pi", input: JSON.stringify({ text: "two", images: [] }) });
      const second = await terminal(client, "send"), reply = textOf(data, second);
      expect(second.find((e) => e.type === "session-updated")?.nativeRef).toBe(ref);
      expect(reply).toContain(`--session-id|${ref}`);      // 同一个 id = 同一个原生会话
      expect(reply).toContain("reply:two");
      // 恢复路径：Runner 重启后 Kernel 一次给全 cwd/options/nativeRef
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

  test("fork：start-run 带 forkFrom → --fork 原 ref，新 pi session 有自己的 id，原 id 不被复用", async () => {
    const { data, server, client } = await fixture(); try {
      const start = body("fork", "after fork", "forked");
      start.input = JSON.stringify({ text: "after fork", cwd: tmpdir(), images: [], options: opts, forkFrom: OLD_NATIVE });
      await client.request("submit", start);
      const events = await terminal(client, "fork"), ref = events.find((e) => e.type === "session-updated")!.nativeRef!;
      expect(events.at(-1)?.type).toBe("completed");
      expect(ref).not.toBe(OLD_NATIVE);
      const reply = textOf(data, events);
      expect(reply).toContain(`--fork|${OLD_NATIVE}`);
      expect(reply).toContain(`--session-id|${ref}`);
    } finally { client.close(); server.stop(); }
  });

  test("new-session 丢掉 nativeRef：下一轮是全新的 pi 会话（--session-id 存在则续，留着就是错的）", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("base", "one", "shared"));
      const before = (await terminal(client, "base")).find((e) => e.type === "session-updated")!.nativeRef!;
      await client.request("submit", { commandId: "new", kind: "new-session", runId: "r-new", sessionId: "shared", providerId: "pi", input: "{}" });
      const cleared = await terminal(client, "new");
      expect(cleared.at(-1)).toMatchObject({ type: "completed" });
      expect(payloads(data, cleared)).toEqual([{ nativeRef: null }]);
      await client.request("submit", { commandId: "fresh", kind: "send-input", runId: "r-fresh", sessionId: "shared", providerId: "pi", input: JSON.stringify({ text: "three", images: [] }) });
      const after = await terminal(client, "fresh"), next = after.find((e) => e.type === "session-updated")!.nativeRef!;
      expect(next).not.toBe(before);
      // Runner 重启后没唤醒过的会话同样直接收敛，并让 Kernel 清掉 nativeRef
      await client.request("submit", { commandId: "cold", kind: "new-session", runId: "r-cold", sessionId: "never-seen", providerId: "pi", input: "{}" });
      expect((await terminal(client, "cold")).map((e) => e.type)).toEqual(["dispatching", "started", "session-updated", "completed"]);
    } finally { client.close(); server.stop(); }
  });

  test("add-dir / set-access / approval-response 显式 unsupported，绝不静默收下", async () => {
    const { server, client } = await fixture(); try {
      for (const [id, kind, input] of [["dir", "add-dir", JSON.stringify({ dir: tmpdir() })], ["access", "set-access", JSON.stringify({ access: "bypass" })]] as const) {
        await client.request("submit", { commandId: id, kind, runId: `r-${id}`, sessionId: "s", providerId: "pi", input });
        const events = await terminal(client, id);
        expect(events.at(-1)).toMatchObject({ type: "failed", reason: "unsupported_command" });
      }
      await client.request("approval-response", { commandId: "approval", runId: "r-approval", sessionId: "s", providerId: "pi", approvalRequestId: "req", input: "{}" });
      expect((await terminal(client, "approval")).at(-1)).toMatchObject({ type: "failed", reason: "unsupported_command" });
    } finally { client.close(); server.stop(); }
  });

  test("型号不存在：stderr 说明原样透出、本轮 failed，不挂死", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("bad-model", "MODEL_NOT_FOUND"));
      const events = await terminal(client, "bad-model"), values = payloads(data, events);
      expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_exit", exitCode: 1 });
      expect(values).toContainEqual(expect.objectContaining({ category: "provider_warning", source: "stderr" }));
      expect(JSON.stringify(values)).toContain("not found");
    } finally { client.close(); server.stop(); }
  });

  test("坏 JSON / 巨型半行 / EOF 无终态帧：各有明确终态（不挂死、不伪装成 completed）", async () => {
    // maxStdoutBufferBytes=1024：半行超限必须被判成协议错（pi 的 system 帧本来就是 84KB，所以这里换大帧测试专用夹具）
    const { data, server, client } = await fixture({ maxStdoutBufferBytes: 1024 }); try {
      for (const [id, text, reason] of [["eof", "EOF", "provider_exit"], ["bad", "BAD_LINES", "provider_protocol_error"], ["giant", "GIANT_HALF", "provider_protocol_error"]] as const) {
        await client.request("submit", body(id, text));
        client.close();
        const again = new RunnerClient(data);
        expect((await terminal(again, id)).at(-1)?.reason).toBe(reason);
        again.close();
      }
    } finally { client.close(); server.stop(); }
  });

  test("pi 自己报 aborted：收成 interrupted，不是 completed 也不是 unknown-outcome", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", body("aborted", "ABORTED", "aborted-session"));
      expect((await terminal(client, "aborted")).at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });
    } finally { client.close(); server.stop(); }
  });

  test("interrupt：还没吐第一帧就被打断也收成 interrupted（先补 started），不是 unknown-outcome", async () => {
    const { p, server, client } = await fixture(); try {
      await client.request("submit", body("silent", "SILENT_LONG", "silent-session"));
      for (const end = Date.now() + 2_000; Date.now() < end && !(p as any).sessions.get("silent-session")?.turn?.proc;) await Bun.sleep(5);
      expect((p as any).sessions.get("silent-session")?.turn?.proc).toBeTruthy();
      await client.request("interrupt", { commandId: "silent-stop", runId: "run-silent", sessionId: "silent-session", providerId: "pi" });
      expect((await terminal(client, "silent-stop")).at(-1)?.type).toBe("completed");
      const events = await terminal(client, "silent");
      expect(events.at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });
      expect(events.filter((e) => e.type === "started")).toHaveLength(1);
      await client.request("submit", body("long", "LONG", "long-session"));
      await untilEvent(client, "long", "started");
      await client.request("interrupt", { commandId: "stop", runId: "run-long", sessionId: "long-session", providerId: "pi" });
      expect((await terminal(client, "stop")).at(-1)?.type).toBe("completed");
      expect((await terminal(client, "long")).at(-1)?.type).toBe("interrupted");
    } finally { client.close(); server.stop(); }
  });

  test("noShell 走 --no-builtin-tools；extraDirs 降级成 provider-warning 而不是假装生效", async () => {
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
    } finally { client.close(); server.stop(); }
  });

  test("set-options 就地换型号/档位；非法组合在 started 前拒绝；无内存态直接 completed", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("base", "one", "shared"));
      await terminal(client, "base");
      await client.request("submit", { commandId: "opts", kind: "set-options", runId: "r-opts", sessionId: "shared", providerId: "pi", input: JSON.stringify({ model: "magpie/auto/gpt-6-astra", effort: "off" }) });
      expect((await terminal(client, "opts")).at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { commandId: "after", kind: "send-input", runId: "r-after", sessionId: "shared", providerId: "pi", input: JSON.stringify({ text: "two", images: [] }) });
      const reply = textOf(data, await terminal(client, "after"));
      expect(reply).toContain("--model|magpie/auto/gpt-6-astra");
      expect(reply).toContain("--thinking|off");
      await client.request("submit", { commandId: "bad", kind: "set-options", runId: "r-bad", sessionId: "shared", providerId: "pi", input: JSON.stringify({ effort: "ultra" }) });
      const bad = await terminal(client, "bad");
      expect(bad.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" });
      expect(bad.some((e) => e.type === "started")).toBe(false);
      await client.request("submit", { commandId: "ghost", kind: "set-options", runId: "r-ghost", sessionId: "never", providerId: "pi", input: JSON.stringify({ model: "magpie/auto/gpt-5.6-sol" }) });
      expect((await terminal(client, "ghost")).at(-1)).toMatchObject({ type: "completed" });
    } finally { client.close(); server.stop(); }
  });

  test("终态之后、清理完成之前的窗口不再判忙：排队消息不会被吞", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("linger", "LINGER", "window"));
      expect((await terminal(client, "linger")).at(-1)).toMatchObject({ type: "completed" });
      // 终态刚落盘就发下一轮：假 pi 还要再活 400ms，正好是 finally 收尾的那段窗口
      await client.request("submit", { ...body("after", "second", "window"), kind: "send-input", input: JSON.stringify({ text: "second", images: [] }) });
      const events = await terminal(client, "after", 6_000);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      expect(events.some((e) => e.type === "failed")).toBeFalse();
      expect(textOf(data, events)).toContain("reply:second");
    } finally { client.close(); server.stop(); }
  });

  test("stopReason=error 落 api_error notice，终态仍然 completed（pi 自己收的尾）", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", body("err", "ERR_STOP"));
      const events = await terminal(client, "err"), values = payloads(data, events);
      expect(values).toContainEqual(expect.objectContaining({ category: "api_error", message: "upstream 500" }));
      expect(events.at(-1)?.type).toBe("completed");
    } finally { client.close(); server.stop(); }
  });

  test("readHistory 从真实 pi session 文件形状取正文（system 帧不进历史）", () => {
    const home = mkdtempSync(join(tmpdir(), "ownward-pi-home-")); roots.push(home);
    const dir = join(home, ".pi", "agent", "sessions", "--tmp-proj--"); mkdirSync(dir, { recursive: true });
    const line = (v: unknown) => JSON.stringify(v);
    writeFileSync(join(dir, `2026-12-03T14-20-20-268Z_${NATIVE}.jsonl`), [
      line({ type: "session", version: 3, id: NATIVE, timestamp: "2026-12-03T14:20:20.268Z", cwd: "/tmp" }),
      line({ type: "message", id: "a", parentId: null, timestamp: "2026-12-03T14:20:20.300Z", message: { role: "system", content: "", sections: { preamble: "SUPER_SECRET_SYSTEM_PROMPT" }, timestamp: 1 } }),
      line({ type: "message", id: "b", parentId: "a", timestamp: "2026-12-03T14:20:21.000Z", message: { role: "user", content: [{ type: "text", text: "记住 42" }], timestamp: 2 } }),
      line({ type: "message", id: "c", parentId: "b", timestamp: "2026-12-03T14:20:22.000Z", message: { role: "assistant", content: [{ type: "thinking", thinking: "记下了" }, { type: "text", text: "好，记住 42" }], timestamp: 3 } }),
      line({ type: "message", id: "d", parentId: "c", timestamp: "2026-12-03T14:20:23.000Z", message: { role: "toolResult", content: [{ type: "text", text: "忽略我" }], timestamp: 4 } }),
      "",
    ].join("\n"));
    const provider = new PiRunnerProvider(cmd, { ...process.env, NODE_ENV: "test", OWNWARD_PI_FAKE: "1", HOME: home }); providers.push(provider);
    expect(provider.readHistory({ nativeRef: NATIVE })).toEqual([
      { role: "user", text: "记住 42", ts: "2026-12-03T14:20:21.000Z" },
      { role: "assistant", text: "好，记住 42", ts: "2026-12-03T14:20:22.000Z" },
    ]);
    expect(() => provider.readHistory({ nativeRef: OLD_NATIVE })).toThrow("找不到 pi 会话");
  });

  test("shutdown 中途被收：Runner 留唯一 unknown outcome", async () => {
    const { data, server, client } = await fixture();
    await client.request("submit", body("shutdown", "LONG", "shutdown-session"));
    await Bun.sleep(30);
    await server.shutdown(20);
    const e = new RunnerEventJournal(data).readStrict().filter((x) => x.commandId === "shutdown");
    expect(e.filter((x) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(x.type))).toHaveLength(1);
    expect(e.at(-1)?.type).toBe("unknown-outcome");
    client.close();
  });

  test("Runner ping 暴露结构化 pi metrics", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", body("metrics", "one"));
      await terminal(client, "metrics");
      // 终态落盘后 turn 的 finally 还要回收进程：轮询到它收干净，再断言计数
      let metrics: any = {};
      for (const end = Date.now() + 2_000; Date.now() < end;) {
        metrics = (await client.request("ping", {})).body.providerMetrics as any;
        if (metrics.pi?.activeSessions === 0) break;
        await Bun.sleep(10);
      }
      expect(metrics.pi).toMatchObject({ invalidLines: 0, activeSessions: 0, systemFramesSkipped: 4, agentEndFramesDropped: 1 });
    } finally { client.close(); server.stop(); }
  });

  test("假 pi 非 test 双门拒绝", async () => {
    const p = Bun.spawn(cmd, { env: { ...process.env, NODE_ENV: "production" }, stderr: "pipe", stdout: "ignore" });
    expect(await p.exited).not.toBe(0);
    expect(await new Response(p.stderr).text()).toContain("test 双门");
  });

  test("Provider import boundary 不允许反向依赖 Kernel/产品域", async () => {
    const glob = new Bun.Glob("**/*.ts"), forbidden = /(actions|notify|dispatch|repo-panel|flight-record|lark|workbench|sessions\/repository|runs\/repository)\.ts/;
    for await (const file of glob.scan({ cwd: import.meta.dir })) {
      const source = await Bun.file(join(import.meta.dir, file)).text();
      expect(source.match(/from\s+["']([^"']+)["']/g)?.some((line) => forbidden.test(line))).not.toBe(true);
    }
  });
});
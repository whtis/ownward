import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerClient } from "../../runner/client.ts";
import { stageRunnerAttachment } from "../../runner/attachments.ts";
import { auditRunnerBlobs, RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer } from "../../runner/server.ts";
import { ClaudeCodeRunnerProvider, type ClaudeProviderOptions } from "./adapter.ts";
import { CLAUDE_EFFORTS, CLAUDE_PROVIDER_CAPABILITIES, buildClaudeProviderArgs, parseClaudeOptions, parseClaudeStartInput } from "./protocol.ts";

const roots: string[] = [], providers: ClaudeCodeRunnerProvider[] = [];
afterEach(async () => { for (const provider of providers.splice(0)) await provider.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const root = () => { const value = mkdtempSync(join(tmpdir(), "ownward-claude-provider-")); roots.push(value); return value; };
const command = [process.execPath, join(import.meta.dir, "testing", "fake-claude.ts")];
const options = { access: "standard" as const, extraDirs: [] as string[], model: "sonnet", effort: "high" };
const startBody = (id: string, text: string, sessionId = `session-${id}`) => ({ commandId: id, kind: "start-run", runId: `run-${id}`, sessionId, providerId: "claude", input: JSON.stringify({ text, cwd: tmpdir(), images: [], options }) });
async function fixture(providerOptions: ClaudeProviderOptions = {}, serverHooks: ConstructorParameters<typeof RunnerServer>[2] = {}, envOverride:Record<string,string>={}) {
  const data = root(), provider = new ClaudeCodeRunnerProvider(command, { ...process.env, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_SESSION_ID: "native-claude-1", CLAUDE_CODE_SECRET_SHOULD_CLEAR: "secret",...envOverride }, { dataRoot: data, ...providerOptions }); providers.push(provider);
  const server = new RunnerServer(data, (id) => { if (id !== "claude") throw new Error("unregistered"); return provider; }, serverHooks); server.start();
  const client = new RunnerClient(data); return { data, provider, server, client };
}
/** 等到某条 command 出现指定事件（别用固定 sleep：机器忙时假 claude 起得慢，时序全乱） */
async function waitEvent(client: RunnerClient, commandId: string, type: string, timeout = 3_000): Promise<any[]> { const end = Date.now() + timeout; while (Date.now() < end) { const e = (await client.queryCommand(commandId)).body.events as any[]; if (e.some((x) => x.type === type)) return e; await Bun.sleep(5); } throw new Error(`timeout ${commandId} ${type}`); }
async function waitTerminal(client: RunnerClient, commandId: string, timeout = 2_000): Promise<any[]> {
  const deadline = Date.now() + timeout; while (Date.now() < deadline) { const status = await client.queryCommand(commandId); const events = status.body.events as any[]; if (events.some((event) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type))) return events; await Bun.sleep(10); } throw new Error(`timeout waiting ${commandId}`);
}
const payloads = (data: string, events: any[]) => { const journal = new RunnerEventJournal(data); return events.filter((event) => event.payloadRef).map((event) => JSON.parse(journal.readPayload(event)!)); };

describe("Claude Code Runner Provider contract", () => {
  test("read-history 从真实 Claude transcript fixture 恢复，坏历史返回显式 marker", async () => {
    const home = root(), dir = join(home, ".claude/projects/-repo"); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "native-history.jsonl"), [JSON.stringify({ type: "user", timestamp: "2026-08-01T00:00:00Z", message: { content: "question" } }), JSON.stringify({ type: "assistant", timestamp: "2026-08-01T00:00:01Z", message: { content: [{ type: "text", text: "answer" }] } }), ""].join("\n"));
    const provider = new ClaudeCodeRunnerProvider(command, { ...process.env, HOME: home }); providers.push(provider); expect(await provider.readHistory({ nativeRef: "native-history" })).toEqual([{ role: "user", text: "question", ts: "2026-08-01T00:00:00Z" }, { role: "assistant", text: "answer", ts: "2026-08-01T00:00:01Z" }]); expect((await provider.readHistory({ nativeRef: "missing" }))[0]).toMatchObject({ role: "system", name: "history" });
  });
  test("声明阶段 2 capability，参数只由 Kernel grant 映射", () => {
    expect([...CLAUDE_PROVIDER_CAPABILITIES]).toEqual(["stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "model", "effort", "fork"]);
    expect(buildClaudeProviderArgs(["claude"], { access: "standard", extraDirs: ["/a"] }, "native")).toContain("--permission-prompt-tool");
    expect(buildClaudeProviderArgs(["claude"], { access: "bypass", extraDirs: [] })).toContain("--dangerously-skip-permissions");
  });

  test("model/effort whitelist、合法值与 argv contract", () => {
    const parsed = parseClaudeOptions({ access: "standard", extraDirs: [], model: "claude-sonnet-4.5", effort: "high" });
    expect(parsed).toMatchObject({ model: "claude-sonnet-4.5", effort: "high" });
    expect(buildClaudeProviderArgs(["claude"], parsed)).toEqual(expect.arrayContaining(["--model", "claude-sonnet-4.5", "--effort", "high"]));
    for (const bad of ["", "--opus", "opus latest", "opus\0"]) expect(() => parseClaudeOptions({ access: "standard", extraDirs: [], model: bad })).toThrow("model 非法");
    for (const effort of CLAUDE_EFFORTS) expect(parseClaudeOptions({ access: "standard", extraDirs: [], effort })).toMatchObject({ effort });
    for (const bad of ["", "ultra", "HIGH", "high --resume bad"]) expect(() => parseClaudeOptions({ access: "standard", extraDirs: [], effort: bad })).toThrow("effort 非法");
    // minimal 是 codebuddy 独有档位：协议层放行（同一套 protocol 两家共用），真 claude 由 adapter 按 providerId 拒
    expect(parseClaudeOptions({ access: "standard", extraDirs: [], effort: "minimal" }).effort).toBe("minimal");
    expect(() => parseClaudeOptions({ access: "standard", extraDirs: [], temperature: 1 })).toThrow("options 含未知字段");
  });
  test("probe failure is not cached: the next turn re-probes and spawns with --effort",async()=>{const spawnRecord=join(root(),"retry.jsonl"),{server,client,provider}=await fixture({}, {}, {FAKE_CLAUDE_EFFORT:"1",FAKE_CLAUDE_HELP_DELAY_MS:"41",FAKE_CLAUDE_HELP_FAIL_ONCE:join(root(),"help-failed-once"),FAKE_CLAUDE_SPAWN_RECORD:spawnRecord});try{await client.request("submit",startBody("effort-retry-1","retry-1"));expect((await waitTerminal(client,"effort-retry-1")).at(-1)).toMatchObject({type:"failed",reason:"unsupported_command"});await client.request("submit",startBody("effort-retry-2","retry-2"));const events=await waitTerminal(client,"effort-retry-2");expect(events.at(-1)?.type).not.toBe("failed");expect(readFileSync(spawnRecord,"utf8")).toContain("--effort");expect(provider.metrics.effortProbeFailures).toBe(1);}finally{client.close();server.stop();}});
  test("explicit effort either reaches argv or fails before spawn when unsupported/probe-failed",async()=>{for(const mode of["supported","unsupported","probe-failed"] as const){const spawnRecord=join(root(),`${mode}.jsonl`),{data,server,client,provider}=await fixture({}, {}, {FAKE_CLAUDE_EFFORT:mode==="unsupported"?"0":"1",FAKE_CLAUDE_HELP_DELAY_MS:"40",FAKE_CLAUDE_HELP_FAIL:mode==="probe-failed"?"1":"0",FAKE_CLAUDE_SPAWN_RECORD:spawnRecord});try{await Promise.all([client.request("submit",startBody(`effort-first-${mode}`,"capability")),client.request("submit",startBody(`effort-concurrent-${mode}`,"capability-2"))]);const first=await waitTerminal(client,`effort-first-${mode}`),second=await waitTerminal(client,`effort-concurrent-${mode}`);if(mode==="supported"){expect(JSON.stringify(payloads(data,first))).toContain("--effort|high");expect(JSON.stringify(payloads(data,second))).toContain("--effort|high");expect(readFileSync(spawnRecord,"utf8").trim().split("\n")).toHaveLength(2);}else{for(const events of[first,second]){expect(events.at(-1)).toMatchObject({type:"failed",reason:"unsupported_command"});expect(events.some(event=>event.type==="started"||event.type==="session-updated")).toBeFalse();}expect(() => readFileSync(spawnRecord,"utf8")).toThrow();}expect(provider.metrics.effortProbePending).toBeGreaterThan(0);expect(provider.metrics.effortUnsupported).toBe(mode==="supported"?0:2);expect(provider.metrics.effortProbeFailures).toBe(mode==="probe-failed"?1:0);}finally{client.close();server.stop();}}});

  test("slow effort help keeps Runner query responsive and remains bounded",async()=>{const{server,client}=await fixture({}, {}, {FAKE_CLAUDE_EFFORT:"1",FAKE_CLAUDE_HELP_DELAY_MS:"500"});try{await client.request("submit",startBody("slow-help","capability"));const before=Date.now();expect((await client.queryCommand("slow-help")).body.events).toBeArray();expect(Date.now()-before).toBeLessThan(400);expect((await waitTerminal(client,"slow-help",3_000)).at(-1)?.type).toBe("completed");}finally{client.close();server.stop();}});

  test("start 产生 normalized stream/session/message/usage/terminal，内容全部外置 blob", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("start", "hello")); const events = await waitTerminal(client, "start");
      expect(events.map((event) => event.type)).toEqual(["dispatching", "started", "session-updated", "delta", "message-completed", "usage", "usage", "completed"]);
      expect(events.find((event) => event.type === "session-updated")?.nativeRef).toBe("native-claude-1");
      expect(JSON.stringify(events)).not.toContain("reply:hello"); expect(payloads(data, events).some((value) => value.text?.includes("reply:hello") && value.text?.includes("envleak:none"))).toBe(true);
      // ctx 窗口：request 级 usage 只有占用；turn 级从 result.modelUsage 取各模型最大 contextWindow（主循环 1M > 子代理 200k）
      const usages = payloads(data, events).filter((value) => typeof value.scope === "string");
      expect(usages.find((value) => value.scope === "request")).not.toHaveProperty("contextWindow");
      expect(usages.find((value) => value.scope === "turn")).toMatchObject({ contextWindow: 1_000_000 });
      // 统计台账要的拆分：原有 inputTokens（含缓存）不变，另给直接输入 / 缓存读 / 缓存写 + 模型
      expect(usages.find((value) => value.scope === "request")).toEqual({ scope: "request", inputTokens: 5, outputTokens: 1, contextTokens: 5, directInputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 0, model: "fake-claude" });
      expect(usages.find((value) => value.scope === "turn")).toMatchObject({ inputTokens: 5, directInputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 0, model: "fake-claude" });
    } finally { client.close(); server.stop(); }
  });

  test("turn 级 usage 带费用 / 时长 / 按模型拆分：取这条 result 的增量（model_usage_since_last_result），不取进程累计", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("cost", "COST_USAGE", "session-cost")); const events = await waitTerminal(client, "cost");
      const usages = payloads(data, events).filter((value) => typeof value.scope === "string");
      expect(usages.find((value) => value.scope === "request")).toEqual({ scope: "request", inputTokens: 9, outputTokens: 1, contextTokens: 9, directInputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 4, model: "fake-claude" });
      const turn = usages.find((value) => value.scope === "turn");
      expect(turn).toMatchObject({ inputTokens: 9, outputTokens: 1, contextTokens: 9, directInputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 4, contextWindow: 1_000_000, model: "fake-claude", durationMs: 1234, durationApiMs: 1000, numTurns: 2 });
      expect(turn.costUsd).toBeCloseTo(0.05, 10);   // 0.04 + 0.01，不是累计的 total_cost_usd 0.5
      expect(turn.models).toEqual([
        { model: "fake-claude", inputTokens: 3, cacheReadTokens: 2, cacheCreateTokens: 0, outputTokens: 1, costUsd: 0.04 },
        { model: "fake-haiku", inputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 1, costUsd: 0.01 },
      ]);
    } finally { client.close(); server.stop(); }
  });

  test("挂起的 turn 出多条 result：每条 turn 级 usage 的 token 按条、费用取增量，加起来等于进程累计；有增量键没桶费用时不退回累计", async () => {
    const { data, server, client } = await fixture({ backgroundCheckMs: 20 }); try {
      await client.request("submit", startBody("bg-cost", "BG_AGENT_COST", "session-bg-cost"));
      const events = await waitTerminal(client, "bg-cost", 5_000);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      const turns = payloads(data, events).filter((value) => value?.scope === "turn");
      expect(turns.map((t) => [t.inputTokens, t.cacheReadTokens, t.outputTokens, t.costUsd])).toEqual([[11, 10, 1, 0.01], [22, 20, 3, 0.03]]);
      expect(turns.reduce((sum, t) => sum + t.costUsd, 0)).toBeCloseTo(0.04, 10);   // = 第二条的 total_cost_usd（累计）
      expect(turns[1].models).toEqual([{ model: "fake-claude", inputTokens: 2, cacheReadTokens: 20, cacheCreateTokens: 0, outputTokens: 3, costUsd: 0.03 }]);
      await client.request("submit", startBody("no-bucket", "COST_NO_BUCKET", "session-no-bucket"));
      const nb = payloads(data, await waitTerminal(client, "no-bucket")).find((value) => value?.scope === "turn");
      expect(nb).toMatchObject({ inputTokens: 1, outputTokens: 1 }); expect(nb).not.toHaveProperty("costUsd");
    } finally { client.close(); server.stop(); }
  });

  test("1-3MiB 图片先写授权 blob ref，socket input 保持小帧并校验 hash", async () => {
    const { data, server, client } = await fixture(); try {
      const blob = stageRunnerAttachment(data, Buffer.alloc(2 * 1024 * 1024, 7).toString("base64"));
      const body = startBody("image", "see-image") as any; body.input = JSON.stringify({ text: "see-image", cwd: tmpdir(), images: [{ mediaType: "image/png", blob }], options });
      expect(Buffer.byteLength(body.input)).toBeLessThan(1024); await client.request("submit", body); const events = await waitTerminal(client, "image"); expect(events.at(-1)?.type).toBe("completed"); expect(JSON.stringify(payloads(data, events))).toContain("images:1"); expect(auditRunnerBlobs(data).referenced).toContain(blob.ref);
      const bad = startBody("bad-image", "x") as any; bad.input = JSON.stringify({ text: "x", cwd: tmpdir(), images: [{ mediaType: "image/png", blob: { ...blob, sha256: "0".repeat(64) } }], options }); await client.request("submit", bad); expect((await waitTerminal(client, "bad-image")).at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" });
    } finally { client.close(); server.stop(); }
  });

  test("daemon 客户端断开不影响 Claude PID/turn，重连按 journal 查询", async () => {
    const { server, client, data } = await fixture(); try {
      await client.request("submit", startBody("disconnect", "hello")); client.close(); await Bun.sleep(80);
      const again = new RunnerClient(data), events = await waitTerminal(again, "disconnect"); expect(events.at(-1)?.type).toBe("completed"); again.close();
    } finally { server.stop(); }
  });

  test("terminal durable 后 daemon 断开重连可在同一 Runner 立即 resume", async () => {
    const { server, client, data } = await fixture(); try {
      await client.request("submit", startBody("lifecycle-start", "RESULT_THEN_LINGER", "lifecycle-session"));
      const first = await waitTerminal(client, "lifecycle-start"); expect(first.at(-1)?.type).toBe("completed"); client.close();
      const again = new RunnerClient(data);
      await again.request("submit", { commandId: "lifecycle-resume", kind: "resume-run", runId: "run-lifecycle-resume", sessionId: "lifecycle-session", providerId: "claude", input: JSON.stringify({ text: "two", images: [], cwd: tmpdir(), options, nativeRef: "native-claude-1" }) });
      const resumed = await waitTerminal(again, "lifecycle-resume"); expect(resumed.at(-1)?.type).toBe("completed"); expect(resumed.at(-1)?.reason).not.toBe("provider_busy"); const firstPayload = JSON.stringify(payloads(data, first)), resumedPayload = JSON.stringify(payloads(data, resumed)); expect(resumedPayload).toContain("reply:two"); const firstPid = /pid:(\d+)/.exec(firstPayload)?.[1], resumedPid = /pid:(\d+)/.exec(resumedPayload)?.[1]; expect(firstPid).toBeTruthy(); expect(resumedPid).toBeTruthy(); expect(resumedPid).not.toBe(firstPid); again.close();
    } finally { server.stop(); }
  });

  test("T1 迟到 abort/interrupt 按 turn identity 隔离，不影响 T2", async () => {
    const { server, client, provider } = await fixture(); try {
      await client.request("submit", startBody("old-turn", "one", "generation-session")); await waitTerminal(client, "old-turn");
      await client.request("submit", startBody("new-turn", "LONG", "generation-session"));
      for (let i = 0; i < 100; i++) { const events = (await client.queryCommand("new-turn")).body.events as any[]; if (events.some((event) => event.type === "started")) break; await Bun.sleep(5); }
      await provider.abort({ commandId: "old-turn", runId: "run-old-turn", sessionId: "generation-session" } as any);
      await client.request("interrupt", { commandId: "late-old-interrupt", runId: "run-old-turn", sessionId: "generation-session", providerId: "claude" }); expect((await waitTerminal(client, "late-old-interrupt")).at(-1)?.reason).toBe("run_not_active");
      expect(((await client.queryCommand("new-turn")).body.events as any[]).some((event) => ["failed", "interrupted", "unknown-outcome"].includes(event.type))).toBe(false);
      await client.request("interrupt", { commandId: "stop-new-turn", runId: "run-new-turn", sessionId: "generation-session", providerId: "claude" }); expect((await waitTerminal(client, "stop-new-turn")).at(-1)?.type).toBe("completed"); expect((await waitTerminal(client, "new-turn")).at(-1)?.type).toBe("interrupted");
    } finally { client.close(); server.stop(); }
  });

  test("new-session：Runner 重启后没唤醒过的会话（内存里没有）照样完成，并告诉 Kernel 清掉 nativeRef", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", { commandId: "cold-new", kind: "new-session", runId: "run-cold-new", sessionId: "never-seen", providerId: "claude", input: "{}" });
      const events = await waitTerminal(client, "cold-new");
      expect(events.map((e: any) => e.type)).toEqual(["dispatching", "started", "session-updated", "completed"]);
      expect(JSON.stringify(payloads(data, events))).toContain('"nativeRef":null');
    } finally { client.close(); server.stop(); }
  });
  test("resume、add-dir、set-access 与 new-session 均显式执行并改变下一次 spawn", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("base", "one", "shared")); await waitTerminal(client, "base");
      await client.request("submit", { commandId: "dir", kind: "add-dir", runId: "run-dir", sessionId: "shared", providerId: "claude", input: JSON.stringify({ dir: "/extra" }) }); await waitTerminal(client, "dir");
      await client.request("submit", { commandId: "access", kind: "set-access", runId: "run-access", sessionId: "shared", providerId: "claude", input: JSON.stringify({ access: "bypass" }) }); await waitTerminal(client, "access");
      await client.request("submit", { commandId: "resume", kind: "send-input", runId: "run-resume", sessionId: "shared", providerId: "claude", input: JSON.stringify({ text: "two", images: [] }) });
      let events = await waitTerminal(client, "resume"), values = payloads(data, events); expect(JSON.stringify(values)).toContain("--resume|native-claude-1"); expect(JSON.stringify(values)).toContain("--add-dir|/extra"); expect(JSON.stringify(values)).toContain("--dangerously-skip-permissions");
      await client.request("submit", { commandId: "new", kind: "new-session", runId: "run-new", sessionId: "shared", providerId: "claude", input: "{}" }); await waitTerminal(client, "new");
      await client.request("submit", { commandId: "fresh", kind: "send-input", runId: "run-fresh", sessionId: "shared", providerId: "claude", input: JSON.stringify({ text: "three", images: [] }) }); events = await waitTerminal(client, "fresh"); values = payloads(data, events); expect(JSON.stringify(values)).not.toContain("--resume|native-claude-1");
    } finally { client.close(); server.stop(); }
  });

  test("claude 不认 codebuddy 独有的 minimal：start 与 set-options 都在 started 前按 providerId 拒绝", async () => {
    const { server, client } = await fixture(); try {
      const body: any = startBody("min", "one", "min-session"); body.input = JSON.stringify({ text: "one", cwd: tmpdir(), images: [], options: { ...options, effort: "minimal" } });
      await client.request("submit", body); const events = await waitTerminal(client, "min"); expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" });
      await client.request("submit", startBody("base", "one", "shared")); await waitTerminal(client, "base");
      await client.request("submit", { commandId: "min-opts", kind: "set-options", runId: "run-min-opts", sessionId: "shared", providerId: "claude", input: JSON.stringify({ effort: "minimal" }) });
      const rejected = await waitTerminal(client, "min-opts"); expect(rejected.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" }); expect(rejected.some((e) => e.type === "started")).toBe(false);
    } finally { client.close(); server.stop(); }
  });
  test("set-options 就地换模型/思考深度：下一轮仍 --resume 同一会话且带新参数；非法档位在 started 前拒绝；无内存态直接 completed", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("base", "one", "shared")); await waitTerminal(client, "base");
      await client.request("submit", { commandId: "opts", kind: "set-options", runId: "run-opts", sessionId: "shared", providerId: "claude", input: JSON.stringify({ model: "opus", effort: "high" }) });
      expect((await waitTerminal(client, "opts")).at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { commandId: "after", kind: "send-input", runId: "run-after", sessionId: "shared", providerId: "claude", input: JSON.stringify({ text: "two", images: [] }) });
      const values = JSON.stringify(payloads(data, await waitTerminal(client, "after")));
      expect(values).toContain("--resume|native-claude-1"); expect(values).toContain("--model|opus"); expect(values).toContain("--effort|high");
      // 之后 Kernel 带着新 options 的恢复快照来 resume，身份比对必须通过（键序已按 protocol 重建）
      await client.request("submit", { commandId: "recover", kind: "send-input", runId: "run-recover", sessionId: "shared", providerId: "claude", input: JSON.stringify({ text: "three", images: [], cwd: tmpdir(), options: { access: "standard", extraDirs: [], model: "opus", effort: "high" }, nativeRef: "native-claude-1" }) });
      expect((await waitTerminal(client, "recover")).at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { commandId: "bad", kind: "set-options", runId: "run-bad", sessionId: "shared", providerId: "claude", input: JSON.stringify({ effort: "ultra" }) });
      const bad = await waitTerminal(client, "bad"); expect(bad.at(-1)).toMatchObject({ type: "failed", reason: "provider_input_invalid" }); expect(bad.some((e) => e.type === "started")).toBe(false);
      await client.request("submit", { commandId: "ghost", kind: "set-options", runId: "run-ghost", sessionId: "never-started", providerId: "claude", input: JSON.stringify({ model: "sonnet" }) });
      expect((await waitTerminal(client, "ghost")).at(-1)).toMatchObject({ type: "completed" });
    } finally { client.close(); server.stop(); }
  });

  test("Runner 重建后用显式 nativeRef 恢复，不从 mode 或 session 文件猜 Provider", async () => {
    const data = root(), first = new ClaudeCodeRunnerProvider(command, { ...process.env, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_SESSION_ID: "native-old" }, { dataRoot: data }); providers.push(first);
    let server = new RunnerServer(data, () => first); server.start(); let client = new RunnerClient(data);
    await client.request("submit", startBody("first", "one", "stable")); await waitTerminal(client, "first"); client.close(); server.stop(); await first.close();
    const second = new ClaudeCodeRunnerProvider(command, { ...process.env, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_SESSION_ID: "native-new" }, { dataRoot: data }); providers.push(second); server = new RunnerServer(data, () => second); server.start(); client = new RunnerClient(data);
    try { await client.request("submit", { commandId: "resume-explicit", kind: "resume-run", runId: "run-resume-explicit", sessionId: "stable", providerId: "claude", input: JSON.stringify({ text: "again", images: [], cwd: tmpdir(), options, nativeRef: "native-old" }) }); const events = await waitTerminal(client, "resume-explicit"); expect(JSON.stringify(payloads(data, events))).toContain("--resume|native-old"); }
    finally { client.close(); server.stop(); }
  });

  test("审批只上报且等待 Kernel 明确响应，不含自动批准策略", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("approval-turn", "APPROVAL", "approval-session"));
      let approval: any; for (let i = 0; i < 100; i++) { const events = (await client.queryCommand("approval-turn")).body.events as any[]; approval = events.find((event) => event.type === "approval-requested"); if (approval) break; await Bun.sleep(10); }
      expect(approval?.approvalRequestId).toBe("approval-1"); expect((await client.queryCommand("approval-turn")).body.events).not.toContainEqual(expect.objectContaining({ type: "completed" }));
      await client.request("approval-response", { commandId: "approve-command", runId: "run-approval-turn", sessionId: "approval-session", providerId: "claude", approvalRequestId: "approval-1", input: JSON.stringify({ targetRunId: "run-approval-turn", response: "allow", remember: "global" }) });
      expect((await waitTerminal(client, "approve-command")).at(-1)?.type).toBe("completed"); const turn = await waitTerminal(client, "approval-turn"); expect(turn.at(-1)?.type).toBe("completed"); expect(JSON.stringify(payloads(data, turn))).toContain("approval:allow");
      // Windows libuv IOCP：bun:test 的 expect(p).resolves/.rejects 在 C++ 层同步调 waitForPromise（重入 uv_run），
      // 若外层 uv__process_reqs 同批还有待处理的 AF_UNIX push/pipe 完成包会卡满 5s client timeout；统一走原生 await。
      expect(await client.request("approval-response", { commandId: "stale", runId: "run-approval-turn", sessionId: "approval-session", providerId: "claude", approvalRequestId: "approval-1", input: JSON.stringify({ targetRunId: "run-approval-turn", response: "allow" }) })).toMatchObject({ kind: "accepted" });
      expect((await waitTerminal(client, "stale")).at(-1)).toMatchObject({ type: "failed", reason: "approval_stale" });
    } finally { client.close(); server.stop(); }
  });

  // 2026-10-17：没选 bypass 派出去的会话，人对着审批卡想「全部放行」——以前轮次里切权限只会 provider_busy
  test("本轮挂着审批时 set-access 不打断这一轮：审批仍等 Kernel 答复（adapter 不替人批），下一轮按 bypass 拉起", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("mid-turn", "APPROVAL", "mid-session"));
      let approval: any; for (let i = 0; i < 100 && !approval; i++) { approval = ((await client.queryCommand("mid-turn")).body.events as any[]).find((event) => event.type === "approval-requested"); if (!approval) await Bun.sleep(10); }
      expect(approval?.approvalRequestId).toBe("approval-1");
      await client.request("submit", { commandId: "mid-access", kind: "set-access", runId: "run-mid-access", sessionId: "mid-session", providerId: "claude", input: JSON.stringify({ access: "bypass" }) });
      expect((await waitTerminal(client, "mid-access")).at(-1)?.type).toBe("completed");
      expect(((await client.queryCommand("mid-turn")).body.events as any[]).some((event) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type))).toBe(false);
      await client.request("approval-response", { commandId: "mid-approve", runId: "run-mid-turn", sessionId: "mid-session", providerId: "claude", approvalRequestId: "approval-1", input: JSON.stringify({ targetRunId: "run-mid-turn", response: "allow" }) });
      expect((await waitTerminal(client, "mid-approve")).at(-1)?.type).toBe("completed"); expect((await waitTerminal(client, "mid-turn")).at(-1)?.type).toBe("completed");
      await client.request("submit", { commandId: "after-access", kind: "send-input", runId: "run-after-access", sessionId: "mid-session", providerId: "claude", input: JSON.stringify({ text: "next", images: [] }) });
      expect(JSON.stringify(payloads(data, await waitTerminal(client, "after-access")))).toContain("--dangerously-skip-permissions");
      // Kernel 随后带着新 access 续聊（resume-run 恢复快照）与内存态一致，不报身份冲突
      await client.request("submit", { commandId: "resume-after", kind: "resume-run", runId: "run-resume-after", sessionId: "mid-session", providerId: "claude", input: JSON.stringify({ text: "again", images: [], cwd: tmpdir(), options: { ...options, access: "bypass" }, nativeRef: "native-claude-1" }) });
      expect((await waitTerminal(client, "resume-after")).at(-1)?.type).toBe("completed");
    } finally { client.close(); server.stop(); }
  });
  test("Runner 重启后没有内存态的 set-access 直接 completed：下一轮 resume-run 显式携带 Kernel 持久化的 access", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", { commandId: "ghost-access", kind: "set-access", runId: "run-ghost-access", sessionId: "never-started", providerId: "claude", input: JSON.stringify({ access: "bypass" }) });
      expect((await waitTerminal(client, "ghost-access")).at(-1)).toMatchObject({ type: "completed" });
    } finally { client.close(); server.stop(); }
  });

  test("AskUserQuestion 规范为 question/options，审批正文仍只在 blob", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("question-turn", "QUESTION", "question-session")); let approval: any;
      for (let i = 0; i < 100; i++) { approval = ((await client.queryCommand("question-turn")).body.events as any[]).find((event) => event.type === "approval-requested"); if (approval) break; await Bun.sleep(10); }
      expect(JSON.stringify(approval)).not.toContain("Which way"); expect(JSON.parse(new RunnerEventJournal(data).readPayload(approval)!)).toEqual({ kind: "question", question: "Which way?", options: ["Left", "Right"] });
      await client.request("approval-response", { commandId: "question-answer", runId: "run-question-turn", sessionId: "question-session", providerId: "claude", approvalRequestId: "approval-1", input: JSON.stringify({ targetRunId: "run-question-turn", response: "deny", message: "Left" }) }); expect((await waitTerminal(client, "question-answer")).at(-1)?.type).toBe("completed"); expect((await waitTerminal(client, "question-turn")).at(-1)?.type).toBe("completed");
    } finally { client.close(); server.stop(); }
  });

  test("interrupt 只在 Provider result 确认后将原 turn 标记 interrupted", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", startBody("long", "LONG", "long-session")); await Bun.sleep(30);
      await client.request("interrupt", { commandId: "interrupt-command", runId: "run-long", sessionId: "long-session", providerId: "claude" }); expect((await waitTerminal(client, "interrupt-command")).at(-1)?.type).toBe("completed");
      expect((await waitTerminal(client, "long")).at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });
    } finally { client.close(); server.stop(); }
  });

  test("分叉：argv 只在没有自己的 ref 时带 --resume <origin> --fork-session，start input 严格白名单", () => {
    expect(buildClaudeProviderArgs(["claude"], { access: "standard", extraDirs: [] }, undefined, true, true, "origin-ref").slice(-3)).toEqual(["--resume", "origin-ref", "--fork-session"]);
    const resumed = buildClaudeProviderArgs(["claude"], { access: "standard", extraDirs: [] }, "own-ref", true, true, "origin-ref");
    expect(resumed.slice(-2)).toEqual(["--resume", "own-ref"]); expect(resumed).not.toContain("--fork-session");
    const base = { text: "x", cwd: tmpdir(), images: [], options };
    expect(parseClaudeStartInput(JSON.stringify({ ...base, forkFrom: "origin-ref" })).forkFrom).toBe("origin-ref");
    expect(parseClaudeStartInput(JSON.stringify(base)).forkFrom).toBeUndefined();
    expect(() => parseClaudeStartInput(JSON.stringify({ ...base, forkFrom: " " }))).toThrow("forkFrom 非法");
    expect(() => parseClaudeStartInput(JSON.stringify({ ...base, forkOf: "x" }))).toThrow("含未知字段");
  });

  test("分叉：原会话本轮在跑时先等它这一轮结束，原会话不被打断；分叉拿到自己的新 ref", async () => {
    const spawnRecord = join(root(), "fork-spawn.jsonl"), { data, server, client } = await fixture({}, {}, { FAKE_CLAUDE_SPAWN_RECORD: spawnRecord }); try {
      await client.request("submit", startBody("origin", "LONG", "origin-session")); await waitEvent(client, "origin", "session-updated");   // 分叉按 nativeRef 认原会话：要等假 claude 的 init 把 ref 报上来
      await client.request("submit", { ...startBody("fork", "after fork", "fork-session"), input: JSON.stringify({ text: "after fork", cwd: tmpdir(), images: [], options, forkFrom: "native-claude-1" }) });
      await waitEvent(client, "fork", "provider-notice"); await Bun.sleep(50);   // 收到「等原会话」通知后再看一眼：不该自己开跑
      const waiting = (await client.queryCommand("fork")).body.events as any[];
      expect(waiting.map((event) => event.type)).toEqual(["dispatching", "provider-notice"]);
      expect(payloads(data, waiting)[0]).toMatchObject({ category: "fork_waiting" });
      // 分叉在等，原会话照常跑完自己的这一轮（这里由用户中断收尾）
      await client.request("interrupt", { commandId: "origin-interrupt", runId: "run-origin", sessionId: "origin-session", providerId: "claude" });
      expect((await waitTerminal(client, "origin")).at(-1)?.type).toBe("interrupted");
      const events = await waitTerminal(client, "fork");
      expect(events.at(-1)?.type).toBe("completed");
      const ref = events.find((event) => event.type === "session-updated")?.nativeRef;
      expect(ref).toStartWith("forked-"); expect(ref).not.toBe("native-claude-1");
      const argv = readFileSync(spawnRecord, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]).filter((args) => !args.includes("--help"));
      expect(argv.filter((args) => args.includes("--fork-session"))).toHaveLength(1);
      expect(argv.find((args) => args.includes("--fork-session"))!.join(" ")).toContain("--resume native-claude-1 --fork-session");
    } finally { client.close(); server.stop(); }
  });

  test("分叉：CLI 没换出新 id 时这一轮明确失败，绝不把原会话 ref 绑给分叉", async () => {
    const { data, server, client } = await fixture({}, {}, { FAKE_CLAUDE_FORK_IGNORED: "1" }); try {
      await client.request("submit", { ...startBody("fork-same", "x", "fork-same-session"), input: JSON.stringify({ text: "x", cwd: tmpdir(), images: [], options, forkFrom: "native-claude-1" }) });
      const events = await waitTerminal(client, "fork-same");
      expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_protocol_error" });
      expect(events.some((event) => event.type === "session-updated")).toBe(false);
      expect(JSON.stringify(payloads(data, events))).toContain("分叉未生成新会话");
    } finally { client.close(); server.stop(); }
  });

  test("control stdin write 后必须等匹配 ack，超时显式 provider_no_ack", async () => {
    const { server, client } = await fixture({ controlAckTimeoutMs: 40 }); try {
      await client.request("submit", startBody("no-ack-turn", "NO_ACK_LONG", "no-ack-session")); await Bun.sleep(20);
      await client.request("interrupt", { commandId: "no-ack-control", runId: "run-no-ack-turn", sessionId: "no-ack-session", providerId: "claude" });
      await client.request("interrupt", { commandId: "second-control", runId: "run-no-ack-turn", sessionId: "no-ack-session", providerId: "claude" }); expect((await waitTerminal(client, "second-control")).at(-1)?.reason).toBe("provider_busy");
      expect((await waitTerminal(client, "no-ack-control")).at(-1)).toMatchObject({ type: "failed", reason: "provider_no_ack" });
    } finally { client.close(); server.stop(); }
  });

  test("同 Session reconfigure/new 与 send 交错由 mutex 原子占用，不挂起或假 completed", async () => {
    for (const [kind, input] of [["new-session", "{}"], ["add-dir", JSON.stringify({ dir: "/extra" })], ["set-access", JSON.stringify({ access: "bypass" })]] as const) {
      const { server, client } = await fixture(); const sessionId = `race-${kind}`;
      try {
        await client.request("submit", startBody(`base-${kind}`, "base", sessionId)); await waitTerminal(client, `base-${kind}`);
        await client.request("submit", { commandId: `config-${kind}`, kind, runId: `run-config-${kind}`, sessionId, providerId: "claude", input });
        await client.request("submit", { commandId: `send-${kind}`, kind: "send-input", runId: `run-send-${kind}`, sessionId, providerId: "claude", input: JSON.stringify({ text: "racy", images: [] }) });
        expect((await waitTerminal(client, `config-${kind}`)).at(-1)?.type).toBe("completed"); const sendTerminal = (await waitTerminal(client, `send-${kind}`)).at(-1); expect(sendTerminal?.type === "completed" || (sendTerminal?.type === "failed" && sendTerminal?.reason === "provider_busy")).toBe(true);
      } finally { client.close(); server.stop(); }
    }
  });

  test("adapter error code 均映射稳定 reason，未知 code 不伪装业务成功", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", { ...startBody("missing", "x", "missing-session"), kind: "send-input", input: JSON.stringify({ text: "x", images: [] }) }); expect((await waitTerminal(client, "missing")).at(-1)?.reason).toBe("provider_unavailable");
      await client.request("submit", { ...startBody("bad-input", "x"), input: "not-json" }); expect((await waitTerminal(client, "bad-input")).at(-1)?.reason).toBe("provider_input_invalid");
      await client.request("submit", { ...startBody("bad-cwd", "x"), input: JSON.stringify({ text: "x", cwd: "/definitely/missing", images: [], options }) }); const badCwd = await waitTerminal(client, "bad-cwd"); expect(badCwd.at(-1)?.reason).toBe("provider_input_invalid"); expect(payloads(data, badCwd)).toContainEqual({ category: "run_rejected", reason: "provider_input_invalid", message: "Claude cwd 不存在或不是目录" });
      await client.request("submit", startBody("idle", "one", "idle-session")); await waitTerminal(client, "idle"); await client.request("interrupt", { commandId: "inactive", runId: "run-idle", sessionId: "idle-session", providerId: "claude" }); expect((await waitTerminal(client, "inactive")).at(-1)?.reason).toBe("run_not_active");
      const direct = new ClaudeCodeRunnerProvider(command); providers.push(direct); const badCommand = { schemaVersion: 1, commandId: "unsupported", kind: "unknown", acceptedAt: new Date().toISOString(), runId: "r", sessionId: "s", providerId: "claude" } as any; let found: any; try { for await (const _ of direct.execute(badCommand, "{}")) {} } catch (error) { found = error; } expect(found?.code).toBe("PROVIDER_CAPABILITY_UNSUPPORTED");
    } finally { client.close(); server.stop(); }
  });

  test("delta 聚合、notice/sidechain/tool error 与 zero usage 全部规范化", async () => {
    const { data, server, client, provider } = await fixture(); try {
      for (const [id, text] of [["multi", "MULTI_DELTA"], ["notices", "NOTICES"], ["zero", "ZERO_USAGE"]] as const) { await client.request("submit", startBody(id, text, `session-${id}`)); await waitTerminal(client, id); }
      const multi = await client.queryCommand("multi"), multiEvents = multi.body.events as any[]; expect(multiEvents.filter((event) => event.type === "delta")).toHaveLength(1); expect(JSON.stringify(payloads(data, multiEvents))).toContain('"text":"abc"');
      const notices = (await client.queryCommand("notices")).body.events as any[], noticePayloads = payloads(data, notices); expect(noticePayloads).toEqual(expect.arrayContaining([expect.objectContaining({ category: "compacting" }), expect.objectContaining({ category: "compact_failed" }), expect.objectContaining({ category: "compact_ok" }), expect.objectContaining({ category: "rate_limited" }), expect.objectContaining({ category: "auth_expired" })])); expect(provider.metrics.droppedFrames).toBeGreaterThan(0);
      // 未知 status 帧绝不产出空详情 api_error（曾让每个任务开头蹦「⚠️ API 错误」）——走 dropFrame 计数
      expect(noticePayloads.filter((p: any) => p?.category === "api_error" && !p.message && !p.error && !p.result)).toEqual([]);
      const zero = (await client.queryCommand("zero")).body.events as any[]; expect(zero.filter((event) => event.type === "usage")).toHaveLength(2); expect(payloads(data, zero)).toContainEqual(expect.objectContaining({ inputTokens: 0, outputTokens: 0 }));
      // 老 CLI 没有 model_usage_since_last_result：退回 total_cost_usd 与 modelUsage；没有的字段（duration / num_turns / 桶费用）不带
      const multiTurn = payloads(data, multiEvents).find((value: any) => value?.scope === "turn");
      expect(multiTurn).toMatchObject({ costUsd: 0.002, model: "fake-claude" });
      expect(multiTurn).not.toHaveProperty("durationMs"); expect(multiTurn).not.toHaveProperty("numTurns");
      expect(multiTurn.models).toEqual([{ model: "fake-claude", inputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 1, costUsd: 0.002 }, { model: "fake-haiku", inputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, outputTokens: 1 }]);
    } finally { client.close(); server.stop(); }
  });

  test("慢流 text_delta 在完整 assistant 帧之前提前刷出，且从 message_delta 补采网关延迟上报的真实 contextTokens", async () => {
    const { data, server, client } = await fixture({ deltaFlushMs: 40 });
    try {
      await client.request("submit", startBody("slow-stream", "SLOW_DELTA", "session-slow-stream"));
      // 完整 assistant 在 220ms 后才到；40ms 定时刷新必须在它之前就发出首片 delta
      let sawEarlyDelta = false;
      for (let i = 0; i < 20; i++) {
        const res = await client.queryCommand("slow-stream");
        const evs = res.body.events as any[];
        if (evs.some((e) => e.type === "delta") && !evs.some((e) => e.type === "message-completed")) { sawEarlyDelta = true; break; }
        if (evs.some((e) => e.type === "completed")) break;
        await Bun.sleep(15);
      }
      expect(sawEarlyDelta).toBe(true);
      const events = await waitTerminal(client, "slow-stream");
      const bodies = payloads(data, events);
      const deltaText = bodies.filter((b: any) => b?.role === "assistant" && typeof b?.text === "string" && !("tools" in b)).map((b: any) => b.text).join("");
      expect(deltaText).toBe("first-second");
      // assistant 帧 usage 为 0，随后 message_delta 给出真实占用 12000+198000=210000，必须补出一条正值 request usage
      const reqUsages = bodies.filter((b: any) => b?.scope === "request");
      expect(reqUsages.some((u: any) => u.contextTokens === 210_000 && u.model === "codex/gpt-6.1-sol")).toBe(true);
    } finally { client.close(); server.stop(); }
  });

  test("验证类命令按 tool_use_id 配出结论：失败认 Exit code，管道吞掉 / 超时的不下结论；转后台、被拦、非验证命令、只读脚本的不出", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("verify", "VERIFY_RESULTS", "session-verify")); await waitTerminal(client, "verify");
      const bodies = payloads(data, (await client.queryCommand("verify")).body.events as any[]);
      const v = bodies.find((b: any) => b?.role === "verification");
      expect(v?.results).toEqual([
        { callId: "tu-v1", label: "bun test", scope: "bun test $PWD/src/a.test.ts", command: "bun test $PWD/src/a.test.ts", trust: "exit", ok: false },
        { callId: "tu-v2", label: "verify.sh", scope: "./verify.sh", command: "./verify.sh 2>&1 | tail -20", trust: "none", ok: null },   // 输出里写着 FAIL 也不猜：退出码被管道吞了
        { callId: "tu-v3", label: "tsc --noEmit", scope: "tsc --noEmit -p .", command: "bunx tsc --noEmit -p .", trust: "exit", ok: true },
        { callId: "tu-v7", label: "go test", scope: "go test ./...", command: "go test ./...", trust: "exit", ok: null },   // 超时：没跑完，不算失败也不算通过
      ]);
      // 同帧 3 条失败 tool_result 必须逐项拆分投影，保留各自 callId、工具名与 denied/error 分型
      const errPayloads = bodies.filter((b: any) => b?.role === "tool" && b?.error === true);
      expect(errPayloads.map((e: any) => ({ callId: e.callId, toolName: e.toolName, outcome: e.outcome }))).toEqual([
        { callId: "tu-v1", toolName: "Bash", outcome: "error" },
        { callId: "tu-v6", toolName: "Bash", outcome: "denied" },
        { callId: "tu-v7", toolName: "Bash", outcome: "error" },
      ]);
    } finally { client.close(); server.stop(); }
  });

  test("成功 tool_result 入 journal：带工具名、错误路径不变、超长截断有界", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("tools", "TOOL_RESULTS", "session-tools")); await waitTerminal(client, "tools");
      const events = (await client.queryCommand("tools")).body.events as any[], bodies = payloads(data, events);
      const result = bodies.find((b: any) => b?.role === "tool-result");
      expect(result).toBeDefined();
      expect(result.results[0]).toMatchObject({ name: "Bash", content: "file-a\nfile-b" });  // tool_use_id → 名字映射
      expect(result.results[1].content.length).toBeLessThanOrEqual(2_000);                   // 单条截断
      const error = bodies.find((b: any) => b?.role === "tool" && b?.error === true);
      expect(error).toMatchObject({ content: ["boom"] });                                    // 报错路径原样保留
      const assistant = bodies.find((b: any) => b?.role === "assistant" && Array.isArray(b?.tools) && b.tools.length);
      expect(assistant.thinking).toEqual(["let me look"]);
      expect(assistant.tools[0]).toMatchObject({ id: "tu-1", name: "Bash" });
      // 图片块：二进制落 agent-images 仓（不进 journal），payload 只带 URL，文件真实可读
      const withImg = result.results.find((r: any) => Array.isArray(r.images));
      expect(withImg.images[0]).toMatch(/^\/api\/agent-image\/session-tools\/[a-f0-9]{16}\.png$/);
      const { readAgentImage } = await import("../../runner/agent-images.ts");
      const [, , , imgKey, imgFile] = withImg.images[0].split("/");
      expect(readAgentImage(data, imgKey, imgFile)?.mime).toBe("image/png");
    } finally { client.close(); server.stop(); }
  });

  test(">2MiB tool_result 图片先解析落盘，payload 脱 base64且整轮成功", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("large-tool-image", "LARGE_TOOL_IMAGE", "large-image-session"));
      const events = await waitTerminal(client, "large-tool-image");
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef && JSON.parse(new RunnerEventJournal(data).readPayload(item)!).role === "tool-result");
      const raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).not.toContain('"data"');
      const url = JSON.parse(raw).results[0].images[0];
      expect(url).toMatch(/^\/api\/agent-image\/large-image-session\/[a-f0-9]{16}\.png$/);
      const [, , , key, file] = url.split("/");
      const { readAgentImage } = await import("../../runner/agent-images.ts");
      expect(readAgentImage(data, key, file)!.bin.length).toBeGreaterThan(2 * 1024 * 1024);
    } finally { client.close(); server.stop(); }
  });

  test("单行 8 张合计 8MiB tool_result 图片完整解析归一化，不把 base64 写入 payload", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("multi-tool-images", "MULTI_TOOL_IMAGES", "multi-image-session"));
      const events = await waitTerminal(client, "multi-tool-images", 5_000);
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef && JSON.parse(new RunnerEventJournal(data).readPayload(item)!).role === "tool-result");
      const raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).not.toContain('"data"');
      const images = JSON.parse(raw).results[0].images;
      expect(images).toHaveLength(8);
      const { readAgentImage } = await import("../../runner/agent-images.ts");
      for (const url of images) {
        const [, , , key, file] = url.split("/");
        expect(readAgentImage(data, key, file)!.bin.length).toBe(1024 * 1024);
      }
    } finally { client.close(); server.stop(); }
  });

  test("tool_result 图片总量超预算仍完成整轮，只保存预算内图片并脱掉全部 base64", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("tool-overflow", "TOOL_IMAGE_OVERFLOW", "tool-overflow-session"));
      const events = await waitTerminal(client, "tool-overflow", 5_000);
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef && JSON.parse(new RunnerEventJournal(data).readPayload(item)!).role === "tool-result"), raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).not.toContain('"data"');
      expect(JSON.parse(raw).results[0].images).toHaveLength(7);
    } finally { client.close(); server.stop(); }
  });

  test("错误 tool_result 的小图和大图都脱敏落盘，错误文字可见且不阻断 terminal", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("error-images", "ERROR_TOOL_IMAGES", "error-image-session"));
      const events = await waitTerminal(client, "error-images", 5_000);
      expect(events.at(-1)?.type).toBe("completed");
      const event = events.find((item) => item.type === "message-completed" && item.payloadRef && JSON.parse(new RunnerEventJournal(data).readPayload(item)!).error === true), raw = new RunnerEventJournal(data).readPayload(event)!;
      expect(raw).toContain("boom-visible");
      expect(raw).not.toContain('"data"');
      const content = JSON.parse(raw).content[0], urls = content.filter((part: any) => typeof part.url === "string").map((part: any) => part.url);
      expect(urls).toHaveLength(2);
      const { readAgentImage } = await import("../../runner/agent-images.ts");
      expect(urls.map((url: string) => { const [, , , key, file] = url.split("/"); return readAgentImage(data, key, file)!.bin.length; }).sort((a: number, b: number) => a - b)).toEqual([1032, 3 * 1024 * 1024 + 8]);
    } finally { client.close(); server.stop(); }
  });

  test("单行坏 JSON 可跳过；跨 chunk 半行可恢复；巨型半行达到上限才失败", async () => {
    const { server, client } = await fixture({ maxStdoutBufferBytes: 1024 }); try {
      for (const [id, text, expected] of [["one-bad", "ONE_BAD", "completed"], ["chunked", "CHUNKED", "completed"], ["giant", "GIANT_HALF", "failed"]] as const) { await client.request("submit", startBody(id, text, `session-${id}`)); expect((await waitTerminal(client, id)).at(-1)?.type).toBe(expected); }
    } finally { client.close(); server.stop(); }
  });

  test("resume 补发的后台任务通知不终结 turn：通知透出，用户消息照常被处理", async () => {
    // 2026-08-31 线上事故：上一轮留了个活着的后台任务，CLI 每次 resume 先补发通知 + 一个
    // origin=task-notification 的伪 turn result。旧实现认它作 turn 终结 → 立刻 SIGKILL CLI，
    // 用户消息还没从 stdin 读走就没了，run 却记成 completed，前端一句提示都没有
    const { data, server, client, provider } = await fixture({}, {}, { FAKE_CLAUDE_STALE_TASK: "1" }); try {
      await client.request("submit", startBody("stale-task", "hello", "stale-task-session"));
      const events = await waitTerminal(client, "stale-task"), values = payloads(data, events);
      expect(values.find((value) => value.category === "background_task")?.message ?? "<无通知>").toContain("bg-1");
      expect(JSON.stringify(values)).toContain("reply:hello");                       // 用户这条消息真的被处理了
      expect(events.filter((event) => ["completed", "failed", "interrupted"].includes(event.type))).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      expect(provider.metrics.droppedFrames).toBeGreaterThan(0);                     // 伪 turn 的 result 是可观测地丢的
    } finally { client.close(); server.stop(); }
  });

  test("后台子代理：result 后不杀 CLI，turn 挂起直到汇报伪 turn 到达，汇报进同一个 run", async () => {
    // 2026-10-08：以前主线程 result 一到就 SIGKILL CLI，后台子代理跟着死，「跑完自动汇报」永远不来
    const { data, server, client } = await fixture({ backgroundCheckMs: 20 }); try {
      await client.request("submit", startBody("bg-agent", "BG_AGENT"));
      const events = await waitTerminal(client, "bg-agent", 5_000), values = payloads(data, events), text = JSON.stringify(values);
      expect(values.find((value) => value.category === "background_waiting")?.message ?? "<无挂起通知>").toContain("1 个后台任务");
      const launched = /launched:pid:(\d+)/.exec(text)?.[1], reported = /report:PONG:pid:(\d+)/.exec(text)?.[1];
      expect(launched).toBeTruthy(); expect(reported).toBe(launched);               // 汇报来自同一个没被杀的 CLI 进程
      expect(values.filter((value) => value.category === "background_task").map((value) => value.message)).toEqual(["后台任务 agent-1 → completed：fake subagent"]);  // 子代理内部任务不刷屏
      expect(events.filter((event) => ["completed", "failed", "interrupted"].includes(event.type))).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      await client.request("submit", { commandId: "bg-agent-next", kind: "send-input", runId: "run-bg-agent-next", sessionId: "session-bg-agent", providerId: "claude", input: JSON.stringify({ text: "after", images: [] }) });
      expect((await waitTerminal(client, "bg-agent-next")).at(-1)?.type).toBe("completed");
    } finally { client.close(); server.stop(); }
  });

  test("后台 Bash（run_in_background）：同子代理一样挂起等汇报，不随 result 杀 CLI", async () => {
    // 2026-10-25：只等 local_agent，后台跑 codex 的 Bash 在 result 时被 SIGKILL，下一轮只剩「didn't finish before the previous session ended」
    const { data, server, client } = await fixture({ backgroundCheckMs: 20 }); try {
      await client.request("submit", startBody("bg-bash-wait", "BG_BASH"));
      const events = await waitTerminal(client, "bg-bash-wait", 5_000), values = payloads(data, events), text = JSON.stringify(values);
      expect(values.find((value) => value.category === "background_waiting")?.message ?? "<无挂起通知>").toContain("1 个后台任务");
      const launched = /launched:pid:(\d+)/.exec(text)?.[1]; expect(launched).toBeTruthy(); expect(/report:PONG:pid:(\d+)/.exec(text)?.[1]).toBe(launched);
      expect(events.filter((event) => ["completed", "failed", "interrupted"].includes(event.type))).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
    } finally { client.close(); server.stop(); }
  });

  test("本轮自己起的后台 shell 的通知不标成「上一轮」", async () => {
    const { data, server, client } = await fixture(); try {
      await client.request("submit", startBody("bg-bash", "BG_BASH_IN_TURN"));
      const values = payloads(data, await waitTerminal(client, "bg-bash"));
      expect(values.find((value) => value.category === "background_task")?.message).toBe("后台任务 bash-own → completed：own bash");
    } finally { client.close(); server.stop(); }
  });

  test("后台子代理结束却不汇报：宽限期后收尾，不无限挂起", async () => {
    const { data, server, client } = await fixture({ backgroundCheckMs: 20, backgroundReportGraceMs: 200 }); try {
      await client.request("submit", startBody("bg-silent", "BG_AGENT_SILENT"));
      const events = await waitTerminal(client, "bg-silent", 5_000), values = payloads(data, events);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      expect(values.some((value) => value.category === "background_task" && String(value.message).includes("没有收到汇报"))).toBe(true);
    } finally { client.close(); server.stop(); }
  });

  test("汇报伪 turn 里主线程长时间静默：不当成没收到汇报，等它的 result 再收尾", async () => {
    // 2026-10-15：汇报到了、agent 接着跑 verify.sh 一分多钟不出帧，宽限期一到就被收尾并杀掉 CLI
    const { data, server, client } = await fixture({ backgroundCheckMs: 20, backgroundReportGraceMs: 150 }); try {
      await client.request("submit", startBody("bg-slow", "BG_AGENT_SLOW_REPORT"));
      const events = await waitTerminal(client, "bg-slow", 5_000), values = payloads(data, events);
      expect(events.at(-1)).toMatchObject({ type: "completed" });
      expect(values.some((value) => String(value.message ?? "").includes("没有收到汇报"))).toBe(false);
      expect(JSON.stringify(values)).toContain("report:PONG");
    } finally { client.close(); server.stop(); }
  });

  test("挂起等后台子代理时 interrupt：直接收尾 interrupted 并停掉 CLI", async () => {
    const { server, client } = await fixture({ backgroundCheckMs: 20 }); try {
      await client.request("submit", startBody("bg-hang", "BG_AGENT_HANG"));
      const deadline = Date.now() + 3_000; while (Date.now() < deadline) { const events = (await client.queryCommand("bg-hang")).body.events as any[]; if (events.some((event) => event.type === "provider-notice")) break; await Bun.sleep(10); }
      expect(((await client.queryCommand("bg-hang")).body.events as any[]).some((event) => ["completed", "failed", "interrupted"].includes(event.type))).toBe(false);
      await client.request("interrupt", { commandId: "bg-hang-stop", runId: "run-bg-hang", sessionId: "session-bg-hang", providerId: "claude" });
      expect((await waitTerminal(client, "bg-hang-stop")).at(-1)?.type).toBe("completed");
      expect((await waitTerminal(client, "bg-hang")).at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });
      // 被杀的 CLI 留下的 run_id 不能把下一轮也挂住（新进程永远不会汇报它）
      await client.request("submit", { commandId: "bg-hang-next", kind: "send-input", runId: "run-bg-hang-next", sessionId: "session-bg-hang", providerId: "claude", input: JSON.stringify({ text: "after", images: [] }) });
      const next = await waitTerminal(client, "bg-hang-next"); expect(next.at(-1)?.type).toBe("completed"); expect(next.some((event) => event.type === "provider-notice")).toBe(false);
    } finally { client.close(); server.stop(); }
  });

  test("挂起等常驻后台进程时人又发消息：挂起的那轮收尾，新消息在同一个 CLI 里立刻跑", async () => {
    // 2026-10-30：cdpe 起了个 2h 的预览服务器，追问排在「汇报之后」卡了一个多小时
    const { data, server, client } = await fixture({ backgroundCheckMs: 20 }); try {
      await client.request("submit", startBody("bg-held", "BG_AGENT_HANG"));
      const noticed = async (id: string) => { const deadline = Date.now() + 3_000; while (Date.now() < deadline) { const events = (await client.queryCommand(id)).body.events as any[]; if (payloads(data, events).some((value) => value.category === "background_waiting")) return events; await Bun.sleep(10); } throw new Error(`${id} 没挂起`); };
      const held = await noticed("bg-held");
      await client.request("submit", { commandId: "bg-held-next", kind: "send-input", runId: "run-bg-held-next", sessionId: "session-bg-held", providerId: "claude", input: JSON.stringify({ text: "after", images: [] }) });
      expect((await waitTerminal(client, "bg-held")).at(-1)?.type).toBe("completed");
      // 新消息是同一个 CLI 答的（后台任务没被杀）；答完后台还在，于是这一轮照样再挂起
      const next = await noticed("bg-held-next"), pid = (events: any[]) => /pid:(\d+)/.exec(JSON.stringify(payloads(data, events)))?.[1];
      expect(JSON.stringify(payloads(data, next))).toContain("reply:after");
      expect(pid(next)).toBe(pid(held));
      await client.request("interrupt", { commandId: "bg-held-stop", runId: "run-bg-held-next", sessionId: "session-bg-held", providerId: "claude" });
      expect((await waitTerminal(client, "bg-held-next")).at(-1)?.type).toBe("interrupted");
    } finally { client.close(); server.stop(); }
  });

  test("收尾杀 CLI 连同后台 shell 起的子孙进程，不留孤儿", async () => {
    const childFile = join(tmpdir(), `fake-child-${crypto.randomUUID()}`);
    const { server, client } = await fixture({ backgroundCheckMs: 20 }, {}, { FAKE_CLAUDE_CHILD_PID: childFile }); try {
      await client.request("submit", startBody("bg-server", "BG_SERVER"));
      const deadline = Date.now() + 3_000; while (Date.now() < deadline && !existsSync(childFile)) await Bun.sleep(10);
      const child = Number(readFileSync(childFile, "utf8")); expect(child).toBeGreaterThan(0);
      expect(() => process.kill(child, 0)).not.toThrow();
      await client.request("interrupt", { commandId: "bg-server-stop", runId: "run-bg-server", sessionId: "session-bg-server", providerId: "claude" });
      expect((await waitTerminal(client, "bg-server")).at(-1)?.type).toBe("interrupted");
      const gone = Date.now() + 2_000; let alive = true; while (alive && Date.now() < gone) { try { process.kill(child, 0); await Bun.sleep(20); } catch { alive = false; } }
      expect(alive).toBe(false);
    } finally { client.close(); server.stop(); try { unlinkSync(childFile); } catch {} }
  });

  test("partial 帧按 reason 分类、计数不漏、日志按里程碑采样", async () => {
    // 2026-09-09：--include-partial-messages 的非 text_delta 帧全落到 unsupported-frame，
    // 每帧一行 → runner.log 一天 7 万行（且当时无轮转）。丢弃仍必须可观测（SELF.md 规则 9），
    // 但可观测 ≠ 每帧一行：真正值钱的「没见过的帧」信号被这堆预期内的噪音淹掉了。
    const lines: string[] = [], realError = console.error;
    console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    try {
      const { server, client, provider } = await fixture(); try {
        const before = provider.metrics.droppedFrames;
        await client.request("submit", startBody("partial", "PARTIAL_FRAMES", "partial-session"));
        expect((await waitTerminal(client, "partial")).at(-1)).toMatchObject({ type: "completed" });
        expect(provider.metrics.droppedFrames - before).toBe(26);                    // 26 帧一帧不少地进了计数器
        const dropped = lines.filter((line) => line.includes("claude-frame-dropped"));
        const byReason = (reason: string) => dropped.filter((line) => line.includes(`reason=${reason} `));
        expect(byReason("stream_event:content_block_delta")).toHaveLength(2);        // 25 帧只落里程碑 1、10 两行
        expect(byReason("stream_event:message_stop")).toHaveLength(1);               // 不同 reason 各自分桶
        expect(dropped.every((line) => !line.includes("unsupported-frame"))).toBe(true);
        expect(dropped.at(-1)).toContain("seen=");                                   // 行里带累计数，量级不丢
      } finally { client.close(); server.stop(); }
    } finally { console.error = realError; }
  });

  test("stderr 仅保留有界 ring 并作为 notice blob，不进入 terminal/journal 明文", async () => {
    const { data, server, client } = await fixture({ stderrRingBytes: 1024 }); try { await client.request("submit", startBody("stderr", "STDERR_EXIT", "stderr-session")); const events = await waitTerminal(client, "stderr"), values = payloads(data, events), notice = values.find((value) => value.category === "stderr"); expect(notice.tail.length).toBeLessThanOrEqual(1024); expect(events.at(-1)).toMatchObject({ type: "failed", reason: "provider_exit" }); expect(JSON.stringify(events)).not.toContain("SSSS"); }
    finally { client.close(); server.stop(); }
  });

  test("fake Claude CLI 非 test 双门直接拒绝", async () => { const child = Bun.spawn(command, { env: { ...process.env, NODE_ENV: "production", OWNWARD_CLAUDE_FAKE: "0" }, stdout: "ignore", stderr: "pipe" }); expect(await child.exited).not.toBe(0); expect(await new Response(child.stderr).text()).toContain("test 双门"); });

  test("128 字符 commandId 仍生成稳定短 eventId", async () => {
    const { server, client } = await fixture(); try { const id = "c".repeat(128); await client.request("submit", { commandId: id, kind: "start-run", runId: "r".repeat(128), sessionId: "s".repeat(128), providerId: "claude", input: JSON.stringify({ text: "boundary", cwd: tmpdir(), images: [], options }) }); const events = await waitTerminal(client, id); expect(events.every((event) => event.eventId.length <= 128)).toBe(true); }
    finally { client.close(); server.stop(); }
  });

  test("Runner shutdown 回收 idle Claude child；active turn 只留一个 unknown 终态", async () => {
    const { data, server, client } = await fixture();
    await client.request("submit", startBody("idle-child", "pid", "idle-child-session")); const idleEvents = await waitTerminal(client, "idle-child"), serialized = JSON.stringify(payloads(data, idleEvents)), match = /pid:(\d+)/.exec(serialized); expect(match).toBeTruthy(); const pid = Number(match![1]);
    await client.request("submit", startBody("shutdown-active", "LONG", "shutdown-session")); await Bun.sleep(20); await server.shutdown(20); await Bun.sleep(20); expect(() => process.kill(pid, 0)).toThrow(); const events = new RunnerEventJournal(data).readStrict().filter((event) => event.commandId === "shutdown-active"); expect(events.filter((event) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(event.type))).toHaveLength(1); expect(events.at(-1)?.type).toBe("unknown-outcome"); client.close();
  });

  test("EOF 与非法 stream 都显式 failed；未知 Provider 在 durable accept 前拒绝", async () => {
    const { server, client } = await fixture(); try {
      await client.request("submit", startBody("eof", "EOF", "eof-session")); expect((await waitTerminal(client, "eof")).at(-1)).toMatchObject({ type: "failed", reason: "provider_exit", exitCode: 7 });
      await client.request("submit", startBody("malformed", "MALFORMED", "bad-session")); expect((await waitTerminal(client, "malformed")).at(-1)).toMatchObject({ type: "failed", reason: "provider_protocol_error" });
      const unknownErr = await client.request("submit", { ...startBody("unknown", "x"), providerId: "codex" }).then(() => null, (err) => err);
      expect(unknownErr).toMatchObject({ code: "RUNNER_PROVIDER_UNAVAILABLE" });
    } finally { client.close(); server.stop(); }
  });

  test("Provider import 边界不含 Kernel/Vertical 私有模块", () => {
    const source = readFileSync(join(import.meta.dir, "adapter.ts"), "utf8");
    for (const forbidden of ["actions", "notify", "dispatch", "repo-panel", "flight-record", "lark", "workbench"]) expect(source).not.toMatch(new RegExp(`from [\"'][^\"']*${forbidden}`));
  });

  test("codebuddy 参数化：同一 adapter 换 id 注册，协议全链路走通且 CODEBUDDY_ 环境被剥离", async () => {
    const data = root(), provider = new ClaudeCodeRunnerProvider(command, { ...process.env, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_SESSION_ID: "native-cb-1", CODEBUDDY_SECRET_SHOULD_CLEAR: "cb-secret" }, { dataRoot: data, providerId: "codebuddy" }); providers.push(provider);
    expect(provider.id).toBe("codebuddy");
    const server = new RunnerServer(data, (id) => { if (id !== "codebuddy") throw new Error("unregistered"); return provider; }); server.start();
    const client = new RunnerClient(data);
    try {
      await client.request("submit", { ...startBody("cb-start", "hello"), providerId: "codebuddy" });
      const events = await waitTerminal(client, "cb-start");
      expect(events.at(-1)?.type).toBe("completed");
      expect(payloads(data, events).some((value) => value.text?.includes("reply:hello") && value.text?.includes("envleak:none"))).toBe(true);
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools/card-buddy.json"), JSON.stringify({
        url: "http://localhost/mcp", token: "test-card-token", noShell: true, kind: "org-main", tools: ["dispatch_task"],
      }));
      await client.request("submit", { ...startBody("cb-card", "local", "card-buddy"), providerId: "codebuddy" });
      const card = payloads(data, await waitTerminal(client, "cb-card")).find(value => value.text?.includes("reply:local"))?.text;
      expect(card).toContain("--tools|Read,Glob,Grep|--strict-mcp-config");
      expect(card).toContain("mcp__ownward__dispatch_task");
      expect(card).not.toContain("test-card-token");
      // transcript 是 codebuddy 私有格式（~/.codebuddy/projects，非 CC 帧）：readHistory 显式拒绝，不许静默读错家目录
      await expect(provider.readHistory({ nativeRef: "any" })).rejects.toMatchObject({ code: "PROVIDER_CAPABILITY_UNSUPPORTED" });
    } finally { client.close(); server.stop(); }
  });

  test("codebuddy 显式 effort 在 CLI 不支持时同样于 spawn 前失败", async () => {
    const data = root(), spawnRecord = join(root(), "codebuddy-unsupported.jsonl"), provider = new ClaudeCodeRunnerProvider(command, { ...process.env, NODE_ENV: "test", OWNWARD_CLAUDE_FAKE: "1", FAKE_CLAUDE_EFFORT: "0", FAKE_CLAUDE_SPAWN_RECORD: spawnRecord }, { dataRoot: data, providerId: "codebuddy" }); providers.push(provider);
    const server = new RunnerServer(data, (id) => { if (id !== "codebuddy") throw new Error("unregistered"); return provider; }); server.start();
    const client = new RunnerClient(data);
    try {
      await client.request("submit", { ...startBody("cb-effort-unsupported", "hello"), providerId: "codebuddy" });
      const events = await waitTerminal(client, "cb-effort-unsupported");
      expect(events.at(-1)).toMatchObject({ type: "failed", reason: "unsupported_command" });
      expect(events.some((event) => event.type === "started" || event.type === "session-updated")).toBeFalse();
      expect(() => readFileSync(spawnRecord, "utf8")).toThrow();
    } finally { client.close(); server.stop(); }
  });

  test("CLI 无 --permission-prompt-tool 时 standard 退化 --permission-mode，bypass 不受影响", async () => {
    const { data, server, client } = await fixture({}, {}, { FAKE_CLAUDE_PERMISSION_PROMPT_TOOL: "0" });
    try {
      await client.request("submit", startBody("perm-degrade", "capability"));
      const events = await waitTerminal(client, "perm-degrade");
      expect(events.at(-1)?.type).toBe("completed");
      const serialized = JSON.stringify(payloads(data, events));
      expect(serialized).not.toContain("--permission-prompt-tool");
      expect(serialized).toContain("--permission-mode|acceptEdits");
      const bypass = { ...startBody("perm-bypass", "capability-2"), input: JSON.stringify({ text: "capability-2", cwd: tmpdir(), images: [], options: { ...options, access: "bypass" } }) };
      await client.request("submit", bypass);
      const bypassEvents = await waitTerminal(client, "perm-bypass");
      expect(bypassEvents.at(-1)?.type).toBe("completed");
      expect(JSON.stringify(payloads(data, bypassEvents))).toContain("--dangerously-skip-permissions");
    } finally { client.close(); server.stop(); }
  });
});

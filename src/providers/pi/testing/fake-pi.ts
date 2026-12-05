// 假 pi CLI：只用于 src/providers/pi 的契约测试。NODE_ENV=test + OWNWARD_PI_FAKE=1 双门，
// 否则直接退出（生产里即使误装了也起不来）。
// 帧形状照本机 v1.7.0 实测抄：session → agent_start → turn_start → message_start/message_end
// （system 帧带 84KB system prompt）→ message_update(text_delta) → tool_execution_* → turn_end(usage)
// → agent_end(messages[] 同样带 84KB) → agent_settled。
export {};
if (process.env.NODE_ENV !== "test" || process.env.OWNWARD_PI_FAKE !== "1") { console.error("fake pi 仅允许 test 双门"); process.exit(91); }

const args = process.argv.slice(2);
const valueFlags = new Set(["--mode", "--session-id", "--fork", "--model", "--thinking", "--session-dir", "--agent-dir"]);
let sessionId = "", forkFrom = "", terminate = -1;
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--") { terminate = i; break; }
  if (a === "-p" || a === "--no-builtin-tools") continue;
  if (valueFlags.has(a)) { const v = args[++i]; if (!v) process.exit(94); if (a === "--session-id") sessionId = v; if (a === "--fork") forkFrom = v; continue; }
  console.error(`fake pi argv: unknown ${a}`); process.exit(95);
}
if (terminate < 0 || args.length !== terminate + 2) process.exit(96);
const prompt = args[terminate + 1] || "";
if (!prompt) process.exit(97);
if (!sessionId) process.exit(98);      // 生产 adapter 一定显式给 id（不存在则建、存在则续）

const send = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
// process.exit 会截断还没落管道 stdout：吐完帧先让出 50ms 再退（真 pi 也会走完整收尾）
const done = async (code = 0) => { await Bun.sleep(50); process.exit(code); };
const usage = (input: number, output: number, cacheRead = 0) => ({ input, output, cacheRead, cacheWrite: 0, reasoning: 1, totalTokens: input + output + cacheRead, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } });
const model = { api: "openai-completions", provider: "magpie", model: "auto/gpt-5.6-sol" };
/** 实测单帧 84KB：system 消息的 content 是空串，整段 prompt 在 sections 里 */
const SYSTEM_PAYLOAD = "SUPER_SECRET_SYSTEM_PROMPT_" + "P".repeat(80_000);
const systemMessage = { role: "system", content: "", sections: { preamble: "you are a coding assistant", tools: SYSTEM_PAYLOAD }, timestamp: Date.now(), toolsAdded: [{ name: "bash", description: SYSTEM_PAYLOAD, parameters: {} }] };

if (prompt === "STDERR_ONLY") { process.stderr.write("Credentials have expired: retrying\n"); process.exit(9); }
if (prompt === "MODEL_NOT_FOUND") { process.stderr.write(`Error: Model "bogus/does-not-exist" not found. Use --list-models to see available models.\n`); process.exit(1); }
if (prompt === "BAD_LINES") { process.stdout.write("bad\nbad\nbad\n"); await Bun.sleep(20); process.exit(2); }
if (prompt === "GIANT_HALF") { process.stdout.write("x".repeat(4096)); await Bun.sleep(20); process.exit(2); }
if (prompt === "EOF") { send({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() }); process.stderr.write("auth expired: fake\n"); await done(7); }
// 真 pi 起进程到吐第一帧要一两秒：SILENT_LONG 模拟这段静默，用户在这时点停
if (prompt === "SILENT_LONG") { await Bun.sleep(30_000); process.exit(0); }

const head = () => {
  send({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd(), ...(forkFrom ? { parentSession: `/fake/sessions/original_${forkFrom}.jsonl` } : {}) });
  send({ type: "agent_start" });
  send({ type: "turn_start" });
  send({ type: "message_start", message: systemMessage });
  send({ type: "message_end", message: systemMessage });
  send({ type: "message_start", message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() } });
  send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() } });
};
const end = () => {
  send({ type: "agent_end", messages: [systemMessage, { role: "user", content: [{ type: "text", text: prompt }] }, { role: "assistant", content: [{ type: "text", text: "final" }], ...model, usage: usage(10, 5), stopReason: "stop", timestamp: Date.now() }], willRetry: false });
  send({ type: "agent_settled", aborted: false });
};
head();
if (prompt === "LONG") { await Bun.sleep(30_000); process.exit(0); }
if (prompt === "ABORTED") { send({ type: "agent_settled", aborted: true }); await done(0); }

if (prompt === "TOOLCALL") {
  const message = { role: "assistant", content: [{ type: "thinking", thinking: "需要跑一条命令", thinkingSignature: "reasoning_content" }, { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo ok" } }], ...model, usage: usage(100, 10, 2000), stopReason: "toolUse", timestamp: Date.now() };
  send({ type: "message_start", message: { ...message, content: [] } });
  send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "需要跑一条命令" } });
  send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, id: "call_1", toolName: "bash" } });
  send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo ok" } } } });
  send({ type: "message_end", message });
  send({ type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo ok" } });
  send({ type: "tool_execution_update", toolCallId: "call_1", toolName: "bash", args: { command: "echo ok" }, partialResult: { content: [], details: {} } });
  send({ type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [{ type: "text", text: "TOOL_OUTPUT_OK\n" }], structuredContent: { output: "TOOL_OUTPUT_OK\n", exit_code: 0 } }, isError: false, durationMs: 4 });
  send({ type: "message_start", message: { role: "toolResult", content: [{ type: "text", text: "TOOL_OUTPUT_OK\n" }], toolCallId: "call_1", toolName: "bash", timestamp: Date.now() } });
  send({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text: "TOOL_OUTPUT_OK\n" }], toolCallId: "call_1", toolName: "bash", timestamp: Date.now() } });
  send({ type: "turn_end", message, toolResults: [] });
  send({ type: "turn_start" });
  const second = { role: "assistant", content: [{ type: "text", text: "TOOL_PROBE_OK" }], ...model, usage: usage(20, 7, 5000), stopReason: "stop", timestamp: Date.now() };
  send({ type: "message_start", message: { ...second, content: [] } });
  send({ type: "message_update", usage: usage(20, 7, 5000), assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
  send({ type: "message_update", usage: usage(20, 7, 5000), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "TOOL_PROBE" } });
  send({ type: "message_update", usage: usage(20, 7, 5000), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "_OK" } });
  send({ type: "message_update", usage: usage(20, 7, 5000), assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "TOOL_PROBE_OK" } });
  send({ type: "message_end", message: second });
  send({ type: "turn_end", message: second, toolResults: [] });
  end();
  await done(0);
}

// 默认轮：两片正文 + 收尾。正文里回显 prompt 与 argv，方便断言参数构造（同 fake-codex 的 reply: 口径）
const text = `reply:${prompt}|args:${args.join("|")}|fork:${forkFrom || "none"}`;
const message = { role: "assistant", content: [{ type: "text", text }], ...model, usage: usage(30, 7, 100), stopReason: "stop", timestamp: Date.now(), durationMs: 12 };
send({ type: "message_start", message: { ...message, content: [] } });
send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(0, 4) } });
send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text.slice(4) } });
send({ type: "message_update", usage: usage(0, 0), assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } });
send({ type: "message_end", message });
if (prompt === "ERR_STOP") send({ type: "turn_end", message: { ...message, stopReason: "error", errorMessage: "upstream 500" }, toolResults: [] });
else send({ type: "turn_end", message, toolResults: [] });
end();
// 终态帧已发但进程还活着一小段：覆盖 adapter 的 finally 收尾窗口（同 fake-codex 的 LINGER）
if (prompt === "LINGER") await Bun.sleep(400);
await done(0);
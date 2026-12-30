export {};
if (process.env.NODE_ENV !== "test" || process.env.OWNWARD_CODEX_FAKE !== "1") { console.error("fake Codex 仅允许 test 双门"); process.exit(91); }
const args = process.argv.slice(2);
if (args.join(" ") === "debug models" && process.env.FAKE_CODEX_CATALOG) {
  const home = process.env.CODEX_HOME;
  if (!home || home !== process.env.FAKE_CODEX_CATALOG_HOME) process.exit(90);
  const { appendFileSync } = await import("fs");
  appendFileSync(process.env.FAKE_CODEX_CATALOG, "probe\n");
  console.log(JSON.stringify({ models: [{
    slug: "gpt-test-live", visibility: "list", supported_reasoning_levels: [{ effort: "xhigh" }],
  }] }));
  process.exit(0);
}
if (args.shift() !== "exec") { console.error("fake argv: missing exec"); process.exit(92); }
if (args.length === 1 && args[0] === "--help") {
  const gate = process.env.FAKE_CODEX_HELP_GATE;
  if (gate) {
    await Bun.write(gate, "started");
    while (!await Bun.file(gate + ".release").exists()) await Bun.sleep(5);
  }
  console.log("Usage: codex exec [OPTIONS]\n      --effort <LEVEL>");
  process.exit(0);
}
let native = process.env.FAKE_CODEX_THREAD_ID || "019ffae9-ad07-7ef0-ab0a-761b9a426650", separator = -1, optionEnd = -1, fakePrompt = "";
const valueFlags = new Set(["--web-search", "--model", "--effort", "--service-tier", "--config", "--sandbox", "--add-dir", "--color"]), boolFlags = new Set(["--ignore-user-config", "--ignore-rules", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"]);
for (let i = 0; i < args.length; i++) { const a = args[i]!; if (a === "resume" || a === "--") { optionEnd = i; break; } if (valueFlags.has(a)) { if (!args[++i]) process.exit(94); continue; } if (boolFlags.has(a) || a.startsWith("--image=")) continue; console.error(`fake argv: unknown ${a}`); process.exit(95); }
if (optionEnd < 0) process.exit(96);
if (args[optionEnd] === "resume") { separator = optionEnd + 1; if (args[separator] !== "--" || args.length !== optionEnd + 4) process.exit(96); native = args[optionEnd + 2] || ""; fakePrompt = args[optionEnd + 3] || ""; }
else { separator = optionEnd; if (args.length !== optionEnd + 2) process.exit(96); fakePrompt = args[optionEnd + 1] || ""; }
if (!fakePrompt) process.exit(97);
const send = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
// 0.178.0-alpha.5 的启动提示发生在读取额外输入前，正文已通过 argv 传入。
const stdinHint = "Reading additional input from stdin. Close stdin to start the turn.";
if (fakePrompt.startsWith("STDIN_HINT\n")) {
  process.stderr.write(stdinHint + "\n");
  if (await Bun.stdin.text() !== "") process.exit(98);
}
if (args.some((arg) => arg.startsWith("service_tier="))) process.stderr.write("Warning: -c/--config for service_tier is deprecated. Use --service-tier <TIER>.\n");
if (fakePrompt === "STDERR_ONLY") { process.stderr.write("auth expired: fake\n"); process.exit(9); }
// 线上实录：终端里挂着的 `codex resume` 独占 thread writer lock，续聊 1.4 秒内失败。
// 注意这段 stderr 里带 "thread/resume failed"——正是它把裸 `resume` 正则骗成 resume_not_found。
if (fakePrompt === "LOCK_CONFLICT") { process.stderr.write("ERROR codex_core::session: thread-store conflict: thread 01a012c6-a26b-70a1-a759-156e691aa507 already has an active writer\nError: thread/resume: thread/resume failed (code -32600)\n"); process.exit(1); }
if (fakePrompt === "BAD_LINES") { process.stdout.write("bad\nbad\nbad\n"); await Bun.sleep(20); process.exit(2); }
if (fakePrompt === "GIANT_HALF") { process.stdout.write("x".repeat(4096)); await Bun.sleep(20); process.exit(2); }
if (fakePrompt === "EOF") { send({ type: "thread.started", thread_id: native }); process.stderr.write("secret-stderr-" + "S".repeat(2000)); process.exit(7); }
// 真 codex 起进程到吐第一行要一两秒（读配置 / 鉴权）：SILENT_LONG 模拟这段静默，用户在这时点停
if (fakePrompt === "SILENT_LONG") { await Bun.sleep(30_000); process.exit(0); }
send({ type: "thread.started", thread_id: native }); send({ type: "turn.started" });
if (fakePrompt.startsWith("MODEL_REFRESH_")) {
  const stamp = fakePrompt === "MODEL_REFRESH_FAILED" ? "824334" : "429334";
  process.stderr.write("2026-12-29T13:48:30." + stamp + "Z ERROR codex_models_manager::manager: failed to refresh available models: request timed out\r\n");
  if (fakePrompt === "MODEL_REFRESH_FAILED") {
    send({ type: "turn.failed", error: { message: "real failure" } });
    process.exit(1);
  }
  if (fakePrompt === "MODEL_REFRESH_AUTH") process.stderr.write("Credentials have expired\n");
}
if (fakePrompt === "STDERR_RACE_FAILED") {
  process.stderr.write(stdinHint + "\r\nCredentials have expired: race without sleep\n");
  send({ type: "turn.failed", error: { message: "race" } });
  process.exit(1);
}
if (fakePrompt === "AUTH_STDERR_COMPLETED" || fakePrompt === "RATE_LIMIT_ERROR") {
  process.stderr.write("Credentials have expired: retrying with a refreshed credential\n");
  await Bun.sleep(30);
  if (fakePrompt === "RATE_LIMIT_ERROR") {
    send({ type: "error", message: "unexpected status 429" });
    send({ type: "turn.failed" });
    process.exit(1);
  }
  send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
  process.exit(0);
}
// 真 codex 0.162 实录：stdin 不是终端时 stderr 先说一句 Reading additional input…；config.toml 里有不认识的键时
// 连发两条 item.type=error 的警告（非致命，本轮照常继续）。_DIE = 本轮跑到一半被外部 SIGTERM（exit 143）
if (fakePrompt === "CONFIG_WARNING" || fakePrompt === "CONFIG_WARNING_DIE") {
  process.stderr.write("Reading additional input from stdin...\n"); await Bun.sleep(30);
  const warning = "Codex is ignoring 1 unrecognized configuration settings. Check for typos or deprecated settings.\n  user (/fake/config.toml): `sandbox_workspace_write.model` is ignored.";
  send({ type: "item.completed", item: { id: "item_0", type: "error", message: warning } }); send({ type: "item.completed", item: { id: "item_1", type: "error", message: warning } });
  send({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: "working" } });
  if (fakePrompt === "CONFIG_WARNING_DIE") { await Bun.sleep(20); process.exit(143); }
  send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }); process.exit(0);
}
// 20261230-dan0 的拒单行（命令已替换）：微秒含 429。stderr 先写，适配器在答复后、终态前才处理。
if (fakePrompt.startsWith("TOOL_REJECTED_STDERR_") || fakePrompt === "MISC_STDERR_COMPLETED") {
  process.stderr.write(stdinHint + "\r\n");
  const stamp = fakePrompt === "MISC_STDERR_COMPLETED" ? "2026-12-06T15:35:32.327447Z" : "2026-12-29T16:07:10.429671Z";
  if (fakePrompt === "TOOL_REJECTED_STDERR_LONG") {
    process.stderr.write(stamp + " ERROR codex_core::tools::router: error=exec_command failed: " + "x".repeat(128 * 1024));
    process.stderr.write(" auth expired HTTP 429\nelapsed=429 ms\n");
  }
  process.stderr.write(stamp + " ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: \"Rejected(\\\"`/bin/zsh -lc … ownward-vault-observation.XXXXXXXX …` rejected: rm -f style commands are not permitted. Use a safer approach\\\")\" }\n");
  if (fakePrompt === "MISC_STDERR_COMPLETED") process.stderr.write("custom diagnostic warning from codex\n");
  if (fakePrompt === "TOOL_REJECTED_STDERR_LIMIT") process.stderr.write("HTTP 429 Too Many Requests\n");
  send({ type: "item.completed", item: { id: "item_done", type: "agent_message", text: "调研已完成" } });
  if (fakePrompt === "TOOL_REJECTED_STDERR_FAILED") {
    send({ type: "turn.failed", error: { message: "boom" } });
    process.exit(1);
  }
  send({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }); process.exit(0);
}
if (fakePrompt === "LONG") { await Bun.sleep(30_000); process.exit(0); }
if (fakePrompt === "CHILD_HANG") { const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }); send({ type: "item.completed", item: { id: "child", type: "agent_message", text: `child:${child.pid}` } }); await Bun.sleep(30_000); process.exit(0); }
if (fakePrompt === "ONE_BAD") process.stdout.write("bad\n");
if (fakePrompt === "CHUNKED") { const line = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "chunked" } }) + "\n"; process.stdout.write(line.slice(0, 9)); await Bun.sleep(5); process.stdout.write(line.slice(9)); }
else if (fakePrompt === "MCP_IMAGES") {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3 * 1024 * 1024)]).toString("base64");
  send({ type: "item.completed", item: { id: "mcp-image", type: "mcp_tool_call", server: "image-server", tool: "render", arguments: { prompt: "fixture" }, result: { content: [{ type: "text", text: "before" }, { type: "image", data: png, mimeType: "image/png" }, { type: "text", text: "after" }] } } });
}
else if (fakePrompt === "MCP_MULTI_IMAGES") {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const images = Array.from({ length: 8 }, (_, index) => ({ type: "image", data: Buffer.concat([signature, Buffer.alloc(1024 * 1024 - signature.length, index + 1)]).toString("base64"), mimeType: "image/png" }));
  send({ type: "item.completed", item: { id: "mcp-multi-image", type: "mcp_tool_call", server: "image-server", tool: "render-many", result: { content: [{ type: "text", text: "before" }, ...images, { type: "text", text: "after" }] } } });
}
else if (fakePrompt === "MCP_IMAGE_OVERFLOW") {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const size = 1152 * 1024;
  const images = Array.from({ length: 8 }, (_, index) => ({ type: "image", data: Buffer.concat([signature, Buffer.alloc(size - signature.length, index + 1)]).toString("base64"), mimeType: "image/png" }));
  send({ type: "item.completed", item: { id: "mcp-overflow", type: "mcp_tool_call", server: "image-server", tool: "overflow", result: { content: images } } });
}
else {
  send({ type: "item.started", item: { id: "message-1", type: "agent_message", text: "par" } });
  send({ type: "item.updated", item: { id: "message-1", type: "agent_message", text: "partial" } });
  send({ type: "item.completed", item: { id: "cmd", type: "command_execution", command: "echo ok", status: "completed" } });
  send({ type: "item.completed", item: { id: "file", type: "file_change", changes: [{ path: "x", kind: "update" }] } });
  send({ type: "item.completed", item: { id: "web", type: "web_search", query: "ownward" } });
  const canary=/OWNWARD_(?:CANARY|RESUME)_[0-9a-f-]+/.exec(fakePrompt)?.[0];send({ type: "item.completed", item: { id: "message-1", type: "agent_message", text: canary??`reply:${fakePrompt}|args:${args.join("|")}|home:${process.env.CODEX_HOME || "default"}|access:${args.slice(0, optionEnd).includes("--dangerously-bypass-approvals-and-sandbox") ? "full" : "workspace"}|pid:${process.pid}` } });
}
if (fakePrompt === "TURN_FAILED") send({ type: "turn.failed", error: { message: "fake failed" } });
else send({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 } });
// 终态帧已经发出、进程还没退：adapter 的 finally 要等它，这段就是「日志上不忙、Provider 还攥着」的窗口
if (fakePrompt === "LINGER_AFTER_DONE") await Bun.sleep(400);

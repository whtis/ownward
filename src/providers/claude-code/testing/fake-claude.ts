import { appendFileSync, existsSync, writeFileSync } from "fs";
export {};
if (process.env.NODE_ENV !== "test" || process.env.OWNWARD_CLAUDE_FAKE !== "1") throw new Error("fake Claude CLI 需要显式 test 双门");
const args = process.argv.slice(2);
// 模拟 commander：不认识的旗标即刻报错退出；认识但缺值的旗标报 argument missing——与真 CLI 行为一致（probe 靠 stderr 文本区分）
if(process.env.FAKE_CLAUDE_PERMISSION_PROMPT_TOOL==="0"&&args.includes("--permission-prompt-tool")){console.error("error: unknown option '--permission-prompt-tool'");process.exit(1);}
{const ppIdx=args.indexOf("--permission-prompt-tool");if(ppIdx>=0&&(ppIdx===args.length-1||args[ppIdx+1].startsWith("-"))){console.error("error: option '--permission-prompt-tool <tool>' argument missing");process.exit(1);}}
if(args.includes("--help")){const delay=Number(process.env.FAKE_CLAUDE_HELP_DELAY_MS||0);if(delay>0)await Bun.sleep(delay);const failOnce=process.env.FAKE_CLAUDE_HELP_FAIL_ONCE;if(failOnce&&!existsSync(failOnce)){writeFileSync(failOnce,"1");console.error("fake help failed once");process.exit(9);}if(process.env.FAKE_CLAUDE_HELP_FAIL==="1"){console.error("fake help failed");process.exit(9);}console.log(process.env.FAKE_CLAUDE_EFFORT==="0"?"fake help":"fake help --effort <level>");process.exit(0);}
// claude -p 文本模式（后台决策 llmJson 走它）：FAKE_CLAUDE_PRINT_EXIT=<退出码> 时把 FAKE_CLAUDE_PRINT_STDOUT / _STDERR
// 原样吐出后退出，模拟限额 / 登录过期这类整轮失败（生产原话见 src/llm.test.ts）
if(args[0]==="-p"&&process.env.FAKE_CLAUDE_PRINT_EXIT){if(process.env.FAKE_CLAUDE_PRINT_RECORD)appendFileSync(process.env.FAKE_CLAUDE_PRINT_RECORD,JSON.stringify(args.slice(0,4))+"\n");process.stdout.write(process.env.FAKE_CLAUDE_PRINT_STDOUT||"");process.stderr.write(process.env.FAKE_CLAUDE_PRINT_STDERR||"");process.exit(Number(process.env.FAKE_CLAUDE_PRINT_EXIT));}
if(process.env.FAKE_CLAUDE_SPAWN_RECORD)appendFileSync(process.env.FAKE_CLAUDE_SPAWN_RECORD,JSON.stringify(args)+"\n");
// 真 CLI 的 --fork-session：从 --resume 的会话读上下文、换一个新 session id。FAKE_CLAUDE_FORK_IGNORED=1 模拟旗标没生效
const forked = args.includes("--fork-session") && process.env.FAKE_CLAUDE_FORK_IGNORED !== "1";
const sessionId = forked ? `forked-${process.pid}` : process.env.FAKE_CLAUDE_SESSION_ID || `fake-session-${process.pid}`;
let initialized = false;
let waiting: "approval" | "long" | "long-noack" | null = null;
const write = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
function init() {
  if (initialized) return; initialized = true;
  write({ type: "system", subtype: "init", session_id: sessionId, model: "fake-claude", slash_commands: ["compact", "new"] });
}
function complete(text = "done") {
  write({ type: "stream_event", event: { delta: { type: "text_delta", text } } });
  write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 1 }, content: [{ type: "text", text }, { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "/tmp/example" } }] } });
  write({ type: "result", is_error: false, usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 1 }, modelUsage: { "fake-claude": { inputTokens: 5, outputTokens: 1, contextWindow: 1_000_000 }, "fake-haiku": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 } } });
}
/** 带费用 / 时长 / 按模型拆分的 result（不放进 complete()：ONE_BAD 那条用例的 stdout 缓冲上限只有 1KB） */
function completeWithCost(text: string) {
  write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 4, output_tokens: 1 }, content: [{ type: "text", text }] } });
  // 真 CLI（2.1.319 实测）：modelUsage / total_cost_usd 是进程累计，model_usage_since_last_result 是这条 result 的增量；
  // 这里故意让累计值比增量大，适配器取错就断言得出来
  write({ type: "result", is_error: false, usage: { input_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 4, output_tokens: 1 }, total_cost_usd: 0.5, duration_ms: 1234, duration_api_ms: 1000, num_turns: 2,
    modelUsage: { "fake-claude": { inputTokens: 30, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 0, costUSD: 0.4, contextWindow: 1_000_000 }, "fake-haiku": { inputTokens: 10, outputTokens: 10, costUSD: 0.1, contextWindow: 200_000 } },
    model_usage_since_last_result: { "fake-claude": { inputTokens: 3, outputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 0, costUSD: 0.04, contextWindow: 1_000_000 }, "fake-haiku": { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01, contextWindow: 200_000 } } });
}
function completeWithUsage(text: string, usage: Record<string, number>) {
  write({ type: "assistant", message: { model: "fake-claude", usage, content: [{ type: "text", text }] } });
  // 真 CLI 的 result 帧按模型报 modelUsage.contextWindow（主循环 1M，子代理 haiku 200k）——adapter 取最大值往下传
  // 老 CLI 形状：没有 model_usage_since_last_result，适配器退回 modelUsage / total_cost_usd
  write({ type: "result", is_error: false, usage, total_cost_usd: 0.002, modelUsage: { "fake-claude": { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0, cacheReadInputTokens: usage.cache_read_input_tokens ?? 0, cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0, costUSD: 0.002, contextWindow: 1_000_000 }, "fake-haiku": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 } } });
}
function onFrame(frame: any) {
  if (frame?.type === "user") {
    init(); const content = frame.message?.content; const text = Array.isArray(content) ? content.filter((v: any) => v?.type === "text").map((v: any) => v.text).join("\n") : ""; const imageCount = Array.isArray(content) ? content.filter((v: any) => v?.type === "image").length : 0;
    if (text === "MALFORMED") { process.stdout.write("{not-json\n{still-bad\n[broken\n"); return; }
    if (text === "ONE_BAD") { process.stdout.write("not-json\n"); complete("after-bad-line"); return; }
    if (text === "GIANT_HALF") { process.stdout.write("x".repeat(4096)); return; }
    // 真 CLI 在 --include-partial-messages 下刷的整条 SSE 流：只有 text_delta 会被消费，
    // 其余（thinking_delta / content_block_stop / message_stop…）是预期内忽略的高频帧
    if (text === "PARTIAL_FRAMES") { for (let i = 0; i < 25; i++) write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "t" } } }); write({ type: "stream_event", event: { type: "message_stop" } }); complete("partial-done"); return; }
    if (text === "MULTI_DELTA") { write({ type: "stream_event", event: { delta: { type: "text_delta", text: "a" } } }); write({ type: "stream_event", event: { delta: { type: "text_delta", text: "b" } } }); write({ type: "stream_event", event: { delta: { type: "text_delta", text: "c" } } }); completeWithUsage("abc", { input_tokens: 1, output_tokens: 1 }); return; }
    // 慢流：text_delta 在完整 assistant 帧到来之前就应提前 flush 到前端，不能白屏干等到整条完成
    if (text === "SLOW_DELTA") {
      write({ type: "stream_event", event: { type: "message_start", message: { id: "msg-slow", model: "codex/gpt-6.1-sol", usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 } } } });
      write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "first-" } } });
      setTimeout(() => {
        write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "second" } } });
        write({ type: "assistant", message: { id: "msg-slow", model: "codex/gpt-6.1-sol", usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 }, content: [{ type: "text", text: "first-second" }] } });
        write({ type: "stream_event", event: { type: "message_delta", usage: { input_tokens: 12000, cache_read_input_tokens: 198000, cache_creation_input_tokens: 0, output_tokens: 45 } } });
        write({ type: "stream_event", event: { type: "message_stop" } });
        write({ type: "result", is_error: false, usage: { input_tokens: 12000, cache_read_input_tokens: 198000, output_tokens: 45 }, modelUsage: { "codex/gpt-6.1-sol": { inputTokens: 12000, cacheReadInputTokens: 198000, outputTokens: 45, contextWindow: 500_000 } } });
      }, 220);
      return;
    }
    if (text === "NOTICES") { write({ type: "system", subtype: "status", status: "compacting" }); write({ type: "system", subtype: "status", compact_result: "failed", compact_error: "compact boom" }); write({ type: "system", subtype: "status", compact_result: "success" }); write({ type: "system", subtype: "status", status: "some_future_status" }); write({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "rate limit exceeded" }] } }); write({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "authentication token expired" }] } }); write({ type: "assistant", isSidechain: true, message: { model: "fake", content: [{ type: "text", text: "hidden" }] } }); write({ type: "user", message: { content: [{ type: "tool_result", is_error: true, content: "tool failed" }] } }); complete("notice-done"); return; }
    if (text === "LARGE_TOOL_IMAGE") {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(3 * 1024 * 1024)]).toString("base64");
      write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "large-image", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] }] } });
      complete("large-image-done"); return;
    }
    if (text === "MULTI_TOOL_IMAGES") {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const images = Array.from({ length: 8 }, (_, index) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.concat([signature, Buffer.alloc(1024 * 1024 - signature.length, index + 1)]).toString("base64") } }));
      write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "multi-image", content: images }] } });
      complete("multi-image-done"); return;
    }
    if (text === "TOOL_IMAGE_OVERFLOW") {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const size = 1152 * 1024;
      const images = Array.from({ length: 8 }, (_, index) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.concat([signature, Buffer.alloc(size - signature.length, index + 1)]).toString("base64") } }));
      write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "overflow", content: images }] } });
      complete("overflow-done"); return;
    }
    if (text === "ERROR_TOOL_IMAGES") {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const small = Buffer.concat([signature, Buffer.alloc(1024, 1)]).toString("base64"), large = Buffer.concat([signature, Buffer.alloc(3 * 1024 * 1024, 2)]).toString("base64");
      write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "error-images", is_error: true, content: [{ type: "text", text: "boom-visible" }, { type: "image", source: { type: "base64", media_type: "image/png", data: small } }, { type: "image", source: { type: "base64", media_type: "image/png", data: large } }] }] } });
      complete("error-images-done"); return;
    }
    if (text === "TOOL_RESULTS") {
      write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "thinking", thinking: "let me look" }, { type: "tool_use", id: "tu-1", name: "Bash", input: { command: "ls" } }] } });
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      write({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", content: [{ type: "text", text: "file-a\nfile-b" }] }, { type: "tool_result", tool_use_id: "tu-x", is_error: true, content: "boom" }, { type: "tool_result", tool_use_id: "tu-2", content: "x".repeat(5_000) }, { type: "tool_result", tool_use_id: "tu-3", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: png } }] }] } });
      complete("tools-done"); return;
    }
    // 验证类命令：tu-v1 测试失败（真 CLI 的失败结果以 Exit code N 开头）、tu-v2 管道吞掉退出码、tu-v3 类型检查通过、tu-v4 不是验证命令、
    // tu-v5 转后台（立刻回「已转后台」，不是结果）、tu-v6 被拦没跑、tu-v7 超时没跑完、tu-v8 只是读 verify.sh
    if (text === "VERIFY_RESULTS") {
      write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, output_tokens: 1 }, content: [
        { type: "tool_use", id: "tu-v1", name: "Bash", input: { command: "bun test $PWD/src/a.test.ts" } },
        { type: "tool_use", id: "tu-v2", name: "Bash", input: { command: "./verify.sh 2>&1 | tail -20" } },
        { type: "tool_use", id: "tu-v3", name: "Bash", input: { command: "bunx tsc --noEmit -p ." } },
        { type: "tool_use", id: "tu-v4", name: "Bash", input: { command: "ls" } },
        { type: "tool_use", id: "tu-v5", name: "Bash", input: { command: "./verify.sh", run_in_background: true } },
        { type: "tool_use", id: "tu-v6", name: "Bash", input: { command: "bun test" } },
        { type: "tool_use", id: "tu-v7", name: "Bash", input: { command: "go test ./..." } },
        { type: "tool_use", id: "tu-v8", name: "Bash", input: { command: "cat ./verify.sh" } }] } });
      write({ type: "user", message: { content: [
        { type: "tool_result", tool_use_id: "tu-v1", is_error: true, content: "Exit code 1\n1 fail" },
        { type: "tool_result", tool_use_id: "tu-v2", content: "VERIFY: FAIL" },
        { type: "tool_result", tool_use_id: "tu-v3", content: "" },
        { type: "tool_result", tool_use_id: "tu-v4", content: "a" },
        { type: "tool_result", tool_use_id: "tu-v5", content: "Command running in background with ID: b1. Output is being written to: /tmp/b1.output" },
        { type: "tool_result", tool_use_id: "tu-v6", is_error: true, content: "<tool_use_error>Blocked by approval policy</tool_use_error>" },
        { type: "tool_result", tool_use_id: "tu-v7", is_error: true, content: [{ type: "text", text: "Exit code 143\nCommand timed out after 2m 0s" }] },
        { type: "tool_result", tool_use_id: "tu-v8", content: "#!/bin/bash" }] } });
      complete("verify-done"); return;
    }
    if (text === "QUESTION") { waiting = "approval"; write({ type: "control_request", request_id: "approval-1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question: "Which way?", options: [{ label: "Left" }, { label: "Right" }] }] } } }); return; }
    if (text === "STDERR_EXIT") { process.stderr.write("S".repeat(50_000)); process.exit(9); return; }
    if (text === "COST_USAGE") { completeWithCost("cost"); return; }
    // 有增量键、但各桶都没报 costUSD：费用留空，不许退回进程累计的 total_cost_usd
    if (text === "COST_NO_BUCKET") { write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "nb" }] } }); write({ type: "result", is_error: false, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.9, model_usage_since_last_result: { "fake-claude": { inputTokens: 1, outputTokens: 1 } } }); return; }
    if (text === "ZERO_USAGE") { completeWithUsage("zero", { input_tokens: 0, output_tokens: 0 }); return; }
    if (text === "CHUNKED") { const line = JSON.stringify({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: "chunked" }] } }) + "\n"; process.stdout.write(line.slice(0, 17)); setTimeout(() => { process.stdout.write(line.slice(17)); write({ type: "result", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }); }, 5); return; }
    if (text === "EOF") { process.exit(7); return; }
    if (text === "RESULT_THEN_LINGER") { complete(`linger:pid:${process.pid}`); setTimeout(() => process.exit(0), 250); return; }
    if (text === "APPROVAL") { waiting = "approval"; write({ type: "control_request", request_id: "approval-1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "git push" } } }); return; }
    // 后台子代理（2026-10-08 真 CLI 抓帧）：task_started + background_tasks_changed → 主线程 result；
    // 子代理跑完 → task_notification + background_tasks_changed[] → 独立的汇报伪 turn（init + result(origin.runId)）
    if (text === "BG_AGENT" || text === "BG_AGENT_COST" || text === "BG_AGENT_SILENT" || text === "BG_AGENT_HANG" || text === "BG_AGENT_SLOW_REPORT" || text === "BG_BASH" || text === "BG_SERVER") {
      // BG_BASH：后台 Bash（2026-10-25 真 CLI 抓帧）与子代理同一套帧，只是 task_type=local_bash
      const runId = `bg-run-${text}`, task = { task_id: "agent-1", run_id: runId, task_type: text === "BG_BASH" || text === "BG_SERVER" ? "local_bash" : "local_agent", description: "fake subagent" };
      write({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
      write({ type: "system", subtype: "task_started", ...task, tool_use_id: "toolu_agent", is_backgrounded: true, spawn_depth: 1 });
      write({ type: "system", subtype: "task_started", task_id: "inner-bash", run_id: "inner-run", task_type: "local_bash", owned_by_subagent: true, is_backgrounded: false });
      // BG_SERVER：后台 Bash 起了个常驻进程（预览服务器），永远不汇报；孙进程 pid 写进 FAKE_CLAUDE_CHILD_PID 供断言
      if (text === "BG_SERVER") { const child = Bun.spawn(["sh", "-c", "sleep 60"], { stdout: "ignore", stderr: "ignore" }); if (process.env.FAKE_CLAUDE_CHILD_PID) writeFileSync(process.env.FAKE_CLAUDE_CHILD_PID, String(child.pid)); }
      // BG_AGENT_COST：同一个 CLI 进程先后两条 result，形状照真 CLI 2.1.319（2026-11-06 两条 user 帧实测）：
      // usage 按条；modelUsage / total_cost_usd 进程累计；model_usage_since_last_result 是这一条的增量
      const costly = text === "BG_AGENT_COST";
      if (costly) {
        write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 1 }, content: [{ type: "text", text: `launched:pid:${process.pid}` }] } });
        write({ type: "result", is_error: false, usage: { input_tokens: 1, cache_read_input_tokens: 10, output_tokens: 1 }, total_cost_usd: 0.01, modelUsage: { "fake-claude": { inputTokens: 1, cacheReadInputTokens: 10, outputTokens: 1, costUSD: 0.01, contextWindow: 1_000_000 } }, model_usage_since_last_result: { "fake-claude": { inputTokens: 1, cacheReadInputTokens: 10, outputTokens: 1, costUSD: 0.01 } } });
      } else completeWithUsage(`launched:pid:${process.pid}`, { input_tokens: 1, output_tokens: 1 });
      if (text === "BG_AGENT_HANG" || text === "BG_SERVER") return;
      setTimeout(() => {
        if (text === "BG_AGENT_SILENT") { write({ type: "system", subtype: "background_tasks_changed", tasks: [] }); return; }
        write({ type: "system", subtype: "task_notification", task_id: "inner-bash", run_id: "inner-run", status: "completed", summary: "inner" });
        write({ type: "system", subtype: "task_notification", task_id: "agent-1", run_id: runId, tool_use_id: "toolu_agent", status: "completed", summary: "fake subagent" });
        write({ type: "system", subtype: "background_tasks_changed", tasks: [] });
        initialized = false; init();
        write({ type: "assistant", message: { model: "fake-claude", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: `report:PONG:pid:${process.pid}` }] } });
        const finish = () => write({ type: "result", subtype: "success", is_error: false, origin: { kind: "task-notification", producer: "session-task", runId }, ...(costly ? {
          usage: { input_tokens: 2, cache_read_input_tokens: 20, output_tokens: 3 }, total_cost_usd: 0.04,
          modelUsage: { "fake-claude": { inputTokens: 3, cacheReadInputTokens: 30, outputTokens: 4, costUSD: 0.04, contextWindow: 1_000_000 } },
          model_usage_since_last_result: { "fake-claude": { inputTokens: 2, cacheReadInputTokens: 20, outputTokens: 3, costUSD: 0.03 } } } : { usage: { input_tokens: 1, output_tokens: 1 } }) });
        // 汇报伪 turn 里主线程接着跑一个长时间静默的工具（真 CLI 里 verify.sh 一跑一分多钟不出帧）
        if (text === "BG_AGENT_SLOW_REPORT") setTimeout(finish, Number(process.env.FAKE_CLAUDE_SLOW_REPORT_MS ?? 600)); else finish();
      }, 300);
      return;
    }
    // 本轮自己起的后台 shell 在本轮内跑完：通知不该标成「上一轮」
    if (text === "BG_BASH_IN_TURN") { write({ type: "system", subtype: "task_started", task_id: "bash-own", run_id: "bash-own-run", task_type: "local_bash", is_backgrounded: true }); write({ type: "system", subtype: "task_notification", task_id: "bash-own", run_id: "bash-own-run", status: "completed", summary: "own bash" }); complete("bash-done"); return; }
    if (text === "LONG") { waiting = "long"; return; }
    if (text === "NO_ACK_LONG") { waiting = "long-noack"; return; }
    const canary=/OWNWARD_(?:CANARY|RESUME)_[0-9a-f-]+/.exec(text)?.[0];complete(canary??`reply:${text};images:${imageCount};pid:${process.pid};envleak:${process.env.CLAUDE_CODE_SECRET_SHOULD_CLEAR || process.env.CODEBUDDY_SECRET_SHOULD_CLEAR || "none"};args:${args.join("|")}`); return;
  }
  // 真实 Claude Code CLI 收到 can_use_tool 的 control_response 后不回 ack，直接继续执行（2.1.267/2.1.270 实测）；
  // 这里曾经回显 ack，导致契约测试全绿而生产里每次审批都 PROVIDER_NO_ACK
  if (frame?.type === "control_response" && waiting === "approval") { waiting = null; complete(`approval:${frame.response?.response?.behavior}`); return; }
  if (frame?.type === "control_request" && frame.request?.subtype === "interrupt" && waiting === "long") {
    waiting = null; write({ type: "control_response", response: { subtype: "success", request_id: frame.request_id } }); write({ type: "result", is_error: true, subtype: "interrupted", usage: { input_tokens: 1, output_tokens: 0 } });
  }
}

const reader = Bun.stdin.stream().getReader(), decoder = new TextDecoder(); let buffer = "";
// 真 CLI resume 时的时序（2026-08-31 线上抓帧）：先补发上一轮遗留的后台任务通知，并为这条通知
// 单独走一个伪 turn —— init + result(origin.kind="task-notification")，之后才是本轮自己的 init
if (process.env.FAKE_CLAUDE_STALE_TASK === "1") {
  write({ type: "system", subtype: "task_notification", task_id: "bg-1", tool_use_id: "toolu_bg", status: "stopped", output_file: "", summary: "No completion record was found for this background shell command from the previous session." });
  init(); write({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", origin: { kind: "task-notification" }, usage: { input_tokens: 0, output_tokens: 0 } }); initialized = false;
}
init(); // 覆盖 CLI 在首条 user frame 前先发 init 的真实时序。
while (true) {
  const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true }); let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1); if (line.trim()) onFrame(JSON.parse(line)); }
}

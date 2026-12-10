#!/usr/bin/env bun
// 模拟 `agy acp` stdio JSON-RPC 2.0 行为，仅供隔离单测与契约测试使用（不打外网、不读宿主机凭据）。
export {};
if (process.env.OWNWARD_AGY_FAKE !== "1") {
  console.error("fake-agy requires OWNWARD_AGY_FAKE=1");
  process.exit(2);
}

const args = process.argv.slice(2);
if (args[0] !== "acp") {
  console.error(`unexpected subcommand: ${args.join(" ")}`);
  process.exit(2);
}

const skipPerms = args.includes("--dangerously-skip-permissions");
let sessionCounter = 0;
let permCounter = 0;
let abortLoopSession: string | null = null;
let currentModel = "gemini-4-carbon";
let currentEffort = "medium";
let currentMode = "default";
let activePromptId: number | string | null = null;
let cancelCurrent = false;
let resumedInProc = false;
let lastMcpServers: any[] = [];
const permissionWaiters = new Map<string, (optionId: string) => void>();

const send = (obj: Record<string, unknown>) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

function configOptions() {
  return [
    {
      id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
      options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      ],
    },
    {
      id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode,
      options: [{ value: "default", name: "Default" }, { value: "accept-edits", name: "Accept edits" }],
    },
  ];
}

async function handlePrompt(id: number | string, sessionId: string, prompt: any[]) {
  activePromptId = id;
  cancelCurrent = false;
  const textBlock = prompt.find((b) => b?.type === "text");
  const text = String(textBlock?.text ?? "");
  const imageCount = prompt.filter((b) => b?.type === "image").length;
  const envLeak = Object.keys(process.env).some((k) => k.startsWith("ANTIGRAVITY_")) ? "leaked" : "none";

  // Release canary 兼容：回显首行精确 nonce
  const canaryMatch = text.match(/Reply exactly (OWNWARD_(?:CANARY|RESUME)_[A-Za-z0-9-]+)\./);
  if (canaryMatch) {
    const nonce = canaryMatch[1]!;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: nonce } } } });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 12 } } });
    activePromptId = null;
    return;
  }

  if (text.includes("AUTH_FAIL")) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
    activePromptId = null;
    return;
  }

  if (text.includes("PENDING_QUESTION_IMG_FAIL")) {
    send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Images can't answer the agent's pending question; reply in text" } });
    activePromptId = null;
    return;
  }

  if (text.includes("EMIT_BAD_JSON")) {
    process.stdout.write("not-json-1\nnot-json-2\nnot-json-3\n");
    return;
  }

  if (text.includes("SLOW_STREAM")) {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "starting..." } } } });
    for (let i = 0; i < 100; i++) {
      if (cancelCurrent) {
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: { inputTokens: 12, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 13 } } });
        activePromptId = null;
        return;
      }
      await Bun.sleep(20);
    }
  }

  const askAbortLoop = text.includes("ASK_PERM_ABORT_LOOP") || (abortLoopSession === sessionId && text.includes("【系统提示】"));
  const askAbortCmd = text.includes("ASK_PERM_ABORT_CMD");
  const askAbortExtMcp = text.includes("ASK_PERM_ABORT_EXT_MCP");
  const askLazyOwnwardMcp = text.includes("ASK_PERM_LAZY_OWNWARD_MCP");
  const askLazyUnnamedMcp = text.includes("ASK_PERM_LAZY_OWNWARD_UNNAMED");
  const askLazyExtMcp = text.includes("ASK_PERM_LAZY_EXT_MCP");
  const askPerm = text.includes("ASK_PERM_CMD") || text.includes("ASK_PERM_EXT_MCP") || askAbortCmd || askAbortExtMcp || askAbortLoop || askLazyOwnwardMcp || askLazyUnnamedMcp || askLazyExtMcp;
  if (text.includes("ASK_PERM_ABORT_LOOP")) abortLoopSession = sessionId;

  if (askPerm && !skipPerms) {
    const extMcp = text.includes("ASK_PERM_EXT_MCP") || askAbortExtMcp;
    const abortOnDeny = askAbortCmd || askAbortExtMcp || askAbortLoop;
    const cmd = text.includes("VERIFY_PASS") ? "bun test src/a.test.ts" : "git push origin main";
    const toolName = askLazyUnnamedMcp
      ? undefined
      : (askLazyOwnwardMcp || askLazyExtMcp)
        ? "call_mcp_tool"
        : extMcp ? "mcp_agy-fast_fast_batch_search" : "run_command";
    // 真实 agy ACP 在懒加载 call_mcp_tool 时会携带 kind="execute"
    const toolKind = (askLazyOwnwardMcp || askLazyUnnamedMcp || askLazyExtMcp) ? "execute" : extMcp ? "other" : "execute";
    const toolArgs = (askLazyOwnwardMcp || askLazyUnnamedMcp)
      ? { ServerName: "ownward", ToolName: "dispatch_task", Arguments: { role: "owner-internal", instruction: "检查远程客户端方案" } }
      : askLazyExtMcp
        ? { ServerName: "agy-fast_fast", ToolName: "batch_search", Arguments: { queries: [{ type: "glob", pattern: "*" }] } }
        : extMcp ? { queries: [{ type: "glob", pattern: "*" }], toolSummary: "Search" } : { CommandLine: cmd };
    const seq = ++permCounter;
    const rpcId = String(seq);
    const callId = `call_${seq}`;
    send({
      jsonrpc: "2.0", method: "session/update",
      params: {
        sessionId,
        update: askLazyUnnamedMcp
          ? { sessionUpdate: "tool_call", toolCallId: callId, kind: toolKind, status: "pending", rawInput: toolArgs }
          : { sessionUpdate: "tool_call", toolCallId: callId, name: toolName, kind: toolKind, status: "pending", args: toolArgs },
      },
    });
    // 复刻真 agy acp：Server -> Client 请求的 id 为字符串 "1"、"2"...
    const decision = await new Promise<string>((resolve) => {
      permissionWaiters.set(rpcId, resolve);
      send({
        jsonrpc: "2.0", id: rpcId, method: "session/request_permission",
        params: {
          sessionId,
          toolCall: askLazyUnnamedMcp
            ? { toolCallId: callId, kind: toolKind }
            : { toolCallId: callId, name: toolName, kind: toolKind, args: toolArgs },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
    });
    if (decision === "allow") {
      send({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update", toolCallId: callId, name: toolName, kind: toolKind, status: "completed",
            args: toolArgs, rawOutput: { output: "1 pass\n", exit_code: 0 },
          },
        },
      });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "approved-ok" } } } });
    } else {
      send({
        jsonrpc: "2.0", method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update", toolCallId: callId, name: toolName, kind: toolKind, status: "failed",
            args: toolArgs, rawOutput: { error: { message: "denied by user" }, exit_code: 1 },
          },
        },
      });
      if (!abortOnDeny) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "denied-handled" } } } });
      }
    }
  } else {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking-step" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "usage_update", used: 1200, size: 1048576 } } });
    const mcpSuffix = lastMcpServers.length ? `|mcp:${lastMcpServers.map((s: any) => s?.name || "?").join(",")}` : "";
    const reply = `reply:${text}|model:${currentModel}|effort:${currentEffort}|images:${imageCount}|bypass:${skipPerms}|envleak:${envLeak}|pid:${process.pid}|resumed:${resumedInProc}|argv:${args.join(",")}${mcpSuffix}`;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
  }

  send({
    jsonrpc: "2.0", id,
    result: {
      stopReason: "end_turn",
      usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, cachedWriteTokens: 10, thoughtTokens: 5, totalTokens: 180 },
    },
  });
  activePromptId = null;
}

const reader = (Bun.stdin.stream() as ReadableStream<Uint8Array>).getReader();
const decoder = new TextDecoder();
let buf = "";
while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += decoder.decode(value, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    // Permission response from client (string id "1")
    if (msg.id !== undefined && msg.method === undefined) {
      const w = permissionWaiters.get(String(msg.id));
      if (w) {
        permissionWaiters.delete(String(msg.id));
        w(String(msg.result?.outcome?.optionId ?? "deny"));
      }
      continue;
    }
    if (msg.method === "session/cancel") {
      cancelCurrent = true;
      continue;
    }
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, agentInfo: { name: "Fake Agy ACP", version: "1.5.17" } } });
      continue;
    }
    if (msg.method === "session/new") {
      sessionCounter++;
      lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      const sessionId = process.env.FAKE_AGY_SESSION_ID || `native-agy-${sessionCounter}`;
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, models: { currentModelId: "gemini-4-carbon-medium" }, configOptions: configOptions() } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }, { name: "plan" }] } } });
      continue;
    }
    if (msg.method === "session/resume") {
      resumedInProc = true;
      lastMcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      const sessionId = String(msg.params?.sessionId ?? "");
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, models: { currentModelId: "gemini-4-carbon-medium" }, configOptions: configOptions() } });
      continue;
    }
    if (msg.method === "session/set_mode") {
      currentMode = String(msg.params?.modeId ?? "default");
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      continue;
    }
    if (msg.method === "session/set_config_option") {
      if (msg.params?.configId === "model") currentModel = String(msg.params.value);
      if (msg.params?.configId === "thought_level") currentEffort = String(msg.params.value);
      send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptions() } });
      continue;
    }
    if (msg.method === "session/set_model") {
      currentModel = String(msg.params?.modelId ?? currentModel);
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      continue;
    }
    if (msg.method === "session/prompt") {
      void handlePrompt(msg.id, String(msg.params?.sessionId ?? ""), Array.isArray(msg.params?.prompt) ? msg.params.prompt : []);
      continue;
    }
  }
}

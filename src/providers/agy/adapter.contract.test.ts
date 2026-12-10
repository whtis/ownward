import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { RunnerClient } from "../../runner/client.ts";
import { stageRunnerAttachment } from "../../runner/attachments.ts";
import { auditRunnerBlobs, RunnerEventJournal } from "../../runner/journals.ts";
import { RunnerServer } from "../../runner/server.ts";
import { AgyRunnerProvider, extractAgyEditedPaths, type AgyProviderOptions } from "./adapter.ts";
import { AGY_EFFORTS, AGY_PROVIDER_CAPABILITIES, agyApprovalRequestId, buildAgyAcpArgs, normalizeAgyToolCall, parseAgyOptions } from "./protocol.ts";
import { judgeToolUse } from "../../approval-policy.ts";
import { wrapRoleContext } from "../../role-context.ts";

const roots: string[] = [], providers: AgyRunnerProvider[] = [];
afterEach(async () => {
  for (const p of providers.splice(0)) await p.close();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
const root = () => { const v = mkdtempSync(join(tmpdir(), "ownward-agy-provider-")); roots.push(v); return v; };
const command = [process.execPath, join(import.meta.dir, "testing", "fake-agy.ts")];
const baseOptions = { access: "standard" as const, extraDirs: [] as string[], model: "gemini-3.8-flash", effort: "low" as const };
const startBody = (id: string, text: string, sessionId = `session-${id}`, options = baseOptions) => ({
  commandId: id, kind: "start-run", runId: `run-${id}`, sessionId, providerId: "agy",
  input: JSON.stringify({ text, cwd: tmpdir(), images: [], options }),
});

async function fixture(providerOptions: AgyProviderOptions = {}, envOverride: Record<string, string> = {}) {
  const data = root();
  const provider = new AgyRunnerProvider(command, {
    ...process.env,
    NODE_ENV: "test",
    OWNWARD_AGY_FAKE: "1",
    FAKE_AGY_SESSION_ID: "native-agy-1",
    ANTIGRAVITY_CONVERSATION_ID: "should-not-leak",
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
    ...envOverride,
  }, { dataRoot: data, ...providerOptions });
  providers.push(provider);
  const server = new RunnerServer(data, (id) => { if (id !== "agy") throw new Error("unregistered"); return provider; });
  server.start();
  const client = new RunnerClient(data);
  return { data, provider, server, client };
}

async function waitEvent(client: RunnerClient, commandId: string, type: string, timeout = 3_000): Promise<any[]> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const e = (await client.queryCommand(commandId)).body.events as any[];
    if (e.some((x) => x.type === type)) return e;
    await Bun.sleep(5);
  }
  throw new Error(`timeout ${commandId} ${type}`);
}
async function waitTerminal(client: RunnerClient, commandId: string, timeout = 3_000): Promise<any[]> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const events = (await client.queryCommand(commandId)).body.events as any[];
    if (events.some((e) => ["completed", "failed", "interrupted", "unknown-outcome"].includes(e.type))) return events;
    await Bun.sleep(10);
  }
  throw new Error(`timeout waiting ${commandId}`);
}
const payloads = (data: string, events: any[]) => {
  const journal = new RunnerEventJournal(data);
  return events.filter((e) => e.payloadRef).map((e) => JSON.parse(journal.readPayload(e)!));
};

describe("Antigravity (agy acp) Runner Provider contract", () => {
  test("capability 声明、options 固定键序与工具名归一化接入 Kernel 审批策略", () => {
    expect([...AGY_PROVIDER_CAPABILITIES]).toEqual([
      "stream", "resume", "interrupt", "approval", "images", "tools", "add-dir", "set-access", "set-options", "new-session", "model", "effort",
    ]);
    for (const eff of AGY_EFFORTS) expect(parseAgyOptions({ access: "standard", extraDirs: [], effort: eff })).toMatchObject({ effort: eff });
    expect(buildAgyAcpArgs(["agy"], { access: "bypass", extraDirs: ["/tmp/x"] })).toEqual(["agy", "acp", "--dangerously-skip-permissions", "--add-dir", "/tmp/x"]);

    // 归一化后可直接通过 approval-policy.ts 的自动放行与高危拦截
    const safeCmd = normalizeAgyToolCall("run_command", { CommandLine: "bun test" }, "execute");
    expect(safeCmd.toolName).toBe("Bash");
    expect(judgeToolUse(safeCmd.toolName, safeCmd.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("allow");

    const mainPush = normalizeAgyToolCall("run_command", { CommandLine: "git push origin main" }, "execute");
    expect(judgeToolUse(mainPush.toolName, mainPush.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("ask");

    const editInside = normalizeAgyToolCall("edit_file", { Path: "/repo/src/a.ts" });
    expect(judgeToolUse(editInside.toolName, editInside.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("allow");

    const editOutside = normalizeAgyToolCall("write_file", { Path: "/etc/hosts" });
    expect(judgeToolUse(editOutside.toolName, editOutside.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("ask");

    const askQ = normalizeAgyToolCall("ask_question", { questions: [{ question: "选哪个？", options: ["(Recommended) A", "B"] }] });
    expect(askQ.approvalPayload).toEqual({ kind: "question", question: "选哪个？", options: ["A", "B"] });

    // agy ACP 下自有 MCP 工具以单下划线 mcp_ownward_<tool> 出现，归一化为 mcp__ownward__<tool> 后策略自动放行
    const ownwardTool = normalizeAgyToolCall("mcp_ownward_list_roles", { toolSummary: "List active roles" });
    expect(ownwardTool.toolName).toBe("mcp__ownward__list_roles");
    expect(ownwardTool.approvalPayload).toEqual({ kind: "tool", toolName: "mcp__ownward__list_roles", input: { toolSummary: "List active roles" } });
    expect(judgeToolUse(ownwardTool.toolName, ownwardTool.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("allow");

    // 其他第三方 MCP 工具与空后缀不误判为 Ownward 自有工具（即使 kind="execute" 也不误判成 Bash）
    const thirdPartyMcp = normalizeAgyToolCall("mcp_agy-fast_fast_batch_search", { toolSummary: "Code search" }, "execute");
    expect(thirdPartyMcp.toolName).toBe("mcp_agy-fast_fast_batch_search");
    expect(judgeToolUse(thirdPartyMcp.toolName, thirdPartyMcp.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("ask");
    expect(normalizeAgyToolCall("mcp_ownward_", {}, "execute").toolName).toBe("mcp_ownward_");
    expect(normalizeAgyToolCall("mcp_ownward_dispatch_task", { role: "owner-internal" }, "execute").toolName).toBe("mcp__ownward__dispatch_task");

    // 懒加载代理 call_mcp_tool（重启复用会话后 agy ACP 带 kind="execute"）：
    // Ownward MCP 必须解包为 mcp__ownward__<tool> 并自动放行，绝不误判为 Bash；第三方 MCP 保持非 ownward 前缀并由策略/noShell 拦截
    const lazyOwnward = normalizeAgyToolCall(
      "call_mcp_tool",
      { ServerName: "ownward", ToolName: "dispatch_task", Arguments: { role: "owner-internal", instruction: "查方案" } },
      "execute",
    );
    expect(lazyOwnward.toolName).toBe("mcp__ownward__dispatch_task");
    expect(lazyOwnward.input).toEqual({ role: "owner-internal", instruction: "查方案" });
    expect(lazyOwnward.approvalPayload).toEqual({ kind: "tool", toolName: "mcp__ownward__dispatch_task", input: { role: "owner-internal", instruction: "查方案" } });
    expect(judgeToolUse(lazyOwnward.toolName, lazyOwnward.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("allow");

    const lazyThirdParty = normalizeAgyToolCall(
      "call_mcp_tool",
      { ServerName: "agy-fast_fast", ToolName: "batch_search", Arguments: { queries: [] } },
      "execute",
    );
    expect(lazyThirdParty.toolName).toBe("mcp__agy-fast_fast__batch_search");
    expect(judgeToolUse(lazyThirdParty.toolName, lazyThirdParty.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("ask");

    const lazyMalformed = normalizeAgyToolCall("call_mcp_tool", { ServerName: "ownward", ToolName: "../evil" }, "execute");
    expect(lazyMalformed.toolName).toBe("call_mcp_tool");
    expect(judgeToolUse(lazyMalformed.toolName, lazyMalformed.input, { roots: ["/repo"], protectedBranches: ["main"] }).decision).toBe("ask");

    // ACP 省略 toolCall.name 仅带 rawInput({ ServerName, ToolName, Arguments }) 或用 ownward/<tool> 命名时同样准确识别；
    // 混入 CommandLine 等非 call_mcp_tool 字段则严禁放宽，仍按 Bash 处理
    expect(normalizeAgyToolCall(undefined, { ServerName: "ownward", ToolName: "dispatch_task", Arguments: { role: "owner-internal" } }, "execute")).toMatchObject({
      toolName: "mcp__ownward__dispatch_task",
      input: { role: "owner-internal" },
    });
    expect(normalizeAgyToolCall("ownward/dispatch_task", { role: "owner-internal" }, "execute").toolName).toBe("mcp__ownward__dispatch_task");
    expect(normalizeAgyToolCall("mcp(ownward/dispatch_task)", { role: "owner-internal" }, "execute").toolName).toBe("mcp__ownward__dispatch_task");
    expect(normalizeAgyToolCall(undefined, { ServerName: "ownward", ToolName: "dispatch_task", CommandLine: "rm -rf /" }, "execute").toolName).toBe("Bash");
  });

  test("extractAgyEditedPaths：精准提取 Edit/Write 与 agy-fast apply_edits 真实落盘路径（含 bestEffort 部分成功，跳过 dryRun 与失败）", () => {
    expect(extractAgyEditedPaths("Edit", { file_path: "src/a.ts" }, "ok", false)).toEqual(["src/a.ts"]);
    expect(extractAgyEditedPaths("Edit", { file_path: "src/a.ts" }, "not found", true)).toEqual([]);
    expect(extractAgyEditedPaths("mcp_agy-fast_fast_apply_edits", { edits: [{ path: "a.ts" }, { path: "b.ts" }], dryRun: true }, "", false)).toEqual([]);
    expect(extractAgyEditedPaths("mcp_agy-fast_fast_apply_edits", { edits: [{ path: "a.ts" }, { path: "b.ts" }, { path: "a.ts" }] }, "Applied edits to 2 file(s)", false)).toEqual(["a.ts", "b.ts"]);
    const partialOut = "Partial edit applied (2/3 file(s) written; 1 file(s) failed):\n\nFailed:\n- web/src/c.ts hunk #1: not found\n\nApplied:\n- src/a.ts: updated (1 match)\n- src/b.ts: updated (2 matches)";
    expect(extractAgyEditedPaths("mcp_agy-fast_fast_apply_edits", { edits: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "web/src/c.ts" }] }, partialOut, true)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  test("agyApprovalRequestId 绑定 runId 且始终满足 Runner ID 约束", () => {
    const idRe = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
    expect(agyApprovalRequestId("run-1", 1)).toBe("run-1:1");
    expect(agyApprovalRequestId("run-2", "1")).toBe("run-2:1");
    expect(agyApprovalRequestId("run-1", 1)).not.toBe(agyApprovalRequestId("run-2", 1));
    const weird = agyApprovalRequestId("run-x", "bad id / with spaces & " + "a".repeat(200));
    expect(idRe.test(weird)).toBe(true);
    expect(weird.startsWith("run-x:")).toBe(true);
    expect(agyApprovalRequestId("run-x", "bad id / with spaces & " + "a".repeat(200))).toBe(weird);
  });

  test("read-history 剥离 <USER_REQUEST> 包装与角色记忆信封", async () => {
    const home = root();
    const logDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-123", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const wrapped = wrapRoleContext({ id: "owner-x", name: "Owner", projects: ["x"] }, "secret role memory") + "真正的问题";
    writeFileSync(join(logDir, "transcript.jsonl"), [
      JSON.stringify({
        step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-11-26T04:05:52Z",
        content: `<USER_REQUEST>\n${wrapped}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>`,
      }),
      JSON.stringify({
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-26T04:05:55Z",
        content: "真正的回答",
        tool_calls: [{ name: "ask_question", args: { questions: JSON.stringify([{ question: "确认吗？", options: ["(Recommended) 确认", "稍后"] }]) } }],
      }),
    ].join("\n") + "\n");
    const provider = new AgyRunnerProvider(command, { ...process.env, HOME: home });
    providers.push(provider);
    expect(await provider.readHistory({ nativeRef: "conv-123" })).toEqual([
      { role: "user", text: "真正的问题", ts: "2026-11-26T04:05:52Z" },
      { role: "assistant", text: "真正的回答", ts: "2026-11-26T04:05:55Z" },
      {
        role: "tool",
        name: "AskUserQuestion",
        text: "确认吗？\n  - 确认（推荐）\n  - 稍后",
        askUser: {
          id: "tx-ask-1-0",
          questions: [{ id: "q1", question: "确认吗？", options: [{ label: "确认", description: "", recommended: true }, { label: "稍后", description: "" }] }],
        },
        ts: "2026-11-26T04:05:55Z",
      },
    ]);
    expect((await provider.readHistory({ nativeRef: "missing" }))[0]).toMatchObject({ role: "system", name: "history" });

    // compact transcript.jsonl 标了 truncated_fields:["content"] 时，自动从同目录 transcript_full.jsonl 取回完整超长正文
    const fullDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-full", ".system_generated", "logs");
    mkdirSync(fullDir, { recursive: true });
    const fullAnswer = `${"长核查正文。".repeat(1100)}尾部完整保留`;
    writeFileSync(join(fullDir, "transcript.jsonl"), JSON.stringify({
      step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T07:40:39Z",
      content: "长核查正文。\n<truncated 5000 bytes>\n尾部完整保留",
      truncated_fields: ["content"],
    }) + "\n");
    writeFileSync(join(fullDir, "transcript_full.jsonl"), JSON.stringify({
      step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T07:40:39Z",
      content: fullAnswer,
    }) + "\n");
    expect(await provider.readHistory({ nativeRef: "conv-full" })).toEqual([
      { role: "assistant", text: fullAnswer, ts: "2026-12-01T07:40:39Z" },
    ]);
  });


  test("start 产出流式事件、剥离 ANTIGRAVITY_* 环境变量、精确分离 request/turn usage", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", startBody("s1", "hello"));
      const events = await waitTerminal(client, "s1");
      expect(events.at(-1)?.type).toBe("completed");
      expect(events.find((e) => e.type === "session-updated")?.nativeRef).toBe("native-agy-1");
      const ps = payloads(data, events);
      const msg = ps.find((p) => p.role === "assistant" && Array.isArray(p.thinking) && typeof p.text === "string" && p.text.startsWith("reply:hello"));
      expect(msg).toBeDefined();
      expect(msg.text).toContain("model:gemini-3.8-flash|effort:low");
      expect(msg.text).toContain("envleak:none");
      expect(msg.thinking).toEqual(["thinking-step"]);

      const reqUsage = ps.find((p) => p.scope === "request");
      expect(reqUsage).toMatchObject({ scope: "request", contextTokens: 1200, inputTokens: 1200, outputTokens: 0 });
      const turnUsage = ps.find((p) => p.scope === "turn");
      expect(turnUsage).toMatchObject({
        scope: "turn",
        inputTokens: 160, // 100 + 50 + 10
        directInputTokens: 100,
        cacheReadTokens: 50,
        cacheCreateTokens: 10,
        outputTokens: 20,
        reasoningOutputTokens: 5,
        contextWindow: 1048576,
      });
    } finally { client.close(); server.stop(); }
  });

  test("noShell 会话在本机默认放行命令时仍拒绝原生命令，保留模型和 MCP", async () => {
    const home = root(), cli = join(home, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    const original = JSON.stringify({ model: "custom", toolPermission: "always-proceed", permissions: { allow: ["command(*)", "write_file(*)", "mcp(ownward/*)"] } });
    writeFileSync(join(cli, "settings.json"), original);
    const { data, server, client } = await fixture({}, { HOME: home });
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      const start = startBody("guarded", "ASK_PERM_CMD", "guarded");
      const input = JSON.parse(start.input);
      input.options.access = "bypass";
      await client.request("submit", { ...start, input: JSON.stringify(input) });
      const events = await waitTerminal(client, "guarded");
      expect(events.at(-1)?.type).toBe("completed");
      expect(events.some((e) => e.type === "approval-requested")).toBe(false);
      expect(JSON.stringify(payloads(data, events))).toContain("denied-handled");
      const tmp = join(data, "runner", "tmp"), dirs = readdirSync(tmp);
      expect(dirs).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(tmp, dirs[0], "settings.json"), "utf8"))).toMatchObject({
        model: "custom", toolPermission: "strict", permissions: { allow: ["mcp(ownward/*)"], ask: ["command(*)", "write_file(*)"] },
      });
      expect(readFileSync(join(cli, "settings.json"), "utf8")).toBe(original);
    } finally { client.close(); server.stop(); }
  });
  test("双向权限审批（string 类型 JSON-RPC id）支持批准并产出结构化测试验证结论，以及拒绝分支", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", startBody("perm-allow", "ASK_PERM_CMD VERIFY_PASS", "s-perm-1"));
      const waiting = await waitEvent(client, "perm-allow", "approval-requested");
      const reqEvent = waiting.find((e) => e.type === "approval-requested")!;
      expect(reqEvent.approvalRequestId).toBe("run-perm-allow:1");
      await client.request("approval-response", {
        commandId: "approve-1", runId: "run-perm-allow", sessionId: "s-perm-1", providerId: "agy",
        approvalRequestId: "run-perm-allow:1", input: JSON.stringify({ targetRunId: "run-perm-allow", response: "allow" }),
      });
      const done = await waitTerminal(client, "perm-allow");
      expect(done.at(-1)?.type).toBe("completed");
      const ps = payloads(data, done);
      expect(ps.some((p) => p.role === "verification" && p.results?.[0]?.ok === true)).toBe(true);
      expect(ps.some((p) => p.role === "assistant" && p.text === "approved-ok")).toBe(true);

      await client.request("submit", startBody("perm-deny", "ASK_PERM_CMD", "s-perm-2"));
      const denyWaiting = await waitEvent(client, "perm-deny", "approval-requested");
      expect(denyWaiting.find((e) => e.type === "approval-requested")?.approvalRequestId).toBe("run-perm-deny:1");
      await client.request("approval-response", {
        commandId: "deny-1", runId: "run-perm-deny", sessionId: "s-perm-2", providerId: "agy",
        approvalRequestId: "run-perm-deny:1", input: JSON.stringify({ targetRunId: "run-perm-deny", response: "deny", message: "不允许推主干" }),
      });
      const denied = await waitTerminal(client, "perm-deny");
      expect(denied.at(-1)?.type).toBe("completed");
      expect(payloads(data, denied).some((p) => p.role === "tool" && p.error === true)).toBe(true);
    } finally { client.close(); server.stop(); }
  });

  test("图片 blob 投递、session/cancel 单轮中断、set-options 与 new-session", async () => {
    const { data, server, client } = await fixture();
    try {
      const blob = stageRunnerAttachment(data, Buffer.alloc(1024, 3).toString("base64"));
      const imgCmd = startBody("img-1", "check-img", "s-img") as any;
      imgCmd.input = JSON.stringify({ text: "check-img", cwd: tmpdir(), images: [{ mediaType: "image/png", blob }], options: baseOptions });
      await client.request("submit", imgCmd);
      const imgEvents = await waitTerminal(client, "img-1");
      expect(JSON.stringify(payloads(data, imgEvents))).toContain("images:1");
      expect(auditRunnerBlobs(data).referenced).toContain(blob.ref);

      // set-options 切模型与深度
      await client.request("submit", { commandId: "opt-1", kind: "set-options", runId: "opt-1", sessionId: "s-img", providerId: "agy", input: JSON.stringify({ model: "gemini-4-carbon", effort: "high" }) });
      expect((await waitTerminal(client, "opt-1")).at(-1)?.type).toBe("completed");
      await client.request("submit", { commandId: "send-2", kind: "send-input", runId: "run-send-2", sessionId: "s-img", providerId: "agy", input: JSON.stringify({ text: "after-opt", images: [] }) });
      const sendEvents = await waitTerminal(client, "send-2");
      expect(JSON.stringify(payloads(data, sendEvents))).toContain("model:gemini-4-carbon|effort:high");

      // session/cancel 中断
      await client.request("submit", { commandId: "slow-1", kind: "send-input", runId: "run-slow-1", sessionId: "s-img", providerId: "agy", input: JSON.stringify({ text: "SLOW_STREAM", images: [] }) });
      await waitEvent(client, "slow-1", "delta");
      await client.request("interrupt", { commandId: "int-1", runId: "run-slow-1", sessionId: "s-img", providerId: "agy" });
      expect((await waitTerminal(client, "slow-1")).at(-1)).toMatchObject({ type: "interrupted", reason: "user_interrupt" });

      // new-session 清空 nativeRef
      await client.request("submit", { commandId: "new-1", kind: "new-session", runId: "new-1", sessionId: "s-img", providerId: "agy", input: "{}" });
      const newEvents = await waitTerminal(client, "new-1");
      expect(payloads(data, newEvents)).toContainEqual({ nativeRef: null });
    } finally { client.close(); server.stop(); }
  });

  test("认证错误归类为 auth_expired，连续非法 JSON 触发协议错误失败", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", startBody("auth-1", "AUTH_FAIL", "s-auth"));
      const authEvents = await waitTerminal(client, "auth-1");
      expect(authEvents.at(-1)).toMatchObject({ type: "failed", reason: "provider_result_error" });
      expect(payloads(data, authEvents)).toContainEqual(expect.objectContaining({ category: "auth_expired" }));

      await client.request("submit", startBody("pq-img-1", "PENDING_QUESTION_IMG_FAIL", "s-pq-img"));
      const pqImgEvents = await waitTerminal(client, "pq-img-1");
      expect(pqImgEvents.at(-1)).toMatchObject({ type: "failed", reason: "provider_result_error" });
      expect(payloads(data, pqImgEvents)).toContainEqual(expect.objectContaining({ category: "pending_question_text_only" }));

      await client.request("submit", startBody("bad-1", "EMIT_BAD_JSON", "s-bad"));
      const badEvents = await waitTerminal(client, "bad-1");
      expect(badEvents.at(-1)).toMatchObject({ type: "failed", reason: "provider_protocol_error" });
    } finally { client.close(); server.stop(); }
  });

  test("release-session：空闲时立即杀掉常驻 agy acp 并在后续续聊走新进程 session/resume；运行中延迟到本轮结束后断开", async () => {
    const { data, server, client } = await fixture();
    try {
      // 1) 空闲释放：首轮产生常驻进程 pid1
      await client.request("submit", startBody("rel-1", "turn-one", "s-rel"));
      const e1 = await waitTerminal(client, "rel-1");
      const text1 = payloads(data, e1).find((p) => p.role === "assistant")?.text as string;
      const pid1 = /pid:(\d+)/.exec(text1)?.[1];
      expect(pid1).toBeTruthy();
      expect(text1).toContain("resumed:false");

      const relIdle = await client.releaseSession({ sessionId: "s-rel", providerId: "agy" });
      expect(relIdle.kind).toBe("ok");
      expect(relIdle.body).toEqual({ released: true, deferred: false });

      // 释放后再续聊：必须冷起新进程（pid2 !== pid1）并走 session/resume（resumed:true）
      await client.request("submit", {
        commandId: "rel-2", kind: "resume-run", runId: "run-rel-2", sessionId: "s-rel", providerId: "agy",
        input: JSON.stringify({ text: "turn-two", cwd: tmpdir(), images: [], options: baseOptions, nativeRef: "native-agy-1" }),
      });
      const e2 = await waitTerminal(client, "rel-2");
      const text2 = payloads(data, e2).find((p) => p.role === "assistant")?.text as string;
      const pid2 = /pid:(\d+)/.exec(text2)?.[1];
      expect(pid2).toBeTruthy();
      expect(pid2).not.toBe(pid1);
      expect(text2).toContain("resumed:true");

      // 2) 运行中释放：不打断当前轮，返回 deferred:true，等本轮结束后自动断开进程
      await client.request("submit", {
        commandId: "rel-3", kind: "send-input", runId: "run-rel-3", sessionId: "s-rel", providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_CMD VERIFY_PASS", images: [] }),
      });
      const rel3Wait = await waitEvent(client, "rel-3", "approval-requested");
      expect(rel3Wait.find((e) => e.type === "approval-requested")?.approvalRequestId).toBe("run-rel-3:1");
      const relBusy = await client.releaseSession({ sessionId: "s-rel", providerId: "agy" });
      expect(relBusy.body).toEqual({ released: false, deferred: true });

      // 批准后当前轮正常完成
      await client.request("approval-response", {
        commandId: "rel-approve", runId: "run-rel-3", sessionId: "s-rel", providerId: "agy",
        approvalRequestId: "run-rel-3:1", input: JSON.stringify({ targetRunId: "run-rel-3", response: "allow" }),
      });
      expect((await waitTerminal(client, "rel-3")).at(-1)?.type).toBe("completed");

      // 下一轮冷起新进程后，新 AGY 子进程再次发出 JSON-RPC id="1" 的权限请求时，
      // approvalRequestId 必须带上新 runId（与上一轮 run-rel-3:1 隔离），不会撞号卡死
      await client.request("submit", {
        commandId: "rel-4", kind: "resume-run", runId: "run-rel-4", sessionId: "s-rel", providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_CMD turn-four", cwd: tmpdir(), images: [], options: baseOptions, nativeRef: "native-agy-1" }),
      });
      const rel4Wait = await waitEvent(client, "rel-4", "approval-requested");
      const rel4ReqId = rel4Wait.find((e) => e.type === "approval-requested")?.approvalRequestId;
      expect(rel4ReqId).toBe("run-rel-4:1");
      await client.request("approval-response", {
        commandId: "rel-4-approve", runId: "run-rel-4", sessionId: "s-rel", providerId: "agy",
        approvalRequestId: "run-rel-4:1", input: JSON.stringify({ targetRunId: "run-rel-4", response: "allow" }),
      });
      const e4 = await waitTerminal(client, "rel-4");
      expect(e4.at(-1)?.type).toBe("completed");
      expect(payloads(data, e4).some((p) => p.role === "assistant" && p.text === "approved-ok")).toBe(true);
      await client.request("submit", {
        commandId: "rel-5", kind: "send-input", runId: "run-rel-5", sessionId: "s-rel", providerId: "agy",
        input: JSON.stringify({ text: "turn-five", images: [] }),
      });
      const e5 = await waitTerminal(client, "rel-5");
      const text4 = payloads(data, e5).find((p) => p.role === "assistant")?.text as string;
      const pid3 = /pid:(\d+)/.exec(text4)?.[1];
      expect(pid3).toBeTruthy();
      expect(pid3).not.toBe(pid2);
      expect(text4).toContain("resumed:true");
    } finally { client.close(); server.stop(); }
  });

  test("/compact 那一轮（含带参数手动压缩）：不把压缩前的旧占用报成 request 级上下文，成功后发 compact_ok 让投影清零", async () => {
    const { data, server, client } = await fixture();
    try {
      await client.request("submit", startBody("compact-1", "/compact", "s-compact"));
      const events = await waitTerminal(client, "compact-1");
      expect(events.at(-1)?.type).toBe("completed");
      const ps = payloads(data, events);
      expect(ps.some((p) => p?.scope === "request")).toBe(false);
      expect(ps.some((p) => p?.category === "compact_ok")).toBe(true);

      await client.request("submit", startBody("compact-2", "/compact 保留关键结论", "s-compact-args"));
      const events2 = await waitTerminal(client, "compact-2");
      expect(events2.at(-1)?.type).toBe("completed");
      const ps2 = payloads(data, events2);
      expect(ps2.some((p) => p?.scope === "request")).toBe(false);
      expect(ps2.some((p) => p?.category === "compact_ok")).toBe(true);
    } finally { client.close(); server.stop(); }
  });

  test("空闲 TTL 到期自动回收常驻 agy acp，保留 nativeRef 供下一轮无感 session/resume，且预加载配置的 extraMcpServers", async () => {
    const { data, server, client, provider } = await fixture({
      idleTtlMs: 80,
      extraMcpServers: [{ name: "agy-fast", command: "node", args: ["/opt/agy-fast/mcp-server.mjs"], env: [] }],
    });
    try {
      await client.request("submit", startBody("ttl-1", "first", "s-ttl"));
      const e1 = await waitTerminal(client, "ttl-1");
      const text1 = payloads(data, e1).find((p) => p.role === "assistant")?.text as string;
      const pid1 = /pid:(\d+)/.exec(text1)?.[1];
      expect(pid1).toBeTruthy();
      expect(text1).toContain("resumed:false");
      expect(text1).toContain("|mcp:agy-fast");

      // 等超过 80ms 空闲 TTL，让常驻进程被回收
      for (let i = 0; i < 20 && provider.metrics.idleReaped < 1; i++) await Bun.sleep(20);
      expect(provider.metrics.idleReaped).toBe(1);

      // 直接发 send-input（无需显式 resume-run）：自动冷起新进程并走 session/resume + 重传 extraMcpServers
      await client.request("submit", {
        commandId: "ttl-2", kind: "send-input", runId: "run-ttl-2", sessionId: "s-ttl", providerId: "agy",
        input: JSON.stringify({ text: "second", images: [] }),
      });
      const e2 = await waitTerminal(client, "ttl-2");
      const text2 = payloads(data, e2).find((p) => p.role === "assistant")?.text as string;
      const pid2 = /pid:(\d+)/.exec(text2)?.[1];
      expect(pid2).toBeTruthy();
      expect(pid2).not.toBe(pid1);
      expect(text2).toContain("resumed:true");
      expect(text2).toContain("|mcp:agy-fast");
    } finally { client.close(); server.stop(); }
  });

  test("noShell 会话不注入外部 extraMcpServers、剥离非 ownward MCP 放行规则，并直接拒绝第三方 MCP 权限请求", async () => {
    const home = root(), cli = join(home, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "settings.json"), JSON.stringify({
      toolPermission: "always-proceed",
      permissions: { allow: ["mcp(ownward/*)", "mcp(agy-fast_fast/*)"] },
    }));
    const { data, server, client } = await fixture({
      extraMcpServers: [{ name: "agy-fast_fast", command: "node", args: ["/opt/agy-fast/mcp-server.mjs"], env: [] }],
    }, { HOME: home });
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded-mcp.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      await client.request("submit", startBody("guarded-mcp-1", "hello", "guarded-mcp"));
      const e1 = await waitTerminal(client, "guarded-mcp-1");
      const text1 = payloads(data, e1).find((p) => p.role === "assistant")?.text as string;
      expect(text1).toContain("|mcp:ownward");
      expect(text1).not.toContain("agy-fast_fast");

      const tmp = join(data, "runner", "tmp"), dirs = readdirSync(tmp);
      expect(dirs).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(tmp, dirs[0], "settings.json"), "utf8")).permissions.allow).toEqual(["mcp(ownward/*)"]);

      await client.request("submit", {
        commandId: "guarded-mcp-2", kind: "send-input", runId: "run-guarded-mcp-2", sessionId: "guarded-mcp", providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_EXT_MCP", images: [] }),
      });
      const e2 = await waitTerminal(client, "guarded-mcp-2");
      expect(e2.at(-1)?.type).toBe("completed");
      expect(e2.some((e) => e.type === "approval-requested")).toBe(false);
      expect(JSON.stringify(payloads(data, e2))).toContain("denied-handled");
    } finally { client.close(); server.stop(); }
  });

  test("noShell 会话在本机未配 permissions.allow 时也默认放行 mcp(ownward/*)，仍严拦命令与第三方 MCP", async () => {
    const home = root(), cli = join(home, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "settings.json"), JSON.stringify({ model: "custom" }));
    const { data, server, client } = await fixture({}, { HOME: home });
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded-default.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      await client.request("submit", startBody("guarded-default-1", "hello", "guarded-default"));
      const events = await waitTerminal(client, "guarded-default-1");
      expect(events.at(-1)?.type).toBe("completed");
      const tmp = join(data, "runner", "tmp"), dirs = readdirSync(tmp);
      expect(dirs).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(tmp, dirs[0], "settings.json"), "utf8"))).toMatchObject({
        toolPermission: "strict",
        permissions: { allow: ["mcp(ownward/*)"], ask: ["command(*)", "write_file(*)"] },
      });
    } finally { client.close(); server.stop(); }
  });

  test("noShell 会话被拒权后 agy 无正文立刻结束时，自动补发有界纠偏续跑并产出结论；持续撞限则透出 api_error", async () => {
    const { data, server, client } = await fixture();
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded-abort.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));
      writeFileSync(join(data, "agent-tools", "guarded-loop.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));

      // 1) Bash 被拒后 agy 立刻 end_turn 无正文 → adapter 补发纠偏 prompt，模型正常回话
      await client.request("submit", startBody("abort-cmd", "ASK_PERM_ABORT_CMD", "guarded-abort"));
      const e1 = await waitTerminal(client, "abort-cmd");
      expect(e1.at(-1)?.type).toBe("completed");
      expect(e1.some((e) => e.type === "approval-requested")).toBe(false);
      expect(e1.some((e) => e.type === "provider-notice")).toBe(false);
      const p1 = payloads(data, e1);
      expect(p1.some((p) => p.role === "tool" && p.error === true)).toBe(true);
      const recovered1 = p1.findLast((p) => p.role === "assistant" && typeof p.text === "string" && p.text.trim());
      expect(recovered1?.text).toContain("【系统提示】");
      expect(recovered1?.text).toContain("Bash");

      // 2) 第三方 MCP（agy-fast）被拒后 agy 立刻 end_turn 无正文 → 同样自动纠偏
      await client.request("submit", {
        commandId: "abort-mcp", kind: "send-input", runId: "run-abort-mcp", sessionId: "guarded-abort", providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_ABORT_EXT_MCP", images: [] }),
      });
      const e2 = await waitTerminal(client, "abort-mcp");
      expect(e2.at(-1)?.type).toBe("completed");
      expect(e2.some((e) => e.type === "provider-notice")).toBe(false);
      const recovered2 = payloads(data, e2).findLast((p) => p.role === "assistant" && typeof p.text === "string" && p.text.trim());
      expect(recovered2?.text).toContain("mcp_agy-fast_fast_batch_search");

      // 3) 纠偏达上限仍持续撞禁区且无正文 → 透出 api_error 指明被拦工具，避免吞成无结论
      await client.request("submit", startBody("abort-loop", "ASK_PERM_ABORT_LOOP", "guarded-loop"));
      const e3 = await waitTerminal(client, "abort-loop");
      expect(e3.at(-1)?.type).toBe("completed");
      const notices3 = payloads(data, e3.filter((e) => e.type === "provider-notice"));
      expect(notices3).toHaveLength(1);
      expect(notices3[0]).toMatchObject({ category: "api_error" });
      expect(String(notices3[0].message)).toContain("Bash");
      expect(String(notices3[0].message)).toContain("noShell");
    } finally { client.close(); server.stop(); }
  });

  test("noShell 会话复用后 agy 通过懒加载 call_mcp_tool(kind=execute) 调用 ownward MCP 正常送审批放行，第三方 MCP 仍直接拒权", async () => {
    const { data, server, client } = await fixture();
    try {
      mkdirSync(join(data, "agent-tools"), { recursive: true });
      writeFileSync(join(data, "agent-tools", "guarded-lazy.json"), JSON.stringify({ noShell: true, url: "http://127.0.0.1:4517/mcp/agent", token: "test" }));

      // 1) call_mcp_tool("ownward", "dispatch_task") 带 kind="execute"：不被误判为 Bash，正常发出 mcp__ownward__dispatch_task 审批并允许执行
      await client.request("submit", startBody("lazy-ownward", "ASK_PERM_LAZY_OWNWARD_MCP", "guarded-lazy"));
      const waiting1 = await waitEvent(client, "lazy-ownward", "approval-requested");
      const req1 = waiting1.find((e) => e.type === "approval-requested")!;
      expect(req1).toBeDefined();
      expect(payloads(data, [req1])[0]).toMatchObject({ kind: "tool", toolName: "mcp__ownward__dispatch_task" });
      await client.request("approval-response", {
        commandId: "lazy-ownward-allow",
        runId: "run-lazy-ownward",
        sessionId: "guarded-lazy",
        providerId: "agy",
        approvalRequestId: req1.approvalRequestId,
        input: JSON.stringify({ targetRunId: "run-lazy-ownward", response: "allow" }),
      });
      const done1 = await waitTerminal(client, "lazy-ownward");
      expect(done1.at(-1)?.type).toBe("completed");
      expect(JSON.stringify(payloads(data, done1))).toContain("approved-ok");

      // 2) ACP 帧省略 name（tool_call 仅带 rawInput，request_permission 仅带 toolCallId+kind=execute）：同样正确归为 mcp__ownward__dispatch_task
      await client.request("submit", {
        commandId: "lazy-unnamed",
        kind: "send-input",
        runId: "run-lazy-unnamed",
        sessionId: "guarded-lazy",
        providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_LAZY_OWNWARD_UNNAMED", images: [] }),
      });
      const waiting2 = await waitEvent(client, "lazy-unnamed", "approval-requested");
      const req2 = waiting2.find((e) => e.type === "approval-requested")!;
      expect(payloads(data, [req2])[0]).toMatchObject({ kind: "tool", toolName: "mcp__ownward__dispatch_task" });
      await client.request("approval-response", {
        commandId: "lazy-unnamed-allow",
        runId: "run-lazy-unnamed",
        sessionId: "guarded-lazy",
        providerId: "agy",
        approvalRequestId: req2.approvalRequestId,
        input: JSON.stringify({ targetRunId: "run-lazy-unnamed", response: "allow" }),
      });
      const doneUnnamed = await waitTerminal(client, "lazy-unnamed");
      expect(doneUnnamed.at(-1)?.type).toBe("completed");
      expect(JSON.stringify(payloads(data, doneUnnamed))).toContain("approved-ok");

      // 3) call_mcp_tool("agy-fast_fast", "batch_search") 带 kind="execute"：在 noShell 下仍直接拒绝，绝不放行
      await client.request("submit", {
        commandId: "lazy-ext",
        kind: "send-input",
        runId: "run-lazy-ext",
        sessionId: "guarded-lazy",
        providerId: "agy",
        input: JSON.stringify({ text: "ASK_PERM_LAZY_EXT_MCP", images: [] }),
      });
      const done2 = await waitTerminal(client, "lazy-ext");
      expect(done2.at(-1)?.type).toBe("completed");
      expect(done2.some((e) => e.type === "approval-requested")).toBe(false);
      expect(JSON.stringify(payloads(data, done2))).toContain("denied-handled");
    } finally { client.close(); server.stop(); }
  });
});

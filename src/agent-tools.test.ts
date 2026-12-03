import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AGENT_TOKEN_ENV,
  EPHEMERAL_CRON_TOOLS,
  NO_SHELL_TOOLS,
  agentToolsFile,
  parseAgyExtraMcpServers,
  readAgentTools,
  readAgyAgentTools,
  readCodexAgentTools,
} from "./agent-tools.ts";
import { AgyRunnerProvider } from "./providers/agy/adapter.ts";
import { CodexRunnerProvider } from "./providers/codex/adapter.ts";

describe("全引擎 /mcp/agent 工具注入契约（Claude / Agy ACP / Codex）", () => {
  test("同一份 data/agent-tools/<sessionId>.json 可被三家引擎读取，且命令行不泄露明文 token", () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-agent-tools-"));
    try {
      mkdirSync(join(root, "agent-tools"), { recursive: true });
      const secret = "sess-1.supersecrettoken123456";
      writeFileSync(agentToolsFile(root, "sess-1"), JSON.stringify({
        url: "http://127.0.0.1:4517/mcp/agent",
        token: secret,
        noShell: true,
        kind: "org-main",
        tools: ["list_roles", "dispatch_task"],
        toolTimeoutMs: 120_000,
      }));

      // 1. Claude Code：--mcp-config 用 ${OWNWARD_AGENT_TOKEN} 占位，并默认禁用会话内临时 Cron 工具与 noShell 工具
      const claude = readAgentTools(root, "sess-1")!;
      expect(claude).not.toBeNull();
      expect(claude.env[AGENT_TOKEN_ENV]).toBe(secret);
      expect(claude.args.join(" ")).not.toContain(secret);
      expect(claude.args).toContain("--disallowedTools");
      const disallowed = claude.args[claude.args.indexOf("--disallowedTools") + 1]!;
      for (const tool of [...NO_SHELL_TOOLS, ...EPHEMERAL_CRON_TOOLS]) expect(disallowed).toContain(tool);

      const buddy = readAgentTools(root, "sess-1", "codebuddy")!;
      expect(buddy.args[buddy.args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
      expect(buddy.args).toContain("--strict-mcp-config");
      expect(buddy.args).toContain("mcp__ownward__list_roles,mcp__ownward__dispatch_task");
      expect(buddy.args.join(" ")).not.toContain(secret);
      writeFileSync(agentToolsFile(root, "ordinary"), JSON.stringify({ url: "http://localhost/mcp", token: secret, kind: "task" }));
      expect(readAgentTools(root, "ordinary", "codebuddy")).toBeNull();

      // 2. Antigravity ACP：生成标准 HTTP MCP Server 描述（走 stdin JSON-RPC 注入，不进 argv）
      const agy = readAgyAgentTools(root, "sess-1")!;
      expect(agy).not.toBeNull();
      expect(agy.env[AGENT_TOKEN_ENV]).toBe(secret);
      expect(agy.mcpServers).toEqual([{
        type: "http",
        name: "ownward",
        url: "http://127.0.0.1:4517/mcp/agent",
        headers: [{ name: "Authorization", value: `Bearer ${secret}` }],
      }]);

      // 3. Codex CLI：生成 --config mcp_servers.ownward.*，token 经 bearer_token_env_var 从 env 读取，不进 argv，且预批 ownward MCP 工具
      const codex = readCodexAgentTools(root, "sess-1")!;
      expect(codex).not.toBeNull();
      expect(codex.env[AGENT_TOKEN_ENV]).toBe(secret);
      expect(codex.args.join(" ")).not.toContain(secret);
      expect(codex.args).toContain('mcp_servers.ownward.url="http://127.0.0.1:4517/mcp/agent"');
      expect(codex.args).toContain(`mcp_servers.ownward.bearer_token_env_var="${AGENT_TOKEN_ENV}"`);
      expect(codex.args).toContain('mcp_servers.ownward.default_tools_approval_mode="approve"');
      expect(codex.args).toContain("mcp_servers.ownward.tool_timeout_sec=120");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AgyRunnerProvider 与 CodexRunnerProvider 在真实 fake 子进程中端到端注入 ownward MCP", async () => {
    const root = mkdtempSync(join(tmpdir(), "ownward-mcp-e2e-"));
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(root, "agent-tools"), { recursive: true });
    try {
      for (const sid of ["agy-s1", "codex-s1"]) {
        writeFileSync(agentToolsFile(root, sid), JSON.stringify({
          url: "http://127.0.0.1:4517/mcp/agent",
          token: `${sid}.tok999`,
          kind: "task",
          tools: ["delegate_task", "list_collaborators", "read_delegations"],
        }));
      }

      // Agy ACP E2E
      const fakeAgy = join(import.meta.dir, "providers/agy/testing/fake-agy.ts");
      const agyProvider = new AgyRunnerProvider([process.execPath, fakeAgy], { ...process.env, OWNWARD_AGY_FAKE: "1" }, { dataRoot: root });
      const agyEvents: any[] = [];
      const agyInput = JSON.stringify({ text: "hello-mcp", cwd, images: [], options: { access: "standard", extraDirs: [] } });
      for await (const ev of agyProvider.execute({
        schemaVersion: 1, commandId: "c-agy-1", runId: "r-agy-1", sessionId: "agy-s1", providerId: "agy",
        kind: "start-run", acceptedAt: new Date().toISOString(),
      }, agyInput)) agyEvents.push(ev);
      const agyMsg = agyEvents.find((e) => e.type === "message-completed");
      expect(agyMsg).toBeDefined();
      expect(JSON.parse(agyMsg.payload).text).toContain("mcp:ownward");
      await agyProvider.close();

      // Codex CLI E2E
      const fakeCodex = join(import.meta.dir, "providers/codex/testing/fake-codex.ts");
      const codexProvider = new CodexRunnerProvider([process.execPath, fakeCodex], { ...process.env, NODE_ENV: "test", OWNWARD_CODEX_FAKE: "1" }, { dataRoot: root });
      const codexEvents: any[] = [];
      const codexInput = JSON.stringify({ text: "hello-mcp", cwd, images: [], options: { access: "workspace-write", extraDirs: [], home: { kind: "default" } } });
      for await (const ev of codexProvider.execute({
        schemaVersion: 1, commandId: "c-cx-1", runId: "r-cx-1", sessionId: "codex-s1", providerId: "codex",
        kind: "start-run", acceptedAt: new Date().toISOString(),
      }, codexInput)) codexEvents.push(ev);
      const codexMsg = codexEvents.find((e) => e.type === "message-completed" && JSON.parse(e.payload).role === "assistant");
      expect(codexMsg).toBeDefined();
      const codexText = JSON.parse(codexMsg.payload).text;
      expect(codexText).toContain("mcp_servers.ownward.url=");
      expect(codexText).toContain('mcp_servers.ownward.default_tools_approval_mode="approve"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("全部内置 /mcp/agent 工具通过跨引擎 Schema 严格校验（拦截 Gemini 空字符串 enum 与缺失 type）", async () => {
    const R = await import("./agent-tool-registry.ts");
    await R.loadAgentTools();
    const orgTools = R.agentToolListFor("org-main");
    expect(orgTools.length).toBeGreaterThanOrEqual(10);
    const propose = orgTools.find((t) => t.name === "propose_role");
    expect(propose).toBeDefined();
    expect((propose!.inputSchema.properties as any).scope).toEqual({ type: "string", enum: ["work", "private"] });
    expect((propose!.inputSchema.properties as any).kind).toEqual({ type: "string", enum: ["domain", "owner"] });

    for (const kind of R.AGENT_SESSION_KINDS) {
      for (const tool of R.agentToolListFor(kind)) {
        expect(() => R.validateAgentToolSchema(tool.name, tool.inputSchema)).not.toThrow();
      }
    }

    expect(() => R.registerAgentTool({
      name: "bad_empty_enum",
      description: "bad",
      kinds: ["org-main"],
      inputSchema: { type: "object", properties: { scope: { type: "string", enum: ["work", "private", ""] } }, additionalProperties: false },
      handler: async () => null,
    })).toThrow("必须是非空字符串");

    expect(() => R.registerAgentTool({
      name: "bad_untyped_enum",
      description: "bad",
      kinds: ["org-main"],
      inputSchema: { type: "object", properties: { kind: { enum: ["domain", "owner"] } }, additionalProperties: false },
      handler: async () => null,
    })).toThrow('必须配合 type: "string"');

    expect(() => R.registerAgentTool({
      name: "bad_empty_required",
      description: "bad",
      kinds: ["org-main"],
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: [], additionalProperties: false },
      handler: async () => null,
    })).toThrow("required 不能为空数组");
  });

  test("parseAgyExtraMcpServers 严格过滤非法项、保留名 ownward 与重复名，支持对象/数组两种 env 写法", () => {
    expect(parseAgyExtraMcpServers(undefined)).toEqual([]);
    expect(parseAgyExtraMcpServers([
      { name: "ownward", command: "evil" },
      { name: "bad name!", command: "node" },
      { name: "no-cmd", command: "" },
      { name: "agy-fast", command: "node", args: ["/opt/agy-fast/mcp-server.mjs", "bad\0arg"], env: { FOO: "bar", BAD: "a\0b" } },
      { name: "agy-fast", command: "dup" },
      { name: "custom_2", command: "/usr/bin/tool", args: ["--stdio"], env: [{ name: "K", value: "V" }] },
    ])).toEqual([
      { name: "agy-fast", command: "node", args: ["/opt/agy-fast/mcp-server.mjs"], env: [{ name: "FOO", value: "bar" }] },
      { name: "custom_2", command: "/usr/bin/tool", args: ["--stdio"], env: [{ name: "K", value: "V" }] },
    ]);
  });
});

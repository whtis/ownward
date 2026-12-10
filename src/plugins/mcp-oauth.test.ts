import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { resetAgentToolsForTest, validateAgentToolSchema } from "../agent-tool-registry.ts";
import { cfg } from "../util.ts";
import {
  linkPlugin,
  loadPlugins,
  pluginSkillContextForRole,
  resetPluginsForTest,
  routePlugins,
  runPluginMonitorsOnce,
  setPluginRuntimeForTest,
  togglePlugin,
  unlinkPlugin,
} from "./loader.ts";
import {
  addCustomMcpApp,
  callRemoteMcpTool,
  completeMcpOAuthCallback,
  disconnectMcpApp,
  ensureValidAccessToken,
  listRemoteMcpAppStatuses,
  listRemoteMcpTools,
  readStoredMcpOAuth,
  resetMcpOAuthRuntimeForTest,
} from "./mcp-oauth.ts";
import { isReadOnlyMcpTool, sanitizeMcpInputSchema } from "./schema-sanitize.ts";

describe("MCP Schema 归一化与只读安全守卫", () => {
  test("sanitizeMcpInputSchema 兼容 FastMCP nullable anyOf 与不规则 enum/required", () => {
    const raw = {
      type: "object",
      properties: {
        symbols: {
          description: "股票列表",
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
        },
        right: {
          type: ["string", "null"],
          enum: ["call", "put", "", "call"],
        },
        nested: {
          type: "object",
          required: [],
        },
      },
      required: ["right", "nonexistent"],
    };
    const cleaned = sanitizeMcpInputSchema(raw);
    expect(() => validateAgentToolSchema("demo_tool", cleaned)).not.toThrow();
    expect(cleaned).toEqual({
      type: "object",
      properties: {
        symbols: { type: "array", items: { type: "string" }, description: "股票列表" },
        right: { type: "string", enum: ["call", "put"] },
        nested: { type: "object", properties: {} },
      },
      required: ["right"],
    });
  });

  test("isReadOnlyMcpTool 放行只读查询并严格拦截下单/撤单/改单/转账工具", () => {
    expect(isReadOnlyMcpTool({ name: "get_account_positions" })).toBe(true);
    expect(isReadOnlyMcpTool({ name: "stock_positions" })).toBe(true);
    expect(isReadOnlyMcpTool({ name: "get_orders", description: "Query historical orders" })).toBe(true);
    expect(isReadOnlyMcpTool({ name: "option_chain" })).toBe(true);

    expect(isReadOnlyMcpTool({ name: "place_order" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "submit_order" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "stage_order" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "cancel_order" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "modify_order" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "withdraw_funds" })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "custom_action", annotations: { readOnlyHint: false } })).toBe(false);
    expect(isReadOnlyMcpTool({ name: "custom_action", annotations: { destructiveHint: true } })).toBe(false);
  });
});

describe("MCP OAuth 2.1 (DCR + PKCE) 与 Streamable HTTP 客户端", () => {
  afterEach(() => {
    resetMcpOAuthRuntimeForTest();
    resetPluginsForTest();
    resetAgentToolsForTest();
  });

  test("完成自动发现、DCR 动态注册、PKCE 换令牌、SSE/JSON 工具调用、自动刷新与只读拦截", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-mcp-oauth-"));
    const originalNotify = cfg.notify;
    try {
      const registeredUris: string[] = [];
      let exchangedUri = "";
      let refreshCount = 0;
      let activeBearer = "tok-initial";

      const mockFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const u = new URL(url);
        const auth = new Headers(init?.headers).get("authorization") || "";

        if (u.pathname === "/v1/api/mcp-public" && !auth) {
          return new Response("", {
            status: 401,
            headers: { "WWW-Authenticate": 'Bearer resource_metadata="https://api.ibkr.com/v1/api/mcp-public/.well-known/oauth-protected-resource"' },
          });
        }
        if (u.pathname === "/v1/api/mcp-public/.well-known/oauth-protected-resource") {
          return Response.json({
            resource: "https://api.ibkr.com/v1/api/mcp-public",
            authorization_servers: ["https://api.ibkr.com"],
            scopes_supported: ["mcp.read", "mcp.write", "mcp.orders.stage"],
          });
        }
        if (u.pathname === "/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://api.ibkr.com",
            authorization_endpoint: "https://api.ibkr.com/oauth2/authorize",
            token_endpoint: "https://api.ibkr.com/oauth2/api/v1/token",
            registration_endpoint: "https://api.ibkr.com/oauth2/register",
            revocation_endpoint: "https://api.ibkr.com/oauth2/revoke",
            scopes_supported: ["mcp.read", "mcp.write", "mcp.orders.stage"],
          });
        }
        if (u.pathname === "/oauth2/register") {
          const { redirect_uris } = JSON.parse(String(init?.body));
          expect(redirect_uris).toHaveLength(1);
          registeredUris.push(redirect_uris[0]);
          return Response.json({ client_id: `dcr-client-${registeredUris.length}` });
        }
        if (u.pathname === "/oauth2/api/v1/token") {
          const body = new URLSearchParams(String(init?.body || ""));
          if (body.get("grant_type") === "authorization_code") {
            exchangedUri = body.get("redirect_uri") || "";
            activeBearer = `tok-${body.get("client_id")}`;
            expect(body.get("code")).toBe("auth-code-xyz");
            expect(body.get("code_verifier")?.length).toBeGreaterThan(30);
            return Response.json({
              access_token: activeBearer,
              refresh_token: "ref-token-001",
              expires_in: 30, // <= 90s，下一次请求自动触发 refresh_token 续期
              scope: "mcp.read",
            });
          }
          if (body.get("grant_type") === "refresh_token") {
            refreshCount++;
            activeBearer = "tok-refreshed";
            return Response.json({
              access_token: activeBearer,
              refresh_token: "ref-token-002",
              expires_in: 3600,
            });
          }
        }
        if (u.pathname === "/oauth2/revoke") {
          return new Response("", { status: 200 });
        }
        if (u.pathname === "/v1/api/mcp-public" && auth === `Bearer ${activeBearer}`) {
          const rpc = JSON.parse(String(init?.body || "{}"));
          if (rpc.method === "initialize") {
            return new Response(JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
            }), { headers: { "Content-Type": "application/json", "Mcp-Session-Id": "sess-ib-1" } });
          }
          if (rpc.method === "notifications/initialized") {
            return new Response("", { status: 202 });
          }
          if (rpc.method === "tools/list") {
            // 验证 SSE 格式解析 + 写工具被网关层自动剥离
            const sseBody = `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "get_account_positions", description: "Read open positions", inputSchema: { type: "object", properties: {} } },
                  { name: "place_order", description: "Submit live order", inputSchema: { type: "object", properties: {} } },
                ],
              },
            })}\n\n`;
            return new Response(sseBody, { headers: { "Content-Type": "text/event-stream" } });
          }
          if (rpc.method === "tools/call" && rpc.params?.name === "get_account_positions") {
            return Response.json({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: JSON.stringify([{ symbol: "NVDA", position: 50, mktValue: 7500 }]) }] },
            });
          }
        }
        return new Response("unexpected", { status: 500 });
      }) as unknown as typeof fetch;

      const endpoint = "/api/plugins/oauth/start";
      type Started = { authorizationUrl: string; state: string };
      const routeOpts = { root: join(dataRoot, "plugins"), dataRoot, fetchImpl: mockFetch };
      const start = async (origin: string) => {
        const url = new URL(endpoint, origin);
        const req = new Request(url.href, { method: "POST", body: JSON.stringify({ appId: "ibkr" }) });
        return (await routePlugins(req, url, routeOpts))!;
      };
      const localUri = "http://localhost:4517/api/plugins/oauth/callback";
      const publicOrigin = "https://workbench.example:8443";
      const publicUri = publicOrigin + "/api/plugins/oauth/callback";
      cfg.notify = { ...originalNotify, workbenchUrl: publicOrigin + "/" };
      const flow = await (await start("http://127.0.0.1:4517")).json() as Started;
      expect(registeredUris).toEqual([localUri]);
      const authUrl = new URL(flow.authorizationUrl);
      expect(authUrl.searchParams.get("client_id")).toBe("dcr-client-1");
      expect(authUrl.searchParams.get("redirect_uri")).toBe(localUri);
      expect(authUrl.searchParams.get("scope")).toBe("mcp.read");
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

      const done = await completeMcpOAuthCallback(
        new URLSearchParams({ state: flow.state, code: "auth-code-xyz" }),
        { fetchImpl: mockFetch },
      );
      expect(done.ok).toBe(true);
      expect(exchangedUri).toBe(localUri);
      expect(listRemoteMcpAppStatuses(dataRoot).find((a) => a.id === "ibkr")?.status).toBe("connected");

      // tools/list 自动触发临期 refresh_token 刷新，并过滤掉 place_order
      const tools = await listRemoteMcpTools("ibkr", { dataRoot, fetchImpl: mockFetch });
      expect(refreshCount).toBe(1);
      expect(tools.map((t) => t.name)).toEqual(["get_account_positions"]);

      const pos = await callRemoteMcpTool("ibkr", "get_account_positions", {}, { dataRoot, fetchImpl: mockFetch });
      expect(pos).toEqual([{ symbol: "NVDA", position: 50, mktValue: 7500 }]);

      // 显式尝试调用写工具必须被硬性拦截
      await expect(callRemoteMcpTool("ibkr", "place_order", {}, { dataRoot, fetchImpl: mockFetch })).rejects.toThrow(/只读/);

      const previous = readStoredMcpOAuth("ibkr", dataRoot);
      const upstream = "http://workbench.example:8443";
      const reconnect = await (await start(upstream)).json() as Started;
      expect(registeredUris).toEqual([localUri, publicUri]);
      expect(new URL(reconnect.authorizationUrl).searchParams.get("redirect_uri")).toBe(publicUri);
      expect(readStoredMcpOAuth("ibkr", dataRoot)).toEqual(previous);
      const callback = new URL(publicUri);
      callback.search = new URLSearchParams({ state: reconnect.state, code: "auth-code-xyz" }).toString();
      const delayed = Promise.withResolvers<Response>();
      const oldRefresh = ensureValidAccessToken("ibkr", {
        dataRoot, forceRefresh: true, fetchImpl: (() => delayed.promise) as unknown as typeof fetch,
      });
      const completed = await routePlugins(new Request(callback.href), callback, routeOpts);
      delayed.resolve(new Response(null, { status: 400 }));
      expect(await oldRefresh).toBe(activeBearer);
      expect(completed?.status).toBe(200);
      expect(await completed!.text()).toContain("ownward-oauth-complete");
      expect(exchangedUri).toBe(publicUri);
      const current = readStoredMcpOAuth("ibkr", dataRoot);
      expect(current).toMatchObject({ redirectUri: publicUri, clientId: "dcr-client-2" });
      expect(current?.lastError).toBeUndefined();
      expect((await start(upstream)).status).toBe(200);
      expect((await start("http://workbench.example:8444")).status).toBe(400);
      expect(registeredUris).toEqual([localUri, publicUri]);

      // 自定义远程 MCP 连接器增删与断开授权
      const custom = addCustomMcpApp({ id: "stripe", name: "Stripe", mcpUrl: "https://mcp.stripe.com" }, dataRoot);
      expect(custom.id).toBe("stripe");
      await disconnectMcpApp("ibkr", { dataRoot, fetchImpl: mockFetch });
      expect(listRemoteMcpAppStatuses(dataRoot).find((a) => a.id === "ibkr")?.status).toBe("disconnected");
    } finally {
      cfg.notify = originalNotify;
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  test("兼容 Claude/Codex 多规范清单、linkPlugin 符号链接不污染源码目录与 monitors 告警流", async () => {
    const pluginsRoot = mkdtempSync(join(tmpdir(), "ownward-plg-root-"));
    const repoDir = mkdtempSync(join(tmpdir(), "ownward-ext-repo-"));
    const origPre = cfg.prerelease;
    try {
      cfg.prerelease = { ...(cfg.prerelease || {}), enabled: false };
      mkdirSync(join(repoDir, ".codex-plugin"), { recursive: true });
      mkdirSync(join(repoDir, "skills", "quant-demo"), { recursive: true });
      const manifestPath = join(repoDir, ".codex-plugin", "plugin.json");
      const originalManifestText = JSON.stringify({
        name: "Quant Demo",
        version: "0.2.0",
        extensions: {
          "ai.ownward": {
            roles: ["owner-quant"],
            monitors: [
              {
                id: "gap-scan",
                name: "跳空监控",
                intervalSec: 60,
                command: [process.execPath, "-e", 'console.log(JSON.stringify({ alerts: [{ key: "nvda-gap", level: "fyi", text: "NVDA 跳空高开 +4.2%" }] }))'],
              },
            ],
          },
        },
      }, null, 2);
      writeFileSync(manifestPath, originalManifestText);
      writeFileSync(join(repoDir, "skills", "quant-demo", "SKILL.md"), "# Quant Demo Skill\n优先看筹码与期权墙。");

      const linked = await linkPlugin(repoDir, { id: "quant-demo", root: pluginsRoot });
      expect(linked.id).toBe("quant-demo");

      const skillCtx = pluginSkillContextForRole("owner-quant", { root: pluginsRoot });
      expect(skillCtx).toContain("优先看筹码与期权墙");

      // 启停切换写入 .plugins-state.json，绝不修改源码仓库内的 plugin.json
      await togglePlugin("quant-demo", false, { root: pluginsRoot });
      expect(readFileSync(manifestPath, "utf8")).toBe(originalManifestText);
      expect((await loadPlugins({ root: pluginsRoot }))[0]?.state).toBe("disabled");

      await togglePlugin("quant-demo", true, { root: pluginsRoot });
      const notified: any[] = [];
      setPluginRuntimeForTest({
        notify: async (input) => { notified.push(input); return true; },
      });
      const count = await runPluginMonitorsOnce({ root: pluginsRoot, force: true });
      expect(count).toBe(1);
      expect(notified[0]).toMatchObject({ key: "nvda-gap", level: "fyi", text: "NVDA 跳空高开 +4.2%" });

      expect(await unlinkPlugin("quant-demo", { root: pluginsRoot })).toBe(true);
    } finally {
      cfg.prerelease = origPre;
      rmSync(pluginsRoot, { recursive: true, force: true });
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

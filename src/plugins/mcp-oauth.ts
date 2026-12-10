// 远程 Streamable HTTP MCP 连接器 + 标准 MCP OAuth 2.1（.well-known 自动发现 + RFC 7591 DCR 动态注册 + PKCE）客户端。
//
// 设计目标：
// 1. 让 Ownward 像 Codex App Connectors 一样原生连接 IBKR（api.ibkr.com/v1/api/mcp-public）、长桥（mcp.longbridge.com）、
//    Stripe 等标准远程 MCP 服务，一次浏览器授权后全引擎（Claude / Codex / Antigravity + 主助手）共享。
// 2. 凭据严格保存在本机 `data/secrets/mcp-oauth/<id>.json`（目录 0700、文件 0600），绝不进 git、绝不进日志或 CLI 参数。
// 3. 券商类连接器默认开启网关级 `read-only` 守卫（IBKR 同时在 OAuth scope 层只请求 `mcp.read`），从源头屏蔽下单/撤单/划转工具。

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { createHash, randomBytes } from "crypto";
import { join } from "path";
import { isReadOnlyMcpTool, sanitizeMcpInputSchema, type ToolAccessPolicy } from "./schema-sanitize.ts";
import type { McpToolSchema } from "./stdio-mcp.ts";
import { DATA, log } from "../util.ts";

export interface RemoteMcpAppDef {
  id: string;
  name: string;
  description: string;
  category: "broker" | "custom" | "plugin";
  mcpUrl: string;
  /** 显式请求的 OAuth scopes；留空则交给服务端默认 scope（如长桥的数字 scope） */
  scopes?: string[];
  /** 可选：免 OAuth 的静态 Bearer 环境变量名 */
  bearerTokenEnv?: string;
  policy: ToolAccessPolicy;
  manageUrl?: string;
  builtin?: boolean;
}

export const BUILTIN_MCP_APPS: readonly RemoteMcpAppDef[] = [
  {
    id: "ibkr",
    name: "IBKR 盈透证券",
    description: "盈透证券官方远程 MCP：实时净资产、多币种现金、美港股与期权持仓、历史订单与期权链（严格只读）",
    category: "broker",
    mcpUrl: "https://api.ibkr.com/v1/api/mcp-public",
    scopes: ["mcp.read"],
    policy: { mode: "read-only" },
    manageUrl: "https://www.interactivebrokers.com/portal",
    builtin: true,
  },
  {
    id: "longbridge",
    name: "长桥证券 Longbridge",
    description: "长桥官方远程 MCP：美港A股实时账户净值、现金、股票与期权持仓、行情K线与衍生品数据（严格只读）",
    category: "broker",
    mcpUrl: "https://mcp.longbridge.com",
    policy: { mode: "read-only" },
    manageUrl: "https://longbridge.com",
    builtin: true,
  },
];

export interface StoredMcpOAuth {
  id: string;
  mcpUrl: string;
  issuer?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  redirectUri?: string;
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenType?: string;
  scopes?: string[];
  expiresAtMs?: number;
  connectedAt?: string;
  updatedAt: string;
  lastError?: string;
}

export interface RemoteMcpAppStatus {
  id: string;
  name: string;
  description: string;
  category: "broker" | "custom" | "plugin";
  mcpUrl: string;
  builtin: boolean;
  readOnly: boolean;
  manageUrl?: string;
  status: "connected" | "expired" | "disconnected" | "attention";
  connectedAt?: string;
  expiresAt?: string;
  hasRefreshToken: boolean;
  lastError?: string;
  cachedToolCount?: number;
}

interface PendingOAuthFlow {
  state: string;
  appId: string;
  mcpUrl: string;
  tokenEndpoint: string;
  authorizationEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  issuer?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  scopes?: string[];
  createdAtMs: number;
  expiresAtMs: number;
  dataRoot: string;
}

interface ActiveHttpSession {
  sessionId?: string;
  initialized: boolean;
  tools?: { at: number; list: McpToolSchema[] };
}

const APP_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const PENDING_TTL_MS = 15 * 60_000;
const TOOLS_CACHE_TTL_MS = 10 * 60_000;

const pendingFlows = new Map<string, PendingOAuthFlow>();
const httpSessions = new Map<string, ActiveHttpSession>();
const refreshLocks = new Map<string, Promise<string>>();
const pluginHttpApps = new Map<string, RemoteMcpAppDef>();

export function registerPluginRemoteMcpApp(app: RemoteMcpAppDef): void {
  pluginHttpApps.set(app.id, app);
}

export function clearPluginRemoteMcpApps(): void {
  pluginHttpApps.clear();
}

export function resetMcpOAuthRuntimeForTest(): void {
  pendingFlows.clear();
  httpSessions.clear();
  refreshLocks.clear();
  pluginHttpApps.clear();
}

function oauthSecretsDir(dataRoot = DATA): string {
  const dir = join(dataRoot, "secrets", "mcp-oauth");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  try { chmodSync(dir, 0o700); } catch {}
  return dir;
}

function oauthSecretFile(appId: string, dataRoot = DATA): string {
  if (!APP_ID_RE.test(appId)) throw new Error(`应用 ID 不合法：${appId}`);
  return join(oauthSecretsDir(dataRoot), `${appId}.json`);
}

function customAppsFile(dataRoot = DATA): string {
  const dir = join(dataRoot, "plugins");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return join(dir, "custom-mcp-apps.json");
}

export function loadCustomMcpApps(dataRoot = DATA): RemoteMcpAppDef[] {
  const f = customAppsFile(dataRoot);
  if (!existsSync(f)) return [];
  try {
    const raw = JSON.parse(readFileSync(f, "utf8"));
    if (!Array.isArray(raw)) return [];
    const out: RemoteMcpAppDef[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const id = typeof item.id === "string" ? item.id.trim() : "";
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const mcpUrl = typeof item.mcpUrl === "string" ? item.mcpUrl.trim() : "";
      if (!APP_ID_RE.test(id) || !name || !/^https?:\/\//i.test(mcpUrl)) continue;
      if (BUILTIN_MCP_APPS.some((b) => b.id === id)) continue;
      out.push({
        id,
        name,
        description: typeof item.description === "string" ? item.description.trim() : "",
        category: "custom",
        mcpUrl,
        ...(Array.isArray(item.scopes) ? { scopes: item.scopes.filter((s: unknown): s is string => typeof s === "string" && !!s.trim()) } : {}),
        ...(typeof item.bearerTokenEnv === "string" && item.bearerTokenEnv.trim() ? { bearerTokenEnv: item.bearerTokenEnv.trim() } : {}),
        policy: { mode: item.readOnly === false ? "all" : "read-only" },
        builtin: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function addCustomMcpApp(
  input: { id: string; name: string; description?: string; mcpUrl: string; scopes?: string[]; bearerTokenEnv?: string; readOnly?: boolean },
  dataRoot = DATA,
): RemoteMcpAppDef {
  const id = input.id.trim().toLowerCase();
  const name = input.name.trim();
  const mcpUrl = input.mcpUrl.trim();
  if (!APP_ID_RE.test(id)) throw new Error("应用 ID 需为 2-40 位小写字母、数字或连字符");
  if (BUILTIN_MCP_APPS.some((b) => b.id === id)) throw new Error(`应用 ID ${id} 与内置连接器冲突`);
  if (!name) throw new Error("应用名称不能为空");
  let parsedUrl: URL;
  try { parsedUrl = new URL(mcpUrl); } catch { throw new Error("MCP URL 格式不合法"); }
  const isLoopback = parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost";
  if (parsedUrl.protocol !== "https:" && !(parsedUrl.protocol === "http:" && isLoopback)) {
    throw new Error("远程 MCP URL 必须使用 https://（本机调试除外）");
  }
  const existing = loadCustomMcpApps(dataRoot).filter((x) => x.id !== id);
  const created: RemoteMcpAppDef = {
    id,
    name,
    description: input.description?.trim() || "",
    category: "custom",
    mcpUrl,
    ...(input.scopes?.length ? { scopes: input.scopes.map((s) => s.trim()).filter(Boolean) } : {}),
    ...(input.bearerTokenEnv?.trim() ? { bearerTokenEnv: input.bearerTokenEnv.trim() } : {}),
    policy: { mode: input.readOnly === false ? "all" : "read-only" },
    builtin: false,
  };
  existing.push(created);
  const f = customAppsFile(dataRoot);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(existing.map((x) => ({
    id: x.id,
    name: x.name,
    description: x.description,
    mcpUrl: x.mcpUrl,
    scopes: x.scopes,
    bearerTokenEnv: x.bearerTokenEnv,
    readOnly: x.policy.mode !== "all",
  })), null, 2) + "\n");
  renameSync(tmp, f);
  return created;
}

export function removeCustomMcpApp(appId: string, dataRoot = DATA): boolean {
  if (!APP_ID_RE.test(appId) || BUILTIN_MCP_APPS.some((b) => b.id === appId)) return false;
  const existing = loadCustomMcpApps(dataRoot);
  const filtered = existing.filter((x) => x.id !== appId);
  if (filtered.length === existing.length) return false;
  const f = customAppsFile(dataRoot);
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(filtered.map((x) => ({
    id: x.id,
    name: x.name,
    description: x.description,
    mcpUrl: x.mcpUrl,
    scopes: x.scopes,
    bearerTokenEnv: x.bearerTokenEnv,
    readOnly: x.policy.mode !== "all",
  })), null, 2) + "\n");
  renameSync(tmp, f);
  disconnectMcpAppSync(appId, dataRoot);
  return true;
}

export function listAllRemoteMcpApps(dataRoot = DATA): RemoteMcpAppDef[] {
  const out: RemoteMcpAppDef[] = [...BUILTIN_MCP_APPS];
  const seen = new Set(out.map((x) => x.id));
  for (const app of pluginHttpApps.values()) {
    if (!seen.has(app.id)) {
      seen.add(app.id);
      out.push(app);
    }
  }
  for (const app of loadCustomMcpApps(dataRoot)) {
    if (!seen.has(app.id)) {
      seen.add(app.id);
      out.push(app);
    }
  }
  return out;
}

export function findRemoteMcpApp(appId: string, dataRoot = DATA): RemoteMcpAppDef | undefined {
  return listAllRemoteMcpApps(dataRoot).find((x) => x.id === appId);
}

export function readStoredMcpOAuth(appId: string, dataRoot = DATA): StoredMcpOAuth | null {
  try {
    const f = oauthSecretFile(appId, dataRoot);
    if (!existsSync(f)) return null;
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return raw && typeof raw === "object" ? raw as StoredMcpOAuth : null;
  } catch {
    return null;
  }
}

export function writeStoredMcpOAuth(record: StoredMcpOAuth, dataRoot = DATA): void {
  const f = oauthSecretFile(record.id, dataRoot);
  const tmp = `${f}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}

export function listRemoteMcpAppStatuses(dataRoot = DATA, nowMs = Date.now()): RemoteMcpAppStatus[] {
  return listAllRemoteMcpApps(dataRoot).map((app) => {
    const stored = readStoredMcpOAuth(app.id, dataRoot);
    const envBearer = app.bearerTokenEnv ? process.env[app.bearerTokenEnv]?.trim() : "";
    const sess = httpSessions.get(`${dataRoot}:${app.id}`);
    let status: RemoteMcpAppStatus["status"] = "disconnected";
    if (envBearer) {
      status = "connected";
    } else if (stored?.lastError) {
      status = stored.accessToken ? "attention" : "expired";
    } else if (stored?.accessToken) {
      const expired = typeof stored.expiresAtMs === "number" && stored.expiresAtMs <= nowMs;
      status = expired && !stored.refreshToken ? "expired" : "connected";
    }
    return {
      id: app.id,
      name: app.name,
      description: app.description,
      category: app.category,
      mcpUrl: app.mcpUrl,
      builtin: Boolean(app.builtin),
      readOnly: app.policy.mode !== "all",
      ...(app.manageUrl ? { manageUrl: app.manageUrl } : {}),
      status,
      ...(stored?.connectedAt ? { connectedAt: stored.connectedAt } : {}),
      ...(typeof stored?.expiresAtMs === "number" ? { expiresAt: new Date(stored.expiresAtMs).toISOString() } : {}),
      hasRefreshToken: Boolean(stored?.refreshToken),
      ...(stored?.lastError ? { lastError: stored.lastError } : {}),
      ...(sess?.tools ? { cachedToolCount: sess.tools.list.length } : {}),
    };
  });
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null;
  const m = /resource_metadata="([^"]+)"/i.exec(header) || /resource_metadata=([^\s,]+)/i.exec(header);
  return m?.[1]?.trim() || null;
}

function validateOAuthEndpointUrl(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(`OAuth 元数据缺少 ${label}`);
  const u = new URL(raw.trim());
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error(`OAuth ${label} 必须为 https URL: ${raw}`);
  }
  return u.toString();
}

export interface DiscoveredOAuthMetadata {
  issuer?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  scopesSupported?: string[];
}

async function fetchJsonSafe(url: string, fetchImpl: typeof fetch, timeoutMs = 10_000): Promise<any | null> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: { Accept: "application/json" }, signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** 按 MCP OAuth 2.1 规范自动发现 Protected Resource 与 Authorization Server 元数据。 */
export async function discoverMcpOAuth(mcpUrl: string, fetchImpl: typeof fetch = fetch): Promise<DiscoveredOAuthMetadata> {
  const parsed = new URL(mcpUrl);
  const origin = parsed.origin;
  const cleanMcp = mcpUrl.replace(/\/+$/, "");

  let headerResourceMeta: string | null = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    try {
      const probe = await fetchImpl(mcpUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ownward", version: "4.3.0" } },
        }),
        signal: ctrl.signal,
      });
      if (probe.status === 401) {
        headerResourceMeta = parseWwwAuthenticateResourceMetadata(probe.headers.get("www-authenticate"));
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {}

  const resourceCandidates = [
    ...(headerResourceMeta ? [headerResourceMeta] : []),
    ...(parsed.pathname && parsed.pathname !== "/" ? [`${origin}/.well-known/oauth-protected-resource${parsed.pathname}`] : []),
    `${cleanMcp}/.well-known/oauth-protected-resource`,
    `${origin}/.well-known/oauth-protected-resource`,
  ];

  let authServerBase = origin;
  let resourceScopes: string[] | undefined;
  for (const candidate of [...new Set(resourceCandidates)]) {
    const meta = await fetchJsonSafe(candidate, fetchImpl);
    if (meta && typeof meta === "object") {
      if (Array.isArray(meta.authorization_servers) && typeof meta.authorization_servers[0] === "string") {
        authServerBase = meta.authorization_servers[0].replace(/\/+$/, "");
      }
      if (Array.isArray(meta.scopes_supported)) {
        resourceScopes = meta.scopes_supported.filter((s: unknown): s is string => typeof s === "string");
      }
      break;
    }
  }

  const authBaseUrl = new URL(authServerBase);
  const authCandidates = [
    ...(authBaseUrl.pathname && authBaseUrl.pathname !== "/"
      ? [`${authBaseUrl.origin}/.well-known/oauth-authorization-server${authBaseUrl.pathname}`]
      : []),
    `${authServerBase}/.well-known/oauth-authorization-server`,
    `${authBaseUrl.origin}/.well-known/oauth-authorization-server`,
    `${authServerBase}/.well-known/openid-configuration`,
  ];

  let asMeta: any = null;
  for (const candidate of [...new Set(authCandidates)]) {
    const found = await fetchJsonSafe(candidate, fetchImpl);
    if (found && typeof found === "object" && found.authorization_endpoint && found.token_endpoint) {
      asMeta = found;
      break;
    }
  }
  if (!asMeta) {
    throw new Error(`无法从 ${mcpUrl} 自动发现 OAuth 2.1 授权端点（/.well-known/oauth-authorization-server）`);
  }

  return {
    ...(typeof asMeta.issuer === "string" ? { issuer: asMeta.issuer } : {}),
    authorizationEndpoint: validateOAuthEndpointUrl(asMeta.authorization_endpoint, "authorization_endpoint"),
    tokenEndpoint: validateOAuthEndpointUrl(asMeta.token_endpoint, "token_endpoint"),
    ...(asMeta.registration_endpoint ? { registrationEndpoint: validateOAuthEndpointUrl(asMeta.registration_endpoint, "registration_endpoint") } : {}),
    ...(asMeta.revocation_endpoint ? { revocationEndpoint: validateOAuthEndpointUrl(asMeta.revocation_endpoint, "revocation_endpoint") } : {}),
    scopesSupported: Array.isArray(asMeta.scopes_supported)
      ? asMeta.scopes_supported.filter((s: unknown): s is string => typeof s === "string")
      : resourceScopes,
  };
}

function gcPendingFlows(nowMs = Date.now()): void {
  for (const [k, v] of pendingFlows) {
    if (v.expiresAtMs <= nowMs) pendingFlows.delete(k);
  }
  while (pendingFlows.size > 32) {
    const oldest = pendingFlows.keys().next().value;
    if (!oldest) break;
    pendingFlows.delete(oldest);
  }
}

/** 启动一次 MCP OAuth 2.1（DCR + PKCE）登录流程，返回供用户在浏览器打开的授权 URL。 */
export async function beginMcpOAuthFlow(
  appId: string,
  opts: {
    callbackOrigin: string;
    clientId?: string;
    clientSecret?: string;
    scopes?: string[];
    dataRoot?: string;
    fetchImpl?: typeof fetch;
    nowMs?: number;
  },
): Promise<{ appId: string; appName: string; authorizationUrl: string; redirectUri: string; state: string; expiresAt: string }> {
  const dataRoot = opts.dataRoot ?? DATA;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const app = findRemoteMcpApp(appId, dataRoot);
  if (!app) throw new Error(`未找到远程应用连接器：${appId}`);

  const meta = await discoverMcpOAuth(app.mcpUrl, fetchImpl);
  const redirectUri = `${opts.callbackOrigin.replace(/\/+$/, "")}/api/plugins/oauth/callback`;
  const existing = readStoredMcpOAuth(app.id, dataRoot);

  let clientId = opts.clientId?.trim() || "";
  let clientSecret = opts.clientSecret?.trim() || undefined;

  if (!clientId && existing?.clientId && existing.redirectUri === redirectUri && existing.authorizationEndpoint === meta.authorizationEndpoint) {
    clientId = existing.clientId;
    clientSecret = existing.clientSecret;
  }

  if (!clientId) {
    if (!meta.registrationEndpoint) {
      throw new Error(`${app.name} 未开放动态客户端注册（DCR），需提供预注册的 Client ID`);
    }
    const regRes = await fetchImpl(meta.registrationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_name: "Ownward",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    if (!regRes.ok) {
      const bodyTxt = (await regRes.text().catch(() => "")).slice(0, 240);
      throw new Error(`向 ${app.name} 动态注册 OAuth 客户端失败 (HTTP ${regRes.status})${bodyTxt ? `: ${bodyTxt}` : ""}`);
    }
    const regJson = await regRes.json() as Record<string, unknown>;
    if (typeof regJson.client_id !== "string" || !regJson.client_id.trim()) {
      throw new Error(`${app.name} 动态注册未返回有效的 client_id`);
    }
    clientId = regJson.client_id.trim();
    if (typeof regJson.client_secret === "string" && regJson.client_secret.trim()) {
      clientSecret = regJson.client_secret.trim();
    }
    // 初次注册可缓存；切换回调时，旧凭据必须和旧客户端配对，直到新授权换码成功。
    if (!readStoredMcpOAuth(app.id, dataRoot)) {
      writeStoredMcpOAuth({
        id: app.id,
        mcpUrl: app.mcpUrl,
        issuer: meta.issuer,
        authorizationEndpoint: meta.authorizationEndpoint,
        tokenEndpoint: meta.tokenEndpoint,
        registrationEndpoint: meta.registrationEndpoint,
        revocationEndpoint: meta.revocationEndpoint,
        redirectUri,
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        updatedAt: new Date(nowMs).toISOString(),
      }, dataRoot);
    }
  }

  const state = randomBytes(16).toString("hex");
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash("sha256").update(codeVerifier).digest());
  const requestedScopes = opts.scopes?.length ? opts.scopes : app.scopes;
  const validScopes = requestedScopes?.length
    ? (meta.scopesSupported?.length ? requestedScopes.filter((s) => meta.scopesSupported!.includes(s)) : requestedScopes)
    : undefined;

  const authUrl = new URL(meta.authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  if (validScopes?.length) {
    authUrl.searchParams.set("scope", validScopes.join(" "));
  }

  gcPendingFlows(nowMs);
  const expiresAtMs = nowMs + PENDING_TTL_MS;
  pendingFlows.set(state, {
    state,
    appId: app.id,
    mcpUrl: app.mcpUrl,
    tokenEndpoint: meta.tokenEndpoint,
    authorizationEndpoint: meta.authorizationEndpoint,
    registrationEndpoint: meta.registrationEndpoint,
    revocationEndpoint: meta.revocationEndpoint,
    issuer: meta.issuer,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    redirectUri,
    codeVerifier,
    ...(validScopes?.length ? { scopes: validScopes } : {}),
    createdAtMs: nowMs,
    expiresAtMs,
    dataRoot,
  });

  return {
    appId: app.id,
    appName: app.name,
    authorizationUrl: authUrl.toString(),
    redirectUri,
    state,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/** 完成 OAuth 回调：单次消费 state，用 code + PKCE verifier 换取 access_token / refresh_token 并安全落盘。 */
export async function completeMcpOAuthCallback(
  params: URLSearchParams,
  opts: { fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<{ ok: boolean; appId?: string; appName?: string; message: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const state = (params.get("state") || "").trim();
  if (!state) return { ok: false, message: "缺少 OAuth state 参数" };

  const flow = pendingFlows.get(state);
  if (!flow) return { ok: false, message: "授权会话不存在或已被使用，请重新在设置页点击「连接」" };
  pendingFlows.delete(state);

  const app = findRemoteMcpApp(flow.appId, flow.dataRoot);
  const appName = app?.name || flow.appId;

  if (flow.expiresAtMs <= nowMs) {
    return { ok: false, appId: flow.appId, appName, message: "授权链接已超过 15 分钟有效期，请重新发起连接" };
  }

  const oauthErr = params.get("error");
  if (oauthErr) {
    const desc = params.get("error_description") || oauthErr;
    return { ok: false, appId: flow.appId, appName, message: `授权未获批准：${desc}` };
  }

  const code = (params.get("code") || "").trim();
  if (!code) return { ok: false, appId: flow.appId, appName, message: "回调缺少 authorization code" };

  const form = new URLSearchParams();
  form.set("grant_type", "authorization_code");
  form.set("code", code);
  form.set("redirect_uri", flow.redirectUri);
  form.set("client_id", flow.clientId);
  form.set("code_verifier", flow.codeVerifier);
  if (flow.clientSecret) form.set("client_secret", flow.clientSecret);

  const tokRes = await fetchImpl(flow.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
  if (!tokRes.ok) {
    const errText = (await tokRes.text().catch(() => "")).slice(0, 240);
    return { ok: false, appId: flow.appId, appName, message: `换取访问令牌失败 (HTTP ${tokRes.status})${errText ? `: ${errText}` : ""}` };
  }

  const tok = await tokRes.json() as Record<string, unknown>;
  const accessToken = typeof tok.access_token === "string" ? tok.access_token.trim() : "";
  if (!accessToken) {
    return { ok: false, appId: flow.appId, appName, message: "授权服务器未返回有效的 access_token" };
  }
  const refreshToken = typeof tok.refresh_token === "string" && tok.refresh_token.trim() ? tok.refresh_token.trim() : undefined;
  const expiresInSec = typeof tok.expires_in === "number" && Number.isFinite(tok.expires_in) && tok.expires_in > 0
    ? tok.expires_in
    : undefined;
  const nowIso = new Date(nowMs).toISOString();

  writeStoredMcpOAuth({
    id: flow.appId,
    mcpUrl: flow.mcpUrl,
    ...(flow.issuer ? { issuer: flow.issuer } : {}),
    authorizationEndpoint: flow.authorizationEndpoint,
    tokenEndpoint: flow.tokenEndpoint,
    ...(flow.registrationEndpoint ? { registrationEndpoint: flow.registrationEndpoint } : {}),
    ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
    redirectUri: flow.redirectUri,
    clientId: flow.clientId,
    ...(flow.clientSecret ? { clientSecret: flow.clientSecret } : {}),
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(typeof tok.token_type === "string" ? { tokenType: tok.token_type } : {}),
    ...(typeof tok.scope === "string" && tok.scope.trim() ? { scopes: tok.scope.trim().split(/\s+/) } : flow.scopes ? { scopes: flow.scopes } : {}),
    ...(expiresInSec ? { expiresAtMs: nowMs + expiresInSec * 1000 } : {}),
    connectedAt: nowIso,
    updatedAt: nowIso,
  }, flow.dataRoot);

  httpSessions.delete(`${flow.dataRoot}:${flow.appId}`);
  log(`mcp-oauth: [${flow.appId}] 授权成功`);
  return { ok: true, appId: flow.appId, appName, message: `${appName} 已连接成功` };
}

/** 支持从远程/异地浏览器粘贴完整回调 URL 完成授权（对标 `codex mcp login --no-browser`）。 */
export async function completeMcpOAuthManualUrl(
  rawCallbackUrl: string,
  opts: { fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<{ ok: boolean; appId?: string; appName?: string; message: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawCallbackUrl.trim());
  } catch {
    return { ok: false, message: "请输入包含 code= 与 state= 的完整回调 URL" };
  }
  return completeMcpOAuthCallback(parsed.searchParams, opts);
}

export function disconnectMcpAppSync(appId: string, dataRoot = DATA): void {
  const f = oauthSecretFile(appId, dataRoot);
  if (existsSync(f)) {
    const existing = readStoredMcpOAuth(appId, dataRoot);
    if (existing?.clientId) {
      // 保留动态注册的 clientId 避免重复向券商注册新客户端，彻底清除令牌字段
      writeStoredMcpOAuth({
        id: existing.id,
        mcpUrl: existing.mcpUrl,
        issuer: existing.issuer,
        authorizationEndpoint: existing.authorizationEndpoint,
        tokenEndpoint: existing.tokenEndpoint,
        registrationEndpoint: existing.registrationEndpoint,
        revocationEndpoint: existing.revocationEndpoint,
        redirectUri: existing.redirectUri,
        clientId: existing.clientId,
        ...(existing.clientSecret ? { clientSecret: existing.clientSecret } : {}),
        updatedAt: new Date().toISOString(),
      }, dataRoot);
    } else {
      rmSync(f, { force: true });
    }
  }
  httpSessions.delete(`${dataRoot}:${appId}`);
}

export async function disconnectMcpApp(
  appId: string,
  opts: { dataRoot?: string; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const dataRoot = opts.dataRoot ?? DATA;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const existing = readStoredMcpOAuth(appId, dataRoot);
  if (existing?.revocationEndpoint && (existing.refreshToken || existing.accessToken) && existing.clientId) {
    try {
      const form = new URLSearchParams();
      form.set("token", existing.refreshToken || existing.accessToken!);
      form.set("client_id", existing.clientId);
      if (existing.clientSecret) form.set("client_secret", existing.clientSecret);
      await fetchImpl(existing.revocationEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    } catch {}
  }
  disconnectMcpAppSync(appId, dataRoot);
}

async function refreshTokenOnce(
  appId: string,
  opts: { dataRoot: string; fetchImpl: typeof fetch; nowMs: number },
): Promise<string> {
  const lockKey = `${opts.dataRoot}:${appId}`;
  const inflight = refreshLocks.get(lockKey);
  if (inflight) return inflight;

  const task = (async () => {
    const stored = readStoredMcpOAuth(appId, opts.dataRoot);
    if (!stored?.refreshToken || !stored.tokenEndpoint || !stored.clientId) {
      throw new Error(`应用 ${appId} 授权已过期且无可用 refresh_token，请在工作台重新连接`);
    }
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", stored.refreshToken);
    form.set("client_id", stored.clientId);
    if (stored.clientSecret) form.set("client_secret", stored.clientSecret);

    const res = await opts.fetchImpl(stored.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
    const tok = res.ok ? await res.json() as Record<string, unknown> : null;
    // 券商响应期间可能已从另一个入口完成重连，旧刷新结果不可覆盖新的授权。
    const current = readStoredMcpOAuth(appId, opts.dataRoot);
    if (!current?.accessToken) throw new Error(`应用 ${appId} 已断开连接`);
    if (current.connectedAt !== stored.connectedAt || current.clientId !== stored.clientId
      || current.refreshToken !== stored.refreshToken || current.accessToken !== stored.accessToken) return current.accessToken;
    if (!tok) {
      const msg = `授权刷新失败 (HTTP ${res.status})，请重新连接`;
      writeStoredMcpOAuth({
        ...stored,
        lastError: msg,
        updatedAt: new Date(opts.nowMs).toISOString(),
      }, opts.dataRoot);
      throw new Error(msg);
    }
    const accessToken = typeof tok.access_token === "string" ? tok.access_token.trim() : "";
    if (!accessToken) throw new Error(`应用 ${appId} 刷新令牌响应缺少 access_token`);
    const nextRefresh = typeof tok.refresh_token === "string" && tok.refresh_token.trim()
      ? tok.refresh_token.trim()
      : stored.refreshToken;
    const expiresInSec = typeof tok.expires_in === "number" && Number.isFinite(tok.expires_in) && tok.expires_in > 0
      ? tok.expires_in
      : undefined;

    writeStoredMcpOAuth({
      ...stored,
      accessToken,
      refreshToken: nextRefresh,
      ...(expiresInSec ? { expiresAtMs: opts.nowMs + expiresInSec * 1000 } : {}),
      lastError: undefined,
      updatedAt: new Date(opts.nowMs).toISOString(),
    }, opts.dataRoot);
    return accessToken;
  })().finally(() => {
    refreshLocks.delete(lockKey);
  });

  refreshLocks.set(lockKey, task);
  return task;
}

export async function ensureValidAccessToken(
  appId: string,
  opts: { dataRoot?: string; fetchImpl?: typeof fetch; nowMs?: number; forceRefresh?: boolean } = {},
): Promise<string> {
  const dataRoot = opts.dataRoot ?? DATA;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const app = findRemoteMcpApp(appId, dataRoot);
  if (!app) throw new Error(`未知远程应用连接器：${appId}`);

  if (app.bearerTokenEnv) {
    const envVal = process.env[app.bearerTokenEnv]?.trim();
    if (envVal) return envVal;
  }

  const stored = readStoredMcpOAuth(appId, dataRoot);
  if (!stored?.accessToken) {
    throw new Error(`${app.name} 尚未授权连接：请在工作台「资产」或「设置 → 连接器」点击连接`);
  }
  const nearExpiry = typeof stored.expiresAtMs === "number" && stored.expiresAtMs - nowMs <= 90_000;
  if (opts.forceRefresh || nearExpiry) {
    if (stored.refreshToken) {
      return await refreshTokenOnce(appId, { dataRoot, fetchImpl, nowMs });
    }
    if (typeof stored.expiresAtMs === "number" && stored.expiresAtMs <= nowMs) {
      const msg = `${app.name} 授权已过期，请重新连接`;
      writeStoredMcpOAuth({ ...stored, lastError: msg, updatedAt: new Date(nowMs).toISOString() }, dataRoot);
      throw new Error(msg);
    }
  }
  return stored.accessToken;
}

/** 解析 Streamable HTTP MCP 响应体（同时兼容 `application/json` 与 `text/event-stream` SSE 帧）。 */
export function parseJsonRpcHttpBody(rawText: string, contentType: string, targetId?: number): any {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    let lastMsg: any = null;
    const events = trimmed.split(/\r?\n\r?\n/);
    for (const block of events) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (!dataLines.length) continue;
      const joined = dataLines.join("\n");
      if (!joined || joined === "[DONE]") continue;
      try {
        const parsed = JSON.parse(joined);
        if (Array.isArray(parsed)) {
          const hit = targetId !== undefined ? parsed.find((m) => m?.id === targetId) : parsed[parsed.length - 1];
          if (hit) return hit;
        } else if (parsed && typeof parsed === "object") {
          lastMsg = parsed;
          if (targetId === undefined || parsed.id === targetId) return parsed;
        }
      } catch {}
    }
    return lastMsg;
  }
  const parsed = JSON.parse(trimmed);
  if (Array.isArray(parsed)) {
    return targetId !== undefined ? parsed.find((m) => m?.id === targetId) ?? parsed[0] : parsed[0];
  }
  return parsed;
}

let rpcSeq = 1;

async function sendStreamableHttpRpc(
  app: RemoteMcpAppDef,
  method: string,
  params: Record<string, unknown>,
  opts: { dataRoot: string; fetchImpl: typeof fetch; timeoutMs: number; isNotification?: boolean },
): Promise<any> {
  const sessionKey = `${opts.dataRoot}:${app.id}`;
  let sess = httpSessions.get(sessionKey);
  if (!sess) {
    sess = { initialized: false };
    httpSessions.set(sessionKey, sess);
  }

  const doPost = async (token: string, bodyObj: Record<string, unknown>, sid?: string): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
      };
      if (sid) headers["Mcp-Session-Id"] = sid;
      return await opts.fetchImpl(app.mcpUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(bodyObj),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  let token = await ensureValidAccessToken(app.id, { dataRoot: opts.dataRoot, fetchImpl: opts.fetchImpl });

  const ensureInit = async (): Promise<void> => {
    if (sess!.initialized) return;
    const initId = rpcSeq++;
    let initRes = await doPost(token, {
      jsonrpc: "2.0",
      id: initId,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ownward", version: "4.3.0" } },
    });
    if (initRes.status === 401) {
      const stored = readStoredMcpOAuth(app.id, opts.dataRoot);
      if (stored?.refreshToken) {
        token = await ensureValidAccessToken(app.id, { dataRoot: opts.dataRoot, fetchImpl: opts.fetchImpl, forceRefresh: true });
        initRes = await doPost(token, {
          jsonrpc: "2.0",
          id: initId,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "ownward", version: "4.3.0" } },
        });
      }
    }
    if (initRes.status === 401 || initRes.status === 403) {
      const stored = readStoredMcpOAuth(app.id, opts.dataRoot);
      const errMsg = `${app.name} 授权已失效 (HTTP ${initRes.status})，请重新连接`;
      if (stored) writeStoredMcpOAuth({ ...stored, lastError: errMsg, updatedAt: new Date().toISOString() }, opts.dataRoot);
      throw new Error(errMsg);
    }
    if (!initRes.ok) {
      throw new Error(`${app.name} MCP 初始化失败 (HTTP ${initRes.status})`);
    }
    const newSid = initRes.headers.get("mcp-session-id") || undefined;
    sess!.sessionId = newSid;
    sess!.initialized = true;
    await initRes.text().catch(() => "");
    // best-effort notifications/initialized
    await doPost(token, { jsonrpc: "2.0", method: "notifications/initialized", params: {} }, newSid).catch(() => null);
  };

  await ensureInit();

  if (opts.isNotification) {
    await doPost(token, { jsonrpc: "2.0", method, params }, sess.sessionId);
    return null;
  }

  const reqId = rpcSeq++;
  const payload = { jsonrpc: "2.0", id: reqId, method, params };
  let res = await doPost(token, payload, sess.sessionId);

  // 远端重启导致 Mcp-Session-Id 失效时，透明重建一次会话
  if ((res.status === 404 || res.status === 400) && sess.sessionId) {
    sess.sessionId = undefined;
    sess.initialized = false;
    await ensureInit();
    res = await doPost(token, payload, sess.sessionId);
  }

  if (res.status === 401) {
    const stored = readStoredMcpOAuth(app.id, opts.dataRoot);
    if (stored?.refreshToken) {
      token = await ensureValidAccessToken(app.id, { dataRoot: opts.dataRoot, fetchImpl: opts.fetchImpl, forceRefresh: true });
      res = await doPost(token, payload, sess.sessionId);
    }
  }

  if (res.status === 401 || res.status === 403) {
    const stored = readStoredMcpOAuth(app.id, opts.dataRoot);
    const errMsg = `${app.name} 授权已失效 (HTTP ${res.status})，请重新连接`;
    if (stored) writeStoredMcpOAuth({ ...stored, lastError: errMsg, updatedAt: new Date().toISOString() }, opts.dataRoot);
    throw new Error(errMsg);
  }

  if (!res.ok) {
    const errBody = (await res.text().catch(() => "")).slice(0, 240);
    throw new Error(`${app.name} MCP 请求失败 (HTTP ${res.status})${errBody ? `: ${errBody}` : ""}`);
  }

  const nextSid = res.headers.get("mcp-session-id");
  if (nextSid) sess.sessionId = nextSid;

  const rawText = await res.text();
  const rpcMsg = parseJsonRpcHttpBody(rawText, res.headers.get("content-type") || "", reqId);
  if (rpcMsg?.error) {
    throw new Error(rpcMsg.error.message || JSON.stringify(rpcMsg.error));
  }
  return rpcMsg?.result;
}

/** 列出指定远程连接器的可用工具（在网关层自动应用只读过滤并缓存 10 分钟）。 */
export async function listRemoteMcpTools(
  appId: string,
  opts: { dataRoot?: string; fetchImpl?: typeof fetch; force?: boolean; timeoutMs?: number } = {},
): Promise<McpToolSchema[]> {
  const dataRoot = opts.dataRoot ?? DATA;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const app = findRemoteMcpApp(appId, dataRoot);
  if (!app) throw new Error(`未知远程应用连接器：${appId}`);

  const sessionKey = `${dataRoot}:${app.id}`;
  const sess = httpSessions.get(sessionKey);
  if (!opts.force && sess?.tools && Date.now() - sess.tools.at < TOOLS_CACHE_TTL_MS) {
    return sess.tools.list;
  }

  const result = await sendStreamableHttpRpc(app, "tools/list", {}, {
    dataRoot,
    fetchImpl,
    timeoutMs: opts.timeoutMs ?? 25_000,
  });
  const rawTools = Array.isArray(result?.tools) ? result.tools : [];
  const filtered: McpToolSchema[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object" || typeof item.name !== "string") continue;
    if (!isReadOnlyMcpTool(item, app.policy)) continue;
    filtered.push({
      name: item.name,
      description: typeof item.description === "string" ? item.description.trim() : "",
      inputSchema: sanitizeMcpInputSchema(item.inputSchema),
      ...(item.annotations && typeof item.annotations === "object" ? { annotations: item.annotations } : {}),
    });
  }
  const active = httpSessions.get(sessionKey) ?? { initialized: true };
  active.tools = { at: Date.now(), list: filtered };
  httpSessions.set(sessionKey, active);
  return filtered;
}

/** 调用指定远程连接器上的单个工具（执行网关级只读拦截）。 */
export async function callRemoteMcpTool(
  appId: string,
  toolName: string,
  args: Record<string, unknown> = {},
  opts: { dataRoot?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<unknown> {
  const dataRoot = opts.dataRoot ?? DATA;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const app = findRemoteMcpApp(appId, dataRoot);
  if (!app) throw new Error(`未知远程应用连接器：${appId}`);

  if (!isReadOnlyMcpTool({ name: toolName }, app.policy)) {
    throw new Error(`安全门禁拦截：${app.name} 当前为只读模式，禁止调用写操作工具 ${toolName}`);
  }

  // 若已缓存工具清单，进一步核验该工具确实在只读白名单内
  const cached = httpSessions.get(`${dataRoot}:${app.id}`)?.tools?.list;
  if (cached && !cached.some((t) => t.name === toolName)) {
    throw new Error(`工具 ${toolName} 不在 ${app.name} 的可用只读工具列表中（请先用 app_mcp_tools 查看）`);
  }

  const res = await sendStreamableHttpRpc(app, "tools/call", { name: toolName, arguments: args }, {
    dataRoot,
    fetchImpl,
    timeoutMs: opts.timeoutMs ?? 35_000,
  });

  if (res?.isError) {
    const txt = Array.isArray(res.content) ? res.content.map((c: any) => c?.text || "").join("\n").trim() : JSON.stringify(res);
    throw new Error(txt || `${app.name} 工具 ${toolName} 调用失败`);
  }
  if (Array.isArray(res?.content)) {
    const texts = res.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text);
    if (texts.length === 1) {
      try { return JSON.parse(texts[0]); } catch { return texts[0]; }
    }
    if (texts.length > 1) return texts.join("\n");
  }
  return res?.structuredContent ?? res;
}

/** 检查已连接应用的令牌健康状态（供 daemon 定期巡检，若授权失效则推一条需要处理的提醒）。 */
export function findAttentionMcpApps(dataRoot = DATA, nowMs = Date.now()): RemoteMcpAppStatus[] {
  if (!existsSync(join(dataRoot, "secrets", "mcp-oauth"))) return [];
  const files = readdirSync(join(dataRoot, "secrets", "mcp-oauth")).filter((f) => f.endsWith(".json"));
  if (!files.length) return [];
  return listRemoteMcpAppStatuses(dataRoot, nowMs).filter((s) => s.status === "expired" || s.status === "attention");
}

// 工作台 API 分发入口与共享 HTTP 工具（由 server.ts 在 Host+Origin 校验与远程令牌鉴权之后调用）。
import { existsSync } from "fs";
import { join } from "path";
import { draftModelResponse, supportsDraftPage } from "./draft-model-page.ts";
import { forkGuideResponse, modelCapabilitiesResponse, quotaGuideResponse } from "./shared-info-pages.ts";
import { isLabEnabled } from "./labs.ts";
import { chooseActionOption } from "./action-choice.ts";
import { routeApprovals } from "./approvals/routes.ts";
import { routeAssistant } from "./assistant/routes.ts";
import { loadTasks } from "./dispatch.ts";
import { queueRouteResponse, routeSessionGateway } from "./gateway/routes.ts";
import { routeLark } from "./lark/routes.ts";
import { routeRoles } from "./roles/routes.ts";
import { createSessionService } from "./session-service.ts";
import { routeToday } from "./today/routes.ts";
import { DATA, cfg, log, tailRead } from "./util.ts";
import { routeVault } from "./vault/routes.ts";
import { isDownloadsPath, recentSessionRows, routeWork, workItemDetail, workItemNote } from "./work/routes.ts";

export { chooseActionOption, isDownloadsPath, queueRouteResponse, recentSessionRows, workItemDetail, workItemNote };

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

/** Accept-Encoding 里 gzip 的 q 值 > 0 才算收（`gzip;q=0` 是明确拒绝；`*` 同理）。导出给测试 */
export function acceptsGzip(header: string | null): boolean {
  let star: boolean | null = null;
  for (const part of String(header || "").toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";").map((x) => x.trim());
    const qp = params.find((x) => x.startsWith("q=")), q = qp ? Number(qp.slice(2)) : 1;
    if (name === "gzip") return Number.isFinite(q) && q > 0;
    if (name === "*") star = Number.isFinite(q) && q > 0;
  }
  return star === true;
}

/** 大列表用：请求声明收 gzip 且正文 ≥ 8KB（按 UTF-8 字节数）才压；curl 不带就原样回 */
export function jsonMaybeGzip(req: Request, data: unknown): Response {
  const body = Buffer.from(JSON.stringify(data));
  if (body.byteLength < 8_192 || !acceptsGzip(req.headers.get("accept-encoding"))) return new Response(body, { headers: { "Content-Type": "application/json" } });
  return new Response(Bun.gzipSync(body), { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip", Vary: "Accept-Encoding" } });
}

const stripWeakEtag = (t: string) => t.trim().replace(/^W\//i, "");
/** If-None-Match 弱比较（RFC 9110 §13.1.2）。导出给测试 */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const target = stripWeakEtag(etag);
  return header.split(",").some((part) => {
    const trimmed = part.trim();
    return trimmed === "*" || (trimmed.length > 0 && stripWeakEtag(trimmed) === target);
  });
}

/** 轮询热路径（/api/dev/messages）：带弱 ETag；命中 If-None-Match 回 304 免传输与端侧解码；≥8KB 按需 gzip */
export function jsonWithEtag(req: Request, data: unknown): Response {
  const body = Buffer.from(JSON.stringify(data));
  const etag = `W/"${Bun.hash(body).toString(36)}-${body.byteLength}"`;
  const baseHeaders: Record<string, string> = { ETag: etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding" };
  if (etagMatches(req.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers: baseHeaders });
  if (body.byteLength >= 8_192 && acceptsGzip(req.headers.get("accept-encoding"))) {
    return new Response(Bun.gzipSync(body), { headers: { ...baseHeaders, "Content-Type": "application/json", "Content-Encoding": "gzip" } });
  }
  return new Response(body, { headers: { ...baseHeaders, "Content-Type": "application/json" } });
}

export function createAsyncSnapshotCache<T>(ttlMs: number, now: () => number = Date.now) {
  let cached: { at: number; value: T } | undefined, inflight: Promise<T> | undefined;
  return async (load: () => Promise<T>): Promise<T> => {
    if (cached && now() - cached.at < ttlMs) return cached.value;
    if (inflight) return inflight;
    inflight = load().then((value) => { cached = { at: now(), value }; return value; }).finally(() => { inflight = undefined; });
    return inflight;
  };
}

export function sessionError(error: any): Response {
  const code = typeof error?.code === "string" ? error.code : undefined;
  const unavailable = new Set(["RUNNER_UNAVAILABLE", "RUNNER_CONTROL_TIMEOUT", "RUNNER_PROVIDER_UNAVAILABLE", "RUNNER_PROVIDER_MISSING", "RUNNER_PROVIDER_DEGRADED"]);
  const conflict = code === "SESSION_EXTERNAL_ACTIVE" || code === "SESSION_CONTROL_BUSY" || code === "SESSION_CWD_UNAVAILABLE"
    || !!code?.startsWith("SESSION_HANDOFF_") || !!code?.startsWith("SESSION_RECONFIGURE_") || !!code?.startsWith("SESSION_FORK_");
  const status = unavailable.has(code ?? "") ? 503 : conflict ? 409 : 400;
  const known: Record<string, string> = {
    RUNNER_UNAVAILABLE: "Runner 不可用，请使用原 commandId 查询结果",
    RUNNER_CONTROL_TIMEOUT: "Runner 结果未知，请使用原 commandId 查询结果",
  };
  const raw = String(error instanceof Error ? error.message : error);
  const safe = /(?:ENOENT|lstat|\/Users\/|\/var\/|\.sock)/.test(raw) ? "Session 操作失败" : raw.slice(0, 240);
  return json({
    ok: false,
    msg: code ? (known[code] ?? safe) : safe,
    ...(code ? { errorCode: code } : {}),
    ...(code === "SESSION_FORK_UNSUPPORTED" ? { setting: "/providers/codex/fork" } : {}),
    ...(typeof error?.commandId === "string" ? { commandId: error.commandId } : {}),
    ...(typeof error?.runId === "string" ? { runId: error.runId } : {}),
    ...(error?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
  }, status);
}

/** ApprovalService 的错误带着自己的状态码；其余（Runner 不可用等）按会话错误映射 */
export function decisionError(error: any): Response {
  if (error?.name === "DecisionError" && typeof error.status === "number") {
    return json({ ok: false, msg: String(error.message), errorCode: error.code, ...(error.decision ? { decision: error.decision } : {}) }, error.status);
  }
  return sessionError(error);
}

export function decisionVia(v: unknown, fallback: "web" | "mobile"): "web" | "lark" | "mobile" | "api" {
  return v === "web" || v === "mobile" || v === "api" ? v : fallback;
}

export async function sessionService(taskId: string) {
  return { service: createSessionService(taskId, cfg.architecture?.allowedRoots ?? []) };
}

/** 不信任 Content-Length：chunked/缺失/伪造时也必须在读取过程中硬停。 */
export async function readLimitedBody(req: Request, max: number): Promise<{ ok: true; bin: Buffer } | { ok: false }> {
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, bin: Buffer.alloc(0) };
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); return { ok: false }; }
    chunks.push(value);
  }
  return { ok: true, bin: Buffer.concat(chunks.map((c) => Buffer.from(c)), size) };
}

/** HEIC → JPEG：收原始字节，macOS sips 转码后回传 jpeg。皮肤壁纸与对话附件共用。 */
export async function heicToJpeg(req: Request): Promise<Response> {
  const raw = await readLimitedBody(req, 20 * 1024 * 1024);
  if (!raw.ok) return json({ ok: false, msg: "图片太大（>20MB）" }, 413);
  const { convertHeicToJpeg } = await import("./skins.ts");
  const r = await convertHeicToJpeg(raw.bin);
  if (!r.ok || !r.jpeg) return json({ ok: false, msg: r.msg || "转码失败" }, 400);
  return new Response(r.jpeg, { headers: { "Content-Type": "image/jpeg" } });
}

const DOMAIN_ROUTES = [
  routeVault,
  routeLark,
  routeToday,
  routeWork,
  routeSessionGateway,
  routeApprovals,
  routeAssistant,
  routeRoles,
] as const;

export async function handleWorkbench(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (p === "/api/logs") {
    const f = join(DATA, "logs", "daemon.log");
    if (!existsSync(f)) return json({ lines: [] });
    const n = parseInt(url.searchParams.get("lines") || "300", 10);
    const lines = tailRead(f, 256 * 1024).split("\n");
    return json({ lines: lines.slice(-n).filter(Boolean) });
  }
  const taskLog = p.match(/^\/api\/tasks\/([\w-]+)\/log$/);
  if (req.method === "GET" && taskLog) {
    const t = loadTasks().find((x) => x.id === taskLog[1]);
    if (!t) return json({ ok: false, msg: "任务不存在" }, 404);
    if (t.logFile && existsSync(t.logFile)) return json({ ok: true, text: tailRead(t.logFile, 60 * 1024) });
    return json({ ok: true, text: "(terminal 模式任务：过程在 Terminal 窗口/Claude transcript 里，结束后运行 own done 收割)" });
  }
  const taskById = p.match(/^\/api\/tasks\/([\w-]+)$/);
  if (req.method === "GET" && taskById) {
    const t = loadTasks().find((x) => x.id === taskById[1]);
    return t ? json(t) : json({ ok: false, msg: "任务不存在" }, 404);
  }
  if (p === "/api/skins" && req.method === "GET") return json((await import("./skins.ts")).listSkins());
  if (p === "/api/skins" && req.method === "POST") {
    const r = (await import("./skins.ts")).createSkin(await req.json());
    return json(r, r.ok ? 200 : 400);
  }
  if (p === "/api/skins/delete" && req.method === "POST") {
    const b = await req.json() as { id?: string };
    return json((await import("./skins.ts")).deleteSkin(String(b.id || "")));
  }
  if (p === "/api/skins/convert-heic" && req.method === "POST") return heicToJpeg(req);
  if (p === "/api/ui/lang" && req.method === "POST") {
    const body = await req.json().catch(() => ({})) as { lang?: string };
    if (body.lang !== "zh" && body.lang !== "en") return json({ ok: false, msg: "lang 只能是 zh 或 en" }, 400);
    (await import("./ui-lang.ts")).writeUiLang(body.lang);
    return json({ ok: true, lang: body.lang });
  }
  if (req.method === "POST" && p === "/api/presence") {
    const { markPresence, presenceState } = await import("./presence.ts");
    const body = await req.json().catch(() => ({})) as { client?: string; clientId?: string };
    const clientId = typeof body.clientId === "string" ? body.clientId.trim().slice(0, 80) : "";
    markPresence(String(body.client || "web").slice(0, 32), Date.now(), clientId || undefined);
    return json({ ok: true, ...presenceState() });
  }
  if (p === "/mcp/agent") return (await import("./agent-mcp.ts")).handleAgentMcp(req);
  if (req.method === "POST" && p === "/api/tasks/unsubscribe") {
    const body = await req.json().catch(() => ({})) as { id?: string; key?: string };
    const ok = (await import("./pr-watch-runner.ts")).unsubscribe(String(body.id || ""), String(body.key || ""));
    return json({ ok, msg: ok ? "已退订：这个 PR 的动静不再进这个任务" : "没有这条订阅" }, ok ? 200 : 404);
  }
  if (req.method === "GET" && p === "/api/stats") {
    const { parseStatsDays, STATS_SWEEP_MAX_AGE_MS, sweepUsage, usageStats } = await import("./usage-stats.ts");
    await sweepUsage({ maxAgeMs: STATS_SWEEP_MAX_AGE_MS });
    try { return json(await usageStats({ days: parseStatsDays(url.searchParams.get("days")) })); }
    catch (e) { log(`usage stats: 统计失败（${e instanceof Error ? e.message : e}）`); return json({ ok: false, msg: "用量统计暂时算不出来，稍后再试", errorCode: "USAGE_STATS_FAILED" }, 500); }
  }
  if (req.method === "GET" && p === "/api/insights") {
    const { parseInsightsDays, INSIGHTS_SWEEP_MAX_AGE_MS, sweepInsights, computeInsights } = await import("./insights/index.ts");
    const { STATS_SWEEP_MAX_AGE_MS, sweepUsage } = await import("./usage-stats.ts");
    const refresh = url.searchParams.get("refresh") === "1";
    const days = parseInsightsDays(url.searchParams.get("days"));
    await sweepUsage({ maxAgeMs: refresh ? 0 : STATS_SWEEP_MAX_AGE_MS });
    const sweepReport = await sweepInsights({ maxAgeMs: refresh ? 0 : INSIGHTS_SWEEP_MAX_AGE_MS });
    try { return json(await computeInsights({ days, refresh, sweepReport })); }
    catch (e) { log(`insights: 统计失败（${e instanceof Error ? e.message : e}）`); return json({ ok: false, msg: "运行洞察暂时算不出来，稍后再试", errorCode: "INSIGHTS_FAILED" }, 500); }
  }
  // agy 启动较慢，且会访问网络。只有实际展示 AGY 的客户端才请求，不阻塞另外两家。
  if (p === "/api/usage" && url.searchParams.get("provider") === "agy") {
    if (req.method !== "GET") return json({ ok: false }, 405);
    const { agyUsage } = await import("./agy-usage.ts");
    const agy = await agyUsage(cfg.providers?.agy);
    const sharedInfo = isLabEnabled("sharedInfoPages");
    const response = json({ ok: true, agy, ...(sharedInfo ? { quotaGuidePage: "v1" } : {}) });
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (p === "/api/usage") {
    const usage = await (await import("./provider-usage.ts")).providersUsage();
    const sharedInfo = isLabEnabled("sharedInfoPages");
    return json({ ok: true, ...usage, ...(sharedInfo ? { quotaGuidePage: "v1" } : {}) });
  }
  if (p === "/api/providers/catalog") {
    const force = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    const catalog = await (await import("./provider-catalog.ts")).providerCatalog({ force });
    const pilot = isLabEnabled("draftModelPage") && supportsDraftPage(catalog);
    const sharedInfo = isLabEnabled("sharedInfoPages");
    const response = json({
      ...catalog,
      ...(pilot ? { draftModelPage: "v1" } : {}),
      ...(sharedInfo ? { sharedInfoPages: { modelCapabilities: "v1", quotaGuide: "v1", forkGuide: "v1" } } : {}),
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (p === "/api/providers/draft-model-page") {
    return draftModelResponse(req, () => isLabEnabled("draftModelPage"),
      async () => (await import("./provider-catalog.ts")).providerCatalog());
  }
  if (p === "/api/providers/quota-guide-page") {
    return quotaGuideResponse(req, () => isLabEnabled("sharedInfoPages"), {
      readUsage: async () => (await import("./provider-usage.ts")).providersUsage(),
      readAgy: async () => (await import("./agy-usage.ts")).agyUsage(cfg.providers?.agy),
      timezone: () => cfg.timezone || "Asia/Shanghai",
    });
  }
  if (p === "/api/providers/model-capabilities-page") {
    return modelCapabilitiesResponse(req, () => isLabEnabled("sharedInfoPages"),
      async () => (await import("./provider-catalog.ts")).providerCatalog());
  }
  if (p === "/api/providers/fork-guide-page") {
    return forkGuideResponse(req, () => isLabEnabled("sharedInfoPages"),
      () => ({ codexForkEnabled: cfg.providers?.codex?.fork === true }));
  }

  for (const route of DOMAIN_ROUTES) {
    const res = await route(req, url);
    if (res) return res;
  }

  if (p === "/api/workflows") return (await import("./workflows/runtime.ts")).workflowRoute(req);

  // 协作室（Room）与统一一键交付路由
  if (p === "/api/rooms" || p.startsWith("/api/rooms/") || p === "/api/dev/deliver" || /^\/api\/tasks\/[^/]+\/upgrade-room$/.test(p)) {
    const roomRes = await (await import("./rooms/routes.ts")).handleRoomRoutes(req, url);
    if (roomRes) return roomRes;
  }

  return null;
}

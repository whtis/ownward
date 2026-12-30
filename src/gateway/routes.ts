// 会话交互网关（消息流、发送、队列、接力/分叉/重配、中断、输入权、附件、Runner 状态与外部会话旁观）路由（挂载于 workbench.ts）。
import { existsSync, readFileSync, realpathSync, statSync } from "fs";
import { basename, isAbsolute, join } from "path";
import { trackStartupSettings } from "../config/loaded-settings.ts";
import { canReplyWithQuote, parseMessageQuote, withQuoteIds, QUOTE_MISMATCH, QUOTE_TEXT_REQUIRED } from "../message-quote.ts";
import { loadTasks } from "../dispatch.ts";
import { isLabEnabled } from "../labs.ts";
import { createSessionService } from "../session-service.ts";
import { forkUnavailableReason, quotaUnavailable } from "./session-indicators.ts";
import { DATA, cfg, expandHome } from "../util.ts";
import { json, jsonWithEtag, readLimitedBody, sessionError, sessionService } from "../workbench.ts";

const pendingSettings = trackStartupSettings(cfg, "daemon");

/** 忙时输入队列：GET 投影；POST {action:"remove",queueId} 按稳定 queueId 撤回尚未发出的消息。 */
export async function queueRouteResponse(
  method: string,
  id: string,
  state: () => Promise<{ queued?: unknown[] }>,
  remove: (queueId: string) => Promise<{ removed: boolean; queued: unknown[] }>,
  body?: { action?: unknown; queueId?: unknown },
): Promise<Response> {
  if (!id) return json({ ok: false, msg: "缺 id" }, 400);
  if (method === "GET") { const current = await state(); return json({ ok: true, queued: current.queued ?? [] }); }
  if (method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
  if (body?.action !== "remove") return json({ ok: false, msg: "只支持 action=remove" }, 400);
  const queueId = typeof body?.queueId === "string" ? body.queueId : "";
  if (!queueId) return json({ ok: false, msg: "缺 queueId" }, 400);
  const r = await remove(queueId);
  if (!r.removed) return json({ ok: false, errorCode: "QUEUE_ITEM_GONE", msg: "这条已经发出，或已不在队列里", queued: r.queued }, 409);
  return json({ ok: true, msg: "已撤回", queued: r.queued });
}

export async function routeSessionGateway(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (p === "/api/uploads") {
    const U = await import("../session-uploads.ts");
    const scope = url.searchParams.get("scope") || "";
    try {
      if (req.method === "GET") return json({ ok: true, files: U.listUploads(scope).map(({ name, bytes }) => ({ name, bytes })) });
      if (req.method === "POST") {
        const declared = Number(req.headers.get("content-length") || 0);
        if (declared > U.UPLOAD_MAX_BYTES) return json({ ok: false, msg: `文件太大（${(declared / 1048576).toFixed(1)}MB）：单个文件上限 ${(U.UPLOAD_MAX_BYTES / 1048576).toFixed(0)}MB` }, 413);
        const raw = await readLimitedBody(req, U.UPLOAD_MAX_BYTES);
        if (!raw.ok) return json({ ok: false, msg: `文件超过 ${(U.UPLOAD_MAX_BYTES / 1048576).toFixed(0)}MB 上限` }, 413);
        const staged = U.stageUpload(scope, url.searchParams.get("name") || "upload", raw.bin);
        return json({ ok: true, name: staged.name, bytes: staged.bytes });
      }
      return json({ ok: false, msg: "method not allowed" }, 405);
    } catch (e: any) {
      const code = String(e?.code || "");
      return json({ ok: false, msg: String(e?.message || e), ...(code ? { errorCode: code } : {}) }, code === "UPLOAD_SCOPE_INVALID" || code === "UPLOAD_NAME_INVALID" ? 400 : code.startsWith("UPLOAD_") ? 413 : 500);
    }
  }
  if (req.method === "POST" && p === "/api/uploads/remove") {
    const U = await import("../session-uploads.ts");
    const body = await req.json() as { scope?: string; name?: string };
    try { return json({ ok: U.removeUpload(body.scope || "", body.name || ""), msg: "已移除" }); }
    catch (e: any) { return json({ ok: false, msg: String(e?.message || e) }, 400); }
  }

  if (p === "/api/dev/messages") {
    const id = url.searchParams.get("id") || "";
    const { parseMessageTail, tailMessages } = await import("../kernel/sessions/message-tail.ts");
    const around = parseMessageTail(url.searchParams.get("around"));
    if (around === null) return json({ ok: false, msg: "around 要非负整数" }, 400);
    const tail = parseMessageTail(url.searchParams.get("tail"));
    if (tail === null) return json({ ok: false, msg: "tail 要非负整数" }, 400);
    try {
      const service = (await sessionService(id)).service;
      const state = url.searchParams.get("refresh") === "1" ? await service.refreshHistory(id) : await service.state(id);
      const task = loadTasks().find((t) => t.id === id);
      let cwd = task?.cwd || task?.projectDir || "", extraDirs = task?.extraDirs ?? [];
      let session: import("../sessions/repository.ts").SessionRecord | null = null;
      try {
        const { SessionRepository } = await import("../sessions/repository.ts");
        const repo = new SessionRepository(DATA);
        session = repo.getByTaskId(id) ?? repo.getById(id);
        if (session) { cwd = session.cwd; extraDirs = session.extraDirs ?? []; }
      } catch { /* 旧数据或仓库暂不可读时使用任务快照 */ }
      let shown = state as any;
      try {
        const { mergeReceiptsIntoMessages, projectSessionReceipts } = await import("../session-receipts.ts");
        const taskIds = [...new Set([id, ...(session?.taskIds ?? [])])];
        const sessionIds = [...new Set([
          ...(session ? [session.id] : []),
          ...(Array.isArray(state.lineage) ? state.lineage.map((l) => l.sessionId) : []),
        ])];
        const receipts = projectSessionReceipts({ taskIds, sessionIds, dataRoot: DATA });
        if (receipts.length) shown = { ...shown, messages: mergeReceiptsIntoMessages(shown.messages ?? [], receipts) };
      } catch { /* 回执投影容错 */ }
      // 搜索只读附近窗口，不扩大全局轮询。接力、回执合并后须核对原文，不能直接使用旧序号。
      if (around !== undefined) {
        const { sessionIndex } = await import("../session-index.ts");
        const index = sessionIndex().locateMessage(id, url.searchParams.get("indexKey") || "", around, shown.messages || [], state.lineage);
        if (index < 0) return json({ ok: false, msg: "未找到这条消息" }, 404);
        const omitted = Math.max(0, index - 24);
        return json({ messages: withQuoteIds(id, shown.messages.slice(omitted, index + 25)), omitted, matchedOrd: index });
      }
      if (task?.subscriptions?.length || task?.threadInbox?.length) shown = { ...shown, threads: { keys: task.subscriptions ?? [], inbox: (task.threadInbox ?? []).length } };
      const breaker = state.control === "ownward" && state.operability !== "read-only"
        ? (await import("../heartbeat-breaker.ts")).getBreakerIncident()
        : null;
      const page = tailMessages({
        ...shown, cwd, extraDirs, ...(breaker && { breaker }),
        forkUnavailableReason: forkUnavailableReason(task, session, cfg.providers?.codex?.fork === true),
        ...(quotaUnavailable(session) && { quotaUnavailable: true }),
        ...(isLabEnabled("sharedInfoPages") && { forkGuidePage: "v1" }),
      }, tail);
      return jsonWithEtag(req, { ...page, messages: withQuoteIds(id, page.messages ?? []) });
    } catch (e) { return sessionError(e); }
  }

  if (p === "/api/system/session-store-status") {
    try {
      const { sessionStoreStatus } = await import("../sessions/repository.ts");
      const schema = JSON.parse(readFileSync(join(DATA, "schema.json"), "utf8"));
      const status = sessionStoreStatus(DATA);
      return json({ ...status, migrationApplied: Array.isArray(schema?.applied) && schema.applied.includes("stage6-kernel-sessions-v1") });
    } catch { return json({ primary: false, archivedOrphans: 0, migrationApplied: false, errorCode: "SESSION_STORE_STATUS_UNAVAILABLE" }, 503); }
  }
  if (p === "/api/system/session-runner-status") {
    let runner: any, client: any;
    try {
      const { RunnerClient } = await import("../runner/client.ts");
      client = new RunnerClient(DATA, 1_000);
      const reply = await client.request("ping", {});
      runner = { ok: true, required: true, pendingSettings: reply.body.pendingSettings, draining: reply.body.draining === true, activeRunCount: Array.isArray(reply.body.activeRuns) ? reply.body.activeRuns.length : 0, providers: Array.isArray(reply.body.providers) ? reply.body.providers : [] };
    } catch { runner = { ok: false, required: true, errorCode: "RUNNER_UNAVAILABLE", providers: [] }; }
    finally { client?.close(); }
    return json({ scope: "all", runner, pendingSettings: pendingSettings() });
  }
  if (p === "/api/system/session-command") {
    const commandId = url.searchParams.get("id") || "";
    if (!commandId) return json({ ok: false, msg: "缺 commandId" }, 400);
    const { RunnerCommandJournal } = await import("../runner/journals.ts");
    const { runnerCommandEvents } = await import("../kernel/sessions/runner-consumer.ts");
    let command;
    try {
      command = new RunnerCommandJournal(DATA).readStrict().find((c) => c.commandId === commandId);
    } catch { return sessionError(Object.assign(new Error("Runner journal 无法验证"), { code: "SESSION_RUNNER_JOURNAL_INVALID" })); }
    if (!command) return json({ ok: false, msg: "command 不存在" }, 404);
    // IPC query-command 默认只返回头 100 条。仅用 ping 判断在线状态，再按原命令完整身份读取持久事件（含归档）。
    let runnerReachable = false, client: import("../runner/client.ts").RunnerClient | undefined;
    try {
      const { RunnerClient } = await import("../runner/client.ts");
      client = new RunnerClient(DATA, 1_000);
      await client.request("ping", {});
      runnerReachable = true;
    } catch { /* 本地 durable journal 仍是真相 */ }
    finally { client?.close(); }
    let last;
    try { last = runnerCommandEvents(DATA, command).at(-1); }
    catch { return sessionError(Object.assign(new Error("Runner journal 无法验证"), { code: "SESSION_RUNNER_JOURNAL_INVALID" })); }
    return json({ ok: true, commandId, terminal: !!last && ["completed", "failed", "interrupted", "unknown-outcome"].includes(last.type), outcome: last?.type ?? "accepted", errorCode: last?.reason, stale: !runnerReachable });
  }
  if (req.method === "POST" && p === "/api/system/session-drain") {
    const body = await req.json() as { sessionId: string; commandId: string; confirm: string };
    try {
      const { KernelSessionService } = await import("../kernel/sessions/service.ts");
      return json({ ok: true, ...(await new KernelSessionService(DATA).drainUnknown(body)) });
    } catch (e) { return sessionError(e); }
  }

  if (req.method === "POST" && p === "/api/dev/add-dir") {
    const body = await req.json() as { id: string; dir: string };
    const dir = expandHome(String(body.dir || "").trim());
    if (!isAbsolute(dir)) return json({ ok: false, msg: "要绝对路径（或 ~ 开头）" }, 400);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return json({ ok: false, msg: "目录不存在" }, 400);
    try {
      const receipt = await (await sessionService(body.id)).service.addDirectory(body.id, dir);
      return json({ ok: true, msg: "已加入可写目录，下一轮对话生效", ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/set-access") {
    const body = await req.json() as { id: string; full: boolean };
    try {
      const receipt = (await (await sessionService(body.id)).service.setAccess(body.id, body.full ? "full-access" : "workspace")) || null;
      const approvals = receipt?.providerId === "claude" || receipt?.providerId === "codebuddy" || receipt?.providerId === "agy";
      const msg = !receipt || !approvals ? (body.full ? "已解除沙箱，下一轮对话生效" : "已恢复沙箱，下一轮对话生效")
        : body.full ? (receipt.approved ? `已切到全部放行：${receipt.approved} 个待批请求已放行，之后不再逐条询问` : "已切到全部放行，之后不再逐条询问")
        : receipt.running ? "已恢复逐条审批，最迟下一轮起生效" : "已恢复逐条审批";
      return json({ ok: true, msg, ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/send") {
    const { MAX_IMAGE_BODY_BYTES } = await import("../image-input.ts");
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_IMAGE_BODY_BYTES) return json({ ok: false, msg: `请求体太大（${(declared / 1048576).toFixed(1)}MB）：少发几张图或先压缩` }, 413);
    const raw = await readLimitedBody(req, MAX_IMAGE_BODY_BYTES);
    if (!raw.ok) return json({ ok: false, msg: "请求体太大：少发几张图或先压缩" }, 413);
    let body: { id: string; text: string; images?: { media_type: string; data: string }[]; clientMutationId?: string; uploadScope?: string; reopen?: boolean; quote?: unknown };
    try { body = JSON.parse(raw.bin.toString("utf8")); }
    catch { return json({ ok: false, msg: "请求 JSON 不合法" }, 400); }
    const target = loadTasks().find((t) => t.id === body?.id);
    if (target?.workflowAttemptId) return json({ ok: false, msg: "工作流节点只读，请在需求箱中处理" }, 409);
    if (target?.kind === "role-main" && target.mainNoRepo) {
      return json({ ok: false, msg: "旧无仓库角色主会话仅保留只读历史，请新建对话继续。" }, 409);
    }
    const quote = parseMessageQuote(body.quote);
    if (body.quote !== undefined) {
      if (!quote) return json({ ok: false, msg: QUOTE_MISMATCH }, 400);
      if (!canReplyWithQuote(body.text)) return json({ ok: false, msg: QUOTE_TEXT_REQUIRED }, 400);
      // 无效引用不得消费上传目录或为当前会话增加目录授权。
      if (body.uploadScope) {
        try { (await sessionService(body.id)).service.checkQuote(body.id, quote); }
        catch (e) { return sessionError(e); }
      }
    }
    let uploadTrailerText = "";
    if (body.uploadScope) {
      const U = await import("../session-uploads.ts");
      try {
        const { scope, files } = U.mergeUploadScope(body.uploadScope, body.id);
        if (files.length) {
          uploadTrailerText = U.uploadTrailer(files);
          const dir = U.uploadScopeDir(scope);
          let realDir = dir;
          try { realDir = realpathSync(dir); } catch { /* 刚落盘，兜底原路径 */ }
          const { SessionRepository } = await import("../sessions/repository.ts");
          const { PROVIDER_CAPABILITIES } = await import("../kernel/sessions/runner-consumer.ts");
          const session = new SessionRepository(DATA).getByTaskId(body.id);
          const granted = new Set(session?.extraDirs ?? []);
          const supportsAddDir = !session || PROVIDER_CAPABILITIES[session.providerId].has("add-dir");
          if (supportsAddDir && !granted.has(dir) && !granted.has(realDir)) {
            await createSessionService(body.id, [...(cfg.architecture?.allowedRoots ?? []), realDir]).addDirectory(body.id, realDir);
          }
        }
      } catch (e) { return sessionError(e); }
    }
    if (!body.text?.trim() && !body.images?.length && !uploadTrailerText) return json({ ok: false, msg: "内容为空" }, 400);
    const cmd = body.text?.trim();
    if (cmd === "/new" || cmd === "/clear") {
      try {
        const msg = await (await sessionService(body.id)).service.newSession(body.id);
        return json({ ok: true, queued: false, msg });
      } catch (e) { return sessionError(e); }
    }
    try {
      const service = (await sessionService(body.id)).service;
      const text = (body.text || "") + uploadTrailerText;
      const task = loadTasks().find((t) => t.id === body.id);
      const ordinary = task?.engine && task.roleId && !task.kind && !task.verticalId && !task.workflowAttemptId;
      if (ordinary) {
        const { SessionRepository } = await import("../sessions/repository.ts"), { grantAgentTools } = await import("../agent-mcp.ts"), { loadAgentTools } = await import("../agent-tool-registry.ts");
        const session = new SessionRepository(DATA).getByTaskId(task.id);
        if (session && (session.providerId === "claude" || session.providerId === "agy" || session.providerId === "codex")) { await loadAgentTools(); grantAgentTools(session.id, DATA, false, { kind: task.roomId ? "room-member" : "task" }); }
      }
      let outgoing = text;
      let sent: (() => void) | undefined;
      // 两种任务都在持久排队或 Runner 接收后才确认，重试按原请求号复用当时的上下文。
      if (task && (ordinary || task.subscriptions || task.threadInbox || task.threadSeen) && !/^\/\S/.test(text.trim())) {
        const { peekThreadInbox, acknowledgeThreadInbox } = await import("../pr-watch-runner.ts");
        const { delegationOutgoing } = await import("../delegation.ts");
        const inbox = peekThreadInbox(task.id);
        const identity = JSON.stringify({ text: body.text, images: body.images ?? [], uploadScope: body.uploadScope ?? "", reopen: !!body.reopen, quote });
        const out = ordinary
          ? delegationOutgoing(task, inbox.text + text, DATA, body.clientMutationId, identity, inbox.keys)
          : delegationOutgoing(task, inbox.text, DATA, body.clientMutationId, identity, inbox.keys, "thread");
        outgoing = ordinary ? out.text : out.text + text;
        sent = () => { out.commit(); acknowledgeThreadInbox(task.id, out.inboxKeys); };
      }
      const r = await service.send(body.id, { text: outgoing, images: body.images || [], ...(quote && { quote }), ...(ordinary ? { solo: true } : {}), ...(body.clientMutationId ? { clientMutationId: body.clientMutationId } : {}) });
      sent?.();
      (await import("../work-items.ts")).clearManualUnread([body.id]);
      const { archivedSessions, restoreSession } = await import("../archived-sessions.ts");
      const wasArchived = body.id in archivedSessions();
      if (wasArchived) restoreSession(body.id);
      void import("../archive-sync.ts")
        .then((m) => m.restoreTaskAndLinkedThreads(body.id, DATA, { alreadyRestoredTask: wasArchived }))
        .catch(() => {});
      return json({ ok: true, queued: r?.queued ?? false, ...(wasArchived ? { restored: true } : {}), msg: r?.queued ? "已加入队列，本轮结束自动发送" : "已发送", ...(r?.commandId ? { commandId: r.commandId, runId: r.runId } : {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/handoff") {
    const body = await req.json().catch(() => ({})) as { id?: string; providerId?: "claude" | "codex" | "codebuddy" | "agy" | "pi"; model?: string; effort?: string; reason?: string; confirmUnknownOutcome?: boolean };
    if (!body.id || !body.providerId || !["claude", "codex", "codebuddy", "agy", "pi"].includes(body.providerId)) return json({ ok: false, msg: "缺少合法 id/providerId" }, 400);
    if (body.providerId !== "claude" && loadTasks().some((t) => t.id === body.id && (t.kind === "role-main" || t.kind === "org-main"))) {
      const { SessionRepository } = await import("../sessions/repository.ts");
      if (new SessionRepository(DATA).getByTaskId(body.id)?.providerId !== body.providerId) {
        return json({ ok: false, msg: "主会话跨引擎接力需要继承原工具授权；可以在当前引擎内切换模型" }, 400);
      }
    }
    try {
      const result = await (await sessionService(body.id)).service.handoff(body.id, { providerId: body.providerId, ...(body.model ? { model: body.model } : {}), ...(body.effort ? { effort: body.effort } : {}), ...(body.reason ? { reason: body.reason } : {}), ...(body.confirmUnknownOutcome === true ? { confirmUnknownOutcome: true } : {}) });
      return json({ ok: true, msg: (result as { inPlace?: boolean }).inPlace ? `已就地切换${body.model ? ` 模型 ${body.model}` : ""}${body.effort ? ` 深度 ${body.effort}` : ""}，下一轮生效` : `已接力到 ${body.providerId}`, ...result });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/fork") {
    const body = await req.json().catch(() => ({})) as { id?: string; inheritCodexServiceTier?: unknown };
    const tier = body?.inheritCodexServiceTier;
    if (tier !== undefined && tier !== "default" && tier !== "priority") return json({ ok: false, msg: "分叉服务档位无效" }, 400);
    if (!body?.id || typeof body.id !== "string") return json({ ok: false, msg: "缺 id" }, 400);
    if (loadTasks().some((t) => t.id === body.id && (t.kind === "role-main" || t.kind === "org-main" || t.workflowAttemptId))) return json({ ok: false, msg: "主会话和工作流节点不能分叉" }, 400);
    try { const { forkTask } = await import("../dispatch.ts"); const task = await forkTask(body.id, tier === "default" || tier === "priority" ? tier : undefined); return json({ ok: true, msg: "已分叉到新会话，原会话不受影响", task }); } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/reconfigure") {
    const body = await req.json().catch(() => ({})) as { id?: string; model?: string; effort?: string };
    if (!body.id) return json({ ok: false, msg: "缺 id" }, 400);
    if (!body.model && !body.effort) return json({ ok: false, msg: "要给 model 或 effort" }, 400);
    try {
      const result = await (await sessionService(body.id)).service.reconfigure(body.id, { ...(body.model ? { model: body.model } : {}), ...(body.effort ? { effort: body.effort } : {}) });
      return json({ ok: true, msg: `已就地切换${body.model ? ` 模型 ${result.model}` : ""}${body.effort ? ` 深度 ${result.effort}` : ""}，下一轮生效`, ...result });
    } catch (e) { return sessionError(e); }
  }
  if (p === "/api/dev/queue") {
    try {
      const body = req.method === "POST" ? await req.json().catch(() => ({})) as any : undefined;
      const id = (typeof body?.id === "string" && body.id) || url.searchParams.get("id") || "";
      if (!id) return json({ ok: false, msg: "缺 id" }, 400);
      const { service } = await sessionService(id);
      return await queueRouteResponse(req.method, id, async () => await service.state(id), (queueId) => service.removeQueued(id, queueId), body);
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/interrupt") {
    const body = await req.json() as { id: string };
    try {
      const receipt = await (await sessionService(body.id)).service.interrupt(body.id);
      return json({ ok: true, msg: "已请求中断", ...(receipt || {}) });
    } catch (e) { return sessionError(e); }
  }
  if (req.method === "POST" && p === "/api/dev/control") {
    const body = await req.json() as { id: string; action: "take" | "release" };
    try {
      const result = await (await sessionService(body.id)).service.acquireControl(body.id, body.action === "take" ? "ownward" : "observing");
      const control = result.control;
      const msg = control === "ownward"
        ? "已接管输入权"
        : result.deferred ? "已释放（本轮结束后将断开后台进程，再在终端恢复）" : "已释放（回到只旁观）";
      return json({ ok: true, control, ...(result.deferred ? { deferred: true } : {}), msg });
    } catch (e) { return sessionError(e); }
  }

  if (p === "/api/cc/sessions") {
    const { listCcSessions } = await import("../cc-sessions.ts");
    const { listCodexSessions } = await import("../codex-sessions.ts");
    const { listAgySessions } = await import("../agy-sessions.ts");
    const { devObservationDto } = await import("../kernel/sessions/dev-observation.ts");
    const { readImportedSessions } = await import("../onboarding-index.ts");
    const { observedProjectMatcher } = await import("../observed-projects.ts");
    const { listRoles } = await import("../roles.ts");
    const { SessionRepository } = await import("../sessions/repository.ts");
    const imported = readImportedSessions();
    const byId = new Map(imported.map((s) => [s.id, s]));
    const latest = [...listCcSessions(), ...listCodexSessions(), ...listAgySessions()];
    const sessions = new Map([...imported, ...latest].map((s) => [s.id, s]));
    if (!sessions.size) return json([]);
    const owned = new Set<string>();
    const taskIds = new Set(loadTasks().map((t) => t.id));
    for (const s of new SessionRepository(DATA).list()) {
      if (!s.taskIds.some((id) => taskIds.has(id))) continue;
      for (const ref of [s.nativeRef, ...(s.previousRefs ?? [])]) {
        if (ref) owned.add(s.providerId + ":" + ref);
      }
    }
    const match = observedProjectMatcher(listRoles());
    const result = [];
    for (const meta of sessions.values()) {
      const provider = meta.id.startsWith("cdx:") ? "codex" : meta.id.startsWith("agy:") ? "agy" : "claude";
      const native = provider === "claude" ? meta.id.split("/").pop() : meta.id.split(":").at(-1);
      if (meta.source !== "app" && owned.has(provider + ":" + native)) continue;
      const role = match(meta.cwd, byId.get(meta.id)?.projectDir);
      result.push({ ...devObservationDto(meta), ...(role ? { roleId: role.id, roleName: role.name } : {}) });
    }
    return json(result.sort((a, b) => b.mtime - a.mtime));
  }
  if (req.method === "POST" && p === "/api/cc/adopt-capability") {
    try {
      const body = await req.json() as { id?: string };
      const { devAdoptCapabilities } = await import("../kernel/sessions/dev-adopt-capability.ts");
      return json({ ok: true, ...devAdoptCapabilities.issue(body.id || "") });
    } catch (error: any) {
      const code = String(error?.code || "DEV_SESSION_CANDIDATE_INVALID");
      return json({ ok: false, msg: String(error?.message || "无法签发接管凭证"), errorCode: code }, code === "DEV_SESSION_DISCOVERY_ACTIVE" ? 409 : 400);
    }
  }
  if (p === "/api/cc/session") {
    const id = url.searchParams.get("id") || "";
    const after = parseInt(url.searchParams.get("after") || "0", 10);
    const revision = url.searchParams.get("revision");
    const before = url.searchParams.has("before") ? Number(url.searchParams.get("before")) : undefined;
    try {
      const { readDevObservation } = await import("../kernel/sessions/dev-observation.ts");
      if (id.startsWith("cdx:")) {
        const { codexSessionPath, readCodexMessages } = await import("../codex-sessions.ts");
        return json(readDevObservation(codexSessionPath(id), after, revision, readCodexMessages, before));
      }
      if (id.startsWith("agy:")) {
        const { agySessionPath, readAgyMessages } = await import("../agy-sessions.ts");
        return json(readDevObservation(agySessionPath(id), after, revision, readAgyMessages, before));
      }
      const { ccSessionPath, readCcMessages } = await import("../cc-sessions.ts");
      return json(readDevObservation(ccSessionPath(id), after, revision, readCcMessages, before));
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 404); }
  }
  if (req.method === "POST" && p === "/api/cc/harvest") {
    const body = await req.json() as { id: string };
    const { harvestObservedSession } = await import("../harvest.ts");
    try {
      const file = await harvestObservedSession(String(body?.id || ""));
      return json(file ? { ok: true, msg: `已落盘: ${basename(file)}` } : { ok: false, msg: "会话内容太少或总结失败" });
    } catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  return null;
}

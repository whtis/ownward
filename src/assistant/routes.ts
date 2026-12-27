// 主助手（Ownward 大总管）对话、控制、图片、选角与事卡归档路由（挂载于 workbench.ts）。
import { json, readLimitedBody, sessionError } from "../workbench.ts";

export async function routeAssistant(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/assistant" && !p.startsWith("/api/assistant/")) return null;

  if (req.method === "GET" && p === "/api/assistant") {
    const { assistantState, assistantControlState, assistantReplyEngine } = await import("../assistant.ts");
    const threadId = url.searchParams.get("threadId")?.trim();
    if (threadId !== undefined && !threadId) return json({ ok: false, msg: "缺少话题 ID" }, 400);
    const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "200", 10) || 200));
    const state = assistantState(limit, undefined, threadId);
    if (threadId && !state.messages.length) return json({ ok: false, msg: "未找到这条会话" }, 404);
    const ids = threadId ? new Set(state.messages.map((m) => m.id)) : undefined;
    return json({ ...state, replyEngine: assistantReplyEngine(state.messages, threadId), ...await assistantControlState(ids) });
  }
  if (req.method === "POST" && p === "/api/assistant/control") {
    const body = await req.json().catch(() => null) as { action?: unknown; target?: unknown; confirm?: unknown } | null;
    if (!body || typeof body.target !== "string" || !/^[\w.:-]{1,128}$/.test(body.target)
        || (body.action !== "stop" && body.action !== "withdraw" && (body.action !== "resolve" || body.confirm !== "MARK_UNKNOWN_OUTCOME"))) {
      return json({ ok: false, msg: "缺少有效的会话操作、目标或确认" }, 400);
    }
    const target = body.target;
    const { mutateAssistantTurn } = await import("../assistant.ts");
    try {
      const r = await mutateAssistantTurn(body.action === "resolve" ? { action: "resolve", target, confirm: "MARK_UNKNOWN_OUTCOME" } : { action: body.action, target });
      return json(r, r.ok ? 200 : 409);
    } catch (e) {
      if ((e as { code?: string })?.code === "SESSION_RUN_CHANGED") return json({ ok: false, errorCode: "SESSION_RUN_CHANGED", msg: "这轮已结束或已切换，请查看最新状态" }, 409);
      return sessionError(e);
    }
  }
  if (req.method === "GET" && p === "/api/assistant/image") {
    const { assistantImageFile } = await import("../assistant.ts");
    const f = assistantImageFile(url.searchParams.get("msg") || "", Number(url.searchParams.get("i") || -1));
    if (!f) return new Response("not found", { status: 404 });
    return new Response(Bun.file(f.path), { headers: { "Content-Type": f.mediaType, "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" } });
  }
  // 主助手两条发送路都收图：先按带图上限流式读，避免超限大 JSON 撑爆内存
  const readAssistantBody = async (): Promise<Record<string, unknown> | Response> => {
    const { MAX_IMAGE_BODY_BYTES } = await import("../image-input.ts");
    const declared = Number(req.headers.get("content-length") || 0);
    if (declared > MAX_IMAGE_BODY_BYTES) return json({ ok: false, msg: `请求体太大（${(declared / 1048576).toFixed(1)}MB）：少发几张图或先压缩` }, 413);
    const raw = await readLimitedBody(req, MAX_IMAGE_BODY_BYTES);
    if (!raw.ok) return json({ ok: false, msg: "请求体太大：少发几张图或先压缩" }, 413);
    try { const b = JSON.parse(raw.bin.toString("utf8")); return b && typeof b === "object" && !Array.isArray(b) ? b : {}; } catch { return {}; }
  };
  if (req.method === "POST" && p === "/api/assistant/send") {
    const got = await readAssistantBody();
    if (got instanceof Response) return got;
    const { assistantEngine } = await import("../assistant.ts");
    let engine;
    try { engine = assistantEngine(got.engine); } catch (e) { return json({ ok: false, msg: (e as Error).message }, 400); }
    const body = got as { text?: unknown; clientMutationId?: unknown; resendOf?: unknown; images?: unknown; uploadScope?: unknown; answers?: unknown; threadId?: unknown; newThread?: unknown; quote?: unknown };
    if (body.newThread !== undefined && typeof body.newThread !== "boolean") return json({ ok: false, msg: "新建会话参数无效" }, 400);
    const { assistantImagesOf, assistantNew, assistantSend, assistantUploadsOf, isNewConversationCommand, textForSend } = await import("../assistant.ts");
    const uploadScope = typeof body.uploadScope === "string" && body.uploadScope.trim() ? body.uploadScope.trim() : undefined;
    if (body.quote === undefined && isNewConversationCommand(body.text) && !(Array.isArray(body.images) && body.images.length) && !uploadScope) {
      if (body.newThread || body.threadId) return json({ ok: false, msg: "请从会话列表新建会话" }, 400);
      const r = await assistantNew();
      return json(r, r.ok ? 200 : 409);
    }
    const input = typeof body.text === "string" ? body.text : "";
    // 引用回复的正文一定是本次输入，不能命中旧客户端按截短正文猜测重发的兼容逻辑。
    const text = body.quote === undefined ? textForSend(input, typeof body.resendOf === "string" ? body.resendOf : undefined) : input;
    const resendOf = typeof body.resendOf === "string" ? body.resendOf : undefined;
    const threadId = typeof body.threadId === "string" ? body.threadId : undefined;
    const r = assistantSend(text, typeof body.clientMutationId === "string" ? body.clientMutationId : undefined, undefined, body.images, assistantImagesOf(resendOf), body.answers, resendOf, threadId, engine, uploadScope, assistantUploadsOf(resendOf), body.newThread === true, body.quote);
    if (r.ok && threadId) (await import("../work-items.ts")).clearManualUnread([`as:${threadId}`]);
    return json(r, r.ok ? 200 : 400);
  }
  if (req.method === "POST" && p === "/api/assistant/new") {
    const { assistantNew } = await import("../assistant.ts");
    const r = await assistantNew();
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/dispatch-role") {
    const got = await readAssistantBody();
    if (got instanceof Response) return got;
    const body = got as { roleId?: unknown; text?: unknown; images?: unknown; uploadScope?: unknown };
    if (typeof body.roleId !== "string" || typeof body.text !== "string") return json({ ok: false, msg: "缺 roleId / text" }, 400);
    const uploadScope = typeof body.uploadScope === "string" && body.uploadScope.trim() ? body.uploadScope.trim() : undefined;
    const { dispatchToRole, assistantEngine } = await import("../assistant.ts");
    let engine;
    try { engine = assistantEngine(got.engine); } catch (e) { return json({ ok: false, msg: (e as Error).message }, 400); }
    const r = await dispatchToRole(body.roleId, body.text, body.images, engine, uploadScope);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/role-proposal") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ ok: false, msg: "角色建议请求格式不对" }, 400);
    const { confirmRoleProposal } = await import("../role-proposals.ts");
    const r = await confirmRoleProposal(body as Record<string, unknown>);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/choose") {
    const body = await req.json().catch(() => ({})) as { askId?: unknown; roleId?: unknown };
    if (typeof body.askId !== "string" || typeof body.roleId !== "string") return json({ ok: false, msg: "缺 askId / roleId" }, 400);
    const { assistantChoose } = await import("../assistant.ts");
    const r = await assistantChoose(body.askId, body.roleId);
    return json(r, r.ok ? 200 : 409);
  }
  if (req.method === "POST" && p === "/api/assistant/archive") {
    const body = await req.json().catch(() => ({})) as { threadId?: unknown; archived?: unknown; taskIds?: unknown; roomIds?: unknown };
    if (typeof body.threadId !== "string") return json({ ok: false, msg: "缺 threadId" }, 400);
    const taskIds = Array.isArray(body.taskIds) ? body.taskIds.filter((x): x is string => typeof x === "string" && !!x.trim()) : undefined;
    const roomIds = Array.isArray(body.roomIds) ? body.roomIds.filter((x): x is string => typeof x === "string" && !!x.trim()) : undefined;
    const { syncArchiveThread } = await import("../archive-sync.ts");
    const r = await syncArchiveThread(body.threadId, body.archived !== false, {
      ...(taskIds !== undefined ? { taskIds } : {}),
      ...(roomIds !== undefined ? { roomIds } : {}),
    });
    const { status, ...payload } = r;
    return json(payload, status);
  }
  return null;
}

// 审批 Decision（列表/单查/作答/会话档位）与已记住授权规则路由（挂载于 workbench.ts）。
import { DATA } from "../util.ts";
import { decisionError, decisionVia, json } from "../workbench.ts";

export async function routeApprovals(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (req.method === "GET" && p === "/api/decisions") {
    const { approvalService, parseDecisionsLimit, DECISIONS_LIMIT_MAX } = await import("../kernel/approval/service.ts");
    const { isRoomsLabEnabled } = await import("../labs.ts");
    const { hiddenRoomTaskIds, isHiddenRoomDecision } = await import("../rooms/store.ts");
    const raw = url.searchParams.get("state"), taskId = url.searchParams.get("taskId");
    const state = raw === "pending" || raw === "decided" || raw === "expired" ? raw : null;
    if (raw && !state) return json({ ok: false, msg: "state 只能是 pending / decided / expired", errorCode: "DECISION_STATE_INVALID" }, 400);
    const limit = parseDecisionsLimit(url.searchParams.get("limit"));
    if (limit === null) return json({ ok: false, msg: `limit 只能是 1–${DECISIONS_LIMIT_MAX} 的整数`, errorCode: "DECISION_LIMIT_INVALID" }, 400);
    const roomsOn = isRoomsLabEnabled();
    if (roomsOn) {
      const page = approvalService().listPage({ ...(state ? { state } : {}), ...(taskId ? { taskId } : {}), limit });
      const res = json(page.items); res.headers.set("X-Total-Count", String(page.total)); return res;
    }
    const hiddenTasks = hiddenRoomTaskIds(DATA, false);
    const visible = approvalService().list({ ...(state ? { state } : {}), ...(taskId ? { taskId } : {}) })
      .filter((d) => !isHiddenRoomDecision(d, hiddenTasks, false));
    const res = json(visible.slice(0, limit)); res.headers.set("X-Total-Count", String(visible.length)); return res;
  }
  if (p.startsWith("/api/decisions/")) {
    const { approvalService } = await import("../kernel/approval/service.ts");
    let id: string; try { id = decodeURIComponent(p.slice("/api/decisions/".length)); } catch { return json({ ok: false, msg: "id 非法", errorCode: "DECISION_ID_INVALID" }, 400); }
    if (req.method === "GET") { const d = approvalService().get(id); return d ? json(d) : json({ ok: false, msg: "审批不存在", errorCode: "DECISION_NOT_FOUND" }, 404); }
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({})) as { choice?: unknown; answer?: unknown; remember?: unknown; via?: unknown };
      try { const decision = await approvalService().decide(id, body, decisionVia(body.via, "web")); return json({ ok: true, msg: "已提交", decision }); }
      catch (e) { return decisionError(e); }
    }
  }
  if (req.method === "POST" && p === "/api/dev/approval-mode") {
    const body = await req.json().catch(() => ({})) as { id?: unknown; mode?: unknown };
    const { parseApprovalMode } = await import("../kernel/approval/decision.ts");
    const mode = parseApprovalMode(body.mode);
    if (typeof body.id !== "string" || !mode) return json({ ok: false, msg: "缺 id，或 mode 不是 ask / never / all-access", errorCode: "APPROVAL_MODE_INVALID" }, 400);
    const { approvalService } = await import("../kernel/approval/service.ts");
    try {
      const r = await approvalService().setMode(body.id, mode);
      const label = { ask: "逐条判断（策略能答的自动答）", never: "每条都问我", "all-access": "全部放行" }[mode];
      return json({ ok: true, msg: `已切到「${label}」${r.approved ? `：${r.approved} 个待批请求已放行` : ""}`, ...r });
    } catch (e) { return decisionError(e); }
  }
  if (p === "/api/approvals") {
    const { listRules, ruleHitCounts } = await import("../approval.ts");
    const rules = listRules(), hits = ruleHitCounts(rules);
    const { loadTasks } = await import("../dispatch.ts");
    const tasks = new Map(loadTasks().map((t) => [t.id, t] as const));
    const origin = (taskId: string | undefined) => {
      if (!taskId) return {};
      const t = tasks.get(taskId);
      return { origin: { taskId, ...(t?.title || t?.task ? { title: (t.title || t.task).slice(0, 80) } : {}), ...(t?.roleName ? { roleName: t.roleName } : {}), ...(t?.project ? { project: t.project } : {}) } };
    };
    return json(rules.map((r) => ({ ...r, hits: hits.get(r.id) ?? 0, ...origin(r.taskId) })));
  }
  if (req.method === "POST" && p === "/api/approvals/revoke") {
    const body = await req.json() as { id: string };
    const { revokeRule } = await import("../approval.ts");
    const ok = revokeRule(body.id);
    return json({ ok, msg: ok ? "已撤销" : "规则不存在或已撤销" }, ok ? 200 : 404);
  }
  if (req.method === "POST" && p === "/api/approvals/revoke-many") {
    const body = await req.json().catch(() => ({})) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string" && !!x) : null;
    if (!ids || !ids.length) return json({ ok: false, msg: "缺 ids（要撤销的规则 id 列表）", errorCode: "APPROVAL_IDS_REQUIRED" }, 400);
    const { revokeRules } = await import("../approval.ts");
    const r = revokeRules(ids, "web");
    return json({ ok: true, msg: r.revoked ? `已撤销 ${r.revoked} 条` : "没有可撤销的规则（都已撤销）", ...r });
  }
  return null;
}

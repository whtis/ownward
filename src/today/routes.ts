// 今日总览、行动项、目标、日程与本机定时调度路由（挂载于 workbench.ts）。
import { chooseActionOption } from "../action-choice.ts";
import { isInvestigable, listActions, patchActionRef, setActionState, setActionStates } from "../actions.ts";
import { log } from "../util.ts";
import { json } from "../workbench.ts";

export async function routeToday(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (p === "/api/schedules") {
    const { listSchedules } = await import("../schedules.ts");
    const all = url.searchParams.get("all") === "1";
    return json(await listSchedules(url.searchParams.get("system") === "1", all));
  }
  if (req.method === "POST" && p === "/api/schedules/run") {
    const body = await req.json() as { label: string };
    const { runScheduleNow } = await import("../schedules.ts");
    try { await runScheduleNow(body.label); return json({ ok: true, msg: "已触发运行" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/schedules/toggle") {
    const body = await req.json() as { label: string; path: string; enable: boolean };
    const { toggleSchedule } = await import("../schedules.ts");
    try { await toggleSchedule(body.label, body.path, body.enable); return json({ ok: true, msg: body.enable ? "已启用" : "已停用" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/schedules/update") {
    const body = await req.json() as { label: string; path: string; spec: any };
    const { updateSchedule } = await import("../schedules.ts");
    try { await updateSchedule(body.label, body.path, body.spec); return json({ ok: true, msg: "调度已更新并重载" }); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (p === "/api/role-automations/calendar" && req.method === "GET") {
    const { buildShiftCalendarOverview } = await import("../shift/calendar.ts");
    return json(buildShiftCalendarOverview({
      from: url.searchParams.get("from") || undefined,
      days: Number(url.searchParams.get("days")) || 7,
    }));
  }
  if (p === "/api/calendar/today") {
    const { todayMeetings } = await import("../calendar.ts");
    try { return json(await todayMeetings(url.searchParams.get("force") === "1")); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/actions/choose") {
    const body = await req.json().catch(() => ({})) as { id?: string; option?: string; source?: string };
    const r = await chooseActionOption(body);
    return json(r.body, r.status);
  }
  if (p === "/api/attention") {
    const { collectAttention } = await import("../attention.ts");
    return json(await collectAttention());
  }
  if (req.method === "POST" && p === "/api/memory/goals/confirm") {
    const { confirmGoals } = await import("../memory.ts");
    try { return json(await confirmGoals()); }
    catch (e) { return json({ ok: false, msg: String(e instanceof Error ? e.message : e) }, 500); }
  }
  if (p === "/api/actions") return json(listActions());
  if (req.method === "POST" && p === "/api/actions/state") {
    const body = await req.json() as { id?: string; ids?: string[]; state: "snoozed" | "dismissed" | "resolved"; snoozeMin?: number };
    if (!["snoozed", "dismissed", "resolved"].includes(body.state)) return json({ ok: false, msg: "未知状态" }, 400);
    const label = { snoozed: "稍后再说", dismissed: "已忽略", resolved: "已完成" }[body.state];
    const { broadcastInbox } = await import("../server.ts");
    if (Array.isArray(body.ids)) {
      const ids = body.ids.filter((x): x is string => typeof x === "string" && !!x);
      if (!ids.length) return json({ ok: false, msg: "没有选中任何行动项" }, 400);
      if (ids.length > 500) return json({ ok: false, msg: "一次最多处理 500 条" }, 400);
      const n = setActionStates(ids, body.state, body.snoozeMin || 120);
      broadcastInbox("actions");
      return json({ ok: n > 0, changed: n, msg: n === ids.length ? `${label} ${n} 条` : n ? `${label} ${n} 条（另 ${ids.length - n} 条已不在待办中）` : "选中的行动项都已不在待办中" });
    }
    if (!body.id) return json({ ok: false, msg: "缺 id" }, 400);
    const ok = setActionState(body.id, body.state, body.snoozeMin || 120);
    broadcastInbox("actions");
    return json({ ok, msg: label });
  }
  if (req.method === "POST" && p === "/api/actions/investigate") {
    const body = await req.json().catch(() => null) as { id?: string } | null;
    if (!body?.id || typeof body.id !== "string") return json({ ok: false, msg: "缺 id" }, 400);
    const action = listActions(false).find((a) => a.id === body.id);
    if (!action) return json({ ok: false, msg: "行动项不存在或已收尾" }, 404);
    if (action.ref?.task_id) return json({ ok: false, msg: "这件事已经挂着任务了", taskId: action.ref.task_id }, 409);
    if (!isInvestigable(action)) return json({ ok: false, msg: "这件事要你来审/决定，不是故障，没有根因可查——直接去处理它" }, 400);
    const { dispatchTask, loadTasks } = await import("../dispatch.ts");
    const targetDir = action.ref?.task_id ? loadTasks().find((t) => t.id === action.ref?.task_id)?.projectDir : undefined;
    let task: { id: string };
    try { task = await dispatchTask({ dir: targetDir, prompt: `排查【${action.title}】的根本原因并提供修复建议：${action.reason}${action.ref?.url ? `\n相关链接：${action.ref.url}` : ""}` }); }
    catch (e: any) { return json({ ok: false, msg: String(e?.message || e), ...(e?.code ? { errorCode: e.code } : {}) }, e?.code === "VERTICAL_CWD_NOT_GRANTED" || e?.code === "VERTICAL_ROOT_UNAVAILABLE" ? 403 : e?.code === "DISPATCH_DIR_MISSING" ? 400 : 500); }
    patchActionRef(action.id, { task_id: task.id, investigated_at: new Date().toISOString() });
    log(`workbench: investigate ${action.id} → task ${task.id}`);
    return json({ ok: true, taskId: task.id });
  }
  if (req.method === "GET" && p === "/api/goals") {
    const { getActiveGoals } = await import("../goals.ts");
    return json(getActiveGoals() || { week: "", goals: [] });
  }
  if (req.method === "POST" && p === "/api/goals/toggle") {
    const body = await req.json().catch(() => null) as { id?: unknown; done?: unknown } | null;
    if (typeof body?.id !== "string" || typeof body.done !== "boolean") return json({ ok: false, msg: "缺 id 或 done" }, 400);
    const { toggleGoal } = await import("../goals.ts");
    const ok = toggleGoal(body.id, body.done);
    return json(ok ? { ok } : { ok, msg: "目标已变动，请刷新后再勾" }, ok ? 200 : 409);
  }
  return null;
}

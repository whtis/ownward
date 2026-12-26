// 今日总览、行动项、目标、日程与本机定时调度路由（挂载于 workbench.ts）。
import { chooseActionOption } from "../action-choice.ts";
import { isInvestigable, listActions, patchActionRef, setActionState, setActionStates } from "../actions.ts";
import { log } from "../util.ts";
import { json, readLimitedBody } from "../workbench.ts";

export async function routeToday(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (p === "/api/today/comparisons") {
    const { comparisons } = await import("./comparisons.ts");
    const { QueueError } = await import("./dispatch-queue.ts");
    try {
      if (req.method === "GET") return json(await comparisons.snapshot(Number(url.searchParams.get("limit"))));
      if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
      const body = await readLimitedBody(req, 80_000);
      if (!body.ok) return json({ ok: false, msg: "任务内容过长" }, 413);
      let action: unknown;
      try { action = JSON.parse(body.bin.toString("utf8")); }
      catch { return json({ ok: false, msg: "请求体必须是合法 JSON" }, 400); }
      return json(await comparisons.apply(action));
    } catch (e) {
      if (e instanceof QueueError) return json({ ok: false, msg: e.message }, e.status);
      log(`comparisons: ${e}`);
      return json({ ok: false, msg: "无法读写双方案记录，请检查服务日志" }, 500);
    }
  }
  if (p === "/api/today/dispatch-queue") {
    const { dispatchQueue, QueueError } = await import("./dispatch-queue.ts");
    try {
      if (req.method === "GET") return json(dispatchQueue.snapshot());
      if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
      const body = await readLimitedBody(req, 1_250_000); // 20 × 10000 字，含 JSON 转义
      if (!body.ok) return json({ ok: false, msg: "任务内容过长" }, 413);
      let action: unknown;
      try { action = JSON.parse(body.bin.toString("utf8")); }
      catch { return json({ ok: false, msg: "请求体必须是合法 JSON" }, 400); }
      return json(dispatchQueue.apply(action));
    } catch (e) {
      if (e instanceof QueueError) return json({ ok: false, msg: e.message }, e.status);
      log(`dispatch queue: ${e}`);
      return json({ ok: false, msg: "无法读写派发队列，请检查服务日志" }, 500);
    }
  }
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
      timezone: url.searchParams.get("timezone") || undefined,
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
  if (p === "/api/today/memory-review") {
    const { listMemoryReview, applyMemoryReview } = await import("./memory-review.ts");
    if (req.method === "GET") return json(await listMemoryReview());
    if (req.method === "POST") {
      const r = await applyMemoryReview(await req.json().catch(() => null));
      if (r.results?.some((x) => x.ok)) {
        try { await (await import("../memory.ts")).sweepCandidateReminders(); }
        catch (e) { log("memory: 审核后刷新提醒失败 " + e); }
        (await import("../server.ts")).broadcastInbox("actions");
      }
      return json(r);
    }
  }
  if (req.method === "GET" && p === "/api/today/memory-triage") {
    const { buildMemoryBriefing } = await import("../memory-triage.ts");
    const days = Number(url.searchParams.get("days")) || undefined;
    const limit = Number(url.searchParams.get("limit")) || undefined;
    const { briefing, records } = buildMemoryBriefing({ days, limit });
    return json({ ok: true, briefing, records });
  }
  if (req.method === "POST" && p === "/api/today/memory-triage/undo") {
    const body = await req.json().catch(() => null) as { scope?: string; id?: string; restoreToPending?: boolean } | null;
    if (!body || typeof body.id !== "string" || !body.id.trim()) return json({ ok: false, msg: "缺少处理记录 id" }, 400);
    const { WORK_SCOPE } = await import("../paths.ts");
    const { undoMemoryTriageEntry } = await import("../memory-triage.ts");
    const scope = (body.scope === undefined ? WORK_SCOPE : body.scope) as import("../paths.ts").Scope;
    const r = undoMemoryTriageEntry(scope, body.id.trim(), { restoreToPending: body.restoreToPending });
    if (r.ok) {
      try { await (await import("../memory.ts")).sweepCandidateReminders(); }
      catch (e) { log("memory: 撤销后刷新提醒失败 " + e); }
      (await import("../server.ts")).broadcastInbox("actions");
    }
    const status = r.ok ? 200 : (r as { code?: string }).code === "not_found" ? 404 : (r as { code?: string }).code === "conflict" ? 409 : 400;
    return json(r, status);
  }
  if (req.method === "POST" && p === "/api/today/memory-triage/run") {
    const body = await req.json().catch(() => ({})) as { scopes?: string[]; dryRun?: boolean } | null;
    const { triagePendingCandidates } = await import("../memory-triage.ts");
    const res = triagePendingCandidates({
      scopes: Array.isArray(body?.scopes) ? body!.scopes as import("../paths.ts").Scope[] : undefined,
      dryRun: body?.dryRun === true,
    });
    if (!res.dryRun) {
      try { await (await import("../memory.ts")).sweepCandidateReminders(); }
      catch (e) { log("memory: 批处理后刷新提醒失败 " + e); }
      (await import("../server.ts")).broadcastInbox("actions");
    }
    return json(res);
  }
  if (req.method === "POST" && p === "/api/today/runner-recheck") {
    const { recheckRunnerAlert } = await import("./recovery.ts");
    const r = await recheckRunnerAlert();
    if (r.resolved) (await import("../server.ts")).broadcastInbox("actions");
    return json(r);
  }
  if (req.method === "GET" && p === "/api/today/goals") {
    const { previewGoals } = await import("../memory.ts");
    try { return json(previewGoals()); }
    catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }); }
  }
  if (req.method === "POST" && p === "/api/memory/goals/confirm") {
    const { confirmGoals } = await import("../memory.ts");
    try {
      const r = await confirmGoals(await req.json().catch(() => null) as Parameters<typeof confirmGoals>[0]);
      if (r.ok) (await import("../server.ts")).broadcastInbox("actions");
      return json(r);
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }); }
  }
  // 供整理员 Shift / 自动化写入记忆：默认兼容原有待审池追加；传 autoTriage=true 时走服务端分级自动处理引擎（保留证据、可撤销、强制隔离）
  if (req.method === "POST" && p === "/api/memory/candidates") {
    const body = await req.json().catch(() => null) as {
      scope?: string;
      date?: string;
      autoTriage?: boolean;
      items?: Array<{
        type?: string; text?: string; evidence?: string; suggest?: string; sourceId?: string;
        confidence?: "high" | "medium" | "low"; uncertain?: boolean; major?: boolean;
        lowValue?: boolean; progressUpdate?: boolean; dispositionHint?: import("../memory-triage.ts").TriageAction; reason?: string;
      }>;
      type?: string;
      text?: string;
      evidence?: string;
      suggest?: string;
      sourceId?: string;
      confidence?: "high" | "medium" | "low";
      uncertain?: boolean;
      major?: boolean;
      lowValue?: boolean;
      progressUpdate?: boolean;
      dispositionHint?: import("../memory-triage.ts").TriageAction;
      reason?: string;
    } | null;
    if (!body) return json({ ok: false, msg: "请求体不是 JSON" }, 400);
    const { WORK_SCOPE } = await import("../paths.ts");
    const { fmt } = await import("../util.ts");
    const scope = (body.scope === undefined ? WORK_SCOPE : body.scope) as import("../paths.ts").Scope;
    const date = typeof body.date === "string" && body.date.trim() ? body.date.trim() : fmt(new Date(), "date");
    const rawItems = Array.isArray(body.items)
      ? body.items
      : body.text
        ? [{
          type: body.type, text: body.text, evidence: body.evidence, suggest: body.suggest, sourceId: body.sourceId,
          confidence: body.confidence, uncertain: body.uncertain, major: body.major,
          lowValue: body.lowValue, progressUpdate: body.progressUpdate, dispositionHint: body.dispositionHint, reason: body.reason,
        }]
        : [];
    if (body.autoTriage === true) {
      const { ingestGlobalMemoryItems } = await import("../memory-triage.ts");
      const r = ingestGlobalMemoryItems(scope, date, rawItems);
      if (r.ok && (r.added > 0 || r.summary.total > 0)) {
        try { await (await import("../memory.ts")).sweepCandidateReminders(); }
        catch (e) { log("memory: 自动分级写入后刷新提醒失败 " + e); }
        (await import("../server.ts")).broadcastInbox("actions");
      }
      return json(r, r.ok ? 200 : 400);
    }
    const { appendGlobalMemoryCandidates } = await import("../memory.ts");
    const items = rawItems.map((x) => ({
      type: String(x?.type ?? "note"),
      text: String(x?.text ?? ""),
      evidence: x?.evidence ? String(x.evidence) : undefined,
      suggest: x?.suggest ? String(x.suggest) : undefined,
      sourceId: x?.sourceId ? String(x.sourceId) : undefined,
    }));
    const r = appendGlobalMemoryCandidates(scope, date, items);
    return json(r, r.ok ? 200 : 400);
  }
  if (p === "/api/actions") {
    const { todayActionView } = await import("./action-view.ts");
    return json(todayActionView());
  }
  if (req.method === "POST" && p === "/api/actions/state") {
    const body = await req.json() as { id?: string; ids?: string[]; state: "snoozed" | "dismissed" | "resolved"; snoozeMin?: number };
    if (!["snoozed", "dismissed", "resolved"].includes(body.state)) return json({ ok: false, msg: "未知状态" }, 400);
    const label = { snoozed: "稍后再说", dismissed: "已忽略", resolved: "已关闭提醒" }[body.state];
    const { broadcastInbox } = await import("../server.ts");
    const { todayActionView } = await import("./action-view.ts");
    // 重新核对用户现在能看见的待办，过期周次、推迟项和自动恢复项都不能被旧页面误关。
    const visible = new Map(todayActionView(false).map(a => [a.id, a]));
    if (Array.isArray(body.ids)) {
      const ids = body.ids.filter((x): x is string => typeof x === "string" && !!x);
      if (!ids.length) return json({ ok: false, msg: "没有选中任何行动项" }, 400);
      if (ids.length > 500) return json({ ok: false, msg: "一次最多处理 500 条" }, 400);
      const live = ids.filter(id => visible.has(id));
      if (live.some(id => visible.get(id)?.kind === "approve" || visible.get(id)?.options?.length || /^(runner-uncertain|system):/.test(id)))
        return json({ ok: false, msg: "审批、选择和异常核对须单独处理" }, 400);
      if (live.some(id => id.startsWith("memory:")) && live.some(id => !id.startsWith("memory:")))
        return json({ ok: false, msg: "记忆提醒请单独处理" }, 400);
      const n = setActionStates(live, body.state, body.snoozeMin || 120);
      broadcastInbox("actions");
      return json({ ok: n > 0, changed: n, msg: n === ids.length ? `${label} ${n} 条` : n ? `${label} ${n} 条（另 ${ids.length - n} 条已不在待办中）` : "选中的行动项都已不在待办中" });
    }
    if (!body.id) return json({ ok: false, msg: "缺 id" }, 400);
    const ok = visible.has(body.id) && setActionState(body.id, body.state, body.snoozeMin || 120);
    broadcastInbox("actions");
    return json({ ok, msg: ok ? label : "行动项已不在待办中" });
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

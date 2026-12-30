// 工作看板投影、最近会话、跨会话搜索、置顶/归档、项目启动器与 Worktree 管理路由（挂载于 workbench.ts）。
import { readFileSync, realpathSync, statSync } from "fs";
import { basename, join, resolve, sep } from "path";
import { loadTasks } from "../dispatch.ts";
import { noticeService, noticeSource, noticeTime, type Notice } from "../kernel/approval/notices.ts";
import { isStrictlyWithin, isWithin } from "../path-within.ts";
import { DATA, cfg, expandHome, log } from "../util.ts";
import { createAsyncSnapshotCache, json, sessionService } from "../workbench.ts";

const DOWNLOADS_ROOT = resolve(expandHome("~/Downloads"));
export function isDownloadsPath(dir: string): boolean {
  const absolute = resolve(expandHome(dir));
  return absolute === DOWNLOADS_ROOT || absolute.startsWith(`${DOWNLOADS_ROOT}${sep}`);
}

const recentSessionsSnapshot = createAsyncSnapshotCache<any[]>(3_000);
const PROJECTS_CACHE_TTL_MS = 30_000;
let projectsCache: { key: string; at: number; value: { name: string; dir: string }[] } | null = null;
const PROJECTS_FILE = join(DATA, "projects.json");
function loadProjects(): { name: string; dir: string }[] {
  try { return JSON.parse(readFileSync(PROJECTS_FILE, "utf8")); } catch { return []; }
}

/** 最近会话的全部行（未切归档、未截 100）：/api/dev/recent 与工作看板投影（work-items.ts）共用，3s 快照合并多端轮询。 */
export async function recentSessionRows(options: { includeEmpty?: boolean } = {}) {
  const snapshot = await recentSessionsSnapshot(async () => {
    const { normalizeLegacySessionState, sessionIndex, sweepSessionIndex } = await import("../session-index.ts");
    await sweepSessionIndex({ maxAgeMs: 2_000, roots: cfg.architecture?.allowedRoots ?? [] });
    const { SessionRepository } = await import("../sessions/repository.ts");
    const allTasks = loadTasks();
    const orgTaskIds = new Set(allTasks.filter((t) => t.kind === "org-main").map((t) => t.id));
    const tasks = allTasks.filter((t) => t.engine && t.kind !== "routine" && t.kind !== "evolve" && t.kind !== "org-main");
    const sessionByTask = new Map<string, string>();
    const sessionRecByTask = new Map<string, import("../sessions/repository.ts").SessionRecord>();
    try {
      for (const session of new SessionRepository(DATA).list()) {
        for (const taskId of session.taskIds) {
          sessionByTask.set(taskId, session.id);
          sessionRecByTask.set(taskId, session);
        }
      }
    } catch (e) { log(`recent sessions repository read failed, fallback legacy: ${e}`); }
    const rows = new Map(sessionIndex().list().map((r) => [r.key, r]));
    const { assistantState } = await import("../assistant.ts");
    const { assistantIndex, buildAssistantOriginContext, classifyTaskAssistantOrigin, workItemTitle } = await import("../work-items.ts");
    const asState = assistantState() as any;
    const asks = assistantIndex(asState);
    let ledger: import("../agent-mcp.ts").MainRequest[] = [];
    try { ledger = (await import("../agent-mcp.ts")).readLedger(); } catch {}
    const originCtx = buildAssistantOriginContext({ assistant: asState, ledger, orgTaskIds });
    const shiftTaskIds = new Set<string>();
    try {
      const { loadShifts } = await import("../shift/store.ts");
      for (const j of loadShifts()) {
        if (j.state.runningTaskId) shiftTaskIds.add(j.state.runningTaskId);
        if (j.state.persistentTaskId) shiftTaskIds.add(j.state.persistentTaskId);
        for (const r of j.recentRuns) if (r.taskId) shiftTaskIds.add(r.taskId);
      }
    } catch {}
    return tasks
      .map((t) => {
        const sessionId = sessionByTask.get(t.id);
        const row = (sessionId ? rows.get(`runner:${sessionId}`) : undefined) ?? rows.get(`legacy:${t.id}`) ?? rows.get(`codex:${t.id}`);
        let lastAt = +new Date(t.endedAt || t.startedAt) || 0, dk = t.id;
        if (row) { lastAt = row.kind === "legacy" ? (row.lastAt || lastAt) : Math.max(lastAt, row.lastAt); if (row.kind === "runner") dk = sessionId!; else if (row.kind === "codex") dk = sessionByTask.get(t.id) ?? row.sessionId; }
        if (t.mode === "codex-bg") dk = sessionByTask.get(t.id) ?? dk;
        const provider = row?.kind === "runner" ? row.providerId : (t.mode === "codex-bg" ? "codex" : "claude");
        const automated = !!(t.automation || t.kind === "routine" || t.shiftJobId || shiftTaskIds.has(t.id));
        const sRec = sessionRecByTask.get(t.id);
        const origin = classifyTaskAssistantOrigin(t, { automated, sessionSource: sRec?.source, sessionFork: sRec?.fork }, originCtx);
        const runnerState = row?.kind === "legacy"
          ? normalizeLegacySessionState(t, { turn: row.turn, pending: row.pending })
          : { pending: row?.pending ?? [], turn: row?.turn ?? "" };
        return { id: t.id, project: t.project, title: t.title || String(t.task || "").slice(0, 80), askTitle: workItemTitle(t, asks.get(t.id)?.ask),
          ...(t.roleName ? { roleName: t.roleName } : {}),
          ...(t.roleId ? { roleId: t.roleId } : {}), ...(t.modelInput ? { modelInput: true as const } : {}), task: String(t.task || ""),
          ...(t.kind === "role-main" ? { kind: t.kind } : {}),
          ...(automated ? { automated: true as const } : {}),
          ...(origin.fromAssistant ? { fromAssistant: true as const } : {}),
          ...(origin.excluded ? { nonAssistant: true as const } : {}),
          mode: t.mode, backend: provider, providerId: provider, status: t.status, exitCode: t.exitCode, uncertain: !!t.uncertain,
          runnerState, startedAt: t.startedAt, lastAt, msgs: row?.msgs ?? 0, userMsgs: row?.userMsgs ?? 0, last: row?.lastText ?? "", dk, ik: row?.key };
      })
      .sort((a, b) => b.lastAt - a.lastAt || (+new Date(b.startedAt) || 0) - (+new Date(a.startedAt) || 0) || (a.id < b.id ? 1 : -1));
  });
  if (options.includeEmpty) return snapshot.map(({ dk, ...s }) => s);
  const seenDk = new Set<string>();
  return snapshot.filter((s) => s.msgs > 0 && !seenDk.has(s.dk) && seenDk.add(s.dk)).map(({ dk, ...s }) => s);
}

/** 返回任务或线程的详情，包含原话、结论、通知和协作进度。 */
export async function workItemDetail(id: string) {
  const W = await import("../work-items.ts");
  const extra = id ? await W.workItemExtras(id) : null;
  if (!extra) return { status: 404, body: { ok: false as const, msg: "没有这件事" } };
  if (!extra.taskId) return { status: 200, body: { ok: true as const, item: null, card: extra.card, ask: extra.ask, report: extra.report, thread: null, notices: [] as Notice[] } };
  const allTasks = loadTasks();
  const task = allTasks.find((t) => t.id === extra.taskId);
  if (!task) return { status: 404, body: { ok: false as const, msg: "没有这个任务" } };
  let finalText = "", pending = 0, turn = "", codexServiceTier: "default" | "priority" | undefined;
  try {
    const st: any = await (await sessionService(task.id)).service.state(task.id);
    pending = (st.pending ?? []).length; turn = st.turn ?? ""; codexServiceTier = st.codexServiceTier;
    const last = [...(st.messages ?? [])].reverse().find((m: any) => m.role === "assistant" && typeof m.text === "string" && m.text.trim());
    finalText = last?.text ?? "";
  } catch { /* 会话读不出来时仍返回任务详情 */ }
  const { workItemView } = await import("../work-item.ts");
  const item = workItemView(task, { codexServiceTier, finalText: extra.thread ? extra.report : finalText, pending: extra.thread && extra.card?.column === "done" ? 0 : pending, turn });
  const notices = noticeService().list({ taskId: task.id }).slice(-20);
  const { collaborationView } = await import("../collaboration-view.ts"), { readLedger } = await import("../agent-mcp.ts"), { assistantState } = await import("../assistant.ts");
  const snap = await W.workItemsSnapshot();
  const ledger = readLedger();
  const collaboration = collaborationView(task.id, allTasks, ledger, snap.items);
  // 从创建记录定向取话题，避免发起轮滚出最近 200 条之后丢前文。
  const start = ledger.find(r => r.kind === "start" && r.taskId === task.id && (!task.mainRequestId || r.id === task.mainRequestId));
  const assistantThread = W.assistantThreadOrigin(task.id, assistantState(undefined, undefined, start?.userMsgId || start?.threadId), allTasks, snap.items);
  return { status: 200, body: { ok: true as const, item, card: extra.card, ask: extra.ask, report: extra.report, thread: extra.thread, notices, collaboration, ...(assistantThread ? { assistantThread } : {}) } };
}

/** POST /api/work/items/:id/note：对这件事补一句。只记录成 Notice、不立即发送；无关联任务回 409。 */
export async function workItemNote(id: string, body: { text?: unknown; source?: unknown }): Promise<{ status: number; body: { ok: true; notice: Notice } | { ok: false; msg: string; errorCode?: "WORK_ITEM_NO_TASK" } }> {
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return { status: 400, body: { ok: false, msg: "text 不能为空" } };
  if (text.length > 2000) return { status: 400, body: { ok: false, msg: "text 超过 2000 字" } };
  const m = /^(.+)#(\d+)$/.exec(id);
  let taskId = id.startsWith("pr:") || id.startsWith("as:") ? "" : m ? m[1] : id;
  if (id.startsWith("room:")) {
    const { isRoomsLabEnabled, labDisabledMessage } = await import("../labs.ts");
    if (!isRoomsLabEnabled()) return { status: 403, body: { ok: false, msg: labDisabledMessage("rooms") } };
    const { getRoom } = await import("../rooms/store.ts");
    const room = getRoom(id.slice("room:".length), DATA);
    const devP = room?.participants.find((p) => p.seat === "dev");
    taskId = devP?.taskId || room?.activeTaskId || room?.participants.find((p) => p.taskId)?.taskId || "";
  }
  if (!taskId) return { status: 409, body: { ok: false, errorCode: "WORK_ITEM_NO_TASK", msg: "这件事还没有交给 agent，补的话没处告诉" } };
  if (!loadTasks().some((t) => t.id === taskId)) return { status: 404, body: { ok: false, msg: "没有这件事" } };
  const notice = noticeService().record({ taskId, kind: "note", source: noticeSource(body.source), text: `用户在 ${noticeTime(Date.now())} 补充：${text}` });
  return { status: 200, body: { ok: true, notice } };
}

export async function routeWork(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  if (req.method === "GET" && p === "/api/worktrees") {
    const { listWorktrees, worktreeRetentionDays } = await import("../worktrees.ts");
    try {
      const r = await listWorktrees({ withSize: url.searchParams.get("size") !== "0" });
      return json({ ok: true, ...r, retentionDays: worktreeRetentionDays() });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/worktrees/remove") {
    const body = await req.json().catch(() => ({})) as { names?: string[]; states?: string[]; force?: boolean; keepBranch?: boolean };
    const { cleanupWorktrees } = await import("../worktrees.ts");
    const names = Array.isArray(body.names) ? body.names.filter((n) => typeof n === "string" && n) : [];
    const VALID_STATES: ReadonlySet<string> = new Set(["busy", "dirty", "unmerged", "clean", "orphan"]);
    const rawStates = Array.isArray(body.states) ? body.states : undefined;
    if (rawStates?.some((s) => typeof s !== "string" || !VALID_STATES.has(s))) return json({ ok: false, msg: `states 只能是 ${[...VALID_STATES].join(" / ")}` }, 400);
    const states = rawStates as import("../worktrees.ts").WorktreeState[] | undefined;
    if (!names.length && !states?.length) return json({ ok: false, msg: "要么给 names，要么给 states" }, 400);
    try {
      const r = await cleanupWorktrees({ ...(names.length ? { names } : {}), ...(states?.length ? { states } : {}), force: !!body.force, keepBranch: !!body.keepBranch });
      const done = r.results.filter((x) => x.ok).length, failed = r.results.filter((x) => !x.ok);
      return json({ ok: true, ...r, msg: `清理 ${done} 个，释放 ${(r.freedKb / 1024 / 1024).toFixed(1)}G${failed.length ? `；${failed.length} 个跳过` : ""}` });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400); }
  }

  if (p === "/api/projects") {
    const cacheKey = JSON.stringify([DATA, cfg.architecture?.allowedRoots ?? [], cfg.dispatch?.worktreeRoot ?? ""]);
    if (projectsCache && projectsCache.key === cacheKey && Date.now() - projectsCache.at < PROJECTS_CACHE_TTL_MS) {
      return json(projectsCache.value);
    }
    const fav = loadProjects();
    const allowedRoots = (cfg.architecture?.allowedRoots ?? []).flatMap((root) => {
      try { const actual = realpathSync(resolve(expandHome(root))); return statSync(actual).isDirectory() ? [actual] : []; }
      catch { return []; }
    });
    let wtRoot = expandHome(cfg.dispatch?.worktreeRoot || "~/.ownward-worktrees");
    try { wtRoot = realpathSync(wtRoot); } catch { /* 尚未创建时沿用展开路径 */ }
    let dataRoot = DATA;
    try { dataRoot = realpathSync(DATA); } catch { /* 沿用原值 */ }
    const resolved = new Map<string, string | null>();
    const canon = (dir: string): string | null => {
      if (resolved.has(dir)) return resolved.get(dir)!;
      let actual: string | null = null;
      if (!isDownloadsPath(dir)) {
        try { const r = realpathSync(resolve(expandHome(dir))); if (statSync(r).isDirectory()) actual = r; }
        catch { /* 目录已不存在 */ }
      }
      if (actual && (!allowedRoots.some((root) => isWithin(root, actual!))
        || isStrictlyWithin(wtRoot, actual) || /-\d{8}-[a-z0-9]{4}$/.test(actual)
        || isStrictlyWithin(dataRoot, actual) || /\/data\/(uploads|routines-work)(\/|$)/.test(actual))) actual = null;
      resolved.set(dir, actual);
      return actual;
    };
    const lastUsed = new Map<string, number>();
    const touch = (dir: unknown, at: unknown) => {
      if (typeof dir !== "string" || !dir) return;
      const actual = canon(dir);
      if (!actual) return;
      const t = typeof at === "number" ? at : Date.parse(String(at ?? "")) || 0;
      if (t >= (lastUsed.get(actual) ?? -1)) lastUsed.set(actual, t);
    };
    for (const t of loadTasks() as any[]) {
      const at = t.endedAt || t.startedAt;
      touch(t.projectDir, at);
      for (const dir of t.extraDirs ?? []) touch(dir, at);
    }
    try {
      const { SessionRepository } = await import("../sessions/repository.ts");
      for (const session of new SessionRepository(DATA).list()) {
        touch(session.cwd, session.updatedAt);
        for (const dir of session.extraDirs ?? []) touch(dir, session.updatedAt);
      }
    } catch { /* 仓库损坏时仍保留任务与 CLI 会话 */ }
    try {
      const { listCcSessions } = await import("../cc-sessions.ts");
      for (const s of listCcSessions(30)) touch(s.cwd, s.mtime);
    } catch { /* 会话列表失败不影响收藏部分 */ }
    const out: { name: string; dir: string }[] = [];
    const seen = new Set<string>();
    for (const project of fav) {
      const actual = canon(project.dir);
      if (!actual || seen.has(actual)) continue;
      seen.add(actual);
      out.push({ name: project.name || basename(actual) || actual, dir: actual });
    }
    for (const [dir] of [...lastUsed].sort((a, b) => b[1] - a[1])) {
      if (seen.has(dir)) continue;
      seen.add(dir);
      out.push({ name: basename(dir) || dir, dir });
    }
    const result = out.slice(0, 30);
    projectsCache = { key: cacheKey, at: Date.now(), value: result };
    return json(result);
  }
  if (p === "/api/projects/dismissed") {
    const { dismissedProjects } = await import("../dismissed-projects.ts");
    return json({ ok: true, dismissed: dismissedProjects() });
  }
  if (req.method === "POST" && p === "/api/projects/dismiss") {
    const body = await req.json().catch(() => null) as { project?: unknown; restore?: boolean } | null;
    if (typeof body?.project !== "string" || !body.project.trim()) return json({ ok: false, msg: "缺少项目名" }, 400);
    const { dismissProject, restoreProject } = await import("../dismissed-projects.ts");
    if (body.restore) { restoreProject(body.project); return json({ ok: true, msg: "已恢复项目" }); }
    dismissProject(body.project);
    return json({ ok: true, msg: "已隐藏项目" });
  }

  if (p === "/api/work/role-sessions") {
    if (req.method !== "GET") return json({ ok: false, msg: "只接受 GET" }, 405);
    const { queryRoleSessions, RoleSessionsQueryError } = await import("../role-sessions.ts");
    try {
      const { isArchived } = await import("../archived-sessions.ts"), W = await import("../work-items.ts");
      const { approvalService } = await import("../kernel/approval/service.ts");
      const { isRoomsLabEnabled } = await import("../labs.ts");
      const { hiddenRoomTaskIds, isHiddenRoomDecision } = await import("../rooms/store.ts");
      const roomsOn = isRoomsLabEnabled();
      const hiddenTasks = hiddenRoomTaskIds(DATA, roomsOn);
      const visibleRows = (await recentSessionRows({ includeEmpty: true })).filter((r) => !hiddenTasks.has(r.id));
      const visibleTasks = loadTasks().filter((t) => !hiddenTasks.has(t.id));
      const visibleDecisions = approvalService().list().filter((d) => !isHiddenRoomDecision(d, hiddenTasks, roomsOn));
      const result = queryRoleSessions({ rows: visibleRows, tasks: visibleTasks, params: url.searchParams, isArchived, decisions: visibleDecisions });
      return json({ ...result, items: W.withRowRoleColors(result.items, await W.roleColors()) });
    } catch (error) {
      if (error instanceof RoleSessionsQueryError) return json({ ok: false, msg: error.message, errorCode: error.errorCode }, 400);
      throw error;
    }
  }
  if (p === "/api/dev/recent") {
    const wantArchived = url.searchParams.get("archived") === "1";
    const { isArchived } = await import("../archived-sessions.ts");
    const { isRoomsLabEnabled } = await import("../labs.ts");
    const { foldedRoomTaskIds, listRoomSummaries } = await import("../rooms/store.ts");
    const roomsOn = isRoomsLabEnabled();
    const foldedTasks = foldedRoomTaskIds(DATA, roomsOn);
    const all = (await recentSessionRows()).filter((s) => !foldedTasks.has(s.id));
    const taskRows = all.filter((s) => isArchived(s.id, s.lastAt) === wantArchived).map(({ ik, task, modelInput, nonAssistant, ...s }) => s);
    const roomRows = wantArchived && roomsOn
      ? listRoomSummaries({ includeArchived: true, dataRoot: DATA })
        .filter((r) => r.archived)
        .map((r) => {
          const primary = r.seats.find((s) => s.seat === "dev") ?? r.seats[0];
          const lastAt = Date.parse(r.updatedAt) || Date.parse(r.createdAt) || 0;
          return {
            id: `room:${r.id}`, kind: "room" as const, project: r.project || "协作室",
            title: r.title || r.id, askTitle: r.title || r.id, roleName: primary?.roleName || "协作室",
            ...(primary?.roleId ? { roleId: primary.roleId } : {}),
            providerId: "room", status: r.status, uncertain: false,
            runnerState: { pending: [], turn: "idle" }, startedAt: r.createdAt, lastAt,
            msgs: r.participantCount, last: r.summary || "",
          };
        })
      : [];
    const rows = [...taskRows, ...roomRows].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0)).slice(0, 100);
    const W = await import("../work-items.ts");
    return json(W.withRowRoleColors(rows, await W.roleColors()));
  }

  if (p === "/api/search") {
    const q = (url.searchParams.get("q") || "").trim(), limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 30));
    if (q && url.searchParams.get("palette") === "1") {
      const { paletteSearch } = await import("./palette-search.ts");
      return json(await paletteSearch(q, Math.floor(limit), url.searchParams.get("source")));
    }
    const history = url.searchParams.get("history") === "1";
    if (!q && !history) return json({ ok: true, q, hits: [] });
    // 先按范围过滤，再截取结果。空关键词的历史请求专用于主助手归档摘要。
    const scope = history && q ? url.searchParams.get("scope") : null;
    const archivedOnly = scope === "archived" || !q;
    const { assistantState, assistantName, assistantSearchHistory } = await import("../assistant.ts");
    const { assistantGroupRawTitle, assistantGroups, isAssistantGroupAnchored } = await import("../work-items.ts");
    const qLower = q.toLowerCase();
    const clipSnippet = (text: string) => {
      const raw = text.replace(/\s+/g, " ").trim();
      const idx = raw.toLowerCase().indexOf(qLower);
      const start = idx >= 0 ? Math.max(0, idx - 24) : 0;
      return (start > 0 ? "…" : "") + raw.slice(start, start + 110) + (start + 110 < raw.length ? "…" : "");
    };
    const st = scope === "roles" ? null : history ? assistantSearchHistory() : assistantState();
    const asLabel = assistantName();
    const asHits: Array<{ taskId: string; sessionId: string; key: string; ord: number; role: string; name: string; ts: string; snippet: string; lastAt: number; project: string; title: string; mode: string; archived: boolean }> = [];
    for (const g of st ? assistantGroups(st).reverse() : []) {
      if (!isAssistantGroupAnchored(g)) continue;
      const archIso = st.archivedThreads?.[g.key];
      const archived = !!archIso && (!g.lastTs || g.lastTs <= archIso);
      if (archivedOnly && !archived) continue;
      const title = assistantGroupRawTitle(g).replace(/\s+/g, " ").trim().slice(0, 80);
      const msgs = g.turns?.length
        ? g.turns.flatMap((turn) => (turn.user ? [turn.user, ...turn.items] : turn.items))
        : (g.user ? [g.user, ...g.items] : g.items);
      const matchMsg = q
        ? msgs.find((m) => m.text.toLowerCase().includes(qLower))
        : msgs.reduce((last, m) => m.ts >= last.ts ? m : last);
      const titleMatched = !matchMsg && title.toLowerCase().includes(qLower);
      if (!matchMsg && !titleMatched) continue;
      const fallbackMsg = matchMsg ?? msgs[0];
      const lastAt = Date.parse(g.lastTs || g.user?.ts || g.items[0]?.ts || "") || 0;
      asHits.push({
        taskId: `as:${g.key}`, sessionId: "", key: `as:${g.key}`, ord: 0,
        role: fallbackMsg?.role || "user", name: "", ts: fallbackMsg?.ts || g.lastTs || "",
        snippet: clipSnippet(String(matchMsg ? matchMsg.text || "" : title)), lastAt, project: asLabel,
        title: title || `as:${g.key}`, mode: "assistant", archived,
      });
      if (asHits.length >= limit) break;
    }
    // 移动端归档页只需摘要，不扫任务索引和协作室，也不用逐个请求旧话题正文。
    if (!q || scope === "assistant") return json({ ok: true, q, hits: asHits });
    const { sessionIndex, sweepSessionIndex } = await import("../session-index.ts");
    const { isRoomsLabEnabled } = await import("../labs.ts");
    const { foldedRoomTaskIds, listRooms, readTimeline } = await import("../rooms/store.ts");
    const { isArchived } = await import("../archived-sessions.ts");
    await sweepSessionIndex({ maxAgeMs: 5_000, roots: cfg.architecture?.allowedRoots ?? [] });
    const roomsOn = isRoomsLabEnabled();
    const foldedTasks = foldedRoomTaskIds(DATA, roomsOn);
    const allTasks = loadTasks();
    const orgMainIds = new Set(allTasks.filter((t) => (t as any).kind === "org-main").map((t) => t.id));
    const tasks = new Map(allTasks.map((t) => [t.id, t]));
    const latest = new Map<string, number>();
    if (history) {
      for (const [id, at] of sessionIndex().taskLastAts()) {
        const task = tasks.get(id);
        if (!task || foldedTasks.has(id) || orgMainIds.has(id)) continue;
        const lastAt = at || Date.parse(task.endedAt || task.startedAt || "") || 0;
        if (!archivedOnly || isArchived(id, lastAt)) latest.set(id, lastAt);
      }
    }
    const visibleTaskIds = history ? [...latest.keys()] : undefined;
    const taskHits = sessionIndex().search(q, history ? limit : limit + foldedTasks.size + orgMainIds.size + 4, visibleTaskIds)
      .filter((h) => !foldedTasks.has(h.taskId) && !orgMainIds.has(h.taskId) && (!history || tasks.has(h.taskId)))
      .map((h) => {
        const t = tasks.get(h.taskId);
        const lastAt = latest.get(h.taskId) || h.lastAt || (t?.endedAt ? Date.parse(t.endedAt) || 0 : 0) || (t?.startedAt ? Date.parse(t.startedAt) || 0 : 0);
        return { ...h, project: t?.project ?? "", title: t?.title || String(t?.task || "").slice(0, 80), mode: t?.mode ?? "", archived: !t || isArchived(h.taskId, lastAt) };
      });
    // 手机按会话而非命中次数展示。旧任务不一定在最近列表里，补上仅标题、项目或角色名命中的会话。
    const metadataHits: typeof asHits = [];
    if (history) {
      const matched = new Set(taskHits.map((h) => h.taskId));
      const words = qLower.split(/\s+/);
      for (const [taskId, lastAt] of latest) {
        const task = tasks.get(taskId);
        if (!task || matched.has(taskId)) continue;
        const title = task.title || String(task.task || "").slice(0, 80);
        const project = task.project || "";
        const label = [task.roleName, project].filter(Boolean).join(" · ");
        const text = [title, label, taskId].join(" ").toLowerCase();
        if (!words.every((word) => text.includes(word))) continue;
        const ts = task.endedAt || task.startedAt || "";
        metadataHits.push({
          taskId, sessionId: "", key: taskId, ord: 0, role: "", name: task.roleName || "", ts,
          snippet: label || title, lastAt, project, title, mode: task.mode || "", archived: isArchived(taskId, lastAt),
        });
      }
    }
    const roomHits: typeof asHits = [];
    if (roomsOn) {
      for (const r of listRooms({ includeArchived: true, dataRoot: DATA })) {
        if (archivedOnly && !r.archived) continue;
        const metaTexts = [r.title, r.goal, r.summary || "", r.project || "", r.id, ...r.participants.map((x) => x.roleName)];
        let matchedText = metaTexts.find((s) => s && s.toLowerCase().includes(qLower)) || "";
        let matchEv: import("../rooms/types.ts").RoomTimelineEvent | undefined;
        if (!matchedText) {
          const timeline = readTimeline(r.id, { dataRoot: DATA });
          matchEv = timeline.find((ev) => String(ev.text || "").toLowerCase().includes(qLower));
        }
        if (matchEv && !matchedText) matchedText = matchEv.text;
        if (!matchedText) continue;
        const lastAt = Date.parse(r.updatedAt || r.createdAt || "") || 0;
        roomHits.push({
          taskId: `room:${r.id}`, sessionId: "", key: `room:${r.id}`, ord: 0,
          role: matchEv?.actor.kind === "human" ? "user" : "assistant",
          name: matchEv?.actor.name || "", ts: matchEv?.ts || r.updatedAt || r.createdAt || "",
          snippet: clipSnippet(matchedText), lastAt, project: r.project || "协作室",
          title: r.title || `room:${r.id}`, mode: "room", archived: r.archived === true,
        });
      }
    }
    const sorted = [...taskHits, ...metadataHits, ...asHits, ...roomHits].sort((a, b) => b.lastAt - a.lastAt);
    const hits = sorted.slice(0, limit);
    return json({ ok: true, q, hits });
  }
  if (p === "/api/index/status") {
    const { sessionIndex, lastSweepReport } = await import("../session-index.ts");
    return json({ ok: true, ...sessionIndex().stats(), lastSweep: lastSweepReport() ?? null });
  }
  if (req.method === "POST" && p === "/api/index/rebuild") {
    const { sweepSessionIndex } = await import("../session-index.ts");
    const report = await sweepSessionIndex({ force: true, roots: cfg.architecture?.allowedRoots ?? [] });
    return json({ ok: true, msg: `已重建：${report.updated} 个会话，${report.ms}ms${report.errors.length ? `，${report.errors.length} 个来源出错` : ""}`, report });
  }

  if (req.method === "GET" && p === "/api/work/items") {
    const W = await import("../work-items.ts"), role = url.searchParams.get("role") || "", since = url.searchParams.get("since");
    if (since !== null) {
      const delta = await W.workItemsDelta(since, role);
      return delta ? json(delta) : json({ ok: false, msg: "since 要是上一份的 generatedAt（ISO 时间）", errorCode: "WORK_SINCE_INVALID" }, 400);
    }
    const snap = await W.workItemsSnapshot();
    if (!role) return json(snap);
    const items = W.filterByRole(snap.items, role);
    return json({ items, columns: W.workColumns(items), generatedAt: snap.generatedAt, instanceId: snap.instanceId, revision: snap.revision });
  }
  if (p === "/api/work/items/seen" || p === "/api/work/items/unread") {
    if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
    const body = await req.json().catch(() => null) as { ids?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && !!x).slice(0, 500) : [];
    if (!ids.length) return json({ ok: false, msg: "缺 ids" }, 400);
    const W = await import("../work-items.ts"), unread = p.endsWith("/unread");
    const r = unread ? await W.markWorkItemsUnread(ids) : await W.markWorkItemsSeen(ids);
    if (!r.marked.length) return json({ ok: false, errorCode: "WORK_ITEM_GONE", msg: unread ? "找不到可标为未读的事项" : "这些卡已经不在看板上", ...r }, 409);
    return json({ ok: true, ...r });
  }
  if (p === "/api/work/items/seen-all") {
    if (req.method !== "POST") return json({ ok: false, msg: "方法不支持" }, 405);
    const body = await req.json().catch(() => ({})) as { ids?: unknown; includeAutomated?: unknown } | null;
    const ids = Array.isArray(body?.ids) ? body!.ids.filter((x): x is string => typeof x === "string" && !!x).slice(0, 500) : undefined;
    const includeAutomated = body?.includeAutomated === true;
    const r = await (await import("../work-items.ts")).markAllWorkItemsSeen({ ids, includeAutomated });
    return json({ ok: true, ...r });
  }
  if (req.method === "POST" && p.startsWith("/api/work/items/") && p.endsWith("/note")) {
    let id = "";
    try { id = decodeURIComponent(p.slice("/api/work/items/".length, -"/note".length)); } catch { return json({ ok: false, msg: "id 不合法" }, 400); }
    const body = await req.json().catch(() => null) as { text?: unknown; source?: unknown } | null;
    const r = await workItemNote(id, body ?? {});
    return json(r.body, r.status);
  }
  if (req.method === "GET" && p.startsWith("/api/work/items/")) {
    let id = "";
    try { id = decodeURIComponent(p.slice("/api/work/items/".length)); } catch { return json({ ok: false, msg: "id 不合法" }, 400); }
    const r = await workItemDetail(id);
    return json(r.body, r.status);
  }

  if (p === "/api/sessions/pinned") {
    try {
      const { listPinned } = await import("../pinned-sessions.ts");
      return json({ ok: true, pinned: listPinned() });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500); }
  }
  if (req.method === "POST" && p === "/api/sessions/pin") {
    const body = await req.json() as { kind: "task" | "cc" | "room"; ref: string; project?: string; title?: string; cwd?: string; pin: boolean };
    if (!body?.ref || typeof body.ref !== "string" || (body.kind !== "task" && body.kind !== "cc" && body.kind !== "room")) {
      return json({ ok: false, msg: "置顶参数不合法" }, 400);
    }
    try {
      const { pinSession, unpinSession } = await import("../pinned-sessions.ts");
      const { invalidateWorkItemsCache, notifyWorkChanged } = await import("../work-items.ts");
      if (body.pin) pinSession({ kind: body.kind, ref: body.ref, project: body.project, title: body.title, cwd: body.cwd });
      else unpinSession(body.kind, body.ref);
      invalidateWorkItemsCache();
      notifyWorkChanged("pin");
      return json({ ok: true, msg: body.pin ? "已置顶" : "已取消置顶" });
    } catch (e) { return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 500); }
  }

  if (p === "/api/sessions/archived") {
    const { archivedSessions } = await import("../archived-sessions.ts");
    const { assistantState, readArchivedThreads } = await import("../assistant.ts");
    const { isRoomsLabEnabled } = await import("../labs.ts");
    const roomsArchived: Record<string, number> = {};
    if (isRoomsLabEnabled()) {
      const { listRoomSummaries } = await import("../rooms/store.ts");
      for (const r of listRoomSummaries({ includeArchived: true, dataRoot: DATA })) {
        if (r.archived) roomsArchived[r.id] = Date.parse(r.archivedAt || r.updatedAt || r.createdAt || "") || 1;
      }
    }
    const assistantArchived = assistantState().archivedThreads ?? readArchivedThreads();
    return json({ ok: true, archived: archivedSessions(), assistantArchived, roomsArchived });
  }
  // 旧工作台会忽略 skipActive 和撤销范围。新客户端用独立路径，让旧服务拒绝而非静默执行。
  const batchArchive = p === "/api/sessions/archive-batch";
  if (req.method === "POST" && (batchArchive || p === "/api/sessions/archive")) {
    const body = await req.json().catch(() => ({})) as {
      id?: unknown; ids?: unknown; restore?: unknown; skipActive?: unknown; threadIds?: unknown; taskIds?: unknown; roomIds?: unknown;
    };
    const validIds = (ids: unknown): ids is string[] =>
      Array.isArray(ids) && ids.every(id => typeof id === "string" && !!id.trim());
    if (!body || (batchArchive && (
      !validIds(body.ids) || !body.ids.length || body.ids.length > 200
      || (body.restore !== undefined && typeof body.restore !== "boolean")
      || (body.restore === true
        ? !validIds(body.taskIds) || !validIds(body.roomIds) || !validIds(body.threadIds)
        : body.skipActive !== true)
    ))) return json({ ok: false, msg: "请核对批量归档的会话与撤销范围" }, 400);
    const rawIds = Array.isArray(body.ids)
      ? body.ids.filter((x): x is string => typeof x === "string" && !!x.trim()).slice(0, 200)
      : (typeof body.id === "string" && body.id.trim() ? [body.id.trim()] : []);
    const { syncArchiveSessions } = await import("../archive-sync.ts");
    const undoIds = (ids: unknown) => Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && !!id.trim()) : undefined;
    const r = await syncArchiveSessions(rawIds, body.restore === true, DATA, {
      skipActive: body.skipActive === true,
      threadIds: batchArchive ? undoIds(body.threadIds) : undefined,
      taskIds: undoIds(body.taskIds),
      roomIds: undoIds(body.roomIds),
    });
    const { status, ...payload } = r;
    return json(payload, status);
  }
  return null;
}

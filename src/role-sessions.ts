// Read-only role workspace projection. The caller supplies the shared recent-session snapshot;
// no provider/session reads are performed while filtering or paging.
import { createHash } from "crypto";
import type { WorkTask } from "./dispatch.ts";
import type { Decision } from "./kernel/approval/decision.ts";
import { pipelineNodes } from "./pipeline.ts";
import { projectWorkItems, workItemTitle, type WorkSourceRow } from "./work-items.ts";

export interface DevRecentItem {
  id: string;
  project: string;
  title: string;
  askTitle?: string;
  roleId?: string;
  roleName?: string;
  roleColor?: string;
  kind?: string;
  automated?: true;
  fromAssistant?: true;
  mode: string;
  backend: string;
  providerId: string;
  status: string;
  exitCode?: number;
  uncertain: boolean;
  runnerState: { pending: { toolName?: string; brief?: string }[]; turn: string };
  startedAt: string;
  lastAt: number;
  msgs: number;
  userMsgs: number;
  last: string;
  pipeline?: {
    status: string;
    route?: string;
    note?: string;
    released?: true;
    prUrl?: string;
    nodes: { stage: string; label: string; state: string; n: number; model?: string }[];
  };
}
export type RoleSessionItem = DevRecentItem & { archived: boolean };
export interface RoleSessionSummary {
  roleId: string;
  roleName: string;
  total: number;
  running: number;
  pending: number;
  lastAt: number;
  last: string;
  mainTaskId?: string;
  activeTaskId?: string;
  attention?: { count: number; taskId: string; requestedAt: string };
}
export interface RoleSessionsPayload {
  ok: true;
  items: RoleSessionItem[];
  nextCursor: string | null;
  total: number;
  independentTotal: number;
  roles: RoleSessionSummary[];
}

type RecentRow = DevRecentItem & { ik?: string; task?: string; modelInput?: boolean; nonAssistant?: true };
type Cursor = { v: 1; scope: string; id: string; lastAt: number; startedAt: number };
export type RoleAttentionDecision = Pick<Decision, "id" | "taskId" | "kind" | "state" | "requestedAt"> & Partial<Pick<Decision, "subject" | "runId">>;

export class RoleSessionsQueryError extends Error {
  readonly errorCode = "ROLE_SESSIONS_QUERY_INVALID";
}
function invalid(message: string): never { throw new RoleSessionsQueryError(message); }
function startedAt(row: DevRecentItem): number { return Date.parse(row.startedAt) || 0; }
function compare(a: DevRecentItem, b: DevRecentItem): number {
  return b.lastAt - a.lastAt || startedAt(b) - startedAt(a) || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);
}
function ordinaryTask(task: WorkTask): boolean {
  return !!task.engine && task.kind !== "routine" && task.kind !== "evolve" && task.kind !== "org-main";
}

/** Uses task metadata only when a newly created task is not in the cached index projection yet. */
function emptyRow(task: WorkTask): DevRecentItem {
  const provider = task.mode.endsWith("-bg") ? task.mode.slice(0, -3) : "claude";
  const pl = task.pipeline;
  return {
    id: task.id, project: task.project, title: task.title || String(task.task || "").slice(0, 80), askTitle: workItemTitle(task),
    ...(task.roleId ? { roleId: task.roleId } : {}), ...(task.roleName ? { roleName: task.roleName } : {}),
    ...(task.kind === "role-main" ? { kind: task.kind } : {}),
    mode: task.mode, backend: provider, providerId: provider, status: task.status, exitCode: task.exitCode,
    uncertain: !!task.uncertain, runnerState: { pending: [], turn: "" }, startedAt: task.startedAt,
    lastAt: Date.parse(task.endedAt || task.startedAt) || 0, msgs: 0, userMsgs: 0, last: "",
    ...(pl ? { pipeline: { status: pl.status, ...(pl.route ? { route: pl.route } : {}),
      ...(pl.note ? { note: pl.note.slice(0, 200) } : {}), ...(pl.released ? { released: true as const } : {}),
      ...(pl.prUrl ? { prUrl: pl.prUrl } : {}),
      nodes: pipelineNodes(pl).map(({ stage, label, state, n, model }) => ({ stage, label, state, n, ...(model ? { model } : {}) })) } } : {}),
  };
}

export function queryRoleSessions(input: {
  rows: RecentRow[]; tasks: WorkTask[]; params: URLSearchParams;
  isArchived: (id: string, lastAt: number) => boolean;
  /** Full current Decision truth, without the HTTP list limit. Overrides a stale session-index pending count. */
  decisions?: readonly RoleAttentionDecision[];
  now?: number;
}): RoleSessionsPayload {
  const { params } = input;
  for (const key of ["role", "unassigned", "q", "limit", "cursor", "archived", "includeArchived"]) {
    if (params.getAll(key).length > 1) invalid(`重复的查询参数：${key}`);
  }
  const role = params.get("role"), q = (params.get("q") || "").trim().toLowerCase();
  for (const flag of ["unassigned", "archived", "includeArchived"]) {
    if (params.has(flag) && params.get(flag) !== "1") invalid(`查询参数 ${flag} 只接受 1`);
  }
  const unassigned = params.has("unassigned"), archived = params.has("archived"), includeArchived = params.has("includeArchived");
  if (role !== null && (!role.trim() || unassigned)) invalid("role 与 unassigned 不能同时设置，role 不能为空");
  if (archived && includeArchived) invalid("archived 与 includeArchived 不能同时设置");
  const requestedLimit = params.has("limit") ? Number(params.get("limit")) : 30;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1) invalid("limit 必须是正整数");
  const limit = Math.min(requestedLimit, 100);
  const scope = createHash("sha256").update(JSON.stringify([role, unassigned, q, archived, includeArchived])).digest("hex");
  let cursor: Cursor | null = null;
  if (params.has("cursor")) {
    const encoded = params.get("cursor")!;
    if (!encoded || encoded.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(encoded)) invalid("无效的会话游标");
    try {
      const raw = Buffer.from(encoded, "base64url");
      if (raw.toString("base64url") !== encoded) invalid("无效的会话游标");
      cursor = JSON.parse(raw.toString("utf8"));
    } catch { invalid("无效的会话游标"); }
    if (!cursor || cursor.v !== 1 || cursor.scope !== scope || typeof cursor.id !== "string" || !cursor.id ||
      !Number.isFinite(cursor.lastAt) || !Number.isFinite(cursor.startedAt)) invalid("会话游标与查询不匹配");
  }

  const tasks = new Map(input.tasks.filter(ordinaryTask).map((task) => [task.id, task]));
  const rows = new Map<string, RecentRow>();
  for (const row of input.rows) if (tasks.has(row.id)) rows.set(row.id, row);
  for (const [id, task] of tasks) if (!rows.has(id)) rows.set(id, emptyRow(task));
  const pending = new Map<string, RoleAttentionDecision[]>();
  // Fold defensively if a caller supplies successive snapshots of the same decision.
  for (const decision of new Map((input.decisions ?? []).map((d) => [d.id, d])).values()) {
    const task = tasks.get(decision.taskId);
    if (!task || decision.state !== "pending") continue;
    if (decision.kind !== "signoff" && ((decision.runId && task.runId && decision.runId !== task.runId) ||
      (task.status !== "running" && task.endedAt && Date.parse(task.endedAt) >= Date.parse(decision.requestedAt)))) continue;
    pending.set(task.id, [...(pending.get(task.id) ?? []), decision]);
  }
  const visible: RoleSessionItem[] = [];
  for (const { ik, task, modelInput, nonAssistant, ...row } of rows.values()) {
    // A fresh request is activity even when the shared session-index snapshot has not caught up yet.
    const activityAt = Math.max(row.lastAt, ...(pending.get(row.id) ?? []).map((d) => Date.parse(d.requestedAt) || 0));
    const isArchived = input.isArchived(row.id, activityAt);
    if (includeArchived || isArchived === archived) visible.push({ ...row, archived: isArchived });
  }
  visible.sort(compare);
  const visibleById = new Map(visible.map((row) => [row.id, row])), mainByRole = new Map<string, string>();
  // Match roleMainTask's registry order, preferring a live main over an archived historical one.
  for (const archived of [false, true]) for (const task of tasks.values()) {
    if (task.kind === "role-main" && !task.mainNoRepo && task.roleId && !mainByRole.has(task.roleId) && visibleById.get(task.id)?.archived === archived) mainByRole.set(task.roleId, task.id);
  }
  const summaries = new Map<string, RoleSessionSummary>();
  const activeAtByRole = new Map<string, number>();
  for (const row of visible) {
    const roleId = row.roleId || "";
    let summary = summaries.get(roleId);
    if (!summary) {
      summary = { roleId, roleName: roleId ? row.roleName || roleId : "", total: 0, running: 0, pending: 0, lastAt: row.lastAt, last: row.last,
        ...(mainByRole.has(roleId) ? { mainTaskId: mainByRole.get(roleId)! } : {}) };
      summaries.set(roleId, summary);
    }
    summary.total++;
    const awaitingRunner = input.decisions === undefined ? !!row.runnerState.pending.length :
      (pending.get(row.id) ?? []).some((d) => d.kind !== "signoff");
    const running = !row.uncertain && (row.runnerState.turn === "running" ||
      (!row.msgs && !row.runnerState.turn && row.status === "running"));
    if (awaitingRunner) summary.pending++;
    else if (running) summary.running++;
    const task = tasks.get(row.id)!;
    // A pipeline can be between Runner turns, and a new approval can precede the index update.
    const pipeline = task.pipeline?.status === "running" ? task.pipeline : null;
    if (!row.archived && !task.mainNoRepo && (awaitingRunner || running || pipeline)) {
      const stage = pipeline?.runs.at(-1);
      const activeAt = Math.max(row.lastAt, Date.parse(stage?.endedAt || stage?.startedAt || "") || 0,
        ...(pending.get(row.id) ?? []).filter((d) => d.kind !== "signoff").map((d) => Date.parse(d.requestedAt) || 0));
      if (activeAt > (activeAtByRole.get(roleId) ?? -Infinity)) {
        activeAtByRole.set(roleId, activeAt);
        summary.activeTaskId = row.id;
      }
    }
  }
  const attentionRows = visible.filter((row) => !row.archived).map((row) => {
    const task = tasks.get(row.id)!;
    const humanPending = input.decisions === undefined ? row.runnerState.pending :
      (pending.get(row.id) ?? []).map((d) => ({ toolName: d.kind === "question" ? "AskUserQuestion" : d.kind === "signoff" ? "拍板" : d.subject?.toolName, brief: d.subject?.brief }));
    // Attention is per task, including role-main without any messages yet. No thread/index cap applies.
    // Signoffs participate before the shared work projection drops old completed cards.
    return { ...row, kind: undefined, pipeline: task.pipeline ? emptyRow(task).pipeline : undefined,
      runnerState: { ...row.runnerState, pending: humanPending } };
  });
  const attention = projectWorkItems(attentionRows as WorkSourceRow[], null, null, { since: 0, seen: {} }, input.now ?? Date.now());
  for (const card of attention) {
    if (card.column !== "needs-you" || !(card.pending > 0 || card.acts.includes("retry") || card.acts.includes("released"))) continue;
    const task = tasks.get(card.id)!, row = rows.get(card.id)!, summary = summaries.get(row.roleId || "")!;
    const run = task.pipeline?.runs.at(-1);
    const at = (pending.get(card.id) ?? []).map((d) => d.requestedAt).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ||
      run?.endedAt || run?.startedAt || new Date(row.lastAt || 0).toISOString();
    const previous = summary.attention;
    summary.attention = { count: (previous?.count ?? 0) + 1,
      ...(previous && (Date.parse(previous.requestedAt) < Date.parse(at) || (Date.parse(previous.requestedAt) === Date.parse(at) && previous.taskId < task.id))
        ? { taskId: previous.taskId, requestedAt: previous.requestedAt } : { taskId: task.id, requestedAt: at }) };
  }
  const matches = visible.filter((row) => (role === null || row.roleId === role) && (!unassigned || !row.roleId) &&
    (!q || [row.title, row.askTitle, row.last, row.project, row.roleName].some((text) => text?.toLowerCase().includes(q))));
  let offset = 0;
  if (cursor) {
    const anchor = matches.findIndex((row) => row.id === cursor!.id && row.lastAt === cursor!.lastAt && startedAt(row) === cursor!.startedAt);
    if (anchor < 0) invalid("会话游标已失效，请刷新列表");
    offset = anchor + 1;
  }
  const items = matches.slice(offset, offset + limit), last = items.at(-1);
  const next: Cursor | null = offset + items.length < matches.length && last ?
    { v: 1, scope, id: last.id, lastAt: last.lastAt, startedAt: startedAt(last) } : null;
  return { ok: true, items, nextCursor: next ? Buffer.from(JSON.stringify(next)).toString("base64url") : null,
    total: matches.length, independentTotal: matches.filter((row) => row.kind !== "role-main").length, roles: [...summaries.values()] };
}

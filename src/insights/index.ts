// Ownward 运行洞察（Operational Insights）核心聚合器：
// 汇聚 4 大维度：角色健康度与活跃分布、人机交互摩擦度、总管与编排利用率、交付与自动化健康度。
// 所有输出均为只读脱敏统计：不泄露对话正文、完整命令、用户提问内容或本机绝对主目录路径。
import { existsSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { isWorkTask, readLedger } from "../agent-mcp.ts";
import { readAsks } from "../ask-ledger.ts";
import { readThread } from "../assistant.ts";
import { loadTasks, type WorkTask } from "../dispatch.ts";
import { loadTopics } from "../orchestrator/topics.ts";
import { splitEnvelopes } from "../role-context.ts";
import { listRoles, type Role } from "../roles.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { loadShifts } from "../shift/store.ts";
import type { ShiftSchedule } from "../shift/types.ts";
import { shiftDay, usageStore } from "../usage-stats.ts";
import { DATA, fmt } from "../util.ts";
import { insightsStore } from "./store.ts";
import { sweepInsights, type InsightsSweepReport } from "./sweeper.ts";
import type {
  InsightsApprovalHotspot,
  InsightsBarRow,
  InsightsContextHotspot,
  InsightsDailyPoint,
  InsightsEngineRow,
  InsightsMcpToolRow,
  InsightsModelRow,
  InsightsPayload,
  InsightsRoleRow,
  InsightsShiftJobRow,
} from "./types.ts";
import { getWorktreeInsights } from "./worktree-cache.ts";

export const INSIGHTS_DAYS_DEFAULT = 7;
export const INSIGHTS_DAYS_MAX = 90;

export { insightsStore, resetInsightsStoreForTest } from "./store.ts";
export { INSIGHTS_SWEEP_MAX_AGE_MS, resetInsightsSweepsForTest, sweepInsights } from "./sweeper.ts";
export { refreshWorktreeSnapshot } from "./worktree-cache.ts";
export type * from "./types.ts";

export function parseInsightsDays(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "") return INSIGHTS_DAYS_DEFAULT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return INSIGHTS_DAYS_DEFAULT;
  const d = Math.trunc(n);
  return d >= 1 && d <= INSIGHTS_DAYS_MAX ? d : INSIGHTS_DAYS_DEFAULT;
}

const localDay = (iso: string | null | undefined): string => {
  if (!iso) return "";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? fmt(new Date(ms), "date") : "";
};

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (part: number, total: number): number => (total > 0 ? round1((part / total) * 100) : 0);

function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]!);
}

function fmtShortDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h${remMin}m` : `${hr}h`;
}

function fmtSizeShort(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return "0 MB";
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

function safeHeadline(t: Pick<WorkTask, "id" | "title" | "task">): string {
  const fromTitle = typeof t.title === "string" ? t.title.trim().replace(/\s+/g, " ") : "";
  if (fromTitle) return fromTitle.length > 24 ? `${fromTitle.slice(0, 24)}…` : fromTitle;
  const raw = typeof t.task === "string" ? splitEnvelopes(t.task).rest.trim().replace(/\s+/g, " ") : "";
  if (!raw) return t.id;
  return raw.length > 24 ? `${raw.slice(0, 24)}…` : raw;
}

function providerOfTask(t: Pick<WorkTask, "mode">): string {
  if (t.mode === "claude-bg" || t.mode === "terminal") return "claude";
  if (t.mode === "codex-bg") return "codex";
  if (t.mode === "agy-bg") return "agy";
  if (t.mode === "codebuddy-bg") return "codebuddy";
  return "other";
}

const PROVIDER_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity (AGY)",
  codebuddy: "CodeBuddy",
};

const KIND_LABELS: Record<string, string> = {
  bash: "命令执行",
  tool: "工具调用",
  question: "Agent 提问",
  signoff: "人工拍板",
};

const VIA_LABELS: Record<string, string> = {
  policy: "策略自动放行",
  rule: "已记住规则放行",
  "all-access": "全权限档放行",
  web: "工作台人工处理",
  lark: "飞书卡片处理",
  mobile: "移动端处理",
  api: "API 处理",
  human: "人工处理（渠道未标）",
  timeout: "超时收敛",
};

const GATE_LABELS: Record<string, string> = {
  evolve: "自演进上线门",
  routine: "Routine 草稿门",
  memory: "记忆候选合并门",
  vet: "方案论证拍板门",
  other: "其他人工拍板",
};

function scheduleLabel(s: ShiftSchedule): string {
  if (s.kind === "every") {
    const min = Math.round(s.everyMs / 60_000);
    if (min < 60) return `每 ${Math.max(1, min)} 分钟`;
    const hr = min / 60;
    return Number.isInteger(hr) ? `每 ${hr} 小时` : `每 ${min} 分钟`;
  }
  if (s.kind === "cron") return s.expr;
  if (s.kind === "dates") return `指定日期 (${s.dates.length} 天)`;
  return `单次 ${s.at.slice(0, 16).replace("T", " ")}`;
}

function loadTasksForRoot(root: string): WorkTask[] {
  if (root === DATA) return loadTasks();
  try {
    const raw = JSON.parse(readFileSync(join(root, "tasks.json"), "utf8"));
    return Array.isArray(raw) ? raw as WorkTask[] : [];
  } catch {
    return [];
  }
}

function loadRoleProposalsInWindow(root: string, from: string, to: string): { total: number; created: number; dismissed: number } {
  const dir = join(root, "assistant", "role-proposals");
  if (!existsSync(dir)) return { total: 0, created: 0, dismissed: 0 };
  let total = 0, created = 0, dismissed = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const p = JSON.parse(readFileSync(join(dir, name), "utf8"));
        const day = localDay(p?.at);
        if (!day || day < from || day > to) continue;
        total++;
        if (p.status === "created" || p.status === "dispatched") created++;
        else if (p.status === "dismissed") dismissed++;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { total, created, dismissed };
}

export async function computeInsights(opts: {
  root?: string;
  days?: number;
  now?: Date;
  refresh?: boolean;
  skipWorktrees?: boolean;
  rolesOverride?: Role[];
  sweepReport?: InsightsSweepReport;
} = {}): Promise<InsightsPayload> {
  const root = opts.root ?? DATA;
  const days = opts.days ?? INSIGHTS_DAYS_DEFAULT;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const to = fmt(now, "date");
  const from = shiftDay(to, -(days - 1));
  const inWindow = (day: string) => !!day && day >= from && day <= to;

  const store = insightsStore(root);
  const uStore = usageStore(root);
  const tasks = loadTasksForRoot(root);
  const taskById = new Map(tasks.map((t) => [t.id, t]));

  // Session ↔ Task 双向映射
  const sessionToTask = new Map<string, string>();
  const taskToSessions = new Map<string, string[]>();
  try {
    for (const s of new SessionRepository(root).list()) {
      const tid = s.taskIds.at(-1);
      if (tid) {
        sessionToTask.set(s.id, tid);
        for (const alias of s.taskIds) {
          const list = taskToSessions.get(alias) ?? [];
          list.push(s.id);
          taskToSessions.set(alias, list);
        }
      }
    }
  } catch { /* 无 session repository 时按 id 直连 */ }

  const resolveTaskId = (sessionId: string, explicitTaskId?: string): string => {
    if (explicitTaskId) return explicitTaskId;
    return sessionToTask.get(sessionId) ?? (taskById.has(sessionId) ? sessionId : "");
  };

  let allRoles: Role[] = [];
  if (opts.rolesOverride) {
    allRoles = opts.rolesOverride;
  } else if (root === DATA) {
    try { allRoles = listRoles({ includeArchived: true }); } catch { allRoles = []; }
  }
  const roleById = new Map(allRoles.map((r) => [r.id, r]));

  // 1) 从 SQLite 拉取各表窗口数据
  const sessionDurs = uStore.bySessionDuration(from, to);
  const providerRows = uStore.byProvider(from, to);
  const modelDurRows = uStore.byModelDuration(from, to);
  const dayTurnsRows = uStore.byDayTurns(from, to);

  const decisions = store.decisionsInWindow(from, to);
  const shiftRuns = store.shiftRunsInWindow(from, to);
  const frictionRows = store.allTaskFriction();
  const frictionByTask = new Map(frictionRows.map((f) => [f.taskId, f]));
  const compactions = store.compactionsInWindow(from, to);
  const sessionContexts = store.allSessionContext();
  const contextBySession = new Map(sessionContexts.map((c) => [c.sessionId, c]));
  const runOutcomes = store.runOutcomesInWindow(from, to);
  const mcpCalls = store.mcpCallsInWindow(from, to);
  const mcpLogActive = store.hasAnyMcpCalls();

  // 按任务聚合用量轮次与耗时
  const taskTurnsMap = new Map<string, { turns: number; totalDurMs: number; durCount: number; lastAt: string }>();
  for (const r of sessionDurs) {
    const tid = resolveTaskId(r.sessionId);
    if (!tid) continue;
    const prev = taskTurnsMap.get(tid) ?? { turns: 0, totalDurMs: 0, durCount: 0, lastAt: "" };
    prev.turns += r.turns;
    prev.totalDurMs += r.totalDurationMs;
    prev.durCount += r.durationCount;
    if (r.lastAt > prev.lastAt) prev.lastAt = r.lastAt;
    taskTurnsMap.set(tid, prev);
  }

  // 按任务/按天聚合压缩次数（去重：同一任务 5 分钟内的 auto-log + provider-notice 只计一次）
  const dedupedCompactions: typeof compactions = [];
  const compactSeenBucket = new Set<string>();
  const sortedCompactions = [...compactions].sort((a, b) => a.at.localeCompare(b.at));
  for (const c of sortedCompactions) {
    const tid = resolveTaskId(c.sessionId, c.taskId) || c.sessionId || c.eventId;
    const bucket = `${tid}:${Math.floor((Date.parse(c.at) || 0) / 300_000)}`;
    if (compactSeenBucket.has(bucket)) continue;
    compactSeenBucket.add(bucket);
    dedupedCompactions.push({ ...c, taskId: tid });
  }
  const compactionsByTask = new Map<string, number>();
  const compactionsByDay = new Map<string, number>();
  let autoCompactions = 0;
  let manualCompactions = 0;
  for (const c of dedupedCompactions) {
    if (c.taskId) compactionsByTask.set(c.taskId, (compactionsByTask.get(c.taskId) ?? 0) + 1);
    compactionsByDay.set(c.day, (compactionsByDay.get(c.day) ?? 0) + 1);
    if (c.source === "manual") manualCompactions++;
    else autoCompactions++;
  }
  // 补充 sessions-v4.sqlite 中识别出的手动 /compact（窗口内活跃任务）
  for (const t of tasks) {
    const tDay = localDay(t.endedAt || t.startedAt);
    if (!inWindow(tDay)) continue;
    const fr = frictionByTask.get(t.id);
    if (fr && fr.manualCompactCount > 0) {
      const existing = compactionsByTask.get(t.id) ?? 0;
      if (fr.manualCompactCount > existing) {
        const diff = fr.manualCompactCount - existing;
        compactionsByTask.set(t.id, existing + diff);
        manualCompactions += diff;
      }
    }
  }
  const totalCompactions = autoCompactions + manualCompactions;

  // 2) 维度一 & 二：每日活动 + 角色健康度 + 单轮/多轮交互摩擦
  const dailyMap = new Map<string, { tasks: number; turns: number; singleTurn: number; multiTurn: number; compactions: number }>();
  for (let d = from; d <= to; d = shiftDay(d, 1)) {
    dailyMap.set(d, { tasks: 0, turns: 0, singleTurn: 0, multiTurn: 0, compactions: compactionsByDay.get(d) ?? 0 });
  }
  for (const dt of dayTurnsRows) {
    const slot = dailyMap.get(dt.day);
    if (slot) slot.turns += dt.turns;
  }

  // 所有历史任务的各角色最近活跃时间（用于准确计算休眠天数）
  const roleLastActiveAll = new Map<string, string>();
  for (const t of tasks) {
    if (!isWorkTask(t) || !t.roleId) continue;
    const at = t.endedAt || t.startedAt;
    const prev = roleLastActiveAll.get(t.roleId);
    if (at && (!prev || at > prev)) roleLastActiveAll.set(t.roleId, at);
  }

  interface RoleAcc {
    roleId: string;
    roleName: string;
    roleKind: "project" | "domain" | "lead" | "none";
    tasks: number;
    turns: number;
    totalDurMs: number;
    durCount: number;
    singleTurnTasks: number;
    multiTurnTasks: number;
    compactions: number;
    lastActiveAt: string | null;
  }
  const roleAccMap = new Map<string, RoleAcc>();
  const ensureRoleAcc = (roleId: string, fallbackName = ""): RoleAcc => {
    const key = roleId || "__unassigned__";
    let acc = roleAccMap.get(key);
    if (!acc) {
      const r = roleId ? roleById.get(roleId) : undefined;
      const kind: RoleAcc["roleKind"] = !roleId
        ? "none"
        : r?.origin === "domain"
          ? "domain"
          : r?.type === "lead"
            ? "lead"
            : "project";
      acc = {
        roleId,
        roleName: r?.name || fallbackName || (roleId || "未归属角色"),
        roleKind: kind,
        tasks: 0,
        turns: 0,
        totalDurMs: 0,
        durCount: 0,
        singleTurnTasks: 0,
        multiTurnTasks: 0,
        compactions: 0,
        lastActiveAt: roleId ? (roleLastActiveAll.get(roleId) ?? null) : null,
      };
      roleAccMap.set(key, acc);
    }
    return acc;
  };

  // 先预填全部在岗（未归档）角色，以便准确识别休眠 / 零任务角色
  for (const r of allRoles) {
    if (r.status === "archived") continue;
    ensureRoleAcc(r.id, r.name);
  }

  let totalTasksInWindow = 0;
  let evaluatedTasks = 0;
  let singleTurnTasks = 0;
  let multiTurnTasks = 0;
  let totalUserFollowUps = 0;

  const contextHotspots: InsightsContextHotspot[] = [];

  const getTaskPeakContext = (t: WorkTask): { peak: number; win: number } => {
    let peak = t.lastCompactCtx ?? 0;
    let win = 0;
    const sids = new Set<string>([t.id, ...(taskToSessions.get(t.id) ?? [])]);
    for (const sid of sids) {
      const ctx = contextBySession.get(sid);
      if (ctx) {
        if (ctx.peakContextTokens > peak) peak = ctx.peakContextTokens;
        if (ctx.contextWindow > win) win = ctx.contextWindow;
      }
    }
    return { peak, win };
  };

  for (const t of tasks) {
    if (!isWorkTask(t)) continue;
    const startDay = localDay(t.startedAt);
    const activeDay = localDay(t.endedAt || t.startedAt);
    const taskTurnStat = taskTurnsMap.get(t.id);
    const inWin = inWindow(startDay) || inWindow(activeDay) || !!taskTurnStat;
    if (!inWin) continue;

    const fr = frictionByTask.get(t.id);
    const turns = taskTurnStat?.turns ?? 0;
    // 人工提问次数：优先取 task_friction（经 askText 过滤斜杠命令与系统唤醒），无索引记录时退回 turns
    const userAsks = fr ? fr.userAskCount : (turns > 0 ? Math.min(turns, 1) : 1);
    const isMulti = userAsks > 1 || (!fr && turns > 1);
    const followUps = Math.max(0, userAsks - 1);
    const taskCompacts = compactionsByTask.get(t.id) ?? 0;

    if (inWindow(startDay)) {
      totalTasksInWindow++;
      evaluatedTasks++;
      if (isMulti) multiTurnTasks++;
      else singleTurnTasks++;
      totalUserFollowUps += followUps;

      const dSlot = dailyMap.get(startDay);
      if (dSlot) {
        dSlot.tasks++;
        if (isMulti) dSlot.multiTurn++;
        else dSlot.singleTurn++;
      }
    }

    const rAcc = ensureRoleAcc(t.roleId || "", t.roleName || "");
    if (inWindow(startDay)) {
      rAcc.tasks++;
      if (isMulti) rAcc.multiTurnTasks++;
      else rAcc.singleTurnTasks++;
    }
    rAcc.turns += turns;
    rAcc.totalDurMs += taskTurnStat?.totalDurMs ?? 0;
    rAcc.durCount += taskTurnStat?.durCount ?? 0;
    if (!taskTurnStat?.durCount && t.startedAt && t.endedAt) {
      const span = Date.parse(t.endedAt) - Date.parse(t.startedAt);
      if (Number.isFinite(span) && span > 0 && span < 24 * 3600_000) {
        rAcc.totalDurMs += span;
        rAcc.durCount += 1;
      }
    }
    rAcc.compactions += taskCompacts;
    const lastAt = taskTurnStat?.lastAt || t.endedAt || t.startedAt;
    if (lastAt && (!rAcc.lastActiveAt || lastAt > rAcc.lastActiveAt)) {
      rAcc.lastActiveAt = lastAt;
    }

    const { peak, win } = getTaskPeakContext(t);
    if (followUps > 0 || taskCompacts > 0 || peak >= 80_000 || turns >= 4) {
      contextHotspots.push({
        taskId: t.id,
        headline: safeHeadline(t),
        roleName: t.roleName || (t.roleId ? roleById.get(t.roleId)?.name || t.roleId : "未归属"),
        provider: PROVIDER_LABELS[providerOfTask(t)] || providerOfTask(t),
        userFollowUps: followUps,
        turns: Math.max(turns, userAsks),
        compactions: taskCompacts,
        peakContextTokens: peak,
        contextWindow: win,
        peakUsagePct: win > 0 && peak > 0 ? round1(Math.min(100, (peak / win) * 100)) : null,
        hasCompact: taskCompacts > 0,
        highFollowUp: followUps >= 2,
        lastAt,
        route: `?tab=work&item=${encodeURIComponent(t.id)}`,
      });
    }
  }

  contextHotspots.sort((a, b) =>
    b.compactions - a.compactions
    || b.peakContextTokens - a.peakContextTokens
    || b.userFollowUps - a.userFollowUps
    || b.turns - a.turns
  );

  const ROLE_KIND_LABEL: Record<InsightsRoleRow["roleKind"], string> = {
    project: "项目 Owner",
    domain: "领域角色",
    lead: "职能 Lead",
    none: "无角色直派",
  };

  const roleRows: InsightsRoleRow[] = [...roleAccMap.values()]
    .filter((r) => r.roleId !== "" || r.tasks > 0 || r.turns > 0)
    .map((r) => {
      const lastMs = r.lastActiveAt ? Date.parse(r.lastActiveAt) : NaN;
      const dormantDays = Number.isFinite(lastMs) ? Math.max(0, Math.floor((nowMs - lastMs) / 86_400_000)) : null;
      const status: InsightsRoleRow["status"] = r.tasks === 0 && r.turns === 0
        ? "dormant"
        : r.tasks <= 1 && (dormantDays === null || dormantDays >= 7)
          ? "low"
          : "active";
      const evaluated = r.singleTurnTasks + r.multiTurnTasks;
      return {
        roleId: r.roleId,
        roleName: r.roleName,
        roleKind: r.roleKind,
        roleKindLabel: ROLE_KIND_LABEL[r.roleKind],
        status,
        tasks: r.tasks,
        turns: r.turns,
        avgTurnsPerTask: r.tasks > 0 ? round1(r.turns / r.tasks) : 0,
        avgDurationMs: r.durCount > 0 ? Math.round(r.totalDurMs / r.durCount) : 0,
        singleTurnRatePct: evaluated > 0 ? pct(r.singleTurnTasks, evaluated) : 0,
        followUpTasks: r.multiTurnTasks,
        compactions: r.compactions,
        lastActiveAt: r.lastActiveAt,
        dormantDays,
        route: r.roleId ? `?tab=work&item=${encodeURIComponent(`role:${r.roleId}`)}` : "",
      };
    })
    .sort((a, b) => b.tasks - a.tasks || b.turns - a.turns || a.roleName.localeCompare(b.roleName));

  const activeRolesCount = roleRows.filter((r) => r.roleId && r.status !== "dormant").length;
  const dormantRolesCount = roleRows.filter((r) => r.roleId && r.status === "dormant").length;
  const singleTurnRatePct = pct(singleTurnTasks, evaluatedTasks);
  const avgUserFollowUps = evaluatedTasks > 0 ? round1(totalUserFollowUps / evaluatedTasks) : 0;

  const dailyActivity: InsightsDailyPoint[] = [...dailyMap.entries()].map(([day, v]) => ({
    day,
    tasks: v.tasks,
    turns: v.turns,
    singleTurn: v.singleTurn,
    multiTurn: v.multiTurn,
    compactions: v.compactions,
    tooltipSub: `${v.turns} 轮${v.compactions ? ` · ${v.compactions} 次压缩` : ""}`,
  }));

  // 3) 维度二 & 三：审批卡点、等待延迟、放行来源分布
  let autoAllowed = 0, humanDecided = 0, expiredCount = 0, pendingCount = 0;
  const humanWaits: number[] = [];
  const viaMap = new Map<string, number>();
  const gateMap = new Map<string, number>();
  const hotspotMap = new Map<string, {
    key: string; label: string; kind: string; risky: boolean;
    total: number; autoCount: number; humanCount: number; denyCount: number; expiredCount: number; waits: number[];
  }>();

  for (const d of decisions) {
    if (d.state === "pending") {
      pendingCount++;
    } else if (d.state === "expired" || d.byWho === "timeout") {
      expiredCount++;
      viaMap.set("timeout", (viaMap.get("timeout") ?? 0) + 1);
    } else if (d.byWho === "policy" || d.byWho === "rule" || d.byWho === "all-access") {
      autoAllowed++;
      viaMap.set(d.byWho, (viaMap.get(d.byWho) ?? 0) + 1);
    } else {
      humanDecided++;
      const viaKey = d.via || "human";
      viaMap.set(viaKey, (viaMap.get(viaKey) ?? 0) + 1);
      if (d.waitMs !== null && d.waitMs >= 0 && d.waitMs < 7 * 86_400_000) {
        humanWaits.push(d.waitMs);
      }
    }

    if (d.kind === "signoff") {
      const g = d.gate || "other";
      gateMap.set(g, (gateMap.get(g) ?? 0) + 1);
    }

    const hKey = `${d.kind}:${d.toolName}:${d.pattern}`;
    const hLabel = d.kind === "bash"
      ? `Bash · ${d.pattern}`
      : d.kind === "signoff"
        ? `拍板 · ${GATE_LABELS[d.gate || "other"] || d.gate || "其他"}`
        : d.kind === "question"
          ? "Agent 提问 (AskUserQuestion)"
          : d.pattern && d.pattern !== d.toolName
            ? `${d.toolName} · ${d.pattern}`
            : d.toolName;
    let h = hotspotMap.get(hKey);
    if (!h) {
      h = {
        key: hKey,
        label: hLabel,
        kind: d.kind,
        risky: d.risky === 1,
        total: 0,
        autoCount: 0,
        humanCount: 0,
        denyCount: 0,
        expiredCount: 0,
        waits: [],
      };
      hotspotMap.set(hKey, h);
    }
    h.total++;
    if (d.risky === 1) h.risky = true;
    if (d.state === "expired" || d.byWho === "timeout") h.expiredCount++;
    else if (d.byWho === "policy" || d.byWho === "rule" || d.byWho === "all-access") h.autoCount++;
    else if (d.state === "decided") {
      h.humanCount++;
      if (d.choice === "deny") h.denyCount++;
      if (d.waitMs !== null && d.waitMs >= 0 && d.waitMs < 7 * 86_400_000) h.waits.push(d.waitMs);
    }
  }

  const totalDecisions = decisions.length;
  const settledDecisions = autoAllowed + humanDecided + expiredCount;
  const approvalAutoRatePct = pct(autoAllowed, settledDecisions);
  const humanWaitP50Ms = percentile(humanWaits, 50);
  const humanWaitP90Ms = percentile(humanWaits, 90);
  const humanWaitAvgMs = humanWaits.length ? Math.round(humanWaits.reduce((s, x) => s + x, 0) / humanWaits.length) : null;

  const approvalHotspots: InsightsApprovalHotspot[] = [...hotspotMap.values()]
    .map((h) => ({
      key: h.key,
      label: h.label,
      kind: h.kind,
      kindLabel: KIND_LABELS[h.kind] || h.kind,
      risky: h.risky,
      total: h.total,
      autoCount: h.autoCount,
      humanCount: h.humanCount,
      denyCount: h.denyCount,
      expiredCount: h.expiredCount,
      autoRatePct: pct(h.autoCount, h.total),
      waitP50Ms: percentile(h.waits, 50),
      waitP90Ms: percentile(h.waits, 90),
    }))
    .sort((a, b) => b.humanCount - a.humanCount || b.total - a.total)
    .slice(0, 25);

  const approvalVia: InsightsBarRow[] = [...viaMap.entries()]
    .map(([key, value]) => ({
      key,
      label: VIA_LABELS[key] || key,
      value,
      sharePct: pct(value, settledDecisions),
    }))
    .sort((a, b) => b.value - a.value);

  const totalGates = [...gateMap.values()].reduce((s, x) => s + x, 0);
  const approvalGates: InsightsBarRow[] = [...gateMap.entries()]
    .map(([key, value]) => ({
      key,
      label: GATE_LABELS[key] || key,
      value,
      sharePct: pct(value, totalGates),
    }))
    .sort((a, b) => b.value - a.value);

  // 4) 维度三：总管与编排利用率（融合历史台账 + 实时 MCP 全量工具日志）
  const ledger = readLedger(root).filter((r) => inWindow(localDay(r.at)));
  const asks = readAsks(root).filter((a) => inWindow(localDay(a.at)));
  const thread = readThread(root).filter((m) => inWindow(localDay(m.ts)));
  const proposals = loadRoleProposalsInWindow(root, from, to);
  const topics = loadTopics(root).filter((tp) => inWindow(localDay(tp.createdAt)) || inWindow(localDay(tp.updatedAt)));

  let ledgerDispatch = 0, ledgerFollow = 0, ledgerDelegate = 0;
  for (const r of ledger) {
    if (r.delegationPurpose) ledgerDelegate++;
    else if (r.kind === "continue") ledgerFollow++;
    else ledgerDispatch++;
  }
  const directReplies = thread.filter((m) =>
    m.role === "assistant" && !m.dispatch && !m.ask && !m.askUser && !m.roleProposal && !m.report && !m.error && !m.divider,
  ).length;
  const topicVerifications = topics.reduce((sum, tp) => sum + (tp.verifications?.length ?? 0), 0);
  const topicDebates = topics.reduce((sum, tp) => sum + (tp.debates?.length ?? 0), 0);

  // 按 (tool, callerKind) 聚合实时 MCP 调用明细
  const mcpAggMap = new Map<string, { tool: string; callerKind: string; calls: number; errors: number; totalDurMs: number }>();
  const mcpCountByTool = new Map<string, number>();
  let readOnlyMcpCount = 0;
  const READ_ONLY_TOOLS = new Set(["list_roles", "list_tasks", "list_topics", "read_delegations", "list_collaborators", "portfolio_overview", "ownward_insights", "list_shares", "git_hygiene_scan", "shift_list", "shift_history"]);
  for (const c of mcpCalls) {
    mcpCountByTool.set(c.tool, (mcpCountByTool.get(c.tool) ?? 0) + 1);
    if (READ_ONLY_TOOLS.has(c.tool) || c.tool.startsWith("list_") || c.tool.startsWith("read_") || c.tool.startsWith("get_")) {
      readOnlyMcpCount++;
    }
    const k = `${c.tool}:${c.callerKind}`;
    let a = mcpAggMap.get(k);
    if (!a) {
      a = { tool: c.tool, callerKind: c.callerKind || "unknown", calls: 0, errors: 0, totalDurMs: 0 };
      mcpAggMap.set(k, a);
    }
    a.calls++;
    if (!c.ok) a.errors++;
    a.totalDurMs += c.durationMs;
  }

  const mcpTools: InsightsMcpToolRow[] = [...mcpAggMap.entries()]
    .map(([key, a]) => ({
      key,
      tool: a.tool,
      callerKind: a.callerKind,
      calls: a.calls,
      errors: a.errors,
      errorRatePct: pct(a.errors, a.calls),
      avgDurationMs: a.calls > 0 ? Math.round(a.totalDurMs / a.calls) : 0,
    }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

  const actionCounts: { key: string; label: string; category: string; value: number }[] = [
    { key: "dispatch_task", label: "新开任务 (dispatch_task)", category: "派发", value: Math.max(ledgerDispatch, mcpCountByTool.get("dispatch_task") ?? 0) },
    { key: "follow_task", label: "续推已有任务 (follow_task)", category: "续推", value: Math.max(ledgerFollow, mcpCountByTool.get("follow_task") ?? 0) },
    { key: "delegate_task", label: "跨角色协作派工 (delegate_task)", category: "协作", value: Math.max(ledgerDelegate, mcpCountByTool.get("delegate_task") ?? 0) },
    { key: "ask_user", label: "前置决策问询卡 (ask_user)", category: "澄清", value: Math.max(asks.length, mcpCountByTool.get("ask_user") ?? 0) },
    { key: "propose_role", label: "建角提案 (propose_role)", category: "组织", value: Math.max(proposals.total, mcpCountByTool.get("propose_role") ?? 0) },
    { key: "topic_orchestration", label: "Topic 编排 / 核验 / 论证", category: "编排", value: topics.length + topicVerifications + topicDebates },
    { key: "readonly_queries", label: "只读态势查询 (list/read MCP)", category: "查询", value: readOnlyMcpCount },
    { key: "direct_reply", label: "主助手直接答复（未派发）", category: "直答", value: directReplies },
  ].filter((x) => x.value > 0);

  const totalOrchestratorActions = actionCounts.reduce((s, x) => s + x.value, 0);
  const actions: InsightsBarRow[] = actionCounts
    .map((a) => ({
      key: a.key,
      label: a.label,
      category: a.category,
      value: a.value,
      sharePct: pct(a.value, totalOrchestratorActions),
    }))
    .sort((a, b) => b.value - a.value);

  // 5) 维度四：引擎/模型活跃占比与可靠性、Shift 健康度、Worktree 异步快照
  const outcomeByProvider = new Map<string, { completed: number; failed: number; interrupted: number; unknown: number }>();
  for (const r of runOutcomes) {
    const p = r.providerId || "other";
    let o = outcomeByProvider.get(p);
    if (!o) {
      o = { completed: 0, failed: 0, interrupted: 0, unknown: 0 };
      outcomeByProvider.set(p, o);
    }
    if (r.outcome === "completed") o.completed++;
    else if (r.outcome === "failed") o.failed++;
    else if (r.outcome === "interrupted") o.interrupted++;
    else o.unknown++;
  }

  const totalProviderTurns = providerRows.reduce((s, r) => s + r.turns, 0);
  const providerSet = new Set<string>([...providerRows.map((r) => r.providerId), ...outcomeByProvider.keys()]);
  const providerByMap = new Map(providerRows.map((r) => [r.providerId, r]));
  const engines: InsightsEngineRow[] = [...providerSet]
    .filter(Boolean)
    .map((pid) => {
      const pr = providerByMap.get(pid);
      const out = outcomeByProvider.get(pid) ?? { completed: 0, failed: 0, interrupted: 0, unknown: 0 };
      const turns = pr?.turns ?? 0;
      const finished = out.completed + out.failed + out.unknown;
      return {
        providerId: pid,
        label: PROVIDER_LABELS[pid] || pid,
        turns,
        turnSharePct: pct(turns, totalProviderTurns),
        sessions: pr?.sessions ?? 0,
        avgDurationMs: pr && pr.durationCount > 0 ? Math.round(pr.totalDurationMs / pr.durationCount) : 0,
        completedRuns: out.completed,
        failedRuns: out.failed + out.unknown,
        interruptedRuns: out.interrupted,
        successRatePct: finished > 0 ? pct(out.completed, finished) : (turns > 0 ? 100 : 0),
      };
    })
    .sort((a, b) => b.turns - a.turns || b.completedRuns - a.completedRuns);

  const models: InsightsModelRow[] = modelDurRows
    .map((m) => ({
      key: `${m.providerId}:${m.model || "unknown"}`,
      model: m.model || `${PROVIDER_LABELS[m.providerId] || m.providerId} (未报模型名)`,
      providerId: m.providerId,
      turns: m.turns,
      turnSharePct: pct(m.turns, totalProviderTurns),
      avgDurationMs: m.durationCount > 0 ? Math.round(m.totalDurationMs / m.durationCount) : 0,
    }))
    .sort((a, b) => b.turns - a.turns)
    .slice(0, 12);

  // Shift 定时任务健康度
  const shifts = loadShifts(root);
  const runsByJob = new Map<string, { runs: number; ok: number; error: number; skipped: number; lastRunAt: string | null }>();
  for (const r of shiftRuns) {
    let slot = runsByJob.get(r.jobId);
    if (!slot) {
      slot = { runs: 0, ok: 0, error: 0, skipped: 0, lastRunAt: null };
      runsByJob.set(r.jobId, slot);
    }
    slot.runs++;
    if (r.status === "ok") slot.ok++;
    else if (r.status === "error") slot.error++;
    else if (r.status === "skipped") slot.skipped++;
    if (!slot.lastRunAt || r.runAt > slot.lastRunAt) slot.lastRunAt = r.runAt;
  }

  let shiftTotalRuns = 0, shiftOkRuns = 0, shiftErrorRuns = 0, shiftSkippedRuns = 0;
  let pausedByErrors = 0;
  const shiftJobRows: InsightsShiftJobRow[] = shifts.map((job) => {
    const stat = runsByJob.get(job.id) ?? { runs: 0, ok: 0, error: 0, skipped: 0, lastRunAt: job.state?.lastRunAtMs ? new Date(job.state.lastRunAtMs).toISOString() : null };
    shiftTotalRuns += stat.runs;
    shiftOkRuns += stat.ok;
    shiftErrorRuns += stat.error;
    shiftSkippedRuns += stat.skipped;
    const consec = Number(job.state?.consecutiveErrors) || 0;
    if (!job.enabled && consec >= 5) pausedByErrors++;
    const finished = stat.ok + stat.error;
    const rate = finished > 0 ? pct(stat.ok, finished) : (stat.runs > 0 ? 100 : 0);
    const status: InsightsShiftJobRow["status"] = !job.enabled
      ? "paused"
      : consec >= 3 || (finished > 0 && rate < 50)
        ? "failing"
        : stat.error > 0
          ? "degraded"
          : stat.runs > 0
            ? "healthy"
            : "idle";
    return {
      jobId: job.id,
      name: job.name,
      roleName: job.roleId ? (roleById.get(job.roleId)?.name || job.roleId) : "主助手 / 系统",
      enabled: job.enabled,
      scheduleText: scheduleLabel(job.schedule),
      status,
      runs: stat.runs,
      okRuns: stat.ok,
      errorRuns: stat.error,
      skippedRuns: stat.skipped,
      successRatePct: rate,
      consecutiveErrors: consec,
      hasErrors: stat.error > 0 || consec > 0,
      lastRunAt: stat.lastRunAt,
    };
  }).sort((a, b) => Number(b.hasErrors) - Number(a.hasErrors) || b.runs - a.runs || a.name.localeCompare(b.name));

  const shiftFinished = shiftOkRuns + shiftErrorRuns;
  const shiftSuccessRatePct = shiftFinished > 0 ? pct(shiftOkRuns, shiftFinished) : (shifts.length > 0 ? 100 : 0);

  // Worktree 异步缓存快照
  const worktrees = await getWorktreeInsights({
    root,
    refresh: opts.refresh,
    skipScan: opts.skipWorktrees,
    now: nowMs,
  });

  const topPeak = contextHotspots[0]?.peakContextTokens ?? 0;
  const topPeakText = topPeak >= 1000 ? `${(topPeak / 1000).toFixed(topPeak >= 100_000 ? 0 : 1)}k` : `${topPeak}`;
  const avgTurnsOverall = totalTasksInWindow > 0
    ? round1(roleRows.reduce((s, r) => s + r.turns, 0) / totalTasksInWindow)
    : 0;

  return {
    ok: true,
    days,
    from,
    to,
    updatedAt: now.toISOString(),
    meta: {
      worktreeScannedAt: worktrees.summary.scannedAt,
      worktreeStale: worktrees.summary.stale,
      sweepMs: opts.sweepReport?.ms ?? 0,
      mcpLogActive,
    },
    totals: {
      activeRoles: activeRolesCount,
      activeRolesSub: `在岗 ${activeRolesCount + dormantRolesCount} · 休眠 ${dormantRolesCount}`,
      totalTasks: totalTasksInWindow,
      totalTasksSub: `均 ${avgTurnsOverall} 轮/任务 · 追问均值 ${avgUserFollowUps}`,
      singleTurnRatePct,
      singleTurnSub: `单轮 ${singleTurnTasks} / 多轮 ${multiTurnTasks}`,
      approvalAutoRatePct,
      approvalSub: humanWaitP50Ms !== null
        ? `人工 P50 ${fmtShortDuration(humanWaitP50Ms)} · P90 ${fmtShortDuration(humanWaitP90Ms)}`
        : `共 ${totalDecisions} 次决策 · 待批 ${pendingCount}`,
      orchestratorCalls: totalOrchestratorActions,
      orchestratorSub: `派发 ${ledgerDispatch} · 续推 ${ledgerFollow} · 问询 ${asks.length}`,
      shiftSuccessRatePct,
      shiftSub: `成功 ${shiftOkRuns} / 失败 ${shiftErrorRuns} · 启用 ${shifts.filter((j) => j.enabled).length}`,
      worktreeReclaimableKb: worktrees.summary.reclaimableKb,
      worktreeSub: worktrees.summary.scannedAt
        ? `${worktrees.summary.totalCount} 个目录 · ${worktrees.summary.reclaimableCount} 个可清理（总 ${fmtSizeShort(worktrees.summary.totalKb)}）`
        : "正在后台扫描目录体量…",
      compactionsCount: totalCompactions,
      compactionsSub: topPeak > 0
        ? `自动 ${autoCompactions} / 手动 ${manualCompactions} · 峰值 ${topPeakText}`
        : `自动 ${autoCompactions} / 手动 ${manualCompactions}`,
    },
    dailyActivity,
    roleHealth: {
      totalActiveRoles: activeRolesCount + dormantRolesCount,
      dormantCount: dormantRolesCount,
      roles: roleRows,
    },
    friction: {
      evaluatedTasks,
      singleTurnTasks,
      multiTurnTasks,
      singleTurnRatePct,
      avgUserFollowUps,
      totalCompactions,
      autoCompactions,
      manualCompactions,
      pendingApprovalsNow: pendingCount,
      approvalHotspots,
      contextHotspots: contextHotspots.slice(0, 20),
    },
    orchestration: {
      totalActions: totalOrchestratorActions,
      actions,
      approvalVia,
      approvalGates,
      approvalLatency: {
        totalDecisions,
        autoAllowed,
        humanDecided,
        expired: expiredCount,
        pending: pendingCount,
        autoRatePct: approvalAutoRatePct,
        humanWaitP50Ms,
        humanWaitP90Ms,
        humanWaitAvgMs,
      },
      mcpTools: mcpTools.slice(0, 30),
    },
    delivery: {
      engines,
      models,
      shifts: {
        totalJobs: shifts.length,
        enabledJobs: shifts.filter((j) => j.enabled).length,
        pausedByErrors,
        totalRuns: shiftTotalRuns,
        okRuns: shiftOkRuns,
        errorRuns: shiftErrorRuns,
        skippedRuns: shiftSkippedRuns,
        successRatePct: shiftSuccessRatePct,
        jobs: shiftJobRows,
      },
      worktrees,
    },
  };
}

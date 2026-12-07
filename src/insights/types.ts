// Ownward 运行洞察（Operational Insights）接口契约与数据类型（GET /api/insights?days=7|14|30）。
// 严格只读与隐私脱敏：不包含对话正文、完整命令、用户提问内容或本机绝对主目录路径。

export interface InsightsTotals {
  activeRoles: number;
  activeRolesSub: string;
  totalTasks: number;
  totalTasksSub: string;
  singleTurnRatePct: number;
  singleTurnSub: string;
  approvalAutoRatePct: number;
  approvalSub: string;
  orchestratorCalls: number;
  orchestratorSub: string;
  shiftSuccessRatePct: number;
  shiftSub: string;
  worktreeReclaimableKb: number;
  worktreeSub: string;
  compactionsCount: number;
  compactionsSub: string;
}

export interface InsightsDailyPoint {
  day: string;
  tasks: number;
  turns: number;
  singleTurn: number;
  multiTurn: number;
  compactions: number;
  tooltipSub: string;
}

export interface InsightsRoleRow {
  roleId: string;
  roleName: string;
  roleKind: "project" | "domain" | "lead" | "none";
  roleKindLabel: string;
  status: "active" | "low" | "dormant";
  tasks: number;
  turns: number;
  avgTurnsPerTask: number;
  avgDurationMs: number;
  singleTurnRatePct: number;
  followUpTasks: number;
  compactions: number;
  lastActiveAt: string | null;
  dormantDays: number | null;
  route: string;
}

export interface InsightsApprovalHotspot {
  key: string;
  label: string;
  kind: string;
  kindLabel: string;
  risky: boolean;
  total: number;
  autoCount: number;
  humanCount: number;
  denyCount: number;
  expiredCount: number;
  autoRatePct: number;
  waitP50Ms: number | null;
  waitP90Ms: number | null;
}

export interface InsightsContextHotspot {
  taskId: string;
  headline: string;
  roleName: string;
  provider: string;
  userFollowUps: number;
  turns: number;
  compactions: number;
  peakContextTokens: number;
  contextWindow: number;
  peakUsagePct: number | null;
  hasCompact: boolean;
  highFollowUp: boolean;
  lastAt: string;
  route: string;
}

export interface InsightsBarRow {
  key: string;
  label: string;
  subLabel?: string;
  category?: string;
  value: number;
  sharePct: number;
  secondaryValue?: number;
}

export interface InsightsMcpToolRow {
  key: string;
  tool: string;
  callerKind: string;
  calls: number;
  errors: number;
  errorRatePct: number;
  avgDurationMs: number;
}

export interface InsightsEngineRow {
  providerId: string;
  label: string;
  turns: number;
  turnSharePct: number;
  sessions: number;
  avgDurationMs: number;
  completedRuns: number;
  failedRuns: number;
  interruptedRuns: number;
  successRatePct: number;
}

export interface InsightsModelRow {
  key: string;
  model: string;
  providerId: string;
  turns: number;
  turnSharePct: number;
  avgDurationMs: number;
}

export interface InsightsShiftJobRow {
  jobId: string;
  name: string;
  roleName: string;
  enabled: boolean;
  scheduleText: string;
  status: "healthy" | "degraded" | "failing" | "paused" | "idle";
  runs: number;
  okRuns: number;
  errorRuns: number;
  skippedRuns: number;
  successRatePct: number;
  consecutiveErrors: number;
  hasErrors: boolean;
  lastRunAt: string | null;
}

export interface InsightsWorktreeEntry {
  name: string;
  projectName: string;
  branch: string;
  state: "clean" | "unmerged" | "dirty" | "busy" | "orphan";
  sizeKb: number;
  dirty: number;
  unmergedCommits: number;
  removable: boolean;
  pinned: boolean;
  taskCount: number;
  lastActiveAt: string | null;
}

export interface InsightsWorktreeSummary {
  totalCount: number;
  totalKb: number;
  cleanCount: number;
  cleanKb: number;
  unmergedCount: number;
  unmergedKb: number;
  dirtyCount: number;
  dirtyKb: number;
  busyCount: number;
  busyKb: number;
  orphanCount: number;
  orphanKb: number;
  reclaimableCount: number;
  reclaimableKb: number;
  scannedAt: string | null;
  stale: boolean;
}

export interface InsightsPayload {
  ok: true;
  days: number;
  from: string;
  to: string;
  updatedAt: string;
  meta: {
    worktreeScannedAt: string | null;
    worktreeStale: boolean;
    sweepMs: number;
    mcpLogActive: boolean;
  };
  totals: InsightsTotals;
  dailyActivity: InsightsDailyPoint[];
  roleHealth: {
    totalActiveRoles: number;
    dormantCount: number;
    roles: InsightsRoleRow[];
  };
  friction: {
    evaluatedTasks: number;
    singleTurnTasks: number;
    multiTurnTasks: number;
    singleTurnRatePct: number;
    avgUserFollowUps: number;
    totalCompactions: number;
    autoCompactions: number;
    manualCompactions: number;
    pendingApprovalsNow: number;
    approvalHotspots: InsightsApprovalHotspot[];
    contextHotspots: InsightsContextHotspot[];
  };
  orchestration: {
    totalActions: number;
    actions: InsightsBarRow[];
    approvalVia: InsightsBarRow[];
    approvalGates: InsightsBarRow[];
    approvalLatency: {
      totalDecisions: number;
      autoAllowed: number;
      humanDecided: number;
      expired: number;
      pending: number;
      autoRatePct: number;
      humanWaitP50Ms: number | null;
      humanWaitP90Ms: number | null;
      humanWaitAvgMs: number | null;
    };
    mcpTools: InsightsMcpToolRow[];
  };
  delivery: {
    engines: InsightsEngineRow[];
    models: InsightsModelRow[];
    shifts: {
      totalJobs: number;
      enabledJobs: number;
      pausedByErrors: number;
      totalRuns: number;
      okRuns: number;
      errorRuns: number;
      skippedRuns: number;
      successRatePct: number;
      jobs: InsightsShiftJobRow[];
    };
    worktrees: {
      summary: InsightsWorktreeSummary;
      entries: InsightsWorktreeEntry[];
    };
  };
}

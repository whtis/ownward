// V4 统一 Shift 定时调度器类型定义（Phase 4，标准 at / every / cron / dates 投递与会话语义）：
// 四种正交时间原语（at / every / cron+tz / dates）× 两种会话形态（isolated / persistent）× 三档结果投递（silent / announce / main）。

export type ShiftSchedule =
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number; anchorMs?: number }
  | { kind: "cron"; expr: string; tz?: string }
  | { kind: "dates"; dates: string[]; tz?: string };

export type ShiftSessionTarget = "isolated" | "persistent";
export type ShiftDelivery = "silent" | "announce" | "main";

export interface ShiftRunLog {
  runAt: string;
  scheduledFor: string;
  endedAt?: string;
  manual?: boolean;
  taskId?: string;
  status: "running" | "ok" | "error" | "skipped";
  summary?: string;
  error?: string;
}

export interface ShiftRuntimeState {
  nextRunAtMs: number | null;
  /** 派发者退出后按 runningMutationId 找回执行，不重放。收到回执即清除。 */
  dispatchingPid?: number;
  /** 结算沿用派发时的名称与投递方式。运行期间的改期或换角色只对以后生效。 */
  runningConfig?: { name: string; delivery: ShiftDelivery; targetChanged?: true; rescheduled?: true };
  runningAtMs?: number | null;
  runningTaskId?: string | null;
  runningMutationId?: string | null;
  runningScheduledFor?: string | null;
  persistentTaskId?: string | null;
  lastRunAtMs?: number | null;
  lastStatus?: "ok" | "error" | "skipped";
  lastError?: string;
  consecutiveErrors: number;
}

export interface ShiftJob {
  id: string;
  name: string;
  enabled: boolean;
  deleteAfterRun?: boolean;
  schedule: ShiftSchedule;
  prompt: string;
  roleId?: string;
  dir?: string;
  engine?: "agy" | "claude" | "codex";
  model?: string;
  effort?: string;
  sessionTarget: ShiftSessionTarget;
  delivery: ShiftDelivery;
  state: ShiftRuntimeState;
  recentRuns: ShiftRunLog[];
  createdAt: string;
  updatedAt: string;
}

export interface ShiftStoreFile {
  version: 1;
  jobs: ShiftJob[];
}

export interface ShiftCreateInput {
  id?: string;
  name: string;
  schedule: ShiftSchedule;
  prompt: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  roleId?: string;
  dir?: string;
  engine?: "agy" | "claude" | "codex";
  model?: string;
  effort?: string;
  sessionTarget?: ShiftSessionTarget;
  delivery?: ShiftDelivery;
}

export interface ShiftUpdateInput {
  name?: string;
  schedule?: ShiftSchedule;
  prompt?: string;
  enabled?: boolean;
  deleteAfterRun?: boolean;
  roleId?: string;
  dir?: string;
  engine?: "agy" | "claude" | "codex" | "";
  model?: string;
  effort?: string;
  sessionTarget?: ShiftSessionTarget;
  delivery?: ShiftDelivery;
}

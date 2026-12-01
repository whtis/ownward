export type RoleSchedule =
  | { kind: "once"; at?: string }
  | { kind: "calendar"; instants: string[]; expr?: string; tz?: string }
  | { kind: "interval"; minutes: number }
  | { kind: "weekly"; days: number[]; time: string; timezone: string };

export interface AutomationOccurrence {
  state: "scheduled" | "reserved" | "running" | "ended" | "skipped" | "unknown";
  runtime?: "succeeded" | "failed" | "interrupted" | "cancelled" | "unknown";
  scheduledFor: string;
  endedAt?: string;
  manual?: boolean;
  taskId?: string;
  note?: string;
  rule: { schedule: RoleSchedule; instruction: string };
  result?: {
    status: "achieved" | "partial" | "blocked" | "failed";
    summary: string;
    evidence: string[];
  };
}

export interface AutomationCalendarEntry {
  id: string;
  ruleId: string;
  roleId: string;
  scope: string;
  name: string;
  kind: "scheduled" | "manual";
  scheduledFor: string;
  status?: "scheduled" | "missed";
  occurrence?: AutomationOccurrence;
}

export interface AutomationCalendarIssue {
  id: string;
  ruleId: string;
  roleId: string;
  scope: string;
  name: string;
  reason: "unknown" | "failed" | "interrupted" | "cancelled" | "skipped" | "partial" | "blocked" | "missing_result" | "overdue" | "role_unavailable" | "scope_conflict" | "schedule_exhausted";
  occurrence?: AutomationOccurrence;
}

export interface AutomationRuleView {
  id: string;
  roleId: string;
  scope: string;
  name: string;
  enabled: boolean;
  schedule: RoleSchedule;
  instruction: string;
  nextAt?: string;
}

export interface AutomationCalendarOverview {
  checkedAt: string;
  entries: AutomationCalendarEntry[];
  issues: AutomationCalendarIssue[];
  rules: AutomationRuleView[];
  roles: { id: string; name: string }[];
  summaries: { ruleId: string; latestScheduled?: AutomationOccurrence }[];
}

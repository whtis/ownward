/* ---- 控制面（/api/settings/*） ---- */
export type SettingValueType = "object" | "array" | "string" | "number" | "boolean";
export type SettingRisk = "low" | "high" | "critical";
export type SettingEffect = "hot" | "next-session" | "next-fork" | "reconnect" | "restart";
export interface SettingSchemaNode {
  type: SettingValueType; tier: "public" | "advanced" | "internal"; default: unknown;
  children?: Record<string, SettingSchemaNode>;
  metadata?: { editable: boolean; sensitive: boolean; restart: string; effect?: SettingEffect; risk: SettingRisk };
}
export interface SettingsSchema { version: number; nodes: Record<string, SettingSchemaNode> }
export interface SettingsSnapshot { detectedClis?: Record<string, { installed?: boolean }>; writeLayer?: "local" | "overlay"; inherited?: Record<string, unknown>; schemaVersion: number; sourceDigest: string; effective: Record<string, unknown>; override: Record<string, unknown>; provenance: Record<string, string> }
export type SettingsPatch = { op: "set"; path: string; value: unknown } | { op: "remove"; path: string };
export interface SettingsIssue { path: string; code?: string; message: string }
export interface SettingsDiffEntry { path: string; before: unknown; after: unknown; risk: SettingRisk }
export interface SettingsValidation {
  valid: boolean; issues: SettingsIssue[]; sourceDigest?: string; normalizedPatches?: SettingsPatch[];
  redactedDiff?: SettingsDiffEntry[]; risk?: { level: SettingRisk; confirmations: string[] };
  restartRequired?: boolean; effects?: SettingEffect[];
}
export type OperationPhase = "prepared" | "approved" | "writing-config" | "config-written" | "installing" | "verifying" | "committed" | "restoring" | "restored" | "manual-repair";
export interface SettingsOperation {
  id: string; phase: OperationPhase; createdAt: string; updatedAt: string;
  redactedDiff?: SettingsDiffEntry[]; origins?: { previous: string; candidate: string | null };
  error?: { code: string; message: string; at?: string }; errorCode?: string;
}

/* ---- 运行 ---- */
export interface ScheduleView {
  label: string; schedule: string; program: string; path: string; state: string; lastExit?: number; disabled?: boolean; editable?: boolean;
  owner?: string; group?: "core" | "connection"; role?: string; purpose?: string;
  health?: { level: "ok" | "attention" | "down" | "paused" | "unknown"; label: string; reason?: string; hint?: string };
}

/* ---- Worktree ---- */
export type WorktreeState = "busy" | "dirty" | "unmerged" | "clean" | "orphan";
export interface WorktreeEntry { name: string; branch: string; sizeKb: number; lastActiveAt: number; tasks: { id: string; title: string; status: string }[]; state: WorktreeState; removable: boolean; reason: string }
export interface WorktreesReply { ok: boolean; msg?: string; root: string; entries: WorktreeEntry[]; totalKb: number; retentionDays?: number }

/* ---- 皮肤 ---- */
export interface CustomSkin { id: string; name: string; mode: "dark" | "light"; accent: string; accent2: string; asset: string; custom: true; createdAt: string }

/** schedules.ts ScheduleSpec：launchd 的 StartInterval（分钟）/ StartCalendarInterval（每天 / 每周） */
export interface ScheduleSpecView { mode: "interval" | "daily" | "weekly"; minutes?: number; hour?: number; minute?: number; weekday?: number }

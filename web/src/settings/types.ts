// 设置页用到的接口形状（手抄子集，真身在服务端：src/settings/*、src/schedules.ts、src/worktrees.ts、src/skins.ts、
// src/kernel/extensions/contracts.ts、src/routines.ts）。只抄界面真用到的字段。

/* ---- 角色 Skill 库（/api/skills/role-library） ---- */
export interface RoleSkillScope { roleId: string; scope: "work" | "private" | ""; project: string; projectKey: string }
export interface RoleSkillContent { name: string; description: string; triggers: string[]; markdown: string }
export interface RoleSkillDraft {
  id: string; sourceTaskId: string; scope: RoleSkillScope; content: RoleSkillContent; digest: string;
  skillId: string; expectedRevision: number; createdAt: string;
}
export interface RoleSkillReceipt { sourceTaskId: string; skillId: string; versionId: string; revision: number; undone: boolean; name: string }
export interface RoleSkillTask { eligible: boolean; draftId?: string; receipt?: RoleSkillReceipt; canVerify?: boolean; verified?: boolean }
export type RoleSkillMode = "off" | "draft" | "auto";
export interface RoleSkillPolicy { roleId: string; roleName: string; scope: RoleSkillScope["scope"]; mode: RoleSkillMode; revision: number; effectiveAt: number }
export interface RoleSkillLibrary {
  drafts: RoleSkillDraft[];
  active: Array<{ skillId: string; versionId: string; revision: number; name: string; scope: RoleSkillScope }>;
  policies?: RoleSkillPolicy[];
  learningAvailable?: boolean;
}

/* ---- 控制面（/api/settings/*） ---- */
export type SettingValueType = "object" | "array" | "string" | "number" | "boolean";
export type SettingRisk = "low" | "high" | "critical";
export interface SettingSchemaNode {
  type: SettingValueType; tier: "public" | "advanced" | "internal"; default: unknown;
  children?: Record<string, SettingSchemaNode>;
  metadata?: { editable: boolean; sensitive: boolean; restart: string; risk: SettingRisk };
}
export interface SettingsSchema { version: number; nodes: Record<string, SettingSchemaNode> }
export interface SettingsSnapshot { schemaVersion: number; sourceDigest: string; effective: Record<string, unknown>; override: Record<string, unknown>; provenance: Record<string, string> }
export type SettingsPatch = { op: "set"; path: string; value: unknown } | { op: "remove"; path: string };
export interface SettingsIssue { path: string; code?: string; message: string }
export interface SettingsDiffEntry { path: string; before: unknown; after: unknown; risk: SettingRisk }
export interface SettingsValidation {
  valid: boolean; issues: SettingsIssue[]; sourceDigest?: string; normalizedPatches?: SettingsPatch[];
  redactedDiff?: SettingsDiffEntry[]; risk?: { level: SettingRisk; confirmations: string[] };
  restartRequired?: boolean;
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
export interface RestartReply { ok?: boolean; msg?: string; needConfirm?: boolean; pid?: number; running?: { id: string; title: string }[] }

/* ---- Worktree ---- */
export type WorktreeState = "busy" | "dirty" | "unmerged" | "clean" | "orphan";
export interface WorktreeEntry { name: string; branch: string; sizeKb: number; lastActiveAt: number; tasks: { id: string; title: string; status: string }[]; state: WorktreeState; removable: boolean; reason: string }
export interface WorktreesReply { ok: boolean; msg?: string; root: string; entries: WorktreeEntry[]; totalKb: number; retentionDays?: number }

/* ---- 扩展 ---- */
export interface VerticalStatusView { id: string; name: string; version: string; source: "builtin" | "external"; state: string; errorCode?: string; lastSuccessAt?: string; lastFailureAt?: string }
export interface VerticalDiagnostics { verticals?: VerticalStatusView[] }

/* ---- 皮肤 ---- */
export interface CustomSkin { id: string; name: string; mode: "dark" | "light"; accent: string; accent2: string; asset: string; custom: true; createdAt: string }

/* ---- Skills（/api/skills*） ---- */
export interface SkillObservation {
  id: string; name: string; engine: string; scope: string; description?: string; findings?: string[];
  displayPath?: string; entryPath?: string; ownership?: string; state?: string; nestedSkills?: number;
}
export interface SkillInventory {
  mutableRevision?: string; completeness?: "complete" | "partial"; warnings?: string[];
  summary?: { duplicates?: number; conflicts?: number; [k: string]: number | undefined };
  observations?: SkillObservation[]; adapters?: { engine: string; capability: string; reason?: string | null }[];
  roots?: SkillRootView[];
}
/** inventory.roots 的一项（skills/contracts.ts SkillRoot）：部署到别的引擎时定目标根用 */
export interface SkillRootView { id: string; engine: string; path: string; scope: string; protected: boolean; mutationCapability: string; capabilityReason: string | null }
export interface SkillAction {
  kind: string; observationIds?: string[]; observationId?: string; engine?: string; skillId?: string; removeSource?: boolean; fromObservationId?: string;
  expose?: { engine: string; scope: "user" | "project"; projectRoot?: string; targetRootId?: string }[];
  /** adopt：只复制进受管目录、仓库原件不动（git 跟踪的项目 skill 提成全局时） */
  keepSource?: boolean;
}
/** GET /api/skills/requests 的一项（own skills adopt 登记的提升请求；路径里 HOME 已脱敏成 ~）。
 *  observationId = 最近一次扫描里对上的那份观测，null 说明还没扫到它，审阅前要先重扫 */
export interface SkillAdoptRequestView {
  id: string; name: string; description: string | null; path: string; projectRoot: string;
  sourceEngine: string; engines: string[]; keepSource: boolean; createdAt: string;
  observationId: string | null; observationState: string | null;
}
export interface SkillAnalysis {
  source?: string; inventoryRevision?: string; inventoryMutableRevision?: string; actions?: SkillAction[];
  notes?: { code: string; message: string; severity?: string; observationIds?: string[] }[];
}
export interface SkillAnalysisProgress { phase: string; model?: string; startedAt: string; timeoutMs: number; observationsSent?: number; promptBytes?: number; receivedBytes?: number }
export interface SkillPlan { id: string; digest: string; effects: { summary: string; path: string; kind: string; destructive?: boolean }[] }
export interface SkillTransaction { id: string; phase: string; createdAt?: string; updatedAt?: string; errorCode?: string }

/* ---- fix2 设置页：演进 / 改调度 / Skill 注册表 · 冲突对比 · 内容授权（src/contract/fix2-settings.ts） ---- */
export interface EvolveReply { ok: boolean; msg?: string; task?: { id: string; title?: string } }
/** schedules.ts ScheduleSpec：launchd 的 StartInterval（分钟）/ StartCalendarInterval（每天 / 每周） */
export interface ScheduleSpecView { mode: "interval" | "daily" | "weekly"; minutes?: number; hour?: number; minute?: number; weekday?: number }
export interface ManagedSkillView {
  id: string; name: string; description: string | null; digest: string; lastVerifiedTransaction: string | null;
  sources: { engine: string; scope: string; path: string }[];
  deployments: { engine: string; scope: string; path: string; desired: boolean }[];
}
export interface SkillRegistryView { revision?: string; updatedAt?: string; skills: ManagedSkillView[] }
export interface SkillDiffFile { path: string; status: "same" | "only-left" | "only-right" | "different"; lines?: { n: number; left?: string; right?: string }[]; truncated?: boolean }
export interface SkillConflictDiff { left: { observationId: string; bytes: number; files: number }; right: { observationId: string; bytes: number; files: number }; files: SkillDiffFile[] }
export interface SkillContentPreview {
  previews: { observationId: string; files: { pathAlias: string; bytes: number }[]; bytes: number; excluded: number; truncated: boolean }[];
  consentId: string; expiresAt: string;
}

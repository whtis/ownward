// 角色页（W4）用到的接口形状：src/roles.ts / project-memory.ts / role-auto.ts 与 workbench.ts /api/roles* 的手抄子集。
// RoleView（types.ts）是 W2 派发 / ＋ 新建用的最小子集，这里在它上面补全角色页要的字段，不改 types.ts。
import type { RoleView } from "../types.ts";

/** GET /api/roles 的一行、GET /api/roles/:id 的 role（src/roles.ts Role + 列表派生的几项） */
export interface RoleFull extends RoleView {
  icon?: string;
  instructions?: string;
  /** 批 2 的中性引擎字段（role.json）：缺省 = 沿用默认 claude；只影响之后新建的会话 */
  engine?: string;
  model?: string;
  effort?: string;
  parentRoleId?: string;
  history?: string[];
  scope?: string;
  createdAt?: string;
  updatedAt?: string;
  conflictMsg?: string;
  childCount?: number;
  parentMissing?: boolean;
  /** 列表才有：项目候选待审条数 */
  pendingCandidates?: number;
  mainTaskId?: string;
}
export interface RolesListResponse {
  ok?: boolean; roles?: RoleFull[]; icons?: string[]; targets?: string[]; types?: string[]; projectTargets?: string[];
  dispatchRole?: boolean; autoRole?: boolean;
}
/** 组织树上的一个节点（roles.ts RoleRef） */
export interface RoleRef { id: string; name: string; icon: string; color: string; scope: string; type: string; status: string; primaryProject: string }
export interface RoleOrg { parent: RoleRef | null; parentMissing: boolean; parentMsg: string; children: RoleRef[] }
/** 角色候选（roles.ts RoleCandidate）：晋升进 principles / decisions / backlog */
export interface RoleCandidate { id: string; role: string; text: string; evidence: string; sourceChat: string; createdAt: string; status: string }
/** 项目候选（project-memory.ts ProjectCandidate）：晋升进 decisions / operations / pitfalls（兼容旧 README） */
export interface ProjectCandidate {
  id: string; project: string; scope: string; text: string; evidence: string; sourceChat: string; sourceRole: string; createdAt: string;
  /** 候选说的事发生在哪天（YYYY-MM-DD）：显式来源日 / 日报日期 / 入库日期 */
  sourceDate: string; status: string;
  kind?: string; sourceType?: string; sourceId?: string;
  conflictsWith?: string; conflictReason?: string; conflictKind?: "exact" | "conflict";
}
/** 自动项目现状摘要（project-status.ts ProjectStatusSummary） */
export interface ProjectStatusSummary {
  exists: boolean; managed: boolean; paused: boolean; globalEnabled: boolean; externallyEdited: boolean;
  asOf: string; generatedAt: string; freshness: "fresh" | "stale" | "expired" | "empty";
  ageDays: number | null; staleDays?: number; expireDays?: number; preview: string; relPath: string;
}
/** project-memory.ts AutoDecision：近 14 天自动记入 decisions.md 的，可撤销 */
export interface AutoDecision { id: string; text: string; source: string; addedAt: string }
/** GET /api/roles/:id */
export interface RoleDetailResponse {
  ok: boolean; msg?: string; code?: string;
  role?: RoleFull; candidates?: RoleCandidate[]; org?: RoleOrg;
  projectCandidates?: ProjectCandidate[]; projectCandidatesMsg?: string; autoDecisions?: AutoDecision[];
  projectStatus?: ProjectStatusSummary;
}
/** GET /api/roles/suggestions 的一条（role-auto.ts RoleSuggestion） */
export interface RoleSuggestion { key: string; scope: string; slugs: string[]; labels: string[]; dirs: string[]; count: number; lastAt: string; name: string }
/** GET /api/roles/projects */
export interface RoleProjectsResponse { ok: boolean; msg?: string; scope?: string; scopesOn?: boolean; projects?: string[] }

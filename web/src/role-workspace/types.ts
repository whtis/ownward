import type { DevRecentItem, RoleView, WorkItem } from "../types.ts";

export type RoleSession = DevRecentItem & { archived: boolean };
export interface RoleSummary {
  roleId: string; roleName: string; total: number; running: number; pending: number; lastAt: number; last: string;
  mainTaskId?: string;
  activeTaskId?: string;
  attention?: { count: number; taskId: string; requestedAt: string };
}
export interface RoleSessionsResponse {
  ok: true; items: RoleSession[]; nextCursor: string | null; total: number; independentTotal?: number; roles: RoleSummary[];
}
export interface WorkspaceRole {
  key: string; name: string; role?: RoleView; summary?: RoleSummary; historical?: boolean;
}
export interface WorkspaceSession { item: WorkItem; row?: RoleSession }

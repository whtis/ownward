// 角色页（W4）的数据：完整列表（含归档开关）、单个角色详情、跨项目建议、可关联项目，以及所有写动作。
// 写动作一律走 postResult：服务端的拒绝（400 校验 / 404 / 409 冲突）原话摆出来，不吞成「成功」（规则 9）。
// 改完任何东西都顺手刷 W2 的 store（roles/store.ts loadRoles）：＋ 新建、派发表单读的是那一份。
import { signal } from "@preact/signals";
import { getJSON, postResult, type ApiError, type PostResult } from "../api.ts";
import { loadRoles } from "./store.ts";
import type { RoleDetailResponse, RoleFull, RoleProjectsResponse, RolesListResponse, RoleSuggestion } from "./types.ts";

export const showArchived = signal(false);
export const fullRoles = signal<RoleFull[] | null>(null);
export const fullError = signal("");
export const projectTargets = signal<string[]>(["decisions", "operations", "pitfalls"]);
export const roleTargets = signal<string[]>(["principles", "decisions", "backlog"]);
export const roleIcons = signal<string[]>([]);
export const scopes = signal<{ on: boolean; list: string[] }>({ on: false, list: [""] });
export const suggestions = signal<RoleSuggestion[]>([]);

const KNOWN_PROJ = ["decisions", "operations", "pitfalls", "README"], KNOWN_ROLE = ["principles", "decisions", "backlog"];

let seq = 0;
export async function loadFullRoles(): Promise<void> {
  const mine = ++seq;
  try {
    const r = await getJSON<RolesListResponse>(`/api/roles${showArchived.value ? "?archived=1" : ""}`);
    if (mine !== seq) return;
    if (!Array.isArray(r?.roles)) { fullError.value = "角色列表形状不对"; return; }
    fullRoles.value = r.roles; fullError.value = "";
    // 晋升目标以后端白名单为准，但只画认识的（后端加了新目标不至于渲染出个空标签）
    const pt = (r.projectTargets || []).filter((x) => KNOWN_PROJ.includes(x)); if (pt.length) projectTargets.value = pt;
    const rt = (r.targets || []).filter((x) => KNOWN_ROLE.includes(x)); if (rt.length) roleTargets.value = rt;
    if (Array.isArray(r.icons)) roleIcons.value = r.icons;
  } catch (e) {
    if (mine === seq) fullError.value = (e as ApiError).message || "角色列表暂时无法载入";
  }
}
export function setShowArchived(v: boolean) { showArchived.value = v; void loadFullRoles(); }

export async function loadSuggestions(): Promise<void> {
  // 拿不到建议不算错：列表照常用，下次再问
  try { const r = await getJSON<{ ok?: boolean; suggestions?: RoleSuggestion[] }>("/api/roles/suggestions"); if (r?.ok && Array.isArray(r.suggestions)) suggestions.value = r.suggestions; } catch { /* 下次 */ }
}

/** scope 开关与可关联项目：每次开表单都重问（vault 里刚冒出来的新项目要能立刻关联） */
export async function loadProjects(scope: string): Promise<{ projects: string[]; error: string }> {
  try {
    const r = await getJSON<RoleProjectsResponse>(`/api/roles/projects?scope=${encodeURIComponent(scope || "")}`);
    if (!r?.ok) return { projects: [], error: r?.msg || "项目列表没拉到" };
    scopes.value = { on: !!r.scopesOn, list: r.scopesOn ? ["work", "private"] : [""] };
    return { projects: r.projects || [], error: "" };
  } catch (e) { return { projects: [], error: (e as ApiError).message || "项目列表没拉到" }; }
}

export async function loadRoleDetail(id: string): Promise<{ data: RoleDetailResponse | null; error: string; status: number }> {
  try {
    const r = await getJSON<RoleDetailResponse>(`/api/roles/${encodeURIComponent(id)}`);
    return r?.ok ? { data: r, error: "", status: 200 } : { data: null, error: r?.msg || "角色详情暂时无法载入", status: 200 };
  } catch (e) {
    const err = e as ApiError;
    let msg = "";
    try { msg = (JSON.parse(err.body || "{}") as { msg?: string }).msg || ""; } catch { /* 纯文本 */ }
    return { data: null, error: msg || (err.status === 404 ? "角色不存在（可能已在 vault 里被改名或删除）" : err.message || "角色详情暂时无法载入"), status: err.status || 0 };
  }
}

const enc = encodeURIComponent;
async function after<T>(p: Promise<PostResult<T>>): Promise<PostResult<T>> {
  const r = await p;
  if (r.ok || (r as { partial?: boolean }).partial) { void loadFullRoles(); void loadRoles(); }
  return r;
}
type Msg = {
  msg?: string; partial?: boolean; accepted?: number; duplicates?: number; missing?: string[];
  target?: string; dest?: string;
  conflicted?: Array<{ id: string; text: string; existing: string; reason: string }>;
  projectStatus?: import("./types.ts").ProjectStatusSummary;
};
export const api = {
  create: (body: Record<string, unknown>) => after(postResult<Msg & { role?: RoleFull }>("/api/roles", body)),
  update: (id: string, body: Record<string, unknown>) => after(postResult<Msg & { role?: RoleFull }>(`/api/roles/${enc(id)}/update`, body)),
  archive: (id: string, archived: boolean) => after(postResult<Msg & { role?: RoleFull }>(`/api/roles/${enc(id)}/archive`, { archived })),
  domain: (body: { name: string; scope: string; slug?: string; description?: string }) => after(postResult<Msg & { role?: RoleFull }>("/api/roles/domain", body)),
  cross: (dirs: string[]) => after(postResult<Msg & { role?: RoleFull }>("/api/roles/cross", { dirs })),
  dismissSuggestion: (key: string) => postResult<Msg>("/api/roles/suggestions/dismiss", { key }),
  promoteRoleCand: (id: string, cid: string, target: string) => postResult<Msg>(`/api/roles/${enc(id)}/candidates/${enc(cid)}/promote`, { target }),
  dismissRoleCand: (id: string, cid: string) => postResult<Msg>(`/api/roles/${enc(id)}/candidates/${enc(cid)}/dismiss`, {}),
  promoteProjCand: (id: string, cid: string, target: string) => after(postResult<Msg>(`/api/roles/${enc(id)}/project-candidates/${enc(cid)}/promote`, { target })),
  dismissProjCand: (id: string, cid: string) => after(postResult<Msg>(`/api/roles/${enc(id)}/project-candidates/${enc(cid)}/dismiss`, {})),
  dismissProjBatch: (id: string, ids: string[]) => after(postResult<Msg>(`/api/roles/${enc(id)}/project-candidates/dismiss-batch`, { ids })),
  acceptProjBatch: (id: string, ids: string[]) => after(postResult<Msg>(`/api/roles/${enc(id)}/project-candidates/accept-batch`, { ids })),
  undoAuto: (id: string, autoId: string) => postResult<Msg>(`/api/roles/${enc(id)}/auto-decisions/${enc(autoId)}/undo`, {}),
  refreshProjStatus: (id: string, force = false) => postResult<Msg>(`/api/roles/${enc(id)}/project-status/refresh`, force ? { force: true } : {}),
  toggleProjStatus: (id: string, paused: boolean) => postResult<Msg>(`/api/roles/${enc(id)}/project-status/toggle`, { paused }),
};

// 角色列表（GET /api/roles）：＋ 新建、派发表单、草稿头部都读它。每次打开选择器 / 派发表单都重拉一次——
// 角色页刚建 / 刚归档的要立刻反映；拉不到就留着上一份，界面说一句。
import { signal } from "@preact/signals";
import { getJSON, type ApiError } from "../api.ts";
import type { RoleView } from "../types.ts";

export const roles = signal<RoleView[] | null>(null);
export const rolesError = signal("");
export const rolesLoading = signal(false);

// 侧栏到现有新建页只交接一次，不把搜索词留成下一次新建的默认值；保持在轻量 store，避免侧栏静态引入整个角色页。
export const NEW_ROLE_ITEM = "role:+new";
type CreationPrefill = { name: string; onCreated: (id: string) => void };
let creationPrefill: CreationPrefill | null = null;
export function setRoleCreationPrefill(value: CreationPrefill | null) { creationPrefill = value; }
export function takeRoleCreationPrefill(): CreationPrefill | null {
  const value = creationPrefill;
  creationPrefill = null;
  return value;
}

let inflight: Promise<void> | null = null;
let loading = 0;
export function loadRoles(signal?: AbortSignal): Promise<void> {
  const load = () => {
    loading++; rolesLoading.value = true;
    return getJSON<{ ok?: boolean; roles?: RoleView[] }>("/api/roles", { signal })
      .then((r) => { if (signal?.aborted) return; if (Array.isArray(r?.roles)) { roles.value = r.roles; rolesError.value = ""; } else rolesError.value = "角色列表形状不对"; },
        (e) => { if (!signal?.aborted) rolesError.value = (e as ApiError).message || "角色列表没拉到"; })
      .finally(() => { rolesLoading.value = --loading > 0; });
  };
  // 页面专用查询可取消，普通调用继续共用在途请求；并发查询全部结束才解除加载态。
  if (signal) return load();
  inflight ||= load().finally(() => { inflight = null; });
  return inflight;
}
export const roleById = (id: string) => roles.value?.find((r) => r.id === id) || null;

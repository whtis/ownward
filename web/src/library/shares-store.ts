// 资料库 → 分享管理状态与 API 动作（signal 驱动，受管理员鉴权保护）
import { batch, signal } from "@preact/signals";
import { getJSON, postResult, type ApiError, type PostResult } from "../api.ts";
import {
  computeShareCounts,
  type ShareAdminItem,
  type ShareListCounts,
  type ShareVisibility,
  type ShareVisibilityFilter,
} from "./shares-model.ts";

export interface UpdateSharePayload {
  title?: string;
  summary?: string;
  visibility?: ShareVisibility;
  passcode?: string;
  resetPasscode?: boolean;
  expiresDays?: number;
  extendDays?: number;
  permanent?: boolean;
  expiresAt?: string | null;
}

export const shares = signal<ShareAdminItem[]>([]);
export const shareCounts = signal<ShareListCounts>({ total: 0, active: 0, expired: 0, private: 0, passcode: 0, link: 0 });
export const sharesLoaded = signal(false);
export const sharesLoading = signal(false);
export const sharesError = signal("");
export const shareVisFilter = signal<ShareVisibilityFilter>("all");
export const hideExpiredShares = signal(false);
export const shareGroupMode = signal<"flat" | "duplicates">("flat");
export const selectedShareId = signal<string | null>(null);
export const mobileShareView = signal<"list" | "detail">("list");

let requestSeq = 0;
export async function loadShares(): Promise<void> {
  const seq = ++requestSeq;
  sharesLoading.value = true;
  try {
    const r = await getJSON<{ ok?: boolean; shares?: ShareAdminItem[]; counts?: ShareListCounts }>("/api/shares?includeExpired=1&includeArchived=1");
    if (seq !== requestSeq) return;
    const list = Array.isArray(r.shares) ? r.shares : [];
    batch(() => {
      shares.value = list;
      shareCounts.value = r.counts ?? computeShareCounts(list);
      sharesError.value = "";
      sharesLoaded.value = true;
    });
  } catch (e) {
    if (seq !== requestSeq) return;
    batch(() => {
      sharesError.value = (e as ApiError).message || String(e);
      sharesLoaded.value = true;
    });
  } finally {
    if (seq === requestSeq) sharesLoading.value = false;
  }
}

export async function updateShareItem(
  id: string,
  payload: UpdateSharePayload,
): Promise<PostResult<{ share: ShareAdminItem; generatedPasscode?: boolean }>> {
  const res = await postResult<{ share: ShareAdminItem; generatedPasscode?: boolean }>(`/api/shares/${encodeURIComponent(id)}`, payload, "PATCH");
  if (res.ok && res.share) {
    const next = shares.value.map((x) => (x.token === res.share.token ? res.share : x));
    batch(() => {
      shares.value = next;
      shareCounts.value = computeShareCounts(next);
    });
  }
  return res;
}

export async function rollbackShareItem(
  id: string,
  revision: number,
): Promise<PostResult<{ share: ShareAdminItem; rolledBackTo: number; revision: number }>> {
  const res = await postResult<{ share: ShareAdminItem; rolledBackTo: number; revision: number }>(
    `/api/shares/${encodeURIComponent(id)}/rollback`,
    { revision },
    "POST",
  );
  if (res.ok && res.share) {
    const next = shares.value.map((x) => (x.token === res.share.token ? res.share : x));
    batch(() => {
      shares.value = next;
      shareCounts.value = computeShareCounts(next);
    });
  }
  return res;
}

export type ShareAction = "archive" | "restore" | "delete";

export async function organizeShareItems(action: ShareAction, rows: readonly ShareAdminItem[]) {
  const items = rows.map(({ token, stateTag }) => ({ id: token, stateTag }));
  const res = await postResult<{ count: number; tags?: Record<string, string>; cleanupFailedCount?: number }>(
    "/api/shares/organize", { action, items },
  );
  if (!res.ok) {
    if (res.status === 409 || !res.status) await loadShares();
    return res;
  }
  // 延迟返回的刷新请求不应将刚整理完的分享重新写回旧列表。
  requestSeq++;
  const ids = new Set(items.map(x => x.id));
  const next = action === "delete"
    ? shares.value.filter(x => !ids.has(x.token))
    : shares.value.map(x => ids.has(x.token)
      ? { ...x, archived: action === "archive", stateTag: res.tags![x.token]! } : x);
  batch(() => {
    sharesLoading.value = false;
    shares.value = next;
    shareCounts.value = computeShareCounts(next);
  });
  return res;
}

export function resetSharesStore(): void {
  requestSeq++;
  batch(() => {
    shares.value = [];
    shareCounts.value = { total: 0, active: 0, expired: 0, private: 0, passcode: 0, link: 0 };
    sharesLoaded.value = false;
    sharesLoading.value = false;
    sharesError.value = "";
    shareVisFilter.value = "all";
    hideExpiredShares.value = false;
    shareGroupMode.value = "flat";
    selectedShareId.value = null;
    mobileShareView.value = "list";
  });
}

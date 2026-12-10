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

export async function loadShares(): Promise<void> {
  sharesLoading.value = true;
  try {
    const r = await getJSON<{ ok?: boolean; shares?: ShareAdminItem[]; counts?: ShareListCounts }>("/api/shares?includeExpired=1");
    const list = Array.isArray(r.shares) ? r.shares : [];
    batch(() => {
      shares.value = list;
      shareCounts.value = r.counts ?? computeShareCounts(list);
      sharesError.value = "";
      sharesLoaded.value = true;
    });
  } catch (e) {
    batch(() => {
      sharesError.value = (e as ApiError).message || String(e);
      sharesLoaded.value = true;
    });
  } finally {
    sharesLoading.value = false;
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

export async function deleteShareItem(id: string): Promise<PostResult<{ msg?: string }>> {
  const res = await postResult<{ msg?: string }>(`/api/shares/${encodeURIComponent(id)}`, undefined, "DELETE");
  if (res.ok) {
    const next = shares.value.filter((x) => x.token !== id);
    batch(() => {
      shares.value = next;
      shareCounts.value = computeShareCounts(next);
      if (selectedShareId.value === id) selectedShareId.value = next[0]?.token ?? null;
    });
  }
  return res;
}

export async function batchDeleteShareItems(
  ids: readonly string[],
): Promise<PostResult<{ deletedIds: string[]; notFoundIds: string[]; freedBytes: number; msg?: string }>> {
  const res = await postResult<{ deletedIds: string[]; notFoundIds: string[]; freedBytes: number; msg?: string }>(
    "/api/shares/batch-delete",
    { ids: [...ids] },
    "POST",
  );
  if (res.ok) {
    const delSet = new Set(res.deletedIds ?? []);
    if (delSet.size > 0) {
      const next = shares.value.filter((x) => !delSet.has(x.token));
      batch(() => {
        shares.value = next;
        shareCounts.value = computeShareCounts(next);
        if (selectedShareId.value && delSet.has(selectedShareId.value)) {
          selectedShareId.value = next[0]?.token ?? null;
        }
      });
    }
  }
  return res;
}

export function resetSharesStore(): void {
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

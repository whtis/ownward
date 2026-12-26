// 资料库 → 分享管理纯逻辑（不碰 DOM，shares-model.test.ts 直接测）
import type { Route } from "../route.ts";

export type ShareVisibility = "private" | "passcode" | "link";
export type ShareVisibilityFilter = "all" | ShareVisibility;

export interface ShareSource {
  taskId?: string;
  sessionId?: string;
  threadId?: string;
  roleId?: string;
  roleName?: string;
}

export interface ShareRevisionItem {
  revision: number;
  archivedAt: string;
  createdAt: string;
  bytes: number;
  isDir: boolean;
  title?: string;
  summary?: string;
  changeNote?: string;
  restoredFromRevision?: number;
}

export interface ShareAdminItem {
  id: string;
  token: string;
  title: string;
  summary: string;
  slug: string;
  visibility: ShareVisibility;
  visibilityLabel: string;
  url: string;
  plainUrl?: string;
  path: string;
  previewPath: string;
  isDir: boolean;
  hasPasscode: boolean;
  passcode: string | null;
  passcodeVersion: number;
  source: ShareSource | null;
  roleId?: string;
  taskId?: string;
  createdAt: string;
  updatedAt?: string;
  expiresAt: string | null;
  expired: boolean;
  bytes: number;
  storageBytes?: number;
  revision?: number;
  changeNote?: string;
  restoredFromRevision?: number;
  revisions?: ShareRevisionItem[];
}

export interface ShareDuplicateGroup {
  key: string;
  kind: "task" | "thread";
  sourceId: string;
  label: string;
  source: ShareSource;
  items: ShareAdminItem[];
  latest: ShareAdminItem;
  older: ShareAdminItem[];
  olderBytes: number;
  totalBytes: number;
}

export interface ShareListCounts {
  total: number;
  active: number;
  expired: number;
  private: number;
  passcode: number;
  link: number;
}

type Tr = (k: string, ...a: Array<string | number>) => string;
const idTr: Tr = (k, ...a) => k.replace(/\{(\d+)\}/g, (m, i) => (a[Number(i)] !== undefined ? String(a[Number(i)]) : m));

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function shareRevisionOf(item: Pick<ShareAdminItem, "revision">): number {
  return typeof item.revision === "number" && Number.isInteger(item.revision) && item.revision >= 1 ? item.revision : 1;
}

export function shareStorageBytes(item: Pick<ShareAdminItem, "bytes" | "storageBytes" | "revisions">): number {
  if (typeof item.storageBytes === "number" && Number.isFinite(item.storageBytes) && item.storageBytes >= 0) {
    return item.storageBytes;
  }
  const revBytes = (item.revisions ?? []).reduce((sum, r) => sum + (Number.isFinite(r.bytes) ? r.bytes : 0), 0);
  return (Number.isFinite(item.bytes) ? item.bytes : 0) + revBytes;
}

export function shareActivityMs(item: Pick<ShareAdminItem, "createdAt" | "updatedAt">): number {
  return Date.parse(item.updatedAt || item.createdAt) || Date.parse(item.createdAt) || 0;
}

export function matchesShareQuery(item: Pick<ShareAdminItem, "title" | "summary" | "slug" | "token" | "source" | "changeNote">, rawQ: string): boolean {
  const q = rawQ.trim().toLowerCase();
  if (!q) return true;
  const terms = q.split(/\s+/).filter(Boolean);
  const hay = [
    item.title,
    item.summary,
    item.changeNote,
    item.slug,
    item.token,
    item.source?.roleName,
    item.source?.roleId,
    item.source?.taskId,
    item.source?.threadId,
  ].filter(Boolean).join(" ").toLowerCase();
  return terms.every((term) => hay.includes(term));
}

export function filterShares(
  items: readonly ShareAdminItem[],
  opts: { q?: string; visibility?: ShareVisibilityFilter; hideExpired?: boolean },
): ShareAdminItem[] {
  const q = opts.q || "";
  const vis = opts.visibility || "all";
  const hideExpired = Boolean(opts.hideExpired);
  return items
    .filter((item) => {
      if (hideExpired && item.expired) return false;
      if (vis !== "all" && item.visibility !== vis) return false;
      return matchesShareQuery(item, q);
    })
    .sort((a, b) => {
      const diff = shareActivityMs(b) - shareActivityMs(a);
      return diff !== 0 ? diff : (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
    });
}

export function shareSourceGroupKey(source: ShareSource | null | undefined): { key: string; kind: "task" | "thread"; sourceId: string } | null {
  if (!source) return null;
  if (source.taskId && source.taskId.trim()) {
    const id = source.taskId.trim();
    return { key: `task:${id}`, kind: "task", sourceId: id };
  }
  if (source.threadId && source.threadId.trim()) {
    const id = source.threadId.trim();
    return { key: `thread:${id}`, kind: "thread", sourceId: id };
  }
  return null;
}

/** 识别同来源（同 taskId 或同 threadId）存在 ≥2 份分享的重复组；不改动原数据，组内按最近活跃倒序排列。 */
export function findDuplicateShareGroups(items: readonly ShareAdminItem[], t: Tr = idTr): ShareDuplicateGroup[] {
  const buckets = new Map<string, { kind: "task" | "thread"; sourceId: string; items: ShareAdminItem[] }>();
  for (const item of items) {
    const meta = shareSourceGroupKey(item.source);
    if (!meta) continue;
    let bucket = buckets.get(meta.key);
    if (!bucket) {
      bucket = { kind: meta.kind, sourceId: meta.sourceId, items: [] };
      buckets.set(meta.key, bucket);
    }
    bucket.items.push(item);
  }
  const groups: ShareDuplicateGroup[] = [];
  for (const [key, bucket] of buckets) {
    if (bucket.items.length < 2) continue;
    const sorted = [...bucket.items].sort((a, b) => {
      const diff = shareActivityMs(b) - shareActivityMs(a);
      if (diff !== 0) return diff;
      const revDiff = shareRevisionOf(b) - shareRevisionOf(a);
      return revDiff !== 0 ? revDiff : (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
    });
    const latest = sorted[0]!;
    const older = sorted.slice(1);
    const src = latest.source ?? {};
    const roleLabel = src.roleName || src.roleId || "";
    const idLabel = bucket.kind === "task" ? t("任务 {0}", bucket.sourceId) : t("助手会话 {0}", bucket.sourceId.slice(0, 10));
    const label = roleLabel ? `${roleLabel} · ${idLabel}` : idLabel;
    const olderBytes = older.reduce((sum, x) => sum + shareStorageBytes(x), 0);
    const totalBytes = sorted.reduce((sum, x) => sum + shareStorageBytes(x), 0);
    groups.push({
      key,
      kind: bucket.kind,
      sourceId: bucket.sourceId,
      label,
      source: src,
      items: sorted,
      latest,
      older,
      olderBytes,
      totalBytes,
    });
  }
  return groups.sort((a, b) => shareActivityMs(b.latest) - shareActivityMs(a.latest));
}

export function defaultCleanupTokenIds(group: Pick<ShareDuplicateGroup, "older">): string[] {
  return group.older.map((x) => x.token);
}

export function calcCleanupBytes(items: readonly ShareAdminItem[], selectedTokens: ReadonlySet<string>): number {
  let total = 0;
  for (const item of items) {
    if (selectedTokens.has(item.token)) total += shareStorageBytes(item);
  }
  return total;
}

export function computeShareCounts(items: readonly ShareAdminItem[]): ShareListCounts {
  const counts: ShareListCounts = { total: items.length, active: 0, expired: 0, private: 0, passcode: 0, link: 0 };
  for (const item of items) {
    if (item.expired) counts.expired++;
    else counts.active++;
    counts[item.visibility]++;
  }
  return counts;
}

export function shareValidityInfo(
  item: Pick<ShareAdminItem, "expiresAt" | "expired">,
  now = Date.now(),
  t: Tr = idTr,
): { text: string; tone: "permanent" | "ok" | "soon" | "expired" } {
  if (!item.expiresAt) return { text: t("永久"), tone: "permanent" };
  const expMs = Date.parse(item.expiresAt);
  if (item.expired || (Number.isFinite(expMs) && expMs <= now)) {
    return { text: t("已过期"), tone: "expired" };
  }
  if (!Number.isFinite(expMs)) return { text: t("永久"), tone: "permanent" };
  const diff = expMs - now;
  if (diff < DAY_MS) {
    const hours = Math.max(1, Math.ceil(diff / HOUR_MS));
    return { text: t("剩余 {0} 小时", hours), tone: "soon" };
  }
  const days = Math.ceil(diff / DAY_MS);
  return { text: t("剩余 {0} 天", days), tone: days <= 3 ? "soon" : "ok" };
}

export function shareSourceRoute(source: ShareSource | null | undefined): Partial<Route> | null {
  if (!source) return null;
  if (source.taskId) return { tab: "work", item: source.taskId };
  if (source.threadId) return { tab: "work", item: `as:${source.threadId}` };
  return null;
}

export function shareSourceLabel(source: ShareSource | null | undefined, t: Tr = idTr): string {
  if (!source) return "";
  if (source.roleName) return source.roleName;
  if (source.roleId) return source.roleId;
  if (source.threadId) return t("助手会话");
  if (source.taskId) return t("原任务");
  return "";
}

export function sharePlainUrl(item: Pick<ShareAdminItem, "url" | "plainUrl">): string {
  if (typeof item.plainUrl === "string" && item.plainUrl.trim()) return item.plainUrl.trim();
  const raw = String(item.url || "").trim();
  const hashIdx = raw.indexOf("#");
  return hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
}

export function shareDirectUrl(
  item: Pick<ShareAdminItem, "url" | "plainUrl" | "passcode"> & { visibility?: ShareVisibility },
): string {
  const plain = sharePlainUrl(item);
  const code = typeof item.passcode === "string" ? item.passcode.trim() : "";
  const isPasscode = item.visibility ? item.visibility === "passcode" : Boolean(code);
  if (isPasscode && code && plain) {
    return `${plain}#code=${encodeURIComponent(code)}`;
  }
  return plain;
}

function formatYmdInTz(ms: number, timeZone?: string): string {
  if (!Number.isFinite(ms)) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ms));
    const v = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value || "";
    const y = v("year"), m = v("month"), d = v("day");
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch { /* fallback below */ }
  return new Date(ms).toISOString().slice(0, 10);
}

export function formatShareExpiryDate(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  return formatYmdInTz(ms, timeZone);
}

export function shareMinDateInput(now = Date.now(), timeZone?: string): string {
  return formatYmdInTz(now, timeZone);
}

export function defaultCustomExpiryDate(
  item: Pick<ShareAdminItem, "expiresAt" | "expired">,
  now = Date.now(),
  timeZone?: string,
): string {
  if (item.expiresAt && !item.expired) {
    const expMs = Date.parse(item.expiresAt);
    if (Number.isFinite(expMs) && expMs > now) {
      return formatYmdInTz(expMs, timeZone);
    }
  }
  return formatYmdInTz(now + 7 * DAY_MS, timeZone);
}

export function validateCustomExpiryDate(
  dateStr: string,
  now = Date.now(),
  timeZone?: string,
): { ok: true; date: string } | { ok: false; reason: "invalid" | "past" } {
  const trimmed = String(dateStr || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!m) return { ok: false, reason: "invalid" };
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return { ok: false, reason: "invalid" };
  }
  const today = shareMinDateInput(now, timeZone);
  if (trimmed < today) return { ok: false, reason: "past" };
  return { ok: true, date: trimmed };
}

export function formatShareCopyBundle(
  item: Pick<ShareAdminItem, "title" | "url" | "plainUrl" | "passcode" | "expiresAt"> & { visibility?: ShareVisibility },
  t: Tr = idTr,
  timeZone?: string,
): string {
  const direct = shareDirectUrl(item);
  const lines = [item.title, `${t("链接")}：${direct}`];
  const isPasscode = item.visibility ? item.visibility === "passcode" : Boolean(item.passcode);
  if (isPasscode && item.passcode) {
    lines.push(`${t("访问码")}：${item.passcode}（${t("点链自动填入")}）`);
  }
  const expDate = formatShareExpiryDate(item.expiresAt, timeZone);
  if (expDate) lines.push(`${t("有效期至")}：${expDate}`);
  else lines.push(`${t("有效期")}：${t("永久有效")}`);
  return lines.join("\n");
}

export function formatShareBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

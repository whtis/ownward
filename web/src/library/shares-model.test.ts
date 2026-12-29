import { describe, expect, test } from "bun:test";
import {
  calcCleanupBytes,
  computeShareCounts,
  defaultCustomExpiryDate,
  filterShares,
  findDuplicateShareGroups,
  formatShareBytes,
  formatShareCopyBundle,
  formatShareExpiryDate,
  shareDirectUrl,
  shareMinDateInput,
  sharePlainUrl,
  shareRevisionOf,
  shareSourceGroupKey,
  shareSourceLabel,
  shareSourceRoute,
  shareStorageBytes,
  shareValidityInfo,
  validateCustomExpiryDate,
  type ShareAdminItem,
} from "./shares-model.ts";

const mk = (o: Partial<ShareAdminItem>): ShareAdminItem => ({
  archived: o.archived ?? false,
  stateTag: o.stateTag ?? "v1",
  id: o.token || "tok12345678901234567890",
  token: o.token || "tok12345678901234567890",
  title: o.title || "测试分享",
  summary: o.summary || "",
  slug: o.slug || "test",
  visibility: o.visibility || "passcode",
  visibilityLabel: o.visibilityLabel || "凭码",
  url: o.url || "https://own.example.com/share/code/tok12345678901234567890",
  path: o.path || "/share/code/tok12345678901234567890",
  previewPath: o.previewPath || "/share/code/tok12345678901234567890?preview=1",
  isDir: o.isDir ?? false,
  hasPasscode: o.hasPasscode ?? true,
  passcode: o.passcode ?? "K7M9P2",
  passcodeVersion: o.passcodeVersion ?? 1,
  source: o.source ?? null,
  createdAt: o.createdAt || "2026-12-08T08:00:00Z",
  ...(o.updatedAt ? { updatedAt: o.updatedAt } : {}),
  expiresAt: o.expiresAt === undefined ? "2027-01-07T08:00:00Z" : o.expiresAt,
  expired: o.expired ?? false,
  bytes: o.bytes ?? 2048,
  ...(o.storageBytes !== undefined ? { storageBytes: o.storageBytes } : {}),
  ...(o.revision !== undefined ? { revision: o.revision } : {}),
  ...(o.changeNote ? { changeNote: o.changeNote } : {}),
  ...(o.restoredFromRevision !== undefined ? { restoredFromRevision: o.restoredFromRevision } : {}),
  ...(o.revisions ? { revisions: o.revisions } : {}),
});

describe("shares-model", () => {
  test("filters by visibility, hideExpired, and keyword, sorted by createdAt desc", () => {
    const a = mk({ token: "aaaaaaaaaaaaaaaaaaaaaa", title: "Q4 竞品调研", visibility: "passcode", createdAt: "2026-12-07T10:00:00Z", source: { roleName: "产品研究" } });
    const b = mk({ token: "bbbbbbbbbbbbbbbbbbbbbb", title: "公开周报", visibility: "link", createdAt: "2026-12-08T10:00:00Z", expired: true });
    const c = mk({ token: "cccccccccccccccccccccc", title: "私密复盘", visibility: "private", createdAt: "2026-12-06T10:00:00Z", summary: "含竞品价格" });

    const archived = mk({ title: "归档的周报", archived: true });
    expect(filterShares([archived, b], { q: "周报" })).toEqual([b]);
    expect(filterShares([archived, b], { q: "周报", archived: true })).toEqual([archived]);
    expect(filterShares([a, b, c], {}).map((x) => x.token)).toEqual([b.token, a.token, c.token]);
    expect(filterShares([a, b, c], { hideExpired: true }).map((x) => x.token)).toEqual([a.token, c.token]);
    expect(filterShares([a, b, c], { visibility: "passcode" }).map((x) => x.token)).toEqual([a.token]);
    expect(filterShares([a, b, c], { q: "竞品" }).map((x) => x.token)).toEqual([a.token, c.token]);
    expect(filterShares([a, b, c], { q: "产品研究" }).map((x) => x.token)).toEqual([a.token]);

    expect(computeShareCounts([a, b, c])).toEqual({ total: 3, active: 2, expired: 1, private: 1, passcode: 1, link: 1 });
  });

  test("formats validity, source route/label, copy bundle, and byte sizes", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    expect(shareValidityInfo({ expiresAt: null, expired: false }, now)).toEqual({ text: "永久", tone: "permanent" });
    expect(shareValidityInfo({ expiresAt: "2026-12-07T00:00:00Z", expired: true }, now)).toEqual({ text: "已过期", tone: "expired" });
    expect(shareValidityInfo({ expiresAt: "2026-12-08T18:00:00Z", expired: false }, now)).toEqual({ text: "剩余 6 小时", tone: "soon" });
    expect(shareValidityInfo({ expiresAt: "2026-12-18T12:00:00Z", expired: false }, now)).toEqual({ text: "剩余 10 天", tone: "ok" });

    expect(shareSourceRoute({ taskId: "t-123", roleName: "Owner" })).toEqual({ tab: "work", item: "t-123" });
    expect(shareSourceRoute({ threadId: "u-99", roleName: "Ownward" })).toEqual({ tab: "work", item: "as:u-99" });
    expect(shareSourceRoute({ roleName: "历史角色" })).toBeNull();
    expect(shareSourceLabel({ roleName: "ownward Owner" })).toBe("ownward Owner");
    expect(shareSourceLabel({ threadId: "u-99" })).toBe("助手会话");
    expect(shareSourceLabel(null)).toBe("");

    const bundle = formatShareCopyBundle(mk({ title: "季度报告", url: "https://own.example.com/share/code/abc", passcode: "K7M9P2", expiresAt: null }));
    expect(bundle).toContain("季度报告");
    expect(bundle).toContain("https://own.example.com/share/code/abc#code=K7M9P2");
    expect(bundle).toContain("K7M9P2");
    expect(bundle).toContain("点链自动填入");
    expect(bundle).toContain("永久有效");

    expect(shareDirectUrl(mk({ url: "https://own.example.com/share/code/abc", passcode: "A#B+1" })))
      .toBe("https://own.example.com/share/code/abc#code=A%23B%2B1");
    expect(sharePlainUrl(mk({ url: "https://own.example.com/share/code/abc#code=K7M9P2" })))
      .toBe("https://own.example.com/share/code/abc");
    // 历史仅存哈希记录优雅降级为纯链
    expect(shareDirectUrl({ url: "https://own.example.com/share/code/abc", visibility: "passcode", passcode: null }))
      .toBe("https://own.example.com/share/code/abc");
    expect(shareDirectUrl({ url: "https://own.example.com/share/link/abc", visibility: "link", passcode: "K7M9P2" }))
      .toBe("https://own.example.com/share/link/abc");

    // 有效期日期格式化与自定义日期校验
    expect(formatShareExpiryDate("2026-12-20T15:59:59.999Z", "Asia/Shanghai")).toBe("2026-12-20");
    expect(shareMinDateInput(Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toBe("2026-12-15");
    expect(defaultCustomExpiryDate({ expiresAt: "2026-12-25T15:59:59.999Z", expired: false }, Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toBe("2026-12-25");
    expect(defaultCustomExpiryDate({ expiresAt: null, expired: false }, Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toBe("2026-12-22");
    expect(validateCustomExpiryDate("2026-12-15", Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toEqual({ ok: true, date: "2026-12-15" });
    expect(validateCustomExpiryDate("2026-12-14", Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toEqual({ ok: false, reason: "past" });
    expect(validateCustomExpiryDate("2026-02-30", Date.parse("2026-12-15T11:00:00Z"), "Asia/Shanghai")).toEqual({ ok: false, reason: "invalid" });

    expect(formatShareBytes(512)).toBe("512 B");
    expect(formatShareBytes(2048)).toBe("2.0 KB");
    expect(formatShareBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });

  test("groups duplicate shares by taskId/threadId, computes older items and storage bytes, and sorts by updatedAt", () => {
    const t1Old = mk({
      token: "t1old00000000000000001",
      title: "原型 v1",
      createdAt: "2026-12-07T08:00:00Z",
      bytes: 1000,
      revision: 1,
      source: { taskId: "20261207-xkhc", roleName: "研发" },
    });
    const t1Mid = mk({
      token: "t1mid00000000000000002",
      title: "原型 v2",
      createdAt: "2026-12-07T09:00:00Z",
      updatedAt: "2026-12-07T11:30:00Z",
      bytes: 2000,
      revision: 2,
      revisions: [{ revision: 1, archivedAt: "2026-12-07T11:30:00Z", createdAt: "2026-12-07T09:00:00Z", bytes: 1500, isDir: false }],
      source: { taskId: "20261207-xkhc", roleName: "研发" },
    });
    const t1New = mk({
      token: "t1new00000000000000003",
      title: "原型 v3",
      createdAt: "2026-12-07T10:00:00Z",
      bytes: 2500,
      source: { taskId: "20261207-xkhc", roleName: "研发" },
    });
    const th1 = mk({
      token: "th00100000000000000004",
      title: "教程 A",
      createdAt: "2026-12-08T08:00:00Z",
      bytes: 800,
      source: { threadId: "u-thread-99", roleName: "Ownward" },
    });
    const th2 = mk({
      token: "th00200000000000000005",
      title: "教程 B",
      createdAt: "2026-12-08T09:00:00Z",
      bytes: 900,
      source: { threadId: "u-thread-99", roleName: "Ownward" },
    });
    const solo = mk({
      token: "solo000000000000000006",
      title: "单份报告",
      createdAt: "2026-12-08T10:00:00Z",
      source: { taskId: "20261208-solo" },
    });
    const noSrc = mk({
      token: "nosrc00000000000000007",
      title: "无来源",
      createdAt: "2026-12-08T11:00:00Z",
      source: null,
    });

    expect(shareSourceGroupKey(t1Old.source)).toEqual({ key: "task:20261207-xkhc", kind: "task", sourceId: "20261207-xkhc" });
    expect(shareSourceGroupKey(th1.source)).toEqual({ key: "thread:u-thread-99", kind: "thread", sourceId: "u-thread-99" });
    expect(shareSourceGroupKey(null)).toBeNull();
    expect(shareRevisionOf(t1Mid)).toBe(2);
    expect(shareRevisionOf(t1New)).toBe(1);
    expect(shareStorageBytes(t1Mid)).toBe(3500);

    const groups = findDuplicateShareGroups([t1Old, t1Mid, t1New, th1, th2, solo, noSrc]);
    expect(groups).toHaveLength(2);
    // thread 组最新活跃时间更晚，排在前面
    expect(groups[0]!.key).toBe("thread:u-thread-99");
    expect(groups[0]!.latest.token).toBe(th2.token);
    expect(groups[0]!.older.map(x => x.token)).toEqual([th1.token]);

    // task 组内 t1Mid 因为 updatedAt=11:30 最新，成为 latest，older 为 [t1New, t1Old]
    expect(groups[1]!.key).toBe("task:20261207-xkhc");
    expect(groups[1]!.latest.token).toBe(t1Mid.token);
    expect(groups[1]!.older.map(x => x.token)).toEqual([t1New.token, t1Old.token]);
    expect(groups[1]!.olderBytes).toBe(3500);
    expect(groups[1]!.totalBytes).toBe(7000);
    expect(calcCleanupBytes(groups[1]!.items, new Set([t1Old.token]))).toBe(1000);
  });
});

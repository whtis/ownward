// Worktree 异步快照缓存：listWorktrees({ withSize: true }) 会对每个目录跑 git + du -sk（最长可达数十秒），
// 绝不可在 GET /api/insights 同步阻塞执行。这里提供：
// 1. 立即返回 insights.sqlite kv_cache 中的最新快照（脱敏：不暴露本机绝对主目录路径）；
// 2. 超过 TTL 或显式请求刷新时，单飞异步后台刷新并落盘；刷新请求最多等待短暂时间（如 1.2s），超时则先回旧快照并标 stale=true。
import { basename } from "path";
import { listWorktrees } from "../worktrees.ts";
import { DATA, log } from "../util.ts";
import { insightsStore } from "./store.ts";
import type { InsightsWorktreeEntry, InsightsWorktreeSummary } from "./types.ts";

export const WORKTREE_CACHE_KEY = "worktree_snapshot_v1";
export const WORKTREE_CACHE_TTL_MS = 15 * 60_000;

export interface CachedWorktreeSnapshot {
  scannedAt: string;
  summary: Omit<InsightsWorktreeSummary, "stale">;
  entries: InsightsWorktreeEntry[];
}

const inflight = new Map<string, Promise<CachedWorktreeSnapshot | null>>();

export function emptyWorktreeResult(): { summary: InsightsWorktreeSummary; entries: InsightsWorktreeEntry[] } {
  return {
    summary: {
      totalCount: 0,
      totalKb: 0,
      cleanCount: 0,
      cleanKb: 0,
      unmergedCount: 0,
      unmergedKb: 0,
      dirtyCount: 0,
      dirtyKb: 0,
      busyCount: 0,
      busyKb: 0,
      orphanCount: 0,
      orphanKb: 0,
      reclaimableCount: 0,
      reclaimableKb: 0,
      scannedAt: null,
      stale: true,
    },
    entries: [],
  };
}

export function buildWorktreeSnapshotFromRaw(
  raw: Awaited<ReturnType<typeof listWorktrees>>,
  now = new Date(),
): CachedWorktreeSnapshot {
  const entries: InsightsWorktreeEntry[] = raw.entries.map((e) => ({
    name: e.name,
    projectName: e.projectDir ? basename(e.projectDir) : "独立/孤立目录",
    branch: e.branch || "—",
    state: e.state,
    sizeKb: e.sizeKb,
    dirty: e.dirty,
    unmergedCommits: e.unmergedCommits,
    removable: e.removable,
    pinned: e.pinned === true,
    taskCount: e.tasks.length,
    lastActiveAt: e.lastActiveAt > 0 ? new Date(e.lastActiveAt).toISOString() : null,
  }));

  let cleanCount = 0, cleanKb = 0;
  let unmergedCount = 0, unmergedKb = 0;
  let dirtyCount = 0, dirtyKb = 0;
  let busyCount = 0, busyKb = 0;
  let orphanCount = 0, orphanKb = 0;

  for (const e of entries) {
    if (e.state === "clean") { cleanCount++; cleanKb += e.sizeKb; }
    else if (e.state === "unmerged") { unmergedCount++; unmergedKb += e.sizeKb; }
    else if (e.state === "dirty") { dirtyCount++; dirtyKb += e.sizeKb; }
    else if (e.state === "busy") { busyCount++; busyKb += e.sizeKb; }
    else { orphanCount++; orphanKb += e.sizeKb; }
  }

  return {
    scannedAt: now.toISOString(),
    summary: {
      totalCount: entries.length,
      totalKb: raw.totalKb,
      cleanCount,
      cleanKb,
      unmergedCount,
      unmergedKb,
      dirtyCount,
      dirtyKb,
      busyCount,
      busyKb,
      orphanCount,
      orphanKb,
      // 保守可回收口径：clean 且未置顶（与 worktrees.ts sweepWorktrees 口径一致）
      reclaimableCount: entries.filter((e) => e.state === "clean" && !e.pinned).length,
      reclaimableKb: entries.filter((e) => e.state === "clean" && !e.pinned).reduce((s, e) => s + e.sizeKb, 0),
      scannedAt: now.toISOString(),
    },
    entries,
  };
}

export function refreshWorktreeSnapshot(
  root = DATA,
  opts: { scanner?: typeof listWorktrees } = {},
): Promise<CachedWorktreeSnapshot | null> {
  const existing = inflight.get(root);
  if (existing) return existing;
  const scanner = opts.scanner ?? listWorktrees;
  const p = (async () => {
    try {
      const raw = await scanner({ withSize: true });
      const snap = buildWorktreeSnapshotFromRaw(raw);
      insightsStore(root).setCache(WORKTREE_CACHE_KEY, snap, Date.now());
      return snap;
    } catch (e) {
      log(`insights worktree snapshot failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  })().finally(() => {
    inflight.delete(root);
  });
  inflight.set(root, p);
  return p;
}

export async function getWorktreeInsights(opts: {
  root?: string;
  refresh?: boolean;
  skipScan?: boolean;
  waitMs?: number;
  now?: number;
  scanner?: typeof listWorktrees;
} = {}): Promise<{ summary: InsightsWorktreeSummary; entries: InsightsWorktreeEntry[] }> {
  const root = opts.root ?? DATA;
  const now = opts.now ?? Date.now();
  const cached = insightsStore(root).getCache<CachedWorktreeSnapshot>(WORKTREE_CACHE_KEY);
  const expired = !cached || now - cached.updatedAt > WORKTREE_CACHE_TTL_MS;

  if (!opts.skipScan && (opts.refresh || expired)) {
    const p = refreshWorktreeSnapshot(root, { scanner: opts.scanner });
    const waitMs = opts.waitMs ?? (opts.refresh ? 1200 : 250);
    if (waitMs > 0) {
      const fresh = await Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
      if (fresh) {
        return {
          summary: { ...fresh.summary, stale: false },
          entries: fresh.entries,
        };
      }
    }
  }

  if (!cached) return emptyWorktreeResult();
  return {
    summary: { ...cached.value.summary, stale: expired },
    entries: cached.value.entries,
  };
}

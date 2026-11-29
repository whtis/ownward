// 一件事的仓库读数（GET /api/dev/repo?id=）：汇报卡的 diffstat / PR、面板「改动」页的页签尾随与仓库行、检查页的 PR 行都读同一份。
// 按会话 id 缓存 20s；提交 / 推送 / 开 PR 之后 force 重拉。拉不到不算错误：没有读数就不画那一行（规则 9）。
import { signal } from "@preact/signals";
import { getJSON, type ApiError } from "../api.ts";
import type { RepoStatus } from "../types.ts";

export type RepoEntry = { status: RepoStatus | null; error: string; at: number };
export const repoState = signal<Record<string, RepoEntry>>({});
const inflight = new Map<string, Promise<void>>();
const TTL = 20_000;

/** 任务 worktree 已被清理：daemon 两个接口（/api/dev/repo 与 /api/dev/repo/diff）各抛一句「工作目录已不存在（可能已清理）」。
 *  前端认出来换成一句写清后果与出路的话（i18n 键，调用方 t()），改动页只画这一段 */
export const WORKDIR_GONE = "工作目录已不存在（worktree 可能已清理）——拿不到改动；已提交的部分看 PR";
export function repoErrorText(msg: string): string { return /工作目录已不存在/.test(msg) ? WORKDIR_GONE : msg; }

export function repoOf(sessionId: string): RepoEntry | null { return repoState.value[sessionId] || null; }

export function loadRepo(sessionId: string, force = false): Promise<void> {
  if (!sessionId) return Promise.resolve();
  const cur = repoState.peek()[sessionId];
  if (!force && cur && Date.now() - cur.at < TTL) return Promise.resolve();
  const running = inflight.get(sessionId);
  if (running) return running;
  const p = getJSON<RepoStatus & { ok?: boolean; msg?: string }>(`/api/dev/repo?id=${encodeURIComponent(sessionId)}`)
    .then((r) => {
      const ok = r && r.branch !== undefined;
      repoState.value = { ...repoState.peek(), [sessionId]: { status: ok ? r : null, error: ok ? "" : repoErrorText(String(r?.msg || "仓库状态获取失败")), at: Date.now() } };
    }, (e) => { repoState.value = { ...repoState.peek(), [sessionId]: { status: cur?.status || null, error: repoErrorText((e as ApiError).message || "仓库状态获取失败"), at: Date.now() } }; })
    .finally(() => inflight.delete(sessionId));
  inflight.set(sessionId, p);
  return p;
}

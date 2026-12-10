// 会话「归档」= 从最近会话列表隐藏，不动磁盘上的任何东西（任务记录、transcript、派生索引全留）：
// 只记下每个被归档任务的归档时刻，列表据此过滤——该会话再有比归档时刻更新的活动就自动重新出现。
// 与 dismissed-projects 的「删除项目」同一个模型：失败/结束的会话是终态，不会自己跑回来；
// 归档后又在里面追问的，下一轮 lastAt 就超过归档时刻，列表自动把它捞回来，不会让人以为会话丢了。
import { readFileSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { DATA, ensureDir } from "./util.ts";

const caches = new Map<string, { data: Record<string, number>; mtime: number }>();

function fileOf(root = DATA): string {
  return join(root, "archived-sessions.json");
}

function load(root = DATA): Record<string, number> {
  const file = fileOf(root);
  let mtime = 0;
  try { mtime = statSync(file).mtimeMs; } catch { /* 还没有文件 */ }
  const entry = caches.get(file);
  if (!entry || mtime !== entry.mtime) {
    let data: Record<string, number> = {};
    try { data = JSON.parse(readFileSync(file, "utf8")); } catch { data = {}; }
    if (!data || typeof data !== "object" || Array.isArray(data)) data = {};
    caches.set(file, { data, mtime });
    return data;
  }
  return entry.data;
}

function save(root = DATA) {
  const file = fileOf(root);
  const entry = caches.get(file);
  const data = entry?.data ?? {};
  ensureDir(root);
  writeFileSync(file, JSON.stringify(data, null, 2));
  let mtime = -1;
  try { mtime = statSync(file).mtimeMs; } catch { mtime = -1; }
  caches.set(file, { data, mtime });
}

/** 全部已归档任务 id → 归档时刻（epoch ms）。 */
export function archivedSessions(root = DATA): Record<string, number> {
  return { ...load(root) };
}

/** 归档一个任务（记当前时刻）。已归档的重复调用会刷新时刻——等于「再压一次」。 */
export function archiveSession(taskId: string, at = Date.now(), root = DATA): void {
  if (!taskId) return;
  load(root)[taskId] = at;
  save(root);
}

/** 取消归档（用户主动恢复）。 */
export function restoreSession(taskId: string, root = DATA): void {
  const store = load(root);
  if (taskId in store) { delete store[taskId]; save(root); }
}

/** 列表过滤判据：归档之后没有更新活动的才算「仍被归档」。 */
export function isArchived(taskId: string, lastAt: number, root = DATA): boolean {
  const at = load(root)[taskId];
  return at !== undefined && lastAt <= at;
}

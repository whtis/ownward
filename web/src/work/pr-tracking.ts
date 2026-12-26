import type { PrTracking } from "../types.ts";

// 只有执行本身已停下时，才把 PR 的下一步当作任务状态。订阅不会代替人处理请求。
export function prFollowup(rows?: readonly PrTracking[], now = Date.now()) {
  if (!rows?.length) return;
  const active = rows.filter(p => !p.staleAt || p.staleAt > now);
  return active.find(p => p.state === "failed" || p.state === "changes")
    || active.find(p => p.state === "ci" || p.state === "review" || p.state === "checking")
    || rows.find(p => p.staleAt && p.staleAt <= now && p.state !== "open" && p.state !== "passed");
}

import type { WorkItem } from "../types.ts";

/** 归档接口的目标 ID：主对话卡用 as:<key>，协作室用 room:<roomId>，其余普通任务/线程用 links.sessionId || id */
export function archiveTargetId(it: Pick<WorkItem, "id" | "kind" | "links" | "room">): string {
  if (it.kind === "ask" || Boolean(it.room) || it.id.startsWith("room:")) return it.id;
  return it.links?.sessionId || it.id;
}

/** 判断某条事项当前是否允许手动归档：进行中或存在明确待处理请求时禁止，已结束或失败可归档 */
export function canArchiveItem(it: Pick<WorkItem, "id" | "kind" | "column" | "pending" | "failed" | "room"> | null | undefined): boolean {
  if (!it?.id || it.kind === "pr" || it.id.startsWith("cc:")) return false;
  if (it.column === "running") return false;
  if (it.pending > 0) return false;
  if (it.room && (it.room.status === "running" || it.room.status === "ready_to_deliver" || it.room.status === "halted")) return false;
  if (it.column === "needs-you" && !it.failed) return false;
  return true;
}

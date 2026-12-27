// 工作看板「一件事」的详情（GET /api/work/items/:id）：只读，不碰会话。
import type { WorkTask } from "./dispatch.ts";

const clip = (v: unknown, n: number) => (typeof v === "string" ? (v.length > n ? `${v.slice(0, n)}…` : v) : undefined);

export interface WorkItemOpts { finalText?: string; pending?: number; turn?: string; codexServiceTier?: "priority" | "default" }
export function workItemView(t: WorkTask, o: WorkItemOpts) {
  const a = t as any;
  return {
    id: t.id, title: t.title || String(t.task || "").split("\n")[0].slice(0, 120), task: clip(t.task, 8000) ?? "",
    roleName: a.roleName ?? "", roleId: a.roleId ?? "", project: t.project, projectDir: t.projectDir ?? "", branch: t.branch ?? "", kind: a.kind ?? "",
    status: t.status, exitCode: t.exitCode, startedAt: t.startedAt, endedAt: t.endedAt ?? "",
    pending: o.pending ?? 0, turn: o.turn ?? "",
    ...(o.codexServiceTier ? { codexServiceTier: o.codexServiceTier } : {}),
    final: clip(o.finalText, 64_000) ?? "",
  };
}

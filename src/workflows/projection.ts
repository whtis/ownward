import { rmSync } from "node:fs";
import { join } from "node:path";
import { DATA, log } from "../util.ts";
import { actionStateById, listActions, openAction, resolveActionExact } from "../actions.ts";
import { emitRoomEvent } from "../rooms/engine.ts";
import { appendTimeline, getRoom, readTimeline, roomDir, saveRoom, writeBlackboardMarkdown, writeDevHandoff, writeQaReport } from "../rooms/store.ts";
import type { Room, RoomParticipant, RoomSeat, RoomStage } from "../rooms/types.ts";
import { labels, stepOf, type Item, type Step } from "./model.ts";
import { releaseChoices } from "./engine.ts";

export const seats: Record<Step, RoomSeat> = { intake: "spec", spec: "spec", dev: "dev", test: "guest", qa: "qa", assess: "guest", release: "guest" };
const stages: Record<Step, RoomStage> = { intake: "spec", spec: "spec", dev: "dev", test: "dev", qa: "verify", assess: "deliver", release: "deliver" };

function participant(x: Item, seat: RoomSeat, roleId: string, roleName: string): RoomParticipant {
  const a = x.attempts.findLast(t => seats[t.step] === seat && t.taskId);
  return {
    seat, roleId, roleName, mode: seat === "dev" ? "rw" : "ro",
    taskId: a?.taskId, lastCommandId: a?.commandId, lastTurnAt: a?.startedAt,
    status: !a ? "idle" : a.status === "passed" ? "done" : a.status === "running" ? "running" : "failed",
    ...(seat === "dev" && x.target ? { branch: x.target.branch, commitSha: x.target.devSha, worktreeDir: x.target.worktreeDir } : {}),
  };
}

// 协作室与黑板都从流程台账重建，不反向触发普通 Room 接力。
export function projectRoom(x: Item, root: string) {
  if (!x.roomId || !x.next) return;
  const id = x.roomId, old = getRoom(id, root);
  if (old && old.workflowId !== x.id) throw new Error("协作室归属已变化");
  if ((old?.workflowRevision ?? -1) >= x.revision) return;
  const step = stepOf(x.next), a = x.attempts.at(-1);
  const ended = x.status === "done" || x.status === "cancelled";
  const halted = x.status === "blocked" || x.status === "unknown";
  const participants = x.plan ? [participant(x, "spec", "workflow-spec", x.plan.name)] : [
    participant(x, "spec", "workflow-spec", "需求分析"),
    participant(x, "dev", x.roleId, x.roleName),
    participant(x, "qa", "workflow-qa", "独立 QA"),
    participant(x, "guest", "workflow-review", "自测与发布评估"),
  ];
  const active = x.status === "running" && a?.taskId ? participants.find(p => p.taskId === a.taskId) : null;
  const room: Room = {
    id, title: x.text.split("\n")[0].slice(0, 80), goal: x.text, project: x.project, repoDir: x.dir, scope: x.scope,
    workflowId: x.id, workflowRevision: x.revision, workflowTaskIds: x.attempts.flatMap(t => t.taskId ? [t.taskId] : []),
    createdAt: old?.createdAt ?? x.updatedAt, updatedAt: x.updatedAt, createdBy: "human",
    stage: ended ? "done" : stages[step], deliveryPolicy: "gated", autoShipAfterQa: false,
    status: ended ? "done" : halted ? "halted" : x.status === "approval" ? "ready_to_deliver" : "running",
    archived: old?.archived, archivedAt: old?.archivedAt, channels: [{ kind: "ownward-web" }],
    budget: { autoHops: x.attempts.filter(t => t.taskId).length, maxAutoHops: x.plan?.nodes.length ?? 7 + 2 * 3, rejectLoops: x.rejects, maxRejectLoops: 2 },
    participants, activeSeat: active?.seat ?? null, activeRoleId: active?.roleId,
    activeTaskId: active?.taskId, activeCommandId: active?.lastCommandId,
    summary: x.reason || x.plan?.nodes[x.cursor!]?.name || labels[step], lastError: halted ? x.reason : undefined, lastDeliveryActionId: x.actionId,
  };
  writeBlackboardMarkdown(id, "brief", x.brief ?? x.text, root);
  if (x.criteria) writeBlackboardMarkdown(id, "spec", x.criteria.map((c, i) => `- AC-${i+1} ${c}`).join("\n"), root);
  if (x.target) {
    const { branch, devSha: commitSha } = x.target;
    const dev = x.attempts.findLast(t => t.op === "dev" && t.sha === commitSha && t.status === "passed");
    const test = x.attempts.findLast(t => t.op === "verify" && t.sha === commitSha);
    const qa = x.attempts.findLast(t => t.op === "qa" && t.sha === commitSha);
    if (dev) writeDevHandoff(id, {
      branch, commitSha, taskId: dev.taskId, baseSha: x.base, changedFiles: x.files ?? [], summary: dev.summary,
      byRoleId: x.roleId, updatedAt: x.updatedAt, verifyCmd: "./verify.sh",
      verifyOk: test && test.status !== "running" ? test.status === "passed" : undefined, verifyOutput: test?.summary,
    }, root);
    if (qa && qa.status !== "running" && step !== "dev") writeQaReport(id, {
      taskId: qa.taskId, commitSha, summary: qa.summary, checks: qa.checks ?? [], updatedAt: x.updatedAt,
      verdict: qa.status === "passed" ? "pass" : qa.status === "failed" ? "fail" : "blocked",
      byRoleId: "workflow-qa", rejectReasons: qa.status === "passed" ? [] : [qa.summary],
    }, root);
    else rmSync(join(roomDir(id, root), "blackboard", "qa-report.json"), { force: true });
  } else if (x.previous) {
    for (const file of ["dev-handoff.json", "qa-report.json"]) rmSync(join(roomDir(id, root), "blackboard", file), { force: true });
  }
  const eventId = `workflow-${x.revision}`;
  if ((!old || a?.status !== "running" || !a.taskId) && readTimeline(id, { dataRoot: root, limit: 1 }).at(-1)?.id !== eventId) {
    appendTimeline(id, {
      id: eventId, ts: x.updatedAt, type: !old ? "human" : halted ? "system_halt" : x.status === "approval" ? "delivery_card" : "status_change",
      actor: !old ? { kind: "human", name: "我" } : { kind: "system", name: x.plan?.name ?? "研发工作流" },
      text: !old ? x.text : [a && (x.plan?.nodes[a.nodeIndex!]?.name ?? labels[a.step]), a?.summary, x.reason && x.reason !== a?.summary && x.reason].filter(Boolean).join("\n"),
      meta: { taskId: a?.taskId, commandId: a?.commandId, commitSha: a?.sha, actionId: x.actionId, status: room.status, stage: room.stage },
    }, root);
  }
  return saveRoom(room, root);
}

export function dismissed(x: Item) {
  const state = x.actionId && actionStateById(x.actionId);
  return state === "dismissed" || state === "resolved";
}

export function publish(x: Item) {
  if (!x.roomId) return;
  const room = projectRoom(x, DATA);
  if (x.status === "approval" && x.actionId && x.candidate && !actionStateById(x.actionId)) {
    const last = x.attempts.at(-1)!;
    if (!last.taskId) throw new Error("缺少放行卡归属");
    const assessment = x.attempts.findLast(t => t.op === "assess");
    openAction({
      id: x.actionId, kind: "decide", source: "room", title: "确认将预发布版本上线 · " + x.text.slice(0, 64),
      reason: [x.candidate.commit, x.candidate.url, `独立 QA 已通过 ${x.criteria?.length} 项`, assessment?.summary, last.summary].join("\n"),
      ref: { task_id: last.taskId, note: "room:" + x.roomId }, options: [...releaseChoices],
    });
  }
  for (const a of listActions(false)) {
    if (a.id.startsWith("workflow-release:") && a.id.endsWith(":" + x.roomId) && (x.status !== "approval" || a.id !== x.actionId)) {
      resolveActionExact(a.id, a.id === x.approved?.actionId ? "用户已确认此版本" : "该候选已失效");
    }
  }
  if (!room) return;
  emitRoomEvent({ type: "status", roomId: room.id, stage: room.stage, status: room.status, summary: room.summary });
  void import("../work-items.ts").then(m => { m.invalidateWorkItemsCache(); m.notifyWorkChanged("room"); }).catch(e => log(String(e)));
}

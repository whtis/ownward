import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Decision } from "../kernel/approval/decision.ts";
import { resolveDecisionNotifyTarget } from "../kernel/approval/service.ts";
import { SessionRunnerBridgeStore } from "../kernel/sessions/bridge-store.ts";
import { withDecisionWorkItems } from "./routes.ts";

test("待审批列表只附加原助手话题或协作室入口，保持审批身份、权限、顺序和历史记录", async () => {
  const root = mkdtempSync(join(tmpdir(), "ow-decisions-"));
  try {
    writeFileSync(join(root, "tasks.json"), JSON.stringify([
      { id: "hidden", kind: "org-main", orgCardKey: "card:q1|auto" },
      { id: "seat", roomId: "review" },
      { id: "normal" },
    ]));
    const sample = (taskId: string, patch: Partial<Decision> = {}): Decision => ({
      taskId, id: taskId + ":perm", requestId: "perm", runId: "r", sessionId: "s:" + taskId,
      origin: "runner", state: "pending", requestedAt: "2026-12-22T10:00:00Z", kind: "tool",
      subject: { toolName: "Edit", brief: "检查" }, policy: null, risky: true, rememberLimit: "session", ...patch,
    });
    const input = [sample("hidden"), sample("seat"), sample("normal"),
      sample("gate", { kind: "signoff", actionId: "room-qa:review:2", origin: "action" }),
      sample("hidden", { state: "decided" })];
    const before = structuredClone(input);
    expect(await withDecisionWorkItems(input, root)).toEqual([
      { ...before[0], workItemId: "as:q1" }, { ...before[1], workItemId: "room:review" }, before[2],
      { ...before[3], workItemId: "room:review" }, before[4],
    ]);
    expect(input).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("共享助手会话只认审批自己的任务、会话和执行轮次，旧轮已终结时也不跳到新话题", async () => {
  const root = mkdtempSync(join(tmpdir(), "ow-shared-decisions-"));
  try {
    const taskId = "hidden", sessionId = "shared";
    writeFileSync(join(root, "tasks.json"), JSON.stringify([
      { id: taskId, kind: "org-main", orgCardKey: JSON.stringify(["default:2026-12-22", "claude", "", ""]) },
    ]));
    mkdirSync(join(root, "assistant"));
    const messages = [
      { id: "a", role: "user", text: "话题一" }, { id: "next", role: "user", threadId: "a", text: "续问" },
      { id: "b", role: "user", text: "话题二" },
    ];
    writeFileSync(join(root, "assistant/thread.jsonl"), messages.map(m => JSON.stringify(m)).join("\n"));
    const bridge = new SessionRunnerBridgeStore(root);
    const base = { sessionId, taskId, providerId: "claude", serializedInput: "query", kind: "resume-run" as const };
    const first = bridge.reserve({ ...base, clientMutationId: "assistant:next:retry" }).command;
    bridge.advance(first.commandId, 5, true);
    bridge.reserve({ ...base, kind: "approval-response", targetRunId: first.runId });
    const second = bridge.reserve({ ...base, clientMutationId: "assistant:b" }).command;
    const unrelated = bridge.reserve({ ...base, sessionId: "other", clientMutationId: "assistant:b" }).command;
    const wrongTask = bridge.reserve({ ...base, taskId: "other", clientMutationId: "assistant:b" }).command;
    const d: Decision = {
      taskId, sessionId, runId: first.runId, id: "d", requestId: "p", origin: "runner", state: "pending",
      requestedAt: "2026-12-22T10:00:00Z", kind: "tool", subject: { toolName: "Edit", brief: "检查" },
      policy: null, risky: true, rememberLimit: "none",
    };
    const projected = await withDecisionWorkItems([first.runId, second.runId, unrelated.runId, wrongTask.runId, "missing"]
      .map(runId => ({ ...d, runId, id: runId })), root);
    expect(projected.map(p => p.workItemId)).toEqual(["as:a", "as:b", null, null, null]);
    expect((await resolveDecisionNotifyTarget(d, root)).itemId).toBe("as:a");
    expect((await resolveDecisionNotifyTarget({ id: "legacy", sessionId, taskId }, root)).itemId).toBe("as:b");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

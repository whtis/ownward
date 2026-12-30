import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCaller } from "./agent-tool-registry.ts";
import { assistantQueueHint } from "./assistant-queue-hint.ts";
import { SessionRunnerBridgeStore } from "./kernel/sessions/bridge-store.ts";
import { parseQueued, SessionInputQueueStore } from "./kernel/sessions/input-queue.ts";

test("只向同会话当前轮提示本话题还有下一句，不读取给模型、不消费或跨话题提示", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-queue-hint-"));
  try {
    const queue = new SessionInputQueueStore(root);
    const bridge = new SessionRunnerBridgeStore(root);
    const { command } = bridge.reserve({ sessionId: "s", taskId: "t", providerId: "codex", kind: "send-input",
      clientMutationId: "assistant:a", serializedInput: "a" });
    const caller: ToolCaller = { kind: "org-main", sessionLive: true, sessionId: "s", runId: command.runId, commandId: command.commandId,
      mainTask: { id: "t", kind: "org-main" } as ToolCaller["mainTask"] };
    mkdirSync(join(root, "assistant"));
    const messages = [{ id: "a" }, { id: "b" }, { id: "c", threadId: "a" }];
    writeFileSync(join(root, "assistant/thread.jsonl"), messages.map(m => JSON.stringify({ ...m, role: "user", text: "机密" })).join("\n"));
    const hint = () => assistantQueueHint(caller, root);
    queue.push("s", { ...parseQueued("b", [], "assistant:b", true), taskId: "t" });
    queue.push("s", { ...parseQueued("c", [], "assistant:c", true), taskId: "other" });
    expect(await hint()).toBeUndefined();
    const follow = { ...parseQueued("机密", [], "assistant:c", true), taskId: "t" };
    queue.push("s", follow);
    expect(await hint()).toContain("后续消息排队");
    expect(await hint()).not.toContain("机密");
    expect(queue.list("s")).toHaveLength(3);
    for (const patch of [{ commandId: "old" }, { runId: "old" }, { sessionLive: false }, { kind: "task" as const }]) {
      expect(await assistantQueueHint({ ...caller, ...patch }, root)).toBeUndefined();
    }
    queue.remove("s", follow.id);
    expect(await hint()).toBeUndefined();
    writeFileSync(join(root, "session-input-queue.json"), "broken");
    expect(await hint()).toBeUndefined();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

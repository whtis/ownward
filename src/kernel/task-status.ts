import { existsSync } from "fs";
import { join } from "path";
import { mutateTasksAt } from "../dispatch.ts";

export function markTaskRunAccepted(dataRoot: string, taskId: string, command: { commandId: string; runId: string; clientMutationId?: string }, recover = false): void {
  if (command.clientMutationId?.startsWith("compact:")) return;
  if (!existsSync(join(dataRoot, "tasks.json"))) return;
  mutateTasksAt(dataRoot, (tasks) => {
    const task = tasks.find((item) => item.id === taskId);
    if (!task) return tasks;
    if (recover && (task.launchState !== "pending" || (task.commandId !== undefined && task.commandId !== command.commandId))) return tasks;
    // If polling already accounted for this Run, leave its terminal status intact.
    if (task.launchState === "accepted" && task.commandId === command.commandId && task.runId === command.runId) return tasks;
    const alreadyExited = recover && task.commandId === command.commandId && task.runId === command.runId && task.status === "exited";
    if (!alreadyExited) {
      task.status = "running";
      task.uncertain = false;
      delete task.endedAt;
      delete task.exitCode;
    }
    task.launchState = "accepted";
    task.launchAcceptedAt = new Date().toISOString();
    task.commandId = command.commandId;
    task.runId = command.runId;
    return tasks;
  });
}

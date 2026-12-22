// 今日、管家统计和心跳使用同一份派生视图。工作流仍读原始 Action，不把恢复视为人工操作。
import { listActions } from "../actions.ts";
import { isPastGoalsReminder } from "../memory.ts";
import { projectRecoveredAlerts } from "./recovery.ts";

export function todayActionView(includeRecentDone = true) {
  const projected = projectRecoveredAlerts(listActions(includeRecentDone).filter(a => !isPastGoalsReminder(a.id)));
  return includeRecentDone ? projected : projected.filter(a => a.state === "open");
}

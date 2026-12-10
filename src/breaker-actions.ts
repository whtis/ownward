import { listActions, openAction, resolveActionExact } from "./actions.ts";
import { BREAKER_PAUSED, optionsOf } from "./choice-options.ts";
import { breaker, getBreakerIncident, validBreakerIncidentId } from "./heartbeat-breaker.ts";
import type { NoticeSource } from "./kernel/approval/notices.ts";
import { parseSessionMigrationMode } from "./kernel/sessions/contracts.ts";
import type { KernelSessionService } from "./kernel/sessions/service.ts";
import { notify } from "./notify.ts";
import { cfg, DATA, log, workbenchUrl } from "./util.ts";
import { extractWorkbenchRoute } from "./notify-target.ts";

export const LEGACY_BREAKER_ACTION = "heartbeat:breaker:paused";
const prefix = `${LEGACY_BREAKER_ACTION}:`;
const actionId = (incidentId: string) => `${prefix}${incidentId}`;
export function breakerActionIncidentId(id: string): string | undefined {
  const suffix = id.startsWith(prefix) ? id.slice(prefix.length) : undefined;
  return validBreakerIncidentId(suffix) ? suffix : undefined;
}

export const HUMAN_VIA: ReadonlySet<NoticeSource> = new Set(["web", "lark", "mobile"]);
type ResetTarget = { incidentId: string } | { legacyActionUpdatedAt: string };
type ResetResult = { ok: true; msg: string } | { ok: false; msg: string; status: number; code: string };
let queuedService: KernelSessionService | undefined;
export async function resumeBackgroundAIQueue(): Promise<void> {
  if (parseSessionMigrationMode(cfg.architecture?.sessionRunnerMode) !== "runner" || getBreakerIncident()) return;
  if (!queuedService) {
    const { KernelSessionService } = await import("./kernel/sessions/service.ts");
    queuedService ??= new KernelSessionService(DATA, {
      mode: "runner", roots: cfg.architecture?.allowedRoots ?? [], taskIds: cfg.architecture?.sessionRunnerTaskIds ?? [],
    });
  }
  queuedService.resumeQueued();
}

/** Session、设置、今日卡的人工恢复统一走这里。旧设置无标识的全量恢复仍兼容。 */
export function recoverBackgroundAI(via: NoticeSource, target?: ResetTarget): ResetResult {
  if (!HUMAN_VIA.has(via)) return { ok: false, msg: "恢复后台 AI 只能由人操作", status: 403, code: "HUMAN_ONLY" };
  const changed = { ok: false, msg: "暂停状态已变化，请刷新后再试", status: 409, code: "BREAKER_INCIDENT_CHANGED" } as const;
  const legacy = listActions(false).find((a) => a.id === LEGACY_BREAKER_ACTION && a.source === "system");
  let result, legacyId: string | undefined;
  try {
    legacyId = legacy && breaker.legacyHeartbeatIncident(legacy.updatedAt);
    const expected = target && ("incidentId" in target ? target.incidentId : breaker.legacyHeartbeatIncident(target.legacyActionUpdatedAt));
    if (target && !expected) return changed;
    result = breaker.resetPaused(expected);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code !== "RUNNER_JOURNAL_BUSY") throw e;
    return { ok: false, msg: "后台 AI 暂停状态正在更新，请稍后重试", status: 409, code: "BREAKER_BUSY" };
  }
  if (!result) return changed;
  const ids = result.incidentIds.map(actionId);
  if (!target || "legacyActionUpdatedAt" in target) ids.push(LEGACY_BREAKER_ACTION);
  // 会话入口也能恢复升级前的 Heartbeat 卡。只收与清掉的暂停对应的旧卡。
  if (legacyId && result.incidentIds.includes(legacyId) && !ids.includes(LEGACY_BREAKER_ACTION)) ids.push(LEGACY_BREAKER_ACTION);
  for (const id of ids) {
    try { resolveActionExact(id, "manual-reset"); }
    catch (e) { log(`breaker action settle failed: ${e instanceof Error ? e.name : "unknown"}`); }
  }
  if (result.cleared) {
    log(`breaker: human reset via ${via}`);
    void resumeBackgroundAIQueue().catch((e) => log(`breaker queue wake: ${e instanceof Error ? e.name : "unknown"}`));
  }
  return { ok: true, msg: result.cleared ? `已恢复 ${result.cleared} 条熔断记录` : "没有需要恢复的熔断记录" };
}

/** 生产 daemon 的电平巡检。先开持久行动项，再标记本次观测并走既有通知偏好。 */
export function sweepBreakerNotices(linkForSession: (id: string) => string | undefined): boolean {
  const incidents = breaker.pausedIncidents();
  // 没有暂停可以有旧卡（例如在 CLI 恢复），只读取 action 快照一次。
  const actions = listActions(true).filter((a) => a.source === "system" &&
    (a.id === LEGACY_BREAKER_ACTION || breakerActionIncidentId(a.id)));
  const legacy = actions.find((a) => a.id === LEGACY_BREAKER_ACTION);
  const legacyId = legacy && breaker.legacyHeartbeatIncident(legacy.updatedAt);
  const current = new Set(incidents.map((i) => i.incidentId));
  let changed = false;
  for (const a of actions) {
    const id = a.id === LEGACY_BREAKER_ACTION ? legacyId : breakerActionIncidentId(a.id);
    if ((!id || !current.has(id)) && resolveActionExact(a.id, "breaker-recovered")) changed = true;
  }
  for (const incident of incidents) {
    if (incident.noticeClaimed) continue;
    if (incident.incidentId === legacyId) {
      // 旧心跳已开卡并走过自己的通知，不补发。
      breaker.claimPausedNotice(incident.incidentId);
      continue;
    }
    const affected = incident.sessionId ? linkForSession(incident.sessionId) : undefined;
    const today = workbenchUrl("/?tab=today");
    const title = {
      global: "后台 AI 已暂停", runner: "会话派发已暂停", heartbeat: "Heartbeat 已暂停", routine: "周期任务已暂停",
    }[incident.scope];
    const queueCanResume = incident.scope === "global" || incident.scope === "runner";
    const reason = `${incident.reason}。${queueCanResume
      ? "修复上游后再恢复，已经排队的消息可能继续发送。"
      : "修复上游后再恢复这项后台任务。"}`;
    // 闸口已经暂停。会话有自己的恢复提示，Action 只附链接，避免再往审批请求坞加一道决定。
    openAction({
      id: actionId(incident.incidentId), kind: "decide", source: "system", title, reason,
      ref: affected ? { url: affected } : {}, options: optionsOf(BREAKER_PAUSED),
    });
    changed = true;
    // 推送和 feed 是尽力送达的观测层，崩溃后不重复发送。行动项已经持久化。
    if (!breaker.claimPausedNotice(incident.incidentId)) continue;
    const affectedRoute = affected ? extractWorkbenchRoute(affected) : undefined;
    void notify(`${title}\n${reason}`, {
      source: "system", level: "act", key: actionId(incident.incidentId),
      link: affected ?? today,
      route: affectedRoute ?? "/?tab=today",
      ...(incident.sessionId && affectedRoute && !affectedRoute.includes("item=assistant") ? { sessionId: incident.sessionId } : {}),
      actions: [
        ...(affected ? [{ text: "打开受影响会话", url: affected, primary: true }] : []),
        { text: "在今日页处理", url: today, primary: !affected },
      ],
    }).catch((e) => log(`breaker notice failed: ${e instanceof Error ? e.name : "unknown"}`));
  }
  return changed;
}

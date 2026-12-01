// reconcile 失败日志去重：legacy 冲突在人处理之前每次都一样，daemon 每启动一次、每开一个会话都打一行
// （2026-11 生产 daemon.log 里 100+ 行一模一样的「31 conflict」）。同一个指纹（冲突数 + 原因集合 + 坏文件数 + key 集合）
// 6 小时内只记一次；指纹变了再记；成功一次就复位，并说一声压掉了几次。
// 不是迁移冲突的错误（写锁、bind 参数等）照常每次都记——那些不会自己重复成噪音，且每次都可能不同。
import { statSync } from "fs";
import { log } from "../util.ts";
import { reconcileLegacySessions, SessionMigrationBlockedError, sessionMigrationResolutionsFile, type SessionMigrationReport } from "./repository.ts";

/** 指纹 = 冲突数 + 原因集合 + 坏文件数 + 排序后冲突 key 的 hash：处理掉一条、同时冒出一条同原因的新冲突，数目不变也要重记。 */
export function reconcileFailureFingerprint(error: unknown): string | null {
  if (!(error instanceof SessionMigrationBlockedError)) return null;
  const reasons = [...new Set(error.conflicts.map((c) => c.reason))].sort();
  const keys = new Bun.CryptoHasher("sha256").update(JSON.stringify(error.conflicts.map((c) => c.key).sort())).digest("hex").slice(0, 12);
  return JSON.stringify([error.conflicts.length, reasons, error.invalidFiles.length, keys]);
}

/** 同一指纹每 6 小时重记一次（带压掉的次数）：daemon 一跑几周，日志轮转后那唯一一行就没了（守则 9②）。 */
export const RECONCILE_RELOG_MS = 6 * 3600_000;

export function createReconcileLogger(write: (line: string) => void = (line) => log(line), now: () => number = Date.now) {
  let current: string | null = null, suppressed = 0, loggedAt = 0;
  return {
    failure(context: string, error: unknown): void {
      const fingerprint = reconcileFailureFingerprint(error);
      if (fingerprint === null) { write(`session repository reconcile failed ${context}: ${error}`); return; }
      const t = now();
      if (fingerprint === current && t - loggedAt < RECONCILE_RELOG_MS) { suppressed++; return; }
      const repeat = fingerprint === current ? `（同样的失败过去 6 小时又出现 ${suppressed} 次）` : "";
      current = fingerprint; suppressed = 0; loggedAt = t;
      write(`session repository reconcile failed ${context}: ${error}${repeat}（同样的失败 6 小时内不再重复记录）`);
    },
    ok(): void {
      if (current === null) return;
      write(`session repository reconcile recovered（上次记录后同样的失败又出现过 ${suppressed} 次，未重复记录）`);
      current = null; suppressed = 0; loggedAt = 0;
    },
    /** 测试用 */
    state: () => ({ current, suppressed }),
  };
}

export const reconcileLog = createReconcileLogger();

/** 迁移冲突在人工运行 `own sessions-migrate` 写入决议前不会自行消失；冷却期内免去每次派发热路径的全量扫描（60ms+ 空转）。 */
export const RECONCILE_BLOCKED_COOLDOWN_MS = 5 * 60_000;
const blockedCooldown = new Map<string, { at: number; resolutionsSig: string }>();
function resolutionsSignature(dataRoot: string): string {
  try { const st = statSync(sessionMigrationResolutionsFile(dataRoot)); return `${st.size}:${st.mtimeMs}`; }
  catch { return "none"; }
}
export function resetReconcileBlockedCooldown(dataRoot?: string): void {
  if (dataRoot === undefined) blockedCooldown.clear();
  else blockedCooldown.delete(dataRoot);
}

/** 各调用点统一入口：成功 → 复位；失败 → 去重后记一行。从不抛出（reconcile 失败只留痕，下次再试）。 */
export function reconcileLegacySessionsLogged(dataRoot: string, context: string, now: () => number = Date.now): SessionMigrationReport | null {
  const cooled = blockedCooldown.get(dataRoot);
  if (cooled && now() - cooled.at < RECONCILE_BLOCKED_COOLDOWN_MS && cooled.resolutionsSig === resolutionsSignature(dataRoot)) {
    return null;
  }
  try {
    const report = reconcileLegacySessions(dataRoot);
    blockedCooldown.delete(dataRoot);
    reconcileLog.ok();
    return report;
  } catch (e) {
    if (e instanceof SessionMigrationBlockedError) {
      blockedCooldown.set(dataRoot, { at: now(), resolutionsSig: resolutionsSignature(dataRoot) });
    } else {
      blockedCooldown.delete(dataRoot);
    }
    reconcileLog.failure(context, e);
    return null;
  }
}

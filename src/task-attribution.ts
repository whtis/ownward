// 任务的项目归属与 scope 解析（纯函数）：
// harvest.ts、memory.ts（双侧每日提取）和 project-status.ts（自动项目现状）共用同一口径，
// 避免一处靠 roleScope/harvestScope、另一处靠 memory/scope.md 子串猜测导致 work/private 错配。
import type { WorkTask } from "./dispatch.ts";
import type { Scope } from "./paths.ts";

export const TASK_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type TaskAttributionInput = Pick<
  WorkTask,
  "project" | "projectDir" | "roleProject" | "roleScope" | "harvestSlug" | "harvestScope" | "harvestFinal" | "automation"
>;

export interface TaskAttributionDeps {
  validScope: (v: unknown) => v is Scope;
  scopeOfDir: (dir: string) => Scope;
  /** 无法推断 scope 时的回落值；传 null 表示分流模式下拒绝对无归属任务猜 scope（P1-07） */
  fallbackScope: Scope | null;
}

export interface TaskAttribution {
  slug: string;
  scope: Scope | null;
  finalized: boolean;
  /** scope 是否来自任务自身已记录字段（roleScope / harvestScope / automation.scope / finalized） */
  explicitScope: boolean;
}

/** 从任务元数据确定性推导 (scope, slug)：
 *  1) harvestFinal=true（已定死的领域归属）最高优先级；
 *  2) slug 取 roleProject → harvestSlug → project（统一小写，非法时置空）；
 *  3) scope 取 roleScope → harvestScope → automation.scope → scopeOfDir(projectDir) → fallbackScope。
 *  注意：SCOPES_ON=false 时 "" 是合法 scope，绝不使用 falsy `||` 回落到 "work"。 */
export function resolveTaskAttribution(task: TaskAttributionInput, deps: TaskAttributionDeps): TaskAttribution {
  const { validScope, scopeOfDir, fallbackScope } = deps;
  if (task.harvestFinal && task.harvestSlug && TASK_SLUG_RE.test(task.harvestSlug) && validScope(task.harvestScope)) {
    return { slug: task.harvestSlug.toLowerCase(), scope: task.harvestScope, finalized: true, explicitScope: true };
  }
  const rawSlug = String(task.roleProject || task.harvestSlug || task.project || "").trim().toLowerCase();
  const slug = TASK_SLUG_RE.test(rawSlug) ? rawSlug : "";
  if (validScope(task.roleScope)) return { slug, scope: task.roleScope, finalized: false, explicitScope: true };
  if (validScope(task.harvestScope)) return { slug, scope: task.harvestScope, finalized: false, explicitScope: true };
  if (task.automation && validScope(task.automation.scope)) return { slug, scope: task.automation.scope, finalized: false, explicitScope: true };
  if (task.projectDir) return { slug, scope: scopeOfDir(task.projectDir), finalized: false, explicitScope: false };
  return { slug, scope: fallbackScope, finalized: false, explicitScope: false };
}

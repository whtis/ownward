// 角色引擎配置的单一解析入口（批 2「模型无关」）：把 role.json 里的中性字段
// （engine / model / effort，或调用方给的全局默认）解析成 Kernel 既有的
// providerId / model / effort —— 见 kernel/sessions/contracts.ts 的 KernelSessionDto、
// kernel/sessions/service.ts 的 create 入参。这里不发明新机制、不写任何 CLI 参数名、
// 不写任何一家 CLI 专属的参数名或工具名（系统提示参数、附加目录参数、MCP 工具前缀之类）。
//
// 「引擎族」是中性标识，值域与 Kernel 的 providerId 一致；具体映射到哪条 CLI 由各
// Provider adapter 负责，角色层与解析层都不碰。型号 / 思考深度的合法性统一走
// session-options.ts 的 assertProviderOptions，别处（含 roles.ts）不许再写一份判断。
import { assertProviderOptions } from "./session-options.ts";

export type RoleProviderId = "claude" | "codex" | "codebuddy" | "agy" | "pi";

/** 引擎族取值域（中性，不是任何 CLI 的参数名）。roles.ts 与这里共用同一张表。 */
export const ROLE_ENGINES: readonly RoleProviderId[] = ["claude", "codex", "codebuddy", "agy", "pi"];

export interface RoleEngineSpec {
  providerId: RoleProviderId;
  model?: string;
  effort?: string;
}

/** role.json 里中性字段的形状。故意用宽松的 string：磁盘 / JSON / 配置都是外部输入，
 *  取值域与组合是否合法由 roleEngineOf 的枚举 + assertProviderOptions 判。 */
export interface RoleEngineFields {
  engine?: string;
  model?: string;
  effort?: string;
}

/** 改动前所有调用点写死的默认 provider。保持它 = "claude"，才不会动到
 *  4 条已上线主会话（tasks.json 里 model=sonnet/opus）。 */
const DEFAULT_PROVIDER: RoleProviderId = "claude";

/** 空串 / 空白按「没配」处理（写入侧允许空串表示省略），undefined 同理。 */
const opt = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined);

/** 角色段优先、fallback 段兜底。角色没带任何字段时，结果 == fallback 段（缺省 providerId=claude），
 *  与改动前逐字一致；组合非法由 assertProviderOptions 抛清晰错误，不静默吞掉。 */
export function roleEngineOf(
  role: RoleEngineFields | null | undefined,
  fallback: Partial<RoleEngineSpec> = {},
): RoleEngineSpec {
  const engine = opt(role?.engine) ?? opt(fallback.providerId);
  if (engine && !ROLE_ENGINES.includes(engine as RoleProviderId)) {
    throw new Error(`未知 engine：${engine}（只能是 ${ROLE_ENGINES.join(" / ")}）`);
  }
  const providerId = (engine ?? DEFAULT_PROVIDER) as RoleProviderId;
  const model = opt(role?.model) ?? opt(fallback.model);
  const effort = opt(role?.effort) ?? opt(fallback.effort);
  assertProviderOptions(providerId, model, effort);
  return { providerId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** 新会话跟随派发默认值；型号/深度只继承同一引擎的配置，角色显式设置仍优先。 */
export function configuredRoleEngine(
  role: RoleEngineFields | null | undefined,
  defaults: { provider?: string; model?: string; effort?: string } = {},
  legacy: Partial<RoleEngineSpec> = {},
): RoleEngineSpec {
  const providerId = opt(defaults.provider) ?? legacy.providerId ?? DEFAULT_PROVIDER;
  const selected = opt(role?.engine) ?? providerId;
  const model = (selected === providerId ? opt(defaults.model) : undefined) ??
    (selected === (legacy.providerId ?? DEFAULT_PROVIDER) ? opt(legacy.model) : undefined);
  const effort = (selected === providerId ? opt(defaults.effort) : undefined) ??
    (selected === (legacy.providerId ?? DEFAULT_PROVIDER) ? opt(legacy.effort) : undefined);
  return roleEngineOf(role, { providerId: providerId as RoleProviderId, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
}

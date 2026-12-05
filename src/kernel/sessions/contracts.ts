import type { DevImage, DevMsg, AgentControl } from "./types.ts";
import type { SessionProviderId } from "../../sessions/repository.ts";

export type SessionCapability = "stream" | "resume" | "interrupt" | "approval" | "images" | "tools" | "add-dir" | "set-access" | "set-options" | "new-session" | "fork"
  // model / effort：能不能在同一会话里换型号与思考深度。四家目前都用 set-options 隐式支持，
  // 只有 pi 在 Runner 能力集里把它们单独列出来（见 providers/pi/protocol.ts 的 PI_PROVIDER_CAPABILITIES），
  // 所以白名单要认得这两个词，否则 PROVIDER_CAPABILITIES.pi 根本写不进来。
  | "model" | "effort";
export type KernelGrantedAccess = "workspace" | "full-access" | "bypass";
export function parseSessionMigrationMode(value: unknown): "off" | "runner" { if (value === undefined) return "runner"; if (value !== "off" && value !== "runner") throw new Error(`未知 sessionRunnerMode: ${String(value)}（仅支持 off/runner）`); return value; }
/** Runner canary is stable by persisted task identity. Empty allowlist means all tasks when mode=runner. */
export function validateSessionRunnerTaskIds(value: unknown): string[] { if (value === undefined) return []; if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) throw new Error("sessionRunnerTaskIds 必须是字符串数组"); return [...new Set(value)]; }
export function effectiveSessionMigrationMode(value: unknown, identities: string | readonly string[], allowlist: unknown): "off" | "runner" { const mode = parseSessionMigrationMode(value), ids = Array.isArray(identities) ? identities : [identities], allowed = validateSessionRunnerTaskIds(allowlist); if (mode !== "runner") return mode; if (!allowed.length) return "runner"; return ids.some((id) => allowed.includes(id)) ? "runner" : "off"; }
export interface SessionInput { text: string; images?: DevImage[]; clientMutationId?: string; /** 独占一帧、不接走挂起的回合：要能按 clientMutationId 查到它对应的那条命令 */ solo?: boolean; }
export interface KernelSessionGrants { roots: string[]; access: KernelGrantedAccess; }
export interface KernelSessionDto {
  id: string; providerId: SessionProviderId; nativeRef: string | null; cwd: string;
  control: AgentControl; recoverable: boolean; taskIds: string[];
  model?: string; effort?: string;
  operability: "active" | "read-only"; archiveState?: "orphaned-task-link";
}
/** 会话谱系里的一条：接力链上的每个 Session（含当前）各一条，每条带它自己的原生会话 ID 与可直接粘贴的恢复命令。
 *  接力 / 就地换模型之后，用户要能查到「之前那个 claude 会话 ID 是什么、怎么在终端里接着聊」——历史保留了却找不到入口等于没保留。 */
export interface SessionLineageEntry {
  sessionId: string; providerId: SessionProviderId; model?: string; effort?: string; cwd: string;
  nativeRef: string | null; resume: { id: string; tool: string; cmd: string } | null;
  createdAt: string; handedOffAt?: string; reason?: string; current: boolean;
  /** 同一 Session 里被 /new 换掉的旧原生会话（仍可各自恢复） */
  previousRefs?: { nativeRef: string; resume: { id: string; tool: string; cmd: string } }[];
}
export interface KernelSessionState {
  messages: DevMsg[]; turn: string; alive: boolean; partial: string; pending: unknown[];
  backend: SessionProviderId; providerId: SessionProviderId; control: AgentControl;
  resume: { id: string; tool: string; cmd: string } | null;
  queued?: unknown[]; plan?: unknown[]; tokens?: unknown; model?: string; effort?: string; commands?: string[];
  ctxTokens?: number; ctxWindow?: number; lastActivityAt?: number; fullAccess?: boolean;
  /** 主线程已答完、挂着等后台子代理汇报（看门狗不能当卡住打断，打断会连后台任务一起停掉） */
  awaitingBackground?: boolean;
  /** 会话审批档位（kernel/approval）：ask = 策略能答的策略答、其余问人；never = 每条都问人；all-access = CLI 级全部放行（同 fullAccess） */
  approvalMode?: "ask" | "never" | "all-access";
  stale?: boolean; errorCode?: string;
  operability?: "active" | "read-only"; archiveState?: "orphaned-task-link";
  handoff?: { predecessorId?: string; at: string; reason?: string; currentProviderId: SessionProviderId };
  lineage?: SessionLineageEntry[];
  /** 只在 /api/dev/messages 带 tail 时出现：messages 前面省掉的条数（见 message-tail.ts） */
  omitted?: number;
}
export interface SessionMutationResult { queued: boolean; commandId?: string; runId?: string; outcomeUnknown?: boolean; }
export interface SessionService {
  create(input: { taskId: string; providerId: SessionProviderId; cwd: string; control?: AgentControl; providerHome?: string; extraDirs?: string[]; model?: string; effort?: string }, grants: KernelSessionGrants): Promise<KernelSessionDto>;
  adopt(input: { taskId: string; providerId: SessionProviderId; nativeRef: string; providerHome?: string; cwd: string; control?: AgentControl }, grants: KernelSessionGrants): Promise<KernelSessionDto>;
  state(id: string): Promise<KernelSessionState>;
  send(id: string, input: SessionInput): Promise<SessionMutationResult>;
  /** 撤回一条还没发出的排队消息（按稳定 id，绝不按下标——见 SELF.md 规则 11） */
  removeQueued(id: string, queueId: string): Promise<{ removed: boolean; queued: unknown[] }>;
  resume(id: string, input: SessionInput): Promise<SessionMutationResult>;
  interrupt(id: string, expectedActiveId?: string): Promise<SessionMutationResult | void>;
  respondApproval(id: string, requestId: string, response: { allow: boolean; message?: string; remember?: "session" | "global" | "window" | null }): Promise<SessionMutationResult | void>;
  addDirectory(id: string, dir: string): Promise<SessionMutationResult | void>;
  acquireControl(id: string, owner: "ownward" | "observing"): Promise<{ sessionId: string; control: AgentControl; released?: boolean; deferred?: boolean }>;
  /** running = 切换时本轮还在跑；approved = 切到全部放行时当场放行的待批工具请求数（claude/codebuddy） */
  setAccess(id: string, access: KernelGrantedAccess): Promise<(SessionMutationResult & { providerId: SessionProviderId; running: boolean; approved?: number }) | void>;
  newSession(id: string): Promise<string>;
  /** 跨 Provider 接力；同 Provider 只换模型/深度时改道 reconfigure（inPlace=true，sessionId 不变） */
  handoff(id:string,input:{providerId:SessionProviderId;model?:string;effort?:string;reason?:string;confirmUnknownOutcome?:boolean}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;inPlace?:true}>;
  /** 同 Provider 就地改模型/思考深度：沿用原生会话（claude --resume / codex exec resume 都认新参数），不接力、不重放历史 */
  reconfigure(id:string,input:{model?:string;effort?:string}):Promise<SessionMutationResult & {sessionId:string;providerId:SessionProviderId;model?:string;effort?:string}>;
  /** 分叉：新建一条独立 Session 继承原会话的完整上下文与配置；原会话一个字节都不碰（不打断、不抢输入权、不动队列） */
  fork(id:string,input:{taskId:string},grants:KernelSessionGrants):Promise<KernelSessionDto>;
}

// 站内多角色协作室（Room）核心类型与通道适配契约。
// 设计铁律：前端呈群聊协作视图，底层是受控 MCP Handoff + 结构化产物黑板 + 确定性熔断；
// 通道层（Web SSE / 未来飞书群）只通过 RoomInboundEvent / RoomOutboundEvent 进出，引擎本身通道无关。
import type { Scope } from "../paths.ts";
import type { NoticeSource } from "../kernel/approval/notices.ts";

export type RoomStage = "spec" | "dev" | "verify" | "deliver" | "done";
export type RoomStatus = "open" | "running" | "waiting_human" | "ready_to_deliver" | "done" | "paused" | "halted";
export type RoomSeat = "spec" | "dev" | "qa" | "guest";
export type RoomDeliveryPolicy = "gated" | "pr_only" | "auto_stage";

export interface RoomParticipant {
  seat: RoomSeat;
  roleId: string;
  roleName: string;
  color?: string;
  /** rw 仅 dev 持有（单仓库同一时刻最多一个写席位）；spec / qa / guest 均为只读。 */
  mode: "rw" | "ro";
  taskId?: string;
  sessionId?: string;
  branch?: string;
  worktreeDir?: string;
  commitSha?: string;
  lastTurnAt?: string;
  lastCommandId?: string;
  status?: "idle" | "running" | "done" | "failed";
}

export interface RoomBudget {
  autoHops: number;
  maxAutoHops: number;
  rejectLoops: number;
  maxRejectLoops: number;
}

export type RoomChannelBinding =
  | { kind: "ownward-web" }
  | { kind: "lark-group"; chatId: string; rootMessageId?: string };

export interface Room {
  workflowId?: string;
  workflowRevision?: number;
  workflowTaskIds?: string[];
  id: string;
  title: string;
  goal: string;
  scope: Scope;
  project: string;
  repoDir: string;
  stage: RoomStage;
  status: RoomStatus;
  deliveryPolicy: RoomDeliveryPolicy;
  /** 房间级可选开关（默认 false）：仅对含 scripts/stage.sh 的仓库生效，QA 全绿后自动跑预发布上线。 */
  autoShipAfterQa: boolean;
  participants: RoomParticipant[];
  activeSeat: RoomSeat | null;
  activeRoleId?: string;
  activeTaskId?: string;
  activeCommandId?: string;
  budget: RoomBudget;
  channels: RoomChannelBinding[];
  createdAt: string;
  updatedAt: string;
  createdBy: "human" | "assistant" | "upgrade";
  sourceTaskId?: string;
  archived?: boolean;
  archivedAt?: string;
  lastError?: string;
  lastDeliveryActionId?: string;
  summary?: string;
}

export interface RoomSummary {
  id: string;
  title: string;
  scope: Scope;
  project: string;
  stage: RoomStage;
  status: RoomStatus;
  activeSeat: RoomSeat | null;
  activeRoleName?: string;
  participantCount: number;
  seats: { seat: RoomSeat; roleId: string; roleName: string; color?: string; status?: RoomParticipant["status"] }[];
  autoHops: number;
  maxAutoHops: number;
  rejectLoops: number;
  maxRejectLoops: number;
  autoShipAfterQa: boolean;
  archived?: boolean;
  archivedAt?: string;
  updatedAt: string;
  createdAt: string;
  summary?: string;
  devTaskId?: string;
  devBranch?: string;
}

export type RoomTimelineEventType =
  | "human"
  | "role_reply"
  | "handoff"
  | "artifact_update"
  | "verify_receipt"
  | "delivery_card"
  | "system_halt"
  | "status_change";

export interface RoomTimelineEvent {
  id: string;
  ts: string;
  roomId: string;
  type: RoomTimelineEventType;
  actor: {
    kind: "human" | "role" | "system";
    roleId?: string;
    name: string;
    seat?: RoomSeat;
    color?: string;
  };
  text: string;
  meta?: {
    taskId?: string;
    commandId?: string;
    fromSeat?: RoomSeat;
    toSeat?: RoomSeat;
    toRoleId?: string;
    toRoleName?: string;
    artifact?: "brief" | "spec" | "dev-handoff" | "qa-report";
    verdict?: "pass" | "fail" | "blocked";
    branch?: string;
    commitSha?: string;
    diffStat?: string;
    actionId?: string;
    deliveryAction?: string;
    prUrl?: string;
    stage?: RoomStage;
    status?: RoomStatus;
    via?: NoticeSource;
    truncated?: boolean;
  };
}

export interface DevHandoffArtifact {
  branch: string;
  commitSha: string;
  baseSha?: string;
  aheadCount?: number;
  summary: string;
  changedFiles: string[];
  diffStat?: string;
  dirtyCount?: number;
  verifyCmd?: string;
  verifyOk?: boolean;
  verifyOutput?: string;
  knownRisks?: string[];
  updatedAt: string;
  byRoleId: string;
  taskId?: string;
}

export interface QaCheckItem {
  id: string;
  title: string;
  status: "pass" | "fail" | "blocked";
  evidence: string;
}

export interface QaReportArtifact {
  verdict: "pass" | "fail" | "blocked";
  commitSha: string;
  summary: string;
  checks: QaCheckItem[];
  rejectReasons: string[];
  updatedAt: string;
  byRoleId: string;
  taskId?: string;
}

export interface RoomBlackboard {
  brief: string;
  spec: string;
  devHandoff: DevHandoffArtifact | null;
  qaReport: QaReportArtifact | null;
}

export interface RepoDeliveryCapability {
  isGit: boolean;
  hasStageShip: boolean;
  stageScriptPath?: string;
}

export type DeliveryActionKind = "pr" | "push" | "stage" | "stage-ship";

export interface DeliveryConflictInfo {
  branch: string;
  masterSha: string;
  files: string[];
  repoRoot: string;
}

export interface DeliveryConflictResolveState {
  attempt: number;
  maxAttempts: number;
  masterSha: string;
  files: string[];
  commandId?: string;
  prevHeadSha?: string;
  startedAt: string;
}

export interface DeliveryJob {
  id: string;
  taskId: string;
  roomId?: string;
  action: DeliveryActionKind;
  branch: string;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  endedAt?: string;
  summary: string;
  url?: string;
  logPath?: string;
  resultPath?: string;
  launchdLabel?: string;
  /** 共享发布列车 launchd label（ai.ownward.delivery.train-<repoHash>）；单任务收口时不得卸载共享列车 */
  trainLabel?: string;
  /** 对应 git 主仓库根目录（用于合车队列同仓归并） */
  repoRoot?: string;
  via: NoticeSource;
  /** 关联的请求坞拍板元数据（用于会话回执去重与溯源） */
  decisionId?: string;
  actionId?: string;
  choiceLabel?: string;
  title?: string;
  /** 结构化交付结果字段（合入分支/SHA、推送/上线状态、预发布地址、失败阶段与摘要） */
  targetBranch?: string;
  commitSha?: string;
  pushed?: boolean;
  deployed?: boolean;
  previewUrl?: string;
  failureStage?: string;
  errorSummary?: string;
  /** 本次交付已自动触发的冲突解决轮次（上限防循环） */
  conflictResolveAttempts?: number;
  /** 当前正在由原任务会话自动解决代码冲突的状态（job.status 保持 running，daemon 重启后可续监） */
  conflictResolve?: DeliveryConflictResolveState;
}

/** 通道无关入站事件：Web API、未来飞书群连接器统一转换成此形状送进 RoomEngine。 */
export interface RoomInboundEvent {
  channel: RoomChannelBinding;
  actor: { kind: "human" | "system"; id?: string; name?: string };
  text?: string;
  mentions?: string[];
  targetSeat?: RoomSeat;
  targetRoleId?: string;
  actionChoice?: { actionId: string; option: string };
  via: NoticeSource;
}

/** 通道无关出站事件：Web SSE 与未来飞书群卡片推送都订阅此流。 */
export interface RoomOutboundEvent {
  type: "timeline" | "status" | "delivery_card" | "blackboard";
  roomId: string;
  event?: RoomTimelineEvent;
  stage?: RoomStage;
  status?: RoomStatus;
  summary?: string;
}

// 协作室与一键交付前端 API 客户端（复用 web/src/api.ts 的鉴权与错误信封）
import { getJSON, postResult, type PostResult } from "../api.ts";
import type { DecisionView } from "../types.ts";
import type { WorkflowItem } from "./workflow-model.ts";

export type RoomSeat = "spec" | "dev" | "qa" | "guest";
export type RoomStage = "spec" | "dev" | "verify" | "deliver" | "done";
export type RoomStatus = "open" | "running" | "waiting_human" | "ready_to_deliver" | "done" | "paused" | "halted";
export type DeliveryActionKind = "pr" | "push" | "stage" | "stage-ship";

export interface RoomParticipantView {
  seat: RoomSeat;
  roleId: string;
  roleName: string;
  color?: string;
  mode: "rw" | "ro";
  taskId?: string;
  sessionId?: string;
  branch?: string;
  worktreeDir?: string;
  commitSha?: string;
  lastTurnAt?: string;
  status?: "idle" | "running" | "done" | "failed";
}

export interface RoomSummaryView {
  id: string;
  title: string;
  scope: string;
  project: string;
  stage: RoomStage;
  status: RoomStatus;
  activeSeat: RoomSeat | null;
  activeRoleName?: string;
  participantCount: number;
  seats: { seat: RoomSeat; roleId: string; roleName: string; color?: string; status?: string }[];
  autoHops: number;
  maxAutoHops: number;
  rejectLoops: number;
  maxRejectLoops: number;
  autoShipAfterQa: boolean;
  archived?: boolean;
  updatedAt: string;
  createdAt: string;
  summary?: string;
  devTaskId?: string;
  devBranch?: string;
}

export interface RoomViewModel {
  workflowId?: string;
  id: string;
  title: string;
  goal: string;
  scope: string;
  project: string;
  repoDir: string;
  stage: RoomStage;
  status: RoomStatus;
  deliveryPolicy: string;
  autoShipAfterQa: boolean;
  participants: RoomParticipantView[];
  activeSeat: RoomSeat | null;
  activeRoleId?: string;
  activeTaskId?: string;
  budget: { autoHops: number; maxAutoHops: number; rejectLoops: number; maxRejectLoops: number };
  createdAt: string;
  updatedAt: string;
  archived?: boolean;
  lastError?: string;
  summary?: string;
}

export interface RoomTimelineEventView {
  id: string;
  ts: string;
  roomId: string;
  type: "human" | "role_reply" | "handoff" | "artifact_update" | "verify_receipt" | "delivery_card" | "system_halt" | "status_change";
  actor: { kind: "human" | "role" | "system"; roleId?: string; name: string; seat?: RoomSeat; color?: string };
  text: string;
  meta?: {
    taskId?: string;
    fromSeat?: RoomSeat;
    toSeat?: RoomSeat;
    toRoleId?: string;
    toRoleName?: string;
    artifact?: string;
    verdict?: "pass" | "fail" | "blocked";
    branch?: string;
    commitSha?: string;
    diffStat?: string;
    actionId?: string;
    deliveryAction?: string;
    prUrl?: string;
    stage?: RoomStage;
    status?: RoomStatus;
    truncated?: boolean;
  };
}

export interface DevHandoffView {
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

export interface QaReportView {
  verdict: "pass" | "fail" | "blocked";
  commitSha: string;
  summary: string;
  checks: { id: string; title: string; status: "pass" | "fail" | "blocked"; evidence: string }[];
  rejectReasons: string[];
  updatedAt: string;
  byRoleId: string;
  taskId?: string;
}

export interface RoomBlackboardView {
  brief: string;
  spec: string;
  devHandoff: DevHandoffView | null;
  qaReport: QaReportView | null;
}

export interface DeliveryJobView {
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
}

export interface RepoDeliveryCapabilityView {
  isGit: boolean;
  hasStageShip: boolean;
}

export interface RoomDevGitView {
  branch: string;
  ahead: number;
  dirty: number;
  gitOk: boolean;
  diffStat?: string;
}

export interface RoomAvailableRoleView {
  id: string;
  name: string;
  seatHint: RoomSeat;
  description?: string;
}

export interface RoomDetailResponse {
  workflow?: WorkflowItem | null;
  ok: boolean;
  room: RoomViewModel;
  timeline: RoomTimelineEventView[];
  blackboard: RoomBlackboardView;
  decisions: DecisionView[];
  capability: RepoDeliveryCapabilityView;
  deliveryJobs: DeliveryJobView[];
  devGit?: RoomDevGitView | null;
  missingSeats?: { qa: boolean; spec: boolean; qaRoleExists?: boolean };
  availableRoles?: RoomAvailableRoleView[];
}

export interface RoomPresetsResponse {
  ok: boolean;
  scopes: string[];
  qaRoles: { scope: string; roleId: string; exists: boolean; active: boolean }[];
  specRoles: { id: string; name: string; scope: string }[];
  devOwners: { id: string; name: string; scope: string; primaryProject: string; repoDir: string; hasStageShip: boolean }[];
  dormantCandidates: { id: string; name: string; scope: string; description: string }[];
}

export interface TaskDeliveryInfo {
  workflowId?: string;
  ok: boolean;
  taskId: string;
  branch: string;
  capability: RepoDeliveryCapabilityView;
  jobs: DeliveryJobView[];
  roomId: string | null;
}

export const fetchRooms = (includeArchived = false) =>
  getJSON<{ ok: boolean; rooms: RoomSummaryView[] }>(`/api/rooms${includeArchived ? "?includeArchived=1" : ""}`);

export const fetchRoomDetail = (roomId: string) =>
  getJSON<RoomDetailResponse>(`/api/rooms/${encodeURIComponent(roomId)}`);

export const fetchRoomPresets = () =>
  getJSON<RoomPresetsResponse>("/api/rooms/presets");

export const setupRoomPresets = (body: { ensureQaScopes?: string[]; refineSpecRoleId?: string; archiveRoleIds?: string[] }) =>
  postResult<{ created: string[]; updated: string[]; archived: string[]; errors: string[]; presets?: RoomPresetsResponse }>("/api/rooms/presets/setup", body);

export const createRoomApi = (body: {
  title: string;
  goal: string;
  repoDir?: string;
  scope?: string;
  devRoleId?: string;
  specRoleId?: string;
  qaRoleId?: string;
  includeSpec?: boolean;
  includeQa?: boolean;
  autoShipAfterQa?: boolean;
}): Promise<PostResult<{ room: RoomViewModel }>> => postResult("/api/rooms", body);

export const sendRoomMessageApi = (roomId: string, body: { text: string; targetSeat?: RoomSeat; targetRoleId?: string }) =>
  postResult<{ room: RoomViewModel }>(`/api/rooms/${encodeURIComponent(roomId)}/messages`, body);

export const handoffRoomApi = (roomId: string, body: { to: string; summary: string; intent?: string }) =>
  postResult<{ room: RoomViewModel; msg: string; halted?: boolean; delivered?: boolean }>(`/api/rooms/${encodeURIComponent(roomId)}/handoff`, body);

export const updateRoomSettingsApi = (roomId: string, body: { autoShipAfterQa?: boolean; archived?: boolean; status?: RoomStatus; addRoleId?: string; addSeat?: RoomSeat; ensureQa?: boolean }) =>
  postResult<{ room: RoomViewModel }>(`/api/rooms/${encodeURIComponent(roomId)}/settings`, body);

export const deliverRoomApi = (roomId: string, action: DeliveryActionKind | "card", commitMessage?: string) =>
  postResult<{ msg: string; job?: DeliveryJobView; url?: string }>(`/api/rooms/${encodeURIComponent(roomId)}/deliver`, { action, ...(commitMessage ? { commitMessage } : {}) });

export const fetchTaskDeliveryInfo = (taskId: string) =>
  getJSON<TaskDeliveryInfo>(`/api/dev/deliver?id=${encodeURIComponent(taskId)}`);

export const deliverTaskApi = (taskId: string, action: DeliveryActionKind, commitMessage?: string) =>
  postResult<{ msg: string; job?: DeliveryJobView; url?: string }>("/api/dev/deliver", { taskId, action, ...(commitMessage ? { commitMessage } : {}) });

export const upgradeTaskToRoomApi = (taskId: string, body: { includeSpec?: boolean; includeQa?: boolean } = {}) =>
  postResult<{ room: RoomViewModel }>(`/api/tasks/${encodeURIComponent(taskId)}/upgrade-room`, body);

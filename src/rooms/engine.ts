// 协作室状态机与通道无关流转引擎：
// - 通道入站（Web / 未来飞书群）统一走 ingestRoomEvent；出站事件通过 onRoomEvent 推送给 SSE / 外部连接器；
// - Agent 间严禁解析自然语言 @ 触发流转，必须走 MCP room_handoff / room_post / room_request_decision；
// - 单仓库单写锁（仅 dev 持 rw）、QA 只读 detached commit 检出、QA 打回原址复用 Dev worktree 与 session、双熔断（autoHops / rejectLoops）。
import { existsSync } from "fs";
import { loadTasks, startWork, type WorkOptions, type WorkTask } from "../dispatch.ts";
import { realCommandDeps, reportFromCommand } from "../command-report.ts";
import { onDeliveryRoomEvent, openDeliveryCard, openRoomHaltCard, openRoomPlanCard, openRoomQaCard, runDeliveryAction } from "../delivery-actions.ts";
import { isRoomsLabEnabled, labDisabledMessage } from "../labs.ts";
import { noticeTime, recordNotice } from "../kernel/approval/notices.ts";
import { SessionRunnerBridgeStore, type BridgeCommand } from "../kernel/sessions/bridge-store.ts";
import type { Scope } from "../paths.ts";
import { repoStatus, type RepoStatus } from "../repo-panel.ts";
import { listRoles, type Role } from "../roles.ts";
import { SessionRepository } from "../sessions/repository.ts";
import { DATA, cfg, expandHome, log, run } from "../util.ts";
import {
  applyRoomRolePresetSetup,
  detectRepoDeliveryCapability,
  qaVerifierRoleId,
  resolveRoomSeats,
  seatLabel,
} from "./presets.ts";
import {
  appendTimeline,
  findRoomBySourceTaskId,
  findRoomByTaskId,
  getRoom,
  listRooms,
  newRoomId,
  readBlackboard,
  readTimeline,
  saveRoom,
  updateRoom,
  writeBlackboardMarkdown,
  writeDevHandoff,
  writeQaReport,
} from "./store.ts";
import type {
  DevHandoffArtifact,
  QaReportArtifact,
  Room,
  RoomInboundEvent,
  RoomOutboundEvent,
  RoomParticipant,
  RoomSeat,
  RoomStage,
} from "./types.ts";

export const DEFAULT_MAX_AUTO_HOPS = 6;
export const DEFAULT_MAX_REJECT_LOOPS = 2;

type RoomEventListener = (ev: RoomOutboundEvent) => void;
const listeners = new Set<RoomEventListener>();

export function onRoomEvent(fn: RoomEventListener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function emitRoomEvent(ev: RoomOutboundEvent): void {
  for (const fn of listeners) {
    try { fn(ev); } catch (e) { log(`room listener: ${e instanceof Error ? e.message : e}`); }
  }
}

onDeliveryRoomEvent(emitRoomEvent);

export interface RoomEngineDeps {
  dataRoot: string;
  roles: () => Role[];
  tasks: () => WorkTask[];
  startWork: (projectDir: string, prompt: string, opts: WorkOptions) => Promise<WorkTask>;
  sendToTask: (taskId: string, text: string, mutationId: string) => Promise<{ commandId?: string; runId?: string; queued?: boolean }>;
  sessionOf: (taskId: string) => { id: string } | null;
  commands: (sessionId: string) => BridgeCommand[];
  commandReport: (taskId: string, cmd: BridgeCommand) => Promise<{ ok: boolean; report: string }>;
  gitHead: (cwd: string, baseSha?: string) => Promise<{ branch: string; sha: string; baseSha?: string; aheadCount?: number; dirty: number; diffStat: string; changedFiles: string[] } | null>;
  repoStatus: (taskId: string) => Promise<RepoStatus | null>;
  recordNotice: typeof recordNotice;
  notifyRoom?: (input: {
    roomId: string;
    taskId?: string;
    level: "act" | "fyi";
    key: string;
    text: string;
  }) => void;
  log: (msg: string) => void;
}

const realDeps: RoomEngineDeps = {
  dataRoot: DATA,
  roles: () => listRoles(),
  tasks: () => loadTasks(),
  startWork: (dir, prompt, opts) => startWork(dir, prompt, opts),
  sendToTask: async (taskId, text, mutationId) => {
    const { createSessionService } = await import("../session-service.ts");
    const t = loadTasks().find((x) => x.id === taskId);
    const roots = [...(cfg.architecture?.allowedRoots ?? []), ...(t ? [t.cwd, t.projectDir, ...(t.extraDirs ?? [])] : [])];
    const r = await createSessionService(taskId, roots).send(taskId, { text, images: [], clientMutationId: mutationId });
    return { commandId: r.commandId, runId: r.runId, queued: r.queued };
  },
  sessionOf: (taskId) => {
    const s = new SessionRepository(DATA).getByTaskId(taskId);
    return s ? { id: s.id } : null;
  },
  commands: (sessionId) => new SessionRunnerBridgeStore(DATA).list(sessionId),
  commandReport: async (taskId, cmd) => {
    const t = loadTasks().find((x) => x.id === taskId);
    if (!t) return { ok: !cmd.errorCode && cmd.disposition !== "rejected", report: "" };
    const cd = await realCommandDeps(DATA);
    const snap = await cd.state(t).catch(() => null);
    const term = cd.terminal(cmd.commandId);
    const termType = term?.type ?? (cmd.errorCode || cmd.disposition === "rejected" ? "failed" : "completed");
    const r = reportFromCommand(termType, snap?.messages ?? [], cmd.createdAt, term?.at ?? new Date().toISOString());
    return { ok: r.outcome === "done", report: r.report || "" };
  },
  gitHead: async (cwd, baseSha) => {
    if (!cwd || !existsSync(cwd)) return null;
    const [br, head, st] = await Promise.all([
      run(["git", "-C", cwd, "branch", "--show-current"], { timeoutMs: 10_000 }),
      run(["git", "-C", cwd, "rev-parse", "HEAD"], { timeoutMs: 10_000 }),
      run(["git", "-C", cwd, "status", "--porcelain"], { timeoutMs: 10_000 }),
    ]);
    const sha = head.stdout.trim();
    if (head.code !== 0 || !sha) return null;
    const dirty = st.stdout.split("\n").filter(Boolean).length;

    // 传入任务基线 baseSha 时严格按 baseSha..HEAD 计算，避免零提交时误把 master 上一条提交当成研发改动
    if (baseSha) {
      if (sha === baseSha) {
        return { branch: br.stdout.trim(), sha, baseSha, aheadCount: 0, dirty, diffStat: "", changedFiles: [] };
      }
      const [cnt, ds, names] = await Promise.all([
        run(["git", "-C", cwd, "rev-list", "--count", `${baseSha}..HEAD`], { timeoutMs: 10_000 }),
        run(["git", "-C", cwd, "diff", "--stat", `${baseSha}..HEAD`], { timeoutMs: 10_000 }),
        run(["git", "-C", cwd, "diff", "--name-only", `${baseSha}..HEAD`], { timeoutMs: 10_000 }),
      ]);
      if (cnt.code === 0) {
        const aheadCount = Number.parseInt(cnt.stdout.trim(), 10);
        return {
          branch: br.stdout.trim(),
          sha,
          baseSha,
          aheadCount: Number.isFinite(aheadCount) ? aheadCount : 0,
          dirty,
          diffStat: ds.stdout.split("\n").slice(-3).join("\n").trim(),
          changedFiles: names.stdout.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 60),
        };
      }
    }

    const [ds, names] = await Promise.all([
      run(["git", "-C", cwd, "diff", "--stat", "HEAD~1..HEAD"], { timeoutMs: 10_000 }),
      run(["git", "-C", cwd, "diff", "--name-only", "HEAD~1..HEAD"], { timeoutMs: 10_000 }),
    ]);
    return {
      branch: br.stdout.trim(),
      sha,
      ...(baseSha ? { baseSha } : {}),
      dirty,
      diffStat: ds.stdout.split("\n").slice(-3).join("\n").trim(),
      changedFiles: names.stdout.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 60),
    };
  },
  repoStatus: async (taskId) => {
    try { return await repoStatus(taskId); } catch { return null; }
  },
  recordNotice,
  notifyRoom: ({ roomId, taskId, level, key, text }) => {
    if (process.env.NODE_ENV === "test") return;
    const route = `/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}`;
    void import("../notify.ts")
      .then((m) => m.notify(text, {
        source: "room",
        level,
        key,
        roomId,
        ...(taskId ? { taskId } : {}),
        route,
      }))
      .catch((e) => log(`room notify [${roomId}]: ${e instanceof Error ? e.message : e}`));
  },
  log,
};

let deps: RoomEngineDeps = realDeps;
export function useRoomEngineDepsForTest(patch: Partial<RoomEngineDeps> | null): void {
  deps = patch ? { ...realDeps, ...patch } : realDeps;
}

export interface OpenRoomInput {
  title: string;
  goal: string;
  repoDir?: string;
  scope?: Scope;
  devRoleId?: string;
  specRoleId?: string;
  qaRoleId?: string;
  includeSpec?: boolean;
  includeQa?: boolean;
  autoShipAfterQa?: boolean;
  maxAutoHops?: number;
  maxRejectLoops?: number;
  createdBy?: Room["createdBy"];
  startImmediately?: boolean;
}

function buildSeatPrompt(room: Room, seat: RoomParticipant, triggerText: string): string {
  const board = readBlackboard(room.id, deps.dataRoot);
  const recent = readTimeline(room.id, { limit: 10, dataRoot: deps.dataRoot });
  const timelineDigest = recent
    .map((e) => `- [${e.actor.name}${e.actor.seat ? `·${seatLabel(e.actor.seat)}` : ""}] (${e.type}) ${e.text.replace(/\s+/g, " ").slice(0, 220)}`)
    .join("\n");

  const lines: string[] = [
    `【协作室上下文】Room: ${room.id} · ${room.title}`,
    `当前席位：${seatLabel(seat.seat)}（seat=${seat.seat}，权限=${seat.mode === "rw" ? "可写仓库 worktree" : "严格只读"}）`,
    `项目目录：${room.repoDir || "(无仓库)"} · 当前阶段：${room.stage} · 自动流转计数：${room.budget.autoHops}/${room.budget.maxAutoHops}（打回 ${room.budget.rejectLoops}/${room.budget.maxRejectLoops}）`,
    "",
    "### 目标（brief）",
    board.brief || room.goal,
  ];

  if (board.spec) {
    lines.push("", "### 需求与验收清单（spec.md 摘要，完整版请调 room_read_board）", board.spec.slice(0, 2400));
  }
  if (board.devHandoff) {
    lines.push(
      "",
      "### 研发交付快照（dev-handoff.json）",
      `- 分支：${board.devHandoff.branch || "(无)"} · Commit：${board.devHandoff.commitSha || "(无)"}`,
      `- 改动摘要：${board.devHandoff.diffStat || board.devHandoff.changedFiles.join(", ") || "(无)"}`,
      `- 说明：${board.devHandoff.summary}`,
    );
  }
  if (board.qaReport && seat.seat === "dev") {
    lines.push(
      "",
      "### 上轮 QA 验收反馈（请在本 worktree 原址逐项修复）",
      `- 结论：${board.qaReport.verdict}`,
      `- 说明：${board.qaReport.summary}`,
      ...(board.qaReport.rejectReasons.length ? ["- 打回原因：", ...board.qaReport.rejectReasons.map((r) => `  - ${r}`)] : []),
    );
  }
  if (timelineDigest) {
    lines.push("", "### 最近协作室动态", timelineDigest);
  }
  lines.push(
    "",
    "### 协作室协议（严格执行）",
    "- 需完整黑板时调用 `room_read_board`；阶段成果用 `room_post` 写黑板并在时间线留档。",
    "- 需要交棒给下一席位时**必须调用 `room_handoff`**（禁止只在回复正文里写 @ 名字假装交棒）。",
    "- 需要人拍板/放行时调用 `room_request_decision`（或代码就绪后调用 `request_delivery`）。",
    seat.seat === "qa"
      ? "- 你在只读 detached worktree 中工作：**严禁修改源码或提交**；核验完成后写 `qaReport` 并调 `room_handoff(to='dev')`（打回）或 `room_handoff(to='deliver')`（放行）。"
      : seat.seat === "spec"
        ? "- 聚焦页面 UI 结构、交互逻辑与编号验收清单（AC-1、AC-2…），不要写上线计划与业务废话；定稿后写 `spec` 并调 `room_request_decision(kind='approve_plan')`。"
        : seat.seat === "dev"
          ? "- 完成代码与自测验证后先 git commit，调 `room_post` 更新 `devHandoff`，再调 `room_handoff(to='qa')` 交独立验收（若无 QA 席位则调 `request_delivery` 挂出交付卡）。"
          : "- 按你的专业职责在只读上下文下协助并调 `room_post` 回报。",
    "",
    "### 本轮触发指令",
    triggerText,
  );
  return lines.join("\n");
}

/** 唤醒或启动某个席位（dev 复原 worktree，qa 拉只读 detached commit 检出，spec/guest 独立隔离只读工作区）。 */
async function deliverToSeat(room: Room, seat: RoomParticipant, triggerText: string, opts: { stage?: RoomStage } = {}): Promise<Room> {
  // 单写锁保护：dev 仍在跑时不允许并行再启第二个写任务
  if (room.activeSeat && room.status === "running" && room.activeSeat !== seat.seat) {
    const runningP = room.participants.find((p) => p.seat === room.activeSeat);
    if (runningP?.status === "running") {
      throw new Error(`当前「${runningP.roleName}」正在执行中，请等本轮结束再切换席位`);
    }
  }

  const prompt = buildSeatPrompt(room, seat, triggerText);
  const devP = room.participants.find((p) => p.seat === "dev");
  const board = readBlackboard(room.id, deps.dataRoot);

  let taskId = seat.taskId;
  let commandId: string | undefined;
  let sessionId = seat.sessionId;
  let branch = seat.branch;
  let worktreeDir = seat.worktreeDir;

  const canReuseExisting = !!taskId && (seat.seat === "dev" || seat.seat === "spec" || seat.seat === "guest");
  if (canReuseExisting && taskId) {
    const existingTask = deps.tasks().find((t) => t.id === taskId);
    if (existingTask) {
      const sent = await deps.sendToTask(taskId, prompt, `room:${room.id}:${Date.now().toString(36)}`);
      commandId = sent.commandId;
      sessionId = deps.sessionOf(taskId)?.id || sessionId;
    } else {
      taskId = undefined;
    }
  }

  if (!taskId) {
    const isGitRepo = !!room.repoDir && existsSync(room.repoDir) && detectRepoDeliveryCapability(room.repoDir).isGit;
    if (seat.seat === "qa") {
      // QA 严格基于 Dev 的最新 commitSha 做只读 detached worktree 检出（绝不检出旧 master）
      const targetSha = board.devHandoff?.commitSha || devP?.commitSha;
      const qaDir = isGitRepo ? room.repoDir : expandHome(cfg.dispatch?.worktreeRoot || "~/workspace");
      const created = await deps.startWork(qaDir, prompt, {
        bg: true,
        ordinary: true,
        role: seat.roleId,
        worktree: isGitRepo && !!targetSha,
        ...(isGitRepo && targetSha ? { checkoutRef: targetSha } : {}),
        ...(isGitRepo && !targetSha ? { worktree: false } : {}),
        extraDirs: isGitRepo ? [room.repoDir] : undefined,
        isolateNonGit: !isGitRepo,
        roomId: room.id,
        roomSeat: "qa",
        modelInput: true,
      });
      taskId = created.id;
      commandId = created.commandId;
      sessionId = deps.sessionOf(created.id)?.id;
      worktreeDir = created.cwd;
    } else if (seat.seat === "dev") {
      if (!room.repoDir) throw new Error("研发席位缺少项目目录 repoDir");
      const created = await deps.startWork(room.repoDir, prompt, {
        bg: true,
        ordinary: true,
        role: seat.roleId,
        worktree: isGitRepo,
        roomId: room.id,
        roomSeat: "dev",
        modelInput: true,
      });
      taskId = created.id;
      commandId = created.commandId;
      sessionId = deps.sessionOf(created.id)?.id;
      branch = created.branch;
      worktreeDir = created.cwd;
    } else {
      // spec / guest：隔离工作区，只读看目标 repoDir
      const baseDir = room.repoDir || expandHome(cfg.dispatch?.worktreeRoot || "~/workspace");
      const created = await deps.startWork(baseDir, prompt, {
        bg: true,
        ordinary: true,
        role: seat.roleId,
        worktree: false,
        isolateNonGit: true,
        extraDirs: room.repoDir ? [room.repoDir] : undefined,
        roomId: room.id,
        roomSeat: seat.seat,
        modelInput: true,
      });
      taskId = created.id;
      commandId = created.commandId;
      sessionId = deps.sessionOf(created.id)?.id;
      worktreeDir = created.cwd;
    }
  }

  const now = new Date().toISOString();
  const updated = updateRoom(room.id, (r) => {
    if (opts.stage) r.stage = opts.stage;
    r.status = "running";
    r.activeSeat = seat.seat;
    r.activeRoleId = seat.roleId;
    r.activeTaskId = taskId;
    r.activeCommandId = commandId;
    r.lastError = undefined;
    const p = r.participants.find((x) => x.seat === seat.seat && x.roleId === seat.roleId);
    if (p) {
      p.taskId = taskId;
      if (sessionId) p.sessionId = sessionId;
      if (branch) p.branch = branch;
      if (worktreeDir) p.worktreeDir = worktreeDir;
      p.lastTurnAt = now;
      p.lastCommandId = commandId;
      p.status = "running";
    }
  }, deps.dataRoot);

  emitRoomEvent({ type: "status", roomId: room.id, stage: updated.stage, status: updated.status });
  return updated;
}

export async function openRoom(input: OpenRoomInput): Promise<Room> {
  const title = input.title.trim();
  const goal = input.goal.trim();
  if (!title) throw new Error("协作室标题不能为空");
  if (!goal) throw new Error("协作室目标不能为空");

  const resolved = resolveRoomSeats({
    scope: input.scope,
    repoDir: input.repoDir,
    devRoleId: input.devRoleId,
    specRoleId: input.specRoleId,
    qaRoleId: input.qaRoleId,
    includeSpec: input.includeSpec,
    includeQa: input.includeQa,
    roles: deps.roles(),
  });
  if (!resolved.participants.length) {
    throw new Error("至少需要 1 个可用角色席位（请指定研发角色或项目目录）");
  }

  const now = new Date().toISOString();
  const hasSpec = resolved.participants.some((p) => p.seat === "spec");
  const hasQa = resolved.participants.some((p) => p.seat === "qa");
  const initialStage: RoomStage = hasSpec ? "spec" : "dev";
  const cap = detectRepoDeliveryCapability(resolved.repoDir);

  const room: Room = {
    id: newRoomId(),
    title: title.slice(0, 80),
    goal,
    scope: resolved.scope,
    project: resolved.project,
    repoDir: resolved.repoDir,
    stage: initialStage,
    status: "open",
    deliveryPolicy: "gated",
    autoShipAfterQa: Boolean(input.autoShipAfterQa && cap.hasStageShip && hasQa),
    participants: resolved.participants,
    activeSeat: null,
    budget: {
      autoHops: 0,
      maxAutoHops: Math.max(1, Math.min(input.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS, 20)),
      rejectLoops: 0,
      maxRejectLoops: Math.max(1, Math.min(input.maxRejectLoops ?? DEFAULT_MAX_REJECT_LOOPS, 6)),
    },
    channels: [{ kind: "ownward-web" }],
    createdAt: now,
    updatedAt: now,
    createdBy: input.createdBy ?? "human",
  };

  saveRoom(room, deps.dataRoot);
  writeBlackboardMarkdown(room.id, "brief", `# ${room.title}\n\n${room.goal}\n`, deps.dataRoot);
  const ev = appendTimeline(room.id, {
    type: "human",
    actor: { kind: "human", name: "你" },
    text: room.goal,
    meta: { stage: initialStage },
  }, deps.dataRoot);
  emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });

  const missingNotices: string[] = [];
  if (resolved.missingSpecRole) missingNotices.push("产品/需求席位（当前范围尚无匹配角色）");
  if (resolved.missingQaRole) missingNotices.push(`独立只读 QA 验收席位（${qaVerifierRoleId(resolved.scope)} 尚未初始化）`);
  if (missingNotices.length > 0) {
    const warnEv = appendTimeline(room.id, {
      type: "status_change",
      actor: { kind: "system", name: "协作室" },
      text: `未装配${missingNotices.join("、")}，已先按现有席位启动；可随时在页面顶部一键补齐或添加协作者。`,
      meta: { stage: initialStage },
    }, deps.dataRoot);
    emitRoomEvent({ type: "timeline", roomId: room.id, event: warnEv });
  }

  if (input.startImmediately !== false) {
    const firstSeat = room.participants.find((p) => p.seat === initialStage) ?? room.participants[0]!;
    return deliverToSeat(room, firstSeat, room.goal, { stage: initialStage });
  }
  return room;
}

/** 将现有普通单任务一键升级为协作室，原任务无损挂为 dev 席位（保留原 worktree 与 session）。 */
export async function upgradeTaskToRoom(
  taskId: string,
  opts: { includeSpec?: boolean; includeQa?: boolean; qaRoleId?: string; specRoleId?: string; autoShipAfterQa?: boolean } = {},
): Promise<Room> {
  const existing = findRoomBySourceTaskId(taskId, deps.dataRoot) || findRoomByTaskId(taskId, deps.dataRoot);
  if (existing) return existing;
  const task = deps.tasks().find((t) => t.id === taskId);
  if (!task) throw new Error(`找不到任务 ${taskId}`);
  if (task.workflowAttemptId) throw new Error("研发工作流任务已归属协作室");
  const scope = (task.roleScope ?? "") as Scope;
  const resolved = resolveRoomSeats({
    scope,
    repoDir: task.projectDir,
    devRoleId: task.roleId,
    specRoleId: opts.specRoleId,
    qaRoleId: opts.qaRoleId,
    includeSpec: opts.includeSpec ?? false,
    includeQa: opts.includeQa !== false,
    roles: deps.roles(),
  });

  const devRole = deps.roles().find((r) => r.id === task.roleId);
  const participants = resolved.participants.map((p) => ({ ...p }));
  let devP = participants.find((p) => p.seat === "dev");
  if (!devP) {
    devP = {
      seat: "dev",
      roleId: task.roleId || "dev",
      roleName: task.roleName || devRole?.name || task.project,
      ...(devRole?.color ? { color: devRole.color } : {}),
      mode: "rw",
      status: task.status === "running" ? "running" : "done",
    };
    participants.unshift(devP);
  }
  const head = await deps.gitHead(task.cwd, task.startHead);
  devP.taskId = task.id;
  devP.sessionId = deps.sessionOf(task.id)?.id;
  devP.branch = head?.branch || task.branch;
  devP.worktreeDir = task.cwd;
  devP.commitSha = head?.sha;
  devP.status = task.status === "running" ? "running" : "done";

  const now = new Date().toISOString();
  const cap = detectRepoDeliveryCapability(task.projectDir);
  const hasQa = participants.some((p) => p.seat === "qa");
  const room: Room = {
    id: newRoomId(),
    title: (task.title || task.task || task.project).replace(/\s+/g, " ").trim().slice(0, 80),
    goal: task.task,
    scope,
    project: task.project,
    repoDir: task.projectDir,
    stage: "dev",
    status: task.status === "running" ? "running" : "waiting_human",
    deliveryPolicy: "gated",
    autoShipAfterQa: Boolean(opts.autoShipAfterQa && cap.hasStageShip && hasQa),
    participants,
    activeSeat: task.status === "running" ? "dev" : null,
    activeRoleId: devP.roleId,
    activeTaskId: task.id,
    budget: {
      autoHops: 0,
      maxAutoHops: DEFAULT_MAX_AUTO_HOPS,
      rejectLoops: 0,
      maxRejectLoops: DEFAULT_MAX_REJECT_LOOPS,
    },
    channels: [{ kind: "ownward-web" }],
    createdAt: now,
    updatedAt: now,
    createdBy: "upgrade",
    sourceTaskId: task.id,
  };

  saveRoom(room, deps.dataRoot);
  writeBlackboardMarkdown(room.id, "brief", `# ${room.title}\n\n${room.goal}\n`, deps.dataRoot);
  if (head) {
    writeDevHandoff(room.id, {
      branch: head.branch || task.branch || "",
      commitSha: head.sha,
      baseSha: head.baseSha ?? task.startHead,
      ...(head.aheadCount !== undefined ? { aheadCount: head.aheadCount } : {}),
      summary: `由单任务 ${task.id} 升级接入协作室`,
      changedFiles: head.changedFiles,
      diffStat: head.diffStat,
      dirtyCount: head.dirty,
      updatedAt: now,
      byRoleId: devP.roleId,
      taskId: task.id,
    }, deps.dataRoot);
  }
  const ev = appendTimeline(room.id, {
    type: "status_change",
    actor: { kind: "system", name: "协作室" },
    text: `已由任务 ${task.id} 升级为协作室（保留原工作区 ${task.branch || task.cwd}），可直接 @验收 或挂出交付放行卡。`,
    meta: { taskId: task.id, branch: devP.branch, commitSha: head?.sha, stage: "dev" },
  }, deps.dataRoot);
  emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });
  return room;
}

/** 仅解析人类消息中的显式 @ 指向（绝不对 Agent 回复正文解析 @）。 */
export function resolveHumanMentionTarget(
  room: Room,
  text: string,
  explicit?: { targetSeat?: RoomSeat; targetRoleId?: string; mentions?: string[] },
): { seat?: RoomParticipant; addGuestRole?: Role } {
  if (explicit?.targetRoleId) {
    const found = room.participants.find((p) => p.roleId === explicit.targetRoleId);
    if (found) return { seat: found };
    const role = deps.roles().find((r) => r.status === "active" && r.id === explicit.targetRoleId && r.scope === room.scope);
    if (role) return { addGuestRole: role };
  }
  if (explicit?.targetSeat) {
    const found = room.participants.find((p) => p.seat === explicit.targetSeat);
    if (found) return { seat: found };
  }
  const tokens = [
    ...(explicit?.mentions ?? []),
    ...[...text.matchAll(/@([^\s@，。,；;：:！？!?]+)/g)].map((m) => m[1]!.trim()),
  ].filter(Boolean);

  for (const raw of tokens) {
    const lower = raw.toLowerCase();
    if (lower === "spec" || raw === "产品" || raw === "需求" || raw === "产品经理") {
      const s = room.participants.find((p) => p.seat === "spec");
      if (s) return { seat: s };
    }
    if (lower === "dev" || raw === "研发" || raw === "开发") {
      const s = room.participants.find((p) => p.seat === "dev");
      if (s) return { seat: s };
    }
    if (lower === "qa" || raw === "验收" || raw === "测试" || raw === "独立验收") {
      const s = room.participants.find((p) => p.seat === "qa");
      if (s) return { seat: s };
    }
    const byParticipant = room.participants.find((p) => p.roleId.toLowerCase() === lower || p.roleName.toLowerCase() === lower);
    if (byParticipant) return { seat: byParticipant };
    const sameScopeRole = deps.roles().find(
      (r) => r.status === "active" && r.scope === room.scope && (r.id.toLowerCase() === lower || r.name.toLowerCase() === lower),
    );
    if (sameScopeRole) return { addGuestRole: sameScopeRole };
  }

  // 无显式 @：按当前阶段默认席位
  const byStage = room.participants.find((p) =>
    (room.stage === "spec" && p.seat === "spec")
    || ((room.stage === "dev" || room.stage === "deliver") && p.seat === "dev")
    || (room.stage === "verify" && p.seat === "qa"),
  );
  if (byStage) return { seat: byStage };
  const byActive = room.activeSeat ? room.participants.find((p) => p.seat === room.activeSeat) : undefined;
  return { seat: byActive ?? room.participants[0] };
}

/** 通道无关入站总入口：Web 输入框、未来飞书群消息统一进这里。 */
export async function ingestRoomEvent(roomId: string, inbound: RoomInboundEvent): Promise<{ room: Room; event?: unknown }> {
  let room = getRoom(roomId, deps.dataRoot);
  if (!room) throw new Error(`找不到协作室 ${roomId}`);
  if (room.workflowId) throw new Error("请从研发工作流处理当前节点");
  const text = (inbound.text || "").trim();
  if (!text) throw new Error("消息内容不能为空");
  if (room.archived) {
    room = updateRoom(room.id, (r) => { delete r.archived; delete r.archivedAt; }, deps.dataRoot);
    const { syncMainCardsForTasks, taskIdsOfRoom } = await import("../archive-sync.ts");
    await syncMainCardsForTasks(taskIdsOfRoom(room), false, deps.dataRoot).catch(() => {});
  }

  const resolved = resolveHumanMentionTarget(room, text, {
    targetSeat: inbound.targetSeat,
    targetRoleId: inbound.targetRoleId,
    mentions: inbound.mentions,
  });

  let target = resolved.seat;
  if (!target && resolved.addGuestRole) {
    const gr = resolved.addGuestRole;
    const guest: RoomParticipant = {
      seat: "guest",
      roleId: gr.id,
      roleName: gr.name,
      ...(gr.color ? { color: gr.color } : {}),
      mode: "ro",
      status: "idle",
    };
    room = updateRoom(room.id, (r) => { r.participants.push(guest); }, deps.dataRoot);
    target = room.participants.find((p) => p.roleId === gr.id)!;
  }

  const ev = appendTimeline(room.id, {
    type: "human",
    actor: { kind: "human", name: inbound.actor.name || "你" },
    text,
    meta: {
      ...(target ? { toSeat: target.seat, toRoleId: target.roleId, toRoleName: target.roleName } : {}),
      via: inbound.via,
    },
  }, deps.dataRoot);
  emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });

  if (!target) return { room, event: ev };
  const stageForSeat: RoomStage | undefined =
    target.seat === "spec" ? "spec" : target.seat === "dev" ? "dev" : target.seat === "qa" ? "verify" : undefined;
  // 若人手动点名发话，且之前被熔断，重新恢复等待执行
  if (room.status === "halted" || room.status === "paused") {
    room = updateRoom(room.id, (r) => { r.status = "open"; }, deps.dataRoot);
  }
  const updated = await deliverToSeat(room, target, text, { stage: stageForSeat });
  return { room: updated, event: ev };
}

/** Agent 显式更新黑板并在时间线留档（严格校验席位写权限）。 */
export function postRoleUpdate(
  roomId: string,
  callerTaskId: string,
  input: {
    summary: string;
    specMarkdown?: string;
    devHandoff?: Partial<DevHandoffArtifact>;
    qaReport?: Partial<QaReportArtifact>;
  },
): { room: Room; updatedArtifacts: string[] } {
  const room = getRoom(roomId, deps.dataRoot);
  if (!room) throw new Error(`找不到协作室 ${roomId}`);
  if (room.workflowId) throw new Error("请从研发工作流处理当前节点");
  const participant = room.participants.find((p) => p.taskId === callerTaskId);
  if (!participant) throw new Error(`当前任务 ${callerTaskId} 不是协作室 ${roomId} 的成员`);
  const summary = input.summary.trim();
  if (!summary) throw new Error("room_post 需要非空的 summary");

  const updatedArtifacts: string[] = [];
  const now = new Date().toISOString();

  if (typeof input.specMarkdown === "string" && input.specMarkdown.trim()) {
    if (participant.seat !== "spec" && participant.seat !== "dev") {
      throw new Error(`席位「${seatLabel(participant.seat)}」无权覆写 spec.md`);
    }
    writeBlackboardMarkdown(room.id, "spec", input.specMarkdown.trim(), deps.dataRoot);
    updatedArtifacts.push("spec");
  }

  if (input.devHandoff) {
    if (participant.seat !== "dev") {
      throw new Error("只有研发席位（dev）可以写入 dev-handoff.json");
    }
    const prev = readBlackboard(room.id, deps.dataRoot).devHandoff;
    const next: DevHandoffArtifact = {
      branch: input.devHandoff.branch || participant.branch || prev?.branch || "",
      commitSha: input.devHandoff.commitSha || participant.commitSha || prev?.commitSha || "",
      baseSha: input.devHandoff.baseSha || prev?.baseSha,
      summary: input.devHandoff.summary || summary,
      changedFiles: input.devHandoff.changedFiles ?? prev?.changedFiles ?? [],
      diffStat: input.devHandoff.diffStat ?? prev?.diffStat,
      dirtyCount: input.devHandoff.dirtyCount ?? prev?.dirtyCount,
      verifyCmd: input.devHandoff.verifyCmd ?? prev?.verifyCmd,
      verifyOk: input.devHandoff.verifyOk ?? prev?.verifyOk,
      verifyOutput: input.devHandoff.verifyOutput ?? prev?.verifyOutput,
      knownRisks: input.devHandoff.knownRisks ?? prev?.knownRisks,
      updatedAt: now,
      byRoleId: participant.roleId,
      taskId: callerTaskId,
    };
    writeDevHandoff(room.id, next, deps.dataRoot);
    updatedArtifacts.push("dev-handoff");
  }

  if (input.qaReport) {
    if (participant.seat !== "qa") {
      throw new Error("只有独立验收席位（qa）可以写入 qa-report.json");
    }
    const verdict = input.qaReport.verdict === "pass" || input.qaReport.verdict === "fail" || input.qaReport.verdict === "blocked"
      ? input.qaReport.verdict
      : "blocked";
    const board = readBlackboard(room.id, deps.dataRoot);
    const next: QaReportArtifact = {
      verdict,
      commitSha: input.qaReport.commitSha || board.devHandoff?.commitSha || "",
      summary: input.qaReport.summary || summary,
      checks: Array.isArray(input.qaReport.checks) ? input.qaReport.checks : [],
      rejectReasons: Array.isArray(input.qaReport.rejectReasons) ? input.qaReport.rejectReasons : [],
      updatedAt: now,
      byRoleId: participant.roleId,
      taskId: callerTaskId,
    };
    writeQaReport(room.id, next, deps.dataRoot);
    updatedArtifacts.push("qa-report");
  }

  const ev = appendTimeline(room.id, {
    type: updatedArtifacts.length ? "artifact_update" : "role_reply",
    actor: {
      kind: "role",
      roleId: participant.roleId,
      name: participant.roleName,
      seat: participant.seat,
      color: participant.color,
    },
    text: summary,
    meta: {
      taskId: callerTaskId,
      ...(updatedArtifacts[0] ? { artifact: updatedArtifacts[0] as "spec" | "dev-handoff" | "qa-report" } : {}),
      ...(input.qaReport?.verdict ? { verdict: input.qaReport.verdict } : {}),
    },
  }, deps.dataRoot);
  emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });
  if (updatedArtifacts.length) emitRoomEvent({ type: "blackboard", roomId: room.id });

  const nextRoom = updateRoom(room.id, (r) => { r.summary = summary.slice(0, 200); }, deps.dataRoot);
  return { room: nextRoom, updatedArtifacts };
}

/** 显式受控交棒：仅由 MCP `room_handoff` 或人手动按钮调用。 */
export async function handoffRole(
  roomId: string,
  callerTaskId: string | null,
  input: {
    to: RoomSeat | "deliver" | string;
    summary: string;
    intent?: string;
    humanOverride?: boolean;
  },
): Promise<{ room: Room; halted?: boolean; delivered?: boolean; msg: string }> {
  let room = getRoom(roomId, deps.dataRoot);
  if (!room) throw new Error(`找不到协作室 ${roomId}`);
  if (room.workflowId) throw new Error("请从研发工作流处理当前节点");
  const summary = input.summary.trim();
  if (!summary) throw new Error("handoff 需要非空的 summary");
  if (room.archived) {
    room = updateRoom(room.id, (r) => { delete r.archived; delete r.archivedAt; }, deps.dataRoot);
    const { syncMainCardsForTasks, taskIdsOfRoom } = await import("../archive-sync.ts");
    await syncMainCardsForTasks(taskIdsOfRoom(room), false, deps.dataRoot).catch(() => {});
  }

  const fromP = callerTaskId ? room.participants.find((p) => p.taskId === callerTaskId) : undefined;
  if (callerTaskId && !fromP) throw new Error(`当前任务 ${callerTaskId} 不是协作室 ${roomId} 的成员`);

  // 特殊目标：QA / Dev 交棒到 deliver（进入交付放行卡或自动预发布上线）
  if (input.to === "deliver") {
    const devP = room.participants.find((p) => p.seat === "dev");
    if (!devP?.taskId) throw new Error("协作室还没有研发任务，无法进入交付阶段");
    const board = readBlackboard(room.id, deps.dataRoot);
    const qaPassed = fromP?.seat === "qa" && board.qaReport?.verdict === "pass";

    // 若房间显式开启了 autoShipAfterQa 且 QA 客观通过且仓库具备 scripts/stage.sh，自动触发预发布上线
    const cap = detectRepoDeliveryCapability(room.repoDir);
    if (qaPassed && room.autoShipAfterQa && cap.hasStageShip) {
      const ev = appendTimeline(room.id, {
        type: "handoff",
        actor: fromP ? { kind: "role", roleId: fromP.roleId, name: fromP.roleName, seat: fromP.seat, color: fromP.color } : { kind: "system", name: "协作室" },
        text: `验收通过，命中房间「QA 全绿自动预发布上线」开关：${summary}`,
        meta: { fromSeat: fromP?.seat, verdict: "pass" },
      }, deps.dataRoot);
      emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });
      const res = await runDeliveryAction({
        taskId: devP.taskId,
        action: "stage-ship",
        via: "web",
        roomId: room.id,
        allowAutoShipAfterQa: true,
      });
      if (res.ok) {
        return { room: getRoom(room.id, deps.dataRoot)!, delivered: true, msg: res.msg };
      }
      // 自动预发布失败（如未提交）回落到人工放行卡
    }

    const card = await openDeliveryCard(devP.taskId, {
      roomId: room.id,
      reason: qaPassed ? `独立 QA 已验收通过（${board.qaReport?.commitSha?.slice(0, 8) || devP.branch || ""}），请一键选择发布方式。` : summary,
      summary,
    });
    if (!card.ok) throw new Error((card as { ok: false; msg: string }).msg);
    const updated = updateRoom(room.id, (r) => {
      r.stage = "deliver";
      r.status = "ready_to_deliver";
      r.activeSeat = null;
      r.summary = summary.slice(0, 200);
      for (const p of r.participants) if (p.status === "running") p.status = "done";
    }, deps.dataRoot);
    emitRoomEvent({ type: "delivery_card", roomId: room.id, stage: updated.stage, status: updated.status, summary });
    return { room: updated, delivered: true, msg: `已进入交付放行阶段并挂出交付动作卡（${card.actionId}）` };
  }

  // 查找目标席位（同 scope 角色也可按 roleId 临时拉为 guest）
  let targetP = room.participants.find((p) => p.seat === input.to || p.roleId === input.to);
  if (!targetP) {
    const role = deps.roles().find((r) => r.status === "active" && r.id === input.to);
    if (role) {
      if (role.scope !== room.scope) {
        throw new Error(`禁止跨范围交棒：角色「${role.name}」属于 ${role.scope || "默认"}，协作室属于 ${room.scope || "默认"}`);
      }
      const guest: RoomParticipant = {
        seat: "guest",
        roleId: role.id,
        roleName: role.name,
        ...(role.color ? { color: role.color } : {}),
        mode: "ro",
        status: "idle",
      };
      room = updateRoom(room.id, (r) => { r.participants.push(guest); }, deps.dataRoot);
      targetP = room.participants.find((p) => p.roleId === role.id)!;
    }
  }
  if (!targetP) {
    if (input.to === "qa") {
      throw new Error(`协作室尚未配置独立 QA 验收角色（可在房间内一键初始化 ${qaVerifierRoleId(room.scope)}）`);
    }
    throw new Error(`找不到目标席位或同范围角色：${input.to}`);
  }

  // 非人工手动覆盖时，执行自动流转熔断校验
  const isReject = fromP?.seat === "qa" && targetP.seat === "dev";
  if (!input.humanOverride) {
    const nextHops = room.budget.autoHops + 1;
    const nextRejects = room.budget.rejectLoops + (isReject ? 1 : 0);
    if (nextHops > room.budget.maxAutoHops || nextRejects > room.budget.maxRejectLoops) {
      const reason = nextRejects > room.budget.maxRejectLoops
        ? `QA 打回研发已达上限（${room.budget.rejectLoops}/${room.budget.maxRejectLoops} 轮），自动熔断并交给你裁决。最新反馈：${summary}`
        : `协作室自动接力已达上限（${room.budget.autoHops}/${room.budget.maxAutoHops} 跳），自动熔断并交给你裁决。最新说明：${summary}`;
      const haltedRoom = updateRoom(room.id, (r) => {
        r.status = "halted";
        r.activeSeat = null;
        r.lastError = reason;
        for (const p of r.participants) if (p.status === "running") p.status = "done";
      }, deps.dataRoot);
      const haltEv = appendTimeline(room.id, {
        type: "system_halt",
        actor: { kind: "system", name: "熔断保护" },
        text: reason,
        meta: { fromSeat: fromP?.seat, toSeat: targetP.seat, status: "halted" },
      }, deps.dataRoot);
      emitRoomEvent({ type: "timeline", roomId: room.id, event: haltEv });
      const anchor = callerTaskId || room.activeTaskId || room.participants.find((p) => p.taskId)?.taskId || room.id;
      openRoomHaltCard(room.id, anchor, reason);
      if (deps.dataRoot === DATA) {
        deps.notifyRoom?.({
          roomId: room.id,
          taskId: callerTaskId || room.activeTaskId || undefined,
          level: "act",
          key: `room-halt:${room.id}:${room.budget.autoHops}`,
          text: `⚠️ 协作室已熔断 · ${room.title}\n${reason.slice(0, 180)}`,
        });
      }
      return { room: haltedRoom, halted: true, msg: reason };
    }
  }

  // Dev → QA 前，自动采集客观 Git HEAD/branch/diffStat 写入 dev-handoff.json，确保 QA 拿到精确 commitSha
  if (targetP.seat === "qa") {
    const devP = room.participants.find((p) => p.seat === "dev");
    if (devP?.worktreeDir) {
      const devTask = devP.taskId ? deps.tasks().find((t) => t.id === devP.taskId) : undefined;
      const prev = readBlackboard(room.id, deps.dataRoot).devHandoff;
      const baseSha = devTask?.startHead || prev?.baseSha;
      const head = await deps.gitHead(devP.worktreeDir, baseSha);
      if (head) {
        if (head.dirty > 0 && !input.humanOverride) {
          throw new Error(`研发工作区还有 ${head.dirty} 个未提交文件，请先 git commit 再交棒给独立 QA 验收`);
        }
        writeDevHandoff(room.id, {
          branch: head.branch || devP.branch || prev?.branch || "",
          commitSha: head.sha,
          baseSha: head.baseSha ?? baseSha,
          ...(head.aheadCount !== undefined ? { aheadCount: head.aheadCount } : {}),
          summary: prev?.summary || summary,
          changedFiles: head.changedFiles.length ? head.changedFiles : (head.aheadCount === 0 ? [] : (prev?.changedFiles ?? [])),
          diffStat: head.diffStat || (head.aheadCount === 0 ? "" : prev?.diffStat),
          dirtyCount: head.dirty,
          verifyCmd: prev?.verifyCmd,
          verifyOk: prev?.verifyOk,
          verifyOutput: prev?.verifyOutput,
          knownRisks: prev?.knownRisks,
          updatedAt: new Date().toISOString(),
          byRoleId: devP.roleId,
          taskId: devP.taskId,
        }, deps.dataRoot);
        room = updateRoom(room.id, (r) => {
          const dp = r.participants.find((p) => p.seat === "dev");
          if (dp) { dp.commitSha = head.sha; if (head.branch) dp.branch = head.branch; }
        }, deps.dataRoot);
      }
    }
  }

  // QA 打回 Dev：写一条 Notice 进 Dev 原会话，保证复用原 worktree 时模型第一时间看到打回点
  if (isReject && targetP.taskId) {
    deps.recordNotice({
      taskId: targetP.taskId,
      kind: "note",
      source: "web",
      text: `独立 QA 在 ${noticeTime(Date.now())} 打回本轮改动（协作室 ${room.id}）：${summary}`,
    }, deps.dataRoot);
  }

  // 先标记交棒方本轮结束、更新预算，再唤醒目标席位
  room = updateRoom(room.id, (r) => {
    if (!input.humanOverride) {
      r.budget.autoHops += 1;
      if (isReject) r.budget.rejectLoops += 1;
    }
    if (fromP) {
      const fp = r.participants.find((p) => p.seat === fromP.seat && p.roleId === fromP.roleId);
      if (fp) fp.status = "done";
    }
    r.activeSeat = null;
  }, deps.dataRoot);

  const handoffEv = appendTimeline(room.id, {
    type: "handoff",
    actor: fromP
      ? { kind: "role", roleId: fromP.roleId, name: fromP.roleName, seat: fromP.seat, color: fromP.color }
      : { kind: "human", name: "你" },
    text: `${isReject ? "验收打回" : "交棒"} → @${targetP.roleName}（${seatLabel(targetP.seat)}）：${summary}`,
    meta: {
      fromSeat: fromP?.seat,
      toSeat: targetP.seat,
      toRoleId: targetP.roleId,
      toRoleName: targetP.roleName,
      ...(isReject ? { verdict: "fail" } : {}),
    },
  }, deps.dataRoot);
  emitRoomEvent({ type: "timeline", roomId: room.id, event: handoffEv });

  const nextStage: RoomStage =
    targetP.seat === "spec" ? "spec" : targetP.seat === "dev" ? "dev" : targetP.seat === "qa" ? "verify" : room.stage;
  const freshTarget = room.participants.find((p) => p.seat === targetP!.seat && p.roleId === targetP!.roleId)!;
  const started = await deliverToSeat(room, freshTarget, `${input.intent ? `[${input.intent}] ` : ""}${summary}`, { stage: nextStage });
  return { room: started, msg: `已交棒给 ${targetP.roleName}（${seatLabel(targetP.seat)}）` };
}

/** Agent 挂起并推送结构化决策卡给人类（立刻停止自动接力）。 */
export async function requestRoomDecision(
  roomId: string,
  callerTaskId: string,
  input: { kind: "approve_plan" | "deliver_branch" | "ask_qa" | "custom"; summary: string; options?: string[] },
): Promise<{ room: Room; actionId: string }> {
  const room = getRoom(roomId, deps.dataRoot);
  if (!room) throw new Error(`找不到协作室 ${roomId}`);
  if (room.workflowId) throw new Error("请从研发工作流处理当前节点");
  const fromP = room.participants.find((p) => p.taskId === callerTaskId);
  if (!fromP) throw new Error(`当前任务 ${callerTaskId} 不是协作室 ${roomId} 的成员`);

  let actionId = "";
  if (input.kind === "deliver_branch") {
    const devP = room.participants.find((p) => p.seat === "dev");
    const r = await openDeliveryCard(devP?.taskId || callerTaskId, { roomId: room.id, reason: input.summary });
    if (!r.ok) throw new Error((r as { ok: false; msg: string }).msg);
    actionId = r.actionId;
  } else if (input.kind === "approve_plan") {
    actionId = openRoomPlanCard(room.id, callerTaskId, input.summary);
  } else if (input.kind === "ask_qa") {
    actionId = openRoomQaCard(room.id, callerTaskId, input.summary);
  } else {
    const opts = (input.options ?? []).map((x) => x.trim()).filter(Boolean).slice(0, 5);
    if (!opts.length) throw new Error("custom 决策卡必须提供至少 1 个选项");
    const { openAction } = await import("../actions.ts");
    actionId = `room-choice:${room.id}:${Date.now().toString(36)}`;
    openAction({
      id: actionId,
      kind: "decide",
      source: "room",
      title: `${room.title}：待你拍板`,
      reason: input.summary,
      ref: { task_id: callerTaskId, note: `room:${room.id}` },
      options: opts,
    });
  }

  const nextRoom = updateRoom(room.id, (r) => {
    r.status = input.kind === "deliver_branch" ? "ready_to_deliver" : "waiting_human";
    if (input.kind === "deliver_branch") r.stage = "deliver";
    r.activeSeat = null;
    for (const p of r.participants) if (p.taskId === callerTaskId) p.status = "done";
  }, deps.dataRoot);
  const ev = appendTimeline(room.id, {
    type: "delivery_card",
    actor: { kind: "role", roleId: fromP.roleId, name: fromP.roleName, seat: fromP.seat, color: fromP.color },
    text: `已挂出待拍板卡：${input.summary}`,
    meta: { taskId: callerTaskId, actionId },
  }, deps.dataRoot);
  emitRoomEvent({ type: "delivery_card", roomId: room.id, event: ev, stage: nextRoom.stage, status: nextRoom.status });
  if (deps.dataRoot === DATA && input.kind !== "deliver_branch") {
    deps.notifyRoom?.({
      roomId: room.id,
      taskId: callerTaskId,
      level: "fyi",
      key: `room-decision:${actionId}`,
      text: `🗳 协作室待拍板 · ${room.title}\n${input.summary.slice(0, 180)}`,
    });
  }
  return { room: nextRoom, actionId };
}

/** 供 choice-handlers.ts 回调：人在请求坞点完协作室决策卡后的确定性动作。 */
export async function handleRoomDecisionChoice(
  roomId: string,
  kind: "plan" | "qa" | "halt",
  option: string,
): Promise<{ ok: boolean; msg: string }> {
  if (!isRoomsLabEnabled()) return { ok: false, msg: labDisabledMessage("rooms") };
  const room = getRoom(roomId, deps.dataRoot);
  if (!room) return { ok: false, msg: `协作室 ${roomId} 不存在` };

  if (kind === "plan") {
    if (option === "批准并转研发开工") {
      const r = await handoffRole(roomId, null, { to: "dev", summary: "用户已批准需求与验收清单（spec.md），请按 spec 开展开发与自测。", humanOverride: true });
      return { ok: true, msg: r.msg };
    }
    if (option === "继续调整需求") {
      updateRoom(roomId, (r) => { r.status = "waiting_human"; r.stage = "spec"; }, deps.dataRoot);
      return { ok: true, msg: "已停留在需求阶段，请直接在协作室补充修改要求" };
    }
    updateRoom(roomId, (r) => { r.status = "paused"; }, deps.dataRoot);
    return { ok: true, msg: "已暂缓该协作室" };
  }

  if (kind === "qa") {
    if (option === "交独立 QA 验收") {
      const r = await handoffRole(roomId, null, { to: "qa", summary: "用户指示进入独立 QA 验收。", humanOverride: true });
      return { ok: true, msg: r.msg };
    }
    if (option === "跳过验收直接交付") {
      const r = await handoffRole(roomId, null, { to: "deliver", summary: "用户选择跳过独立验收，直接挂出交付放行卡。", humanOverride: true });
      return { ok: true, msg: r.msg };
    }
    updateRoom(roomId, (r) => { r.status = "waiting_human"; r.stage = "dev"; }, deps.dataRoot);
    return { ok: true, msg: "已回到研发阶段，可继续补充改动要求" };
  }

  // halt
  if (option === "放行继续 1 轮") {
    updateRoom(roomId, (r) => {
      r.budget.maxAutoHops = Math.max(r.budget.maxAutoHops, r.budget.autoHops + 2);
      r.budget.maxRejectLoops = Math.max(r.budget.maxRejectLoops, r.budget.rejectLoops + 1);
      r.status = "waiting_human";
      r.lastError = undefined;
    }, deps.dataRoot);
    appendTimeline(roomId, {
      type: "status_change",
      actor: { kind: "human", name: "你" },
      text: "已放宽熔断额度（+2 跳 / +1 次打回），可继续在协作室推进。",
    }, deps.dataRoot);
    return { ok: true, msg: "已放宽额度，协作室恢复可流转状态" };
  }
  updateRoom(roomId, (r) => { r.status = "paused"; }, deps.dataRoot);
  return { ok: true, msg: "已暂停自动流转，交由你手动介入" };
}

export function updateRoomSettings(
  roomId: string,
  patch: { autoShipAfterQa?: boolean; archived?: boolean; status?: Room["status"]; addRoleId?: string; addSeat?: RoomSeat; ensureQa?: boolean },
  dataRoot = deps.dataRoot,
): Room {
  const cur = getRoom(roomId, dataRoot);
  if (!cur) throw new Error(`找不到协作室 ${roomId}`);
  if (cur.workflowId && (patch.autoShipAfterQa !== undefined || patch.status || patch.addRoleId || patch.ensureQa)) {
    throw new Error("请从研发工作流调整节点");
  }
  const cap = detectRepoDeliveryCapability(cur.repoDir);

  let ensuredQaRole: Role | undefined;
  if (patch.ensureQa) {
    const qaId = qaVerifierRoleId(cur.scope);
    ensuredQaRole = deps.roles().find((x) => x.status === "active" && x.id === qaId);
    if (!ensuredQaRole) {
      const setup = applyRoomRolePresetSetup({ ensureQaScopes: [cur.scope] });
      if (setup.errors.length > 0) throw new Error(`初始化 QA 角色失败：${setup.errors.join("；")}`);
      ensuredQaRole = deps.roles().find((x) => x.status === "active" && x.id === qaId);
    }
    if (!ensuredQaRole) throw new Error(`初始化 QA 角色 ${qaId} 后未找到该角色`);
  }

  const archiveOnly = patch.archived !== undefined
    && patch.autoShipAfterQa === undefined
    && patch.status === undefined
    && !patch.addRoleId
    && !patch.ensureQa;

  const next = updateRoom(roomId, (r) => {
    if (ensuredQaRole && !r.participants.some((p) => p.seat === "qa" || p.roleId === ensuredQaRole!.id)) {
      r.participants.push({
        seat: "qa",
        roleId: ensuredQaRole.id,
        roleName: ensuredQaRole.name,
        ...(ensuredQaRole.color ? { color: ensuredQaRole.color } : {}),
        mode: "ro",
        status: "idle",
      });
    }
    if (patch.addRoleId) {
      const role = deps.roles().find((x) => x.status === "active" && x.id === patch.addRoleId);
      if (!role) throw new Error(`角色 ${patch.addRoleId} 不存在或已归档`);
      if (role.scope !== r.scope) throw new Error("禁止跨 work/private 范围添加协作成员");
      if (!r.participants.some((p) => p.roleId === role.id)) {
        const seat: RoomSeat = patch.addSeat && patch.addSeat !== "dev" ? patch.addSeat : "guest";
        r.participants.push({
          seat,
          roleId: role.id,
          roleName: role.name,
          ...(role.color ? { color: role.color } : {}),
          mode: "ro",
          status: "idle",
        });
      }
    }
    if (patch.autoShipAfterQa !== undefined) {
      if (patch.autoShipAfterQa && !cap.hasStageShip) {
        throw new Error("当前仓库未配置 scripts/stage.sh，不能开启「QA 通过后自动预发布上线」");
      }
      if (patch.autoShipAfterQa && !r.participants.some((p) => p.seat === "qa")) {
        throw new Error("协作室尚未装配独立 QA 验收席位，不能开启「QA 通过后自动预发布上线」");
      }
      r.autoShipAfterQa = patch.autoShipAfterQa;
    }
    if (patch.archived !== undefined) {
      if (patch.archived) {
        r.archived = true;
        r.archivedAt = new Date().toISOString();
      } else {
        delete r.archived;
        delete r.archivedAt;
      }
    }
    if (patch.status && ["open", "paused", "done", "waiting_human"].includes(patch.status)) {
      r.status = patch.status;
      if (patch.status === "done") {
        r.stage = "done";
        r.activeSeat = null;
      } else if (r.stage === "done") {
        r.stage = r.participants.some((p) => p.seat === "dev") ? "dev" : "spec";
      }
    }
  }, dataRoot, { preserveUpdatedAt: archiveOnly });
  if (ensuredQaRole) {
    const ev = appendTimeline(next.id, {
      type: "status_change",
      actor: { kind: "system", name: "协作室" },
      text: `已补齐独立验收席位：${ensuredQaRole.name}（只读）。`,
      meta: { toSeat: "qa", toRoleId: ensuredQaRole.id, toRoleName: ensuredQaRole.name },
    }, dataRoot);
    emitRoomEvent({ type: "timeline", roomId: next.id, event: ev });
  }
  emitRoomEvent({ type: "status", roomId: next.id, stage: next.stage, status: next.status });
  return next;
}

/** 统一协作室归档/恢复入口（保留原 updatedAt，不误触发未读与时间跳变） */
export function setRoomArchived(roomId: string, archived: boolean, dataRoot = deps.dataRoot): Room | null {
  if (!getRoom(roomId, dataRoot)) return null;
  return updateRoomSettings(roomId, { archived }, dataRoot);
}

const MAX_TIMELINE_REPORT = 4000;

/** 终端唤醒巡检：挂载在 daemon.ts onRunnerTurnTerminal，捕获已完成席位回报并推进状态。
 *  注意：即使 room.status 已因 request_delivery 切到 ready_to_deliver，只要仍有 participant.status === "running"，
 *  仍须等其底层命令到达终态后补写最终答复、刷新黑板 dev-handoff 并将席位收口为 done（但保留 ready_to_deliver 状态）。 */
export async function sweepRoomTurns(): Promise<number> {
  let touched = 0;
  for (const room of listRooms({ dataRoot: deps.dataRoot })) {
    if (room.workflowId) continue;
    const runningSeats = room.participants.filter((p) => p.status === "running" && !!p.taskId);
    if (!runningSeats.length) continue;

    for (const seat of runningSeats) {
      if (!seat.taskId) continue;
      const sessionId = seat.sessionId || deps.sessionOf(seat.taskId)?.id;
      if (!sessionId) continue;
      const cmds = deps.commands(sessionId);
      const cmd = seat.lastCommandId ? cmds.find((c) => c.commandId === seat.lastCommandId) : cmds.at(-1);
      if (!cmd || !cmd.terminal) continue;

      touched++;
      let ok = !cmd.errorCode && cmd.disposition !== "rejected";
      let report = "";
      try {
        const rep = await deps.commandReport(seat.taskId, cmd);
        ok = rep.ok;
        report = rep.report.trim();
      } catch { /* 容错 */ }

      // 若该轮模型没自己调 room_post，自动把最终答复写入时间线（只认 role_reply/artifact_update，不被 delivery_card 误判）
      const timeline = readTimeline(room.id, { limit: 25, dataRoot: deps.dataRoot });
      const alreadyPosted = timeline.some(
        (e) =>
          (e.type === "role_reply" || e.type === "artifact_update")
          && e.actor.kind === "role"
          && e.meta?.taskId === seat.taskId
          && e.ts >= (seat.lastTurnAt || ""),
      );
      if (!alreadyPosted) {
        const truncated = report.length > MAX_TIMELINE_REPORT;
        const body = report
          ? (truncated ? `${report.slice(0, MAX_TIMELINE_REPORT).trimEnd()}\n\n…（回复较长，已节选前 ${MAX_TIMELINE_REPORT} 字）` : report)
          : (ok ? "本轮已完成，等待下一步指令。" : `本轮执行异常结束（${cmd.errorCode || cmd.disposition || "failed"}）。`);
        const ev = appendTimeline(room.id, {
          type: "role_reply",
          actor: { kind: "role", roleId: seat.roleId, name: seat.roleName, seat: seat.seat, color: seat.color },
          text: body,
          meta: { taskId: seat.taskId, commandId: cmd.commandId, ...(truncated ? { truncated: true } : {}) },
        }, deps.dataRoot);
        emitRoomEvent({ type: "timeline", roomId: room.id, event: ev });
      }

      // dev 结束时按任务基线刷新 git 状态到 dev-handoff.json（零提交时不误报 master 前一条提交）
      let latestCommitSha: string | undefined;
      let latestBranch: string | undefined;
      if (seat.seat === "dev" && seat.worktreeDir) {
        const devTask = deps.tasks().find((t) => t.id === seat.taskId);
        const prev = readBlackboard(room.id, deps.dataRoot).devHandoff;
        const baseSha = devTask?.startHead || prev?.baseSha;
        const head = await deps.gitHead(seat.worktreeDir, baseSha);
        if (head) {
          latestCommitSha = head.sha;
          latestBranch = head.branch || seat.branch || prev?.branch || "";
          writeDevHandoff(room.id, {
            branch: latestBranch,
            commitSha: head.sha,
            baseSha: head.baseSha ?? baseSha,
            ...(head.aheadCount !== undefined ? { aheadCount: head.aheadCount } : {}),
            summary: prev?.summary || report.slice(0, 300) || "本轮工作完成",
            changedFiles: head.changedFiles.length ? head.changedFiles : (head.aheadCount === 0 ? [] : (prev?.changedFiles ?? [])),
            diffStat: head.diffStat || (head.aheadCount === 0 ? "" : prev?.diffStat),
            dirtyCount: head.dirty,
            verifyCmd: prev?.verifyCmd,
            verifyOk: prev?.verifyOk,
            verifyOutput: prev?.verifyOutput,
            knownRisks: prev?.knownRisks,
            updatedAt: new Date().toISOString(),
            byRoleId: seat.roleId,
            taskId: seat.taskId,
          }, deps.dataRoot);
          emitRoomEvent({ type: "blackboard", roomId: room.id });
        }
      }

      // 重新读取房间：若模型中途通过 room_handoff 把同一席位发起了新命令，不覆盖新命令状态；
      // 若 room.status 仍是 running，则收口为 waiting_human；若已因 request_delivery 切为 ready_to_deliver，保留之但仍清席位 running 态。
      const latest = getRoom(room.id, deps.dataRoot);
      if (!latest) continue;
      const freshP = latest.participants.find((x) => x.seat === seat.seat && x.roleId === seat.roleId);
      if (!freshP || freshP.status !== "running") continue;
      if (freshP.lastCommandId && seat.lastCommandId && freshP.lastCommandId !== seat.lastCommandId) continue;

      const updated = updateRoom(room.id, (r) => {
        const p = r.participants.find((x) => x.seat === seat.seat && x.roleId === seat.roleId);
        if (p) {
          p.status = ok ? "done" : "failed";
          if (latestCommitSha) p.commitSha = latestCommitSha;
          if (latestBranch) p.branch = latestBranch;
        }
        const isCurrentActive = r.activeSeat === seat.seat && (!r.activeTaskId || r.activeTaskId === seat.taskId);
        if (isCurrentActive) {
          r.activeSeat = null;
        }
        if (r.status === "running" && isCurrentActive) {
          r.status = "waiting_human";
          if (!ok) r.lastError = `席位「${seat.roleName}」本轮执行异常结束`;
        }
        if (report && (!r.summary || r.status === "waiting_human")) {
          r.summary = report.slice(0, 180);
        }
      }, deps.dataRoot);
      emitRoomEvent({ type: "status", roomId: updated.id, stage: updated.stage, status: updated.status });
      if (deps.dataRoot === DATA && updated.status === "waiting_human") {
        deps.notifyRoom?.({
          roomId: updated.id,
          taskId: seat.taskId,
          level: ok ? "fyi" : "act",
          key: `room-turn:${updated.id}:${cmd.commandId}`,
          text: `${ok ? "💬" : "⚠️"} 协作室 · ${updated.title}（${seat.roleName}）\n${(report || (ok ? "本轮已完成，等待你的指示。" : "本轮执行异常结束")).slice(0, 180)}`,
        });
      }
    }
  }
  return touched;
}

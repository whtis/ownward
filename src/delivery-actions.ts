// 统一交付动作卡与一键发布执行器：
// - 同时服务「普通单任务」与「多角色协作室（Room）」，彻底消灭「钻进 session 敲上线/提 PR」的高频摩擦；
// - 所有高风险交付动作（开 PR / 推送 / 预发布 / 预发布上线）严格受 HUMAN_VIA（web / lark / mobile）人机门保护，
//   api / vertical 来源一律 403（AGENTS.md 红线 4）；
// - 卡片通过 actions.ts openAction(kind: "decide", options, ref: { task_id }) 落盘，由 kernel/approval/signoff.ts 自动桥接进请求坞。
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { openAction } from "./actions.ts";
import { loadTasks, type WorkTask } from "./dispatch.ts";
import { writeFileAtomic } from "./fs-durable.ts";
import { HUMAN_VIA } from "./breaker-actions.ts";
import { noticeTime, recordNotice, type NoticeSource } from "./kernel/approval/notices.ts";
import { repoAct, repoStatus, type RepoStatus } from "./repo-panel.ts";
import { detectRepoDeliveryCapability } from "./rooms/presets.ts";
import { appendTimeline, findRoomByTaskId, getRoom, updateRoom } from "./rooms/store.ts";
import type { DeliveryActionKind, DeliveryJob, RepoDeliveryCapability } from "./rooms/types.ts";
import { DATA, ensureDir, log } from "./util.ts";

export const DELIVER_OPTS_STAGE = ["预发布并上线", "仅放预发布", "提交并开 PR", "暂不发布"] as const;
export const DELIVER_OPTS_GIT = ["提交并开 PR", "仅推送分支", "暂不发布"] as const;
export const ROOM_PLAN_OPTS = ["批准并转研发开工", "继续调整需求", "暂缓"] as const;
export const ROOM_QA_OPTS = ["交独立 QA 验收", "跳过验收直接交付", "继续修改"] as const;
export const ROOM_HALT_OPTS = ["放行继续 1 轮", "暂停交给我处理"] as const;

export const deliveryActionId = (taskId: string) => `deliver:${taskId}`;
export const roomPlanActionId = (roomId: string) => `room-plan:${roomId}`;
export const roomQaActionId = (roomId: string) => `room-qa:${roomId}`;
export const roomHaltActionId = (roomId: string) => `room-halt:${roomId}`;

const JOBS_CAP = 200;

function jobsFile(dataRoot = DATA): string {
  return join(dataRoot, "rooms", "delivery-jobs.json");
}

export function listDeliveryJobs(filter: { taskId?: string; roomId?: string; dataRoot?: string } = {}): DeliveryJob[] {
  const f = jobsFile(filter.dataRoot ?? DATA);
  if (!existsSync(f)) return [];
  let list: DeliveryJob[] = [];
  try {
    const parsed = JSON.parse(readFileSync(f, "utf8"));
    if (Array.isArray(parsed)) list = parsed as DeliveryJob[];
  } catch {
    return [];
  }
  return list
    .filter((j) => (!filter.taskId || j.taskId === filter.taskId) && (!filter.roomId || j.roomId === filter.roomId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function saveDeliveryJob(job: DeliveryJob, dataRoot = DATA): DeliveryJob {
  const f = jobsFile(dataRoot);
  ensureDir(join(dataRoot, "rooms"));
  const cur = listDeliveryJobs({ dataRoot });
  const idx = cur.findIndex((x) => x.id === job.id);
  if (idx >= 0) cur[idx] = job;
  else cur.unshift(job);
  writeFileAtomic(f, JSON.stringify(cur.slice(0, JOBS_CAP), null, 2));
  return job;
}

export interface DeliveryDeps {
  dataRoot: string;
  task: (id: string) => WorkTask | undefined;
  repoStatus: (taskId: string) => Promise<RepoStatus>;
  repoAct: (taskId: string, action: "commit" | "push" | "pr", msg?: string) => Promise<string>;
  capability: (repoDir: string) => RepoDeliveryCapability;
  spawnStage: (input: {
    projectDir: string;
    stageScriptPath: string;
    branch: string;
    ship: boolean;
    logPath: string;
    onExit: (code: number) => void;
  }) => void;
  openAction: typeof openAction;
  recordNotice: typeof recordNotice;
  log: (msg: string) => void;
}

const realDeliveryDeps: DeliveryDeps = {
  dataRoot: DATA,
  task: (id) => loadTasks().find((t) => t.id === id),
  repoStatus: (taskId) => repoStatus(taskId),
  repoAct: (taskId, action, msg) => repoAct(taskId, action, msg),
  capability: (repoDir) => detectRepoDeliveryCapability(repoDir),
  spawnStage: ({ projectDir, stageScriptPath, branch, ship, logPath, onExit }) => {
    mkdirSync(join(DATA, "logs"), { recursive: true });
    const args = ["bash", stageScriptPath, ...(ship ? ["--ship"] : []), "--ref", branch];
    const proc = Bun.spawn(args, { cwd: projectDir, stdout: "pipe", stderr: "pipe", env: process.env });
    const out = createWriteStream(logPath, { flags: "a" });
    const pipeStream = async (stream: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      const reader = stream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out.write(Buffer.from(value));
        }
      } catch { /* 流关闭 */ }
    };
    void Promise.all([pipeStream(proc.stdout), pipeStream(proc.stderr), proc.exited]).then(([, , code]) => {
      out.end();
      onExit(code);
    });
  },
  openAction,
  recordNotice,
  log,
};

let deliveryDeps: DeliveryDeps = realDeliveryDeps;
export function useDeliveryDepsForTest(patch: Partial<DeliveryDeps> | null): void {
  deliveryDeps = patch ? { ...realDeliveryDeps, ...patch } : realDeliveryDeps;
}

export function deliveryOptionsFor(cap: RepoDeliveryCapability): readonly string[] {
  return cap.hasStageShip ? DELIVER_OPTS_STAGE : DELIVER_OPTS_GIT;
}

export function mapOptionToDeliveryKind(option: string): DeliveryActionKind | "skip" | null {
  if (option === "预发布并上线") return "stage-ship";
  if (option === "仅放预发布") return "stage";
  if (option === "提交并开 PR") return "pr";
  if (option === "仅推送分支") return "push";
  if (option === "暂不发布") return "skip";
  return null;
}

/** 为已完成验证的代码任务 / 协作室研发分支创建「交付放行卡」（桥接进请求坞）。 */
export async function openDeliveryCard(
  taskId: string,
  opts: { roomId?: string; reason?: string; summary?: string } = {},
): Promise<{ ok: true; actionId: string; options: string[]; capability: RepoDeliveryCapability } | { ok: false; msg: string }> {
  const t = deliveryDeps.task(taskId);
  if (!t) return { ok: false, msg: `找不到任务 ${taskId}` };
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务不是 Git 仓库，无需代码交付放行卡" };
  let rs: RepoStatus | null = null;
  try { rs = await deliveryDeps.repoStatus(taskId); } catch { /* 容错 */ }
  const branch = rs?.branch && rs.branch !== "(detached)" ? rs.branch : (t.branch || "");
  if (!branch) return { ok: false, msg: "当前工作区没有可发布的分支" };
  const titleBase = (t.title || t.task || t.project).replace(/\s+/g, " ").trim().slice(0, 48);
  const diffHint = rs?.diffStat ? `（${rs.diffStat.split("\n").pop()?.trim()}）` : "";
  const dirtyHint = rs && rs.dirty > 0 ? `；另有 ${rs.dirty} 个未提交改动` : "";
  const reason = [
    opts.reason || `分支 ${branch} 已就绪${diffHint}${dirtyHint}，可直接一键执行交付，无需进入会话。`,
    opts.summary ? `摘要：${opts.summary.slice(0, 260)}` : "",
  ].filter(Boolean).join("\n");
  const actionId = deliveryActionId(taskId);
  const options = [...deliveryOptionsFor(cap)];
  deliveryDeps.openAction({
    id: actionId,
    kind: "decide",
    source: "delivery",
    title: `可交付放行：${titleBase}`,
    reason,
    ref: { task_id: taskId, ...(opts.roomId ? { note: `room:${opts.roomId}` } : {}) },
    options,
  });
  if (opts.roomId && getRoom(opts.roomId, deliveryDeps.dataRoot)) {
    updateRoom(opts.roomId, (r) => {
      r.lastDeliveryActionId = actionId;
      r.stage = "deliver";
      r.status = "ready_to_deliver";
    }, deliveryDeps.dataRoot);
    appendTimeline(opts.roomId, {
      type: "delivery_card",
      actor: { kind: "system", name: "交付门禁" },
      text: `已挂出交付放行卡（分支 ${branch}），可在请求坞一键选择发布方式。`,
      meta: { taskId, branch, actionId, diffStat: rs?.diffStat },
    }, deliveryDeps.dataRoot);
  }
  return { ok: true, actionId, options, capability: cap };
}

export function openRoomPlanCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomPlanActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "方案与验收清单待确认",
    reason: reason || "需求与验收清单（spec.md）已写完，确认后自动转研发开工。",
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_PLAN_OPTS],
  });
  return id;
}

export function openRoomQaCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomQaActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "研发已交棒：选择是否进入独立验收",
    reason: reason || "研发已完成代码改动，可一键转独立 QA 验收，或直接进入交付放行。",
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_QA_OPTS],
  });
  return id;
}

export function openRoomHaltCard(roomId: string, anchorTaskId: string, reason: string): string {
  const id = roomHaltActionId(roomId);
  deliveryDeps.openAction({
    id,
    kind: "decide",
    source: "room",
    title: "协作室已触发自动流转熔断",
    reason,
    ref: { task_id: anchorTaskId, note: `room:${roomId}` },
    options: [...ROOM_HALT_OPTS],
  });
  return id;
}

export interface RunDeliveryInput {
  taskId: string;
  action: DeliveryActionKind;
  via: NoticeSource;
  roomId?: string;
  commitMessage?: string;
  /** 仅当房间显式开启 autoShipAfterQa 且 QA 客观全绿时设为 true，其余一切入口必须人工确认（HUMAN_VIA）。 */
  allowAutoShipAfterQa?: boolean;
}

export type RunDeliveryResult =
  | { ok: true; msg: string; job: DeliveryJob; url?: string }
  | { ok: false; msg: string; status?: number };

export async function runDeliveryAction(input: RunDeliveryInput): Promise<RunDeliveryResult> {
  if (!input.allowAutoShipAfterQa && !HUMAN_VIA.has(input.via)) {
    return { ok: false, msg: "代码交付/发布只能由人在网页、飞书或手机上确认触发", status: 403 };
  }
  const t = deliveryDeps.task(input.taskId);
  if (!t) return { ok: false, msg: `任务 ${input.taskId} 不存在`, status: 404 };
  const cap = deliveryDeps.capability(t.projectDir);
  if (!cap.isGit) return { ok: false, msg: "当前任务目录不是 Git 仓库", status: 400 };

  let rs: RepoStatus;
  try { rs = await deliveryDeps.repoStatus(input.taskId); }
  catch (e) { return { ok: false, msg: `读取仓库状态失败：${e instanceof Error ? e.message : e}`, status: 400 }; }
  if (!rs.gitOk) return { ok: false, msg: "当前工作区 Git 状态不可读", status: 400 };
  const branch = rs.branch && rs.branch !== "(detached)" ? rs.branch : (t.branch || "");
  if (!branch || branch === "main" || branch === "master") {
    return { ok: false, msg: `拒绝直接对受保护分支 ${branch || "(detached)"} 执行交付动作`, status: 409 };
  }

  const room = input.roomId
    ? getRoom(input.roomId, deliveryDeps.dataRoot)
    : findRoomByTaskId(input.taskId, deliveryDeps.dataRoot);
  const roomId = room?.id;
  const now = new Date().toISOString();
  const jobId = `dlv-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;

  if (input.action === "push" || input.action === "pr") {
    try {
      if (input.action === "pr" && rs.dirty > 0) {
        const msg = (input.commitMessage || "").trim() || `chore: ${(t.title || t.task || branch).replace(/\s+/g, " ").trim().slice(0, 72)}`;
        await deliveryDeps.repoAct(input.taskId, "commit", msg);
      }
      const res = await deliveryDeps.repoAct(input.taskId, input.action);
      const isUrl = /^https:\/\//.test(res);
      const job = saveDeliveryJob({
        id: jobId,
        taskId: input.taskId,
        ...(roomId ? { roomId } : {}),
        action: input.action,
        branch,
        status: "succeeded",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary: input.action === "pr" ? `已提交并创建 PR：${res}` : res,
        ...(isUrl ? { url: res } : {}),
        via: input.via,
      }, deliveryDeps.dataRoot);
      deliveryDeps.recordNotice({
        taskId: input.taskId,
        kind: "released",
        source: input.via,
        text: `用户在 ${noticeTime(Date.now())} 一键执行「${input.action === "pr" ? "提交并开 PR" : "推送分支"}」（${branch}）：${res}`,
      }, deliveryDeps.dataRoot);
      if (roomId) {
        appendTimeline(roomId, {
          type: "delivery_card",
          actor: { kind: "human", name: "你" },
          text: input.action === "pr" ? `已一键提交并开启 PR：${res}` : `已一键推送分支 ${branch}`,
          meta: { taskId: input.taskId, branch, deliveryAction: input.action, ...(isUrl ? { prUrl: res } : {}), via: input.via },
        }, deliveryDeps.dataRoot);
        if (input.action === "pr") {
          updateRoom(roomId, (r) => { r.stage = "done"; r.status = "done"; r.summary = `已开 PR：${res}`; }, deliveryDeps.dataRoot);
        }
      }
      return { ok: true, msg: job.summary, job, ...(isUrl ? { url: res } : {}) };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      saveDeliveryJob({
        id: jobId,
        taskId: input.taskId,
        ...(roomId ? { roomId } : {}),
        action: input.action,
        branch,
        status: "failed",
        startedAt: now,
        endedAt: new Date().toISOString(),
        summary: errMsg,
        via: input.via,
      }, deliveryDeps.dataRoot);
      return { ok: false, msg: `交付执行失败：${errMsg}`, status: 409 };
    }
  }

  // stage / stage-ship（依赖仓库 scripts/stage.sh，内置 .stage.lock 自动排队）
  if (!cap.hasStageShip || !cap.stageScriptPath) {
    return { ok: false, msg: "当前仓库没有 scripts/stage.sh 预发布门禁脚本，请改用「提交并开 PR」", status: 400 };
  }
  if (rs.dirty > 0) {
    return { ok: false, msg: `worktree 仍有 ${rs.dirty} 个未提交改动，请先提交后再执行预发布`, status: 409 };
  }
  const ship = input.action === "stage-ship";
  const logPath = join(deliveryDeps.dataRoot, "logs", `${jobId}.log`);
  const label = ship ? "预发布并上线 (stage --ship)" : "预发布 (:4519)";
  const job = saveDeliveryJob({
    id: jobId,
    taskId: input.taskId,
    ...(roomId ? { roomId } : {}),
    action: input.action,
    branch,
    status: "running",
    startedAt: now,
    summary: `已启动 ${label}（分支 ${branch}，自动排队验证中）`,
    logPath,
    via: input.via,
  }, deliveryDeps.dataRoot);

  deliveryDeps.recordNotice({
    taskId: input.taskId,
    kind: "released",
    source: input.via,
    text: `用户在 ${noticeTime(Date.now())} 启动「${label}」（分支 ${branch}）`,
  }, deliveryDeps.dataRoot);

  if (roomId) {
    appendTimeline(roomId, {
      type: "delivery_card",
      actor: { kind: input.allowAutoShipAfterQa ? "system" : "human", name: input.allowAutoShipAfterQa ? "自动门禁" : "你" },
      text: `已触发 ${label}（分支 ${branch}），预发布验证与排队进行中…`,
      meta: { taskId: input.taskId, branch, deliveryAction: input.action, via: input.via },
    }, deliveryDeps.dataRoot);
    updateRoom(roomId, (r) => { r.stage = "deliver"; r.status = "running"; }, deliveryDeps.dataRoot);
  }

  deliveryDeps.spawnStage({
    projectDir: t.projectDir,
    stageScriptPath: cap.stageScriptPath,
    branch,
    ship,
    logPath,
    onExit: (code) => {
      const ok = code === 0;
      const endedAt = new Date().toISOString();
      const summary = ok
        ? `${label} 已完成（分支 ${branch}）`
        : `${label} 失败（退出码 ${code}，日志：${logPath}）`;
      saveDeliveryJob({ ...job, status: ok ? "succeeded" : "failed", endedAt, summary }, deliveryDeps.dataRoot);
      deliveryDeps.log(`delivery [${jobId}] ${summary}`);
      if (roomId && getRoom(roomId, deliveryDeps.dataRoot)) {
        appendTimeline(roomId, {
          type: "verify_receipt",
          actor: { kind: "system", name: "预发布门禁" },
          text: summary,
          meta: { taskId: input.taskId, branch, deliveryAction: input.action, verdict: ok ? "pass" : "fail" },
        }, deliveryDeps.dataRoot);
        updateRoom(roomId, (r) => {
          if (ok && ship) {
            r.stage = "done";
            r.status = "done";
            r.summary = summary;
          } else if (ok) {
            r.stage = "deliver";
            r.status = "ready_to_deliver";
            r.summary = summary;
          } else {
            r.status = "waiting_human";
            r.lastError = summary;
          }
        }, deliveryDeps.dataRoot);
      }
    },
  });

  return { ok: true, msg: job.summary, job };
}

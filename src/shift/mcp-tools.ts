// Shift MCP 工具集（挂入 /mcp/agent）：
// - org-main（主助手）：全局增删改查与手动触发持久化定时任务；
// - topic-master：全局只读查询（shift_list / shift_history）；
// - task（各角色独立会话）：强隔离自助管理归属于本角色的 Shift（锁定 role_id=自己、限制 dir 在本角色授权目录内、
//   禁止 Shift 轮次递归建任务、禁止只读 consult 轮次写入、最小间隔 5 分钟、单角色上限 10 条、禁 delivery="main"、变更发 fyi 通知）。
import { existsSync, realpathSync, statSync } from "fs";
import { guardCallerLive, MainError, serial } from "../agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { loadTasks } from "../dispatch.ts";
import { notify, type NotifyOptions } from "../notify.ts";
import { shiftCalendarRoute } from "../notify-target.ts";
import { isWithin } from "../path-within.ts";
import { getRole, type Role } from "../roles.ts";
import { expandHome, workbenchUrl } from "../util.ts";
import { minScheduleIntervalMs, validateSchedule } from "./schedule.ts";
import { shiftService } from "./service.ts";
import type { ShiftJob, ShiftSchedule } from "./types.ts";

export const TASK_MIN_SHIFT_INTERVAL_MS = 5 * 60_000;
export const TASK_MAX_SHIFTS_PER_ROLE = 10;
export const TASK_MAX_SHIFT_DATES = 100;

export interface ShiftToolsDeps {
  guard?: (caller: ToolCaller) => Promise<void>;
  getRole?: (id: string) => Role | null;
  notify?: (text: string, opts?: NotifyOptions) => Promise<boolean>;
}

let testDeps: ShiftToolsDeps | null = null;
export function useShiftToolsDepsForTest(deps: ShiftToolsDeps | null): void {
  testDeps = deps;
}

function assertNotInsideShiftFire(c: ToolCaller): void {
  if ((c.mainTask as any)?.shiftJobId) {
    throw new MainError("当前会话正处于 Shift 定时执行轮次中，严禁递归创建、修改、删除或触发定时任务。");
  }
  const rootTaskId = c.mainTask?.delegation?.rootTaskId;
  if (rootTaskId) {
    const rootTask = loadTasks().find((t) => t.id === rootTaskId);
    if ((rootTask as any)?.shiftJobId) {
      throw new MainError("当前协作任务源自 Shift 定时执行轮次，严禁递归创建、修改、删除或触发定时任务。");
    }
  }
}

function resolveTaskRole(c: ToolCaller): Role {
  const task = c.mainTask;
  const roleId = typeof task?.roleId === "string" ? task.roleId.trim() : "";
  if (!roleId || roleId === "none" || task?.kind || task?.automation) {
    throw new MainError("只有绑定在岗角色的独立会话才能自助管理 Shift 定时任务。");
  }
  const role = (testDeps?.getRole ?? getRole)(roleId);
  if (!role || role.status !== "active" || role.conflict) {
    throw new MainError(`当前角色「${roleId}」不可用、存在冲突或已归档，不能管理定时任务。`);
  }
  if (task.roleScope !== undefined && task.roleScope !== role.scope) {
    throw new MainError(`当前任务的角色范围与角色「${role.id}」配置不一致，拒绝操作。`);
  }
  return role;
}

function requireOwnedShift(role: Role, rawId: unknown): ShiftJob {
  const id = String(rawId || "").trim();
  const job = shiftService().get(id);
  if (!job || job.roleId !== role.id) {
    throw new MainError(`找不到属于当前角色（${role.id}）的 Shift「${id}」`);
  }
  return job;
}

function canonicalExistingDir(rawPath: string): string | null {
  const expanded = expandHome(rawPath);
  if (!existsSync(expanded)) return null;
  try {
    const actual = realpathSync(expanded);
    return statSync(actual).isDirectory() ? actual : null;
  } catch {
    return null;
  }
}

function resolveTaskShiftDir(rawDir: unknown, role: Role, opts: { allowClear?: boolean } = {}): string | undefined {
  if (rawDir === undefined) return undefined;
  if (typeof rawDir !== "string") throw new MainError("dir 必须是目录路径字符串");
  const trimmed = rawDir.trim();
  if (!trimmed) return opts.allowClear ? "" : undefined;
  if (!role.dirs.length) {
    throw new MainError(`角色「${role.id}」未绑定固定工作目录，请省略 dir 参数由系统使用默认工作区。`);
  }
  const allowedDirs = role.dirs
    .map((d) => canonicalExistingDir(d))
    .filter((d): d is string => !!d);
  if (!allowedDirs.length) {
    throw new MainError(`角色「${role.id}」配置的授权目录当前不可访问，请省略 dir 参数或检查角色目录配置。`);
  }
  const actual = canonicalExistingDir(trimmed);
  if (!actual) {
    throw new MainError(`指定的 dir 目录不存在或不是目录：${trimmed}`);
  }
  if (!allowedDirs.some((root) => isWithin(root, actual))) {
    throw new MainError(`dir 必须位于角色「${role.id}」已授权的工作目录内，禁止跨目录或跨 work/private 边界。`);
  }
  return actual;
}

function validateTaskScheduleGuard(schedule: ShiftSchedule): ShiftSchedule {
  const validated = validateSchedule(schedule);
  if (validated.kind === "dates" && validated.dates.length > TASK_MAX_SHIFT_DATES) {
    throw new MainError(`普通角色单条 dates 定时任务最多包含 ${TASK_MAX_SHIFT_DATES} 个触发时间点。`);
  }
  const minGap = minScheduleIntervalMs(validated);
  if (minGap !== null && minGap < TASK_MIN_SHIFT_INTERVAL_MS) {
    throw new MainError(`普通角色定时任务的相邻触发间隔不得短于 ${TASK_MIN_SHIFT_INTERVAL_MS / 60_000} 分钟。`);
  }
  return validated;
}

function assertTaskDeliveryAllowed(delivery: unknown): void {
  if (delivery === "main") {
    throw new MainError("普通角色定时任务投递档位仅支持 announce（默认，正常静默留在例行会话，异常或需人工介入时冒泡主助手）或 silent，不支持 main。");
  }
}

function emitTaskShiftNotice(
  role: Role,
  taskId: string,
  verb: "创建" | "修改" | "删除" | "手动触发",
  job: Pick<ShiftJob, "id" | "name">,
  detail?: string,
): void {
  const route = shiftCalendarRoute(verb === "删除" ? undefined : job.id);
  const send = testDeps?.notify ?? notify;
  void send(
    `🗓️ 角色「${role.name}」${verb}了定时任务「${job.name}」${detail ? `\n${detail}` : ""}`,
    {
      source: "shift",
      level: "fyi",
      key: `shift-self:${verb}:${job.id}`,
      route,
      link: workbenchUrl(route),
      taskId,
    },
  ).catch(() => {});
}

function parseToolSchedule(args: Record<string, unknown>): ShiftSchedule {
  const kind = String(args.schedule_kind || "").trim();
  if (kind === "at") return { kind: "at", at: String(args.at || "") };
  if (kind === "every") return { kind: "every", everyMs: Number(args.every_ms) };
  if (kind === "cron") {
    return {
      kind: "cron",
      expr: String(args.cron_expr || ""),
      ...(typeof args.tz === "string" && args.tz.trim() ? { tz: args.tz.trim() } : {}),
    };
  }
  if (kind === "dates") {
    const rawDates = Array.isArray(args.dates) ? args.dates.map((d) => String(d)) : [];
    return {
      kind: "dates",
      dates: rawDates,
      ...(typeof args.tz === "string" && args.tz.trim() ? { tz: args.tz.trim() } : {}),
    };
  }
  if (args.schedule && typeof args.schedule === "object") return args.schedule as ShiftSchedule;
  throw new MainError("请指定 schedule_kind ('at' | 'every' | 'cron' | 'dates') 及对应时间参数");
}

async function runTaskMutation<T>(c: ToolCaller, role: Role, work: () => Promise<T> | T): Promise<T> {
  const guard = testDeps?.guard ?? guardCallerLive;
  return await serial(`\0shift-role:${role.id}`, async () => {
    await guard(c);
    return await work();
  });
}

export function registerShiftTools(): void {
registerAgentTool({
  name: "shift_list",
  kinds: ["org-main", "topic-master", "task"],
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  description: "列出持久化的 Shift 定时任务（状态、下一次触发时间、调度表达式、会话模式、投递方式及最近一次执行结果）。普通角色会话仅返回归属于当前角色的任务。",
  handler: async (c) => {
    const filterRoleId = c.kind === "task" ? resolveTaskRole(c).id : null;
    const jobs = shiftService().list().filter((j) => !filterRoleId || j.roleId === filterRoleId);
    return {
      shifts: jobs.map((j) => ({
        id: j.id,
        name: j.name,
        enabled: j.enabled,
        schedule: j.schedule,
        session_target: j.sessionTarget,
        delivery: j.delivery,
        role_id: j.roleId || "none",
        dir: j.dir || "",
        next_run_at: j.state.nextRunAtMs ? new Date(j.state.nextRunAtMs).toISOString() : null,
        last_status: j.state.lastStatus || null,
        last_error: j.state.lastError || null,
        consecutive_errors: j.state.consecutiveErrors,
      })),
    };
  },
});

registerAgentTool({
  name: "shift_create",
  kinds: ["org-main", "task"],
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "可选：自定义稳定规则 ID（3–40 位字母数字、下划线或连字符，不传自动生成）" },
      name: { type: "string", description: "定时任务简短名称" },
      prompt: { type: "string", description: "到点后执行的完整提示词/指令" },
      schedule_kind: { type: "string", enum: ["at", "every", "cron", "dates"], description: "at=一次性绝对时间；every=固定毫秒间隔；cron=Cron表达式；dates=精确日期时间列表" },
      at: { type: "string", description: "schedule_kind='at' 时的 ISO 时间（含时区）" },
      every_ms: { type: "number", description: "schedule_kind='every' 时的间隔毫秒数（主助手 >=10000；普通角色 >=300000 即 5 分钟）" },
      cron_expr: { type: "string", description: "schedule_kind='cron' 时的 5 段或 6 段表达式（如 '0 9 * * 1-5'；普通角色相邻触发间隔需 >= 5 分钟）" },
      dates: { type: "array", items: { type: "string" }, description: "schedule_kind='dates' 时的 ISO 时间字符串列表（如月末周日固定排期）" },
      tz: { type: "string", description: "可选：时区（默认跟随系统配置如 Asia/Shanghai）" },
      role_id: { type: "string", description: "可选：绑定角色 id（主助手可指定任意角色或 'none'；普通角色会话自动锁定为当前角色，可省略）" },
      dir: { type: "string", description: "可选：执行目录绝对路径（普通角色会话建议省略，若指定须位于本角色授权工作目录内）" },
      session_target: { type: "string", enum: ["isolated", "persistent"], description: "isolated=每次干净新会话（推荐默认）；persistent=跨次复用并在超150k token时自动轮转" },
      delivery: { type: "string", enum: ["silent", "announce", "main"], description: "silent=静默执行（仅连续失败告警）；announce=正常留在例行会话与通知流，仅异常或需人工介入时冒泡进主助手事项卡（推荐默认）；main=每次强制汇报进主助手事项卡（仅主助手可用）" },
      delete_after_run: { type: "boolean", description: "一次性任务执行成功后是否自动清理（at 默认 true）" },
      engine: { type: "string", enum: ["agy", "claude", "codex"], description: "可选：指定执行引擎" },
      model: { type: "string", description: "可选：指定模型" },
      effort: { type: "string", description: "可选：思考深度档位" },
    },
    required: ["name", "prompt", "schedule_kind"],
    additionalProperties: false,
  },
  description: "创建持久化的 Shift 定时任务（保存在 data/shifts.json，不受当前会话退出影响，休眠唤醒自动单次补跑）。替代一切会话内临时 cron。普通角色会话会自动绑定到自己，单角色最多 10 条，最小周期 5 分钟，投递档位仅支持 announce / silent。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    if (c.kind === "task") {
      const role = resolveTaskRole(c);
      if (typeof a.role_id === "string" && a.role_id.trim() && a.role_id.trim() !== role.id) {
        throw new MainError(`普通角色只能为自己（${role.id}）创建定时任务，禁止指定其他 role_id（${a.role_id.trim()}）。`);
      }
      assertTaskDeliveryAllowed(a.delivery);
      const schedule = validateTaskScheduleGuard(parseToolSchedule(a));
      const dir = resolveTaskShiftDir(a.dir, role);
      const job = await runTaskMutation(c, role, () => {
        const ownedCount = shiftService().list().filter((j) => j.roleId === role.id).length;
        if (ownedCount >= TASK_MAX_SHIFTS_PER_ROLE) {
          throw new MainError(`角色「${role.id}」最多保留 ${TASK_MAX_SHIFTS_PER_ROLE} 条 Shift 定时任务，请先删除或修改已有任务。`);
        }
        return shiftService().create({
          ...(typeof a.id === "string" && a.id.trim() ? { id: a.id.trim() } : {}),
          name: String(a.name || ""),
          prompt: String(a.prompt || ""),
          schedule,
          roleId: role.id,
          ...(dir ? { dir } : {}),
          ...(a.session_target === "persistent" || a.session_target === "isolated" ? { sessionTarget: a.session_target } : {}),
          ...(a.delivery === "silent" || a.delivery === "announce" ? { delivery: a.delivery } : {}),
          ...(typeof a.delete_after_run === "boolean" ? { deleteAfterRun: a.delete_after_run } : {}),
          ...(a.engine === "agy" || a.engine === "claude" || a.engine === "codex" ? { engine: a.engine } : {}),
          ...(typeof a.model === "string" ? { model: a.model } : {}),
          ...(typeof a.effort === "string" ? { effort: a.effort } : {}),
        });
      });
      const nextIso = job.state.nextRunAtMs ? new Date(job.state.nextRunAtMs).toISOString() : null;
      emitTaskShiftNotice(role, c.mainTask.id, "创建", job, nextIso ? `下次执行：${nextIso}` : undefined);
      return { ok: true, shift_id: job.id, next_run_at: nextIso, job };
    }

    const job = shiftService().create({
      ...(typeof a.id === "string" && a.id.trim() ? { id: a.id.trim() } : {}),
      name: String(a.name || ""),
      prompt: String(a.prompt || ""),
      schedule: parseToolSchedule(a),
      ...(typeof a.role_id === "string" ? { roleId: a.role_id } : {}),
      ...(typeof a.dir === "string" ? { dir: a.dir } : {}),
      ...(a.session_target === "persistent" || a.session_target === "isolated" ? { sessionTarget: a.session_target } : {}),
      ...(a.delivery === "silent" || a.delivery === "announce" || a.delivery === "main" ? { delivery: a.delivery } : {}),
      ...(typeof a.delete_after_run === "boolean" ? { deleteAfterRun: a.delete_after_run } : {}),
      ...(a.engine === "agy" || a.engine === "claude" || a.engine === "codex" ? { engine: a.engine } : {}),
      ...(typeof a.model === "string" ? { model: a.model } : {}),
      ...(typeof a.effort === "string" ? { effort: a.effort } : {}),
    });
    return {
      ok: true,
      shift_id: job.id,
      next_run_at: job.state.nextRunAtMs ? new Date(job.state.nextRunAtMs).toISOString() : null,
      job,
    };
  },
});

registerAgentTool({
  name: "shift_update",
  kinds: ["org-main", "task"],
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "shift_list 返回的 id" },
      name: { type: "string" },
      prompt: { type: "string" },
      enabled: { type: "boolean" },
      schedule_kind: { type: "string", enum: ["at", "every", "cron", "dates"] },
      at: { type: "string" },
      every_ms: { type: "number" },
      cron_expr: { type: "string" },
      dates: { type: "array", items: { type: "string" } },
      tz: { type: "string" },
      role_id: { type: "string" },
      dir: { type: "string" },
      engine: { type: "string", enum: ["agy", "claude", "codex"] },
      model: { type: "string" },
      effort: { type: "string" },
      session_target: { type: "string", enum: ["isolated", "persistent"] },
      delivery: { type: "string", enum: ["silent", "announce", "main"] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  description: "修改或启停已有的 Shift 定时任务。普通角色会话仅可修改归属于当前角色的任务，且不可变更归属角色。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    const hasSched = typeof a.schedule_kind === "string";
    if (c.kind === "task") {
      const role = resolveTaskRole(c);
      if (a.role_id !== undefined && String(a.role_id || "").trim() !== role.id) {
        throw new MainError(`普通角色不能修改 Shift 的归属角色（当前锁定为 ${role.id}）。`);
      }
      assertTaskDeliveryAllowed(a.delivery);
      const schedule = hasSched ? validateTaskScheduleGuard(parseToolSchedule(a)) : undefined;
      const dir = resolveTaskShiftDir(a.dir, role, { allowClear: true });
      const updated = await runTaskMutation(c, role, () => {
        const owned = requireOwnedShift(role, a.id);
        return shiftService().update(owned.id, {
          ...(typeof a.name === "string" ? { name: a.name } : {}),
          ...(typeof a.prompt === "string" ? { prompt: a.prompt } : {}),
          ...(typeof a.enabled === "boolean" ? { enabled: a.enabled } : {}),
          ...(schedule ? { schedule } : {}),
          ...(dir !== undefined ? { dir } : {}),
          ...(a.engine === "agy" || a.engine === "claude" || a.engine === "codex" ? { engine: a.engine } : {}),
          ...(typeof a.model === "string" ? { model: a.model } : {}),
          ...(typeof a.effort === "string" ? { effort: a.effort } : {}),
          ...(a.session_target === "persistent" || a.session_target === "isolated" ? { sessionTarget: a.session_target } : {}),
          ...(a.delivery === "silent" || a.delivery === "announce" ? { delivery: a.delivery } : {}),
        });
      });
      const nextIso = updated.state.nextRunAtMs ? new Date(updated.state.nextRunAtMs).toISOString() : null;
      emitTaskShiftNotice(role, c.mainTask.id, "修改", updated, updated.enabled ? (nextIso ? `下次执行：${nextIso}` : "已启用") : "已暂停");
      return { ok: true, shift_id: updated.id, enabled: updated.enabled, next_run_at: nextIso };
    }

    const updated = shiftService().update(String(a.id || ""), {
      ...(typeof a.name === "string" ? { name: a.name } : {}),
      ...(typeof a.prompt === "string" ? { prompt: a.prompt } : {}),
      ...(typeof a.enabled === "boolean" ? { enabled: a.enabled } : {}),
      ...(hasSched ? { schedule: parseToolSchedule(a) } : {}),
      ...(typeof a.role_id === "string" ? { roleId: a.role_id } : {}),
      ...(typeof a.dir === "string" ? { dir: a.dir } : {}),
      ...(a.engine === "agy" || a.engine === "claude" || a.engine === "codex" ? { engine: a.engine } : {}),
      ...(typeof a.model === "string" ? { model: a.model } : {}),
      ...(typeof a.effort === "string" ? { effort: a.effort } : {}),
      ...(a.session_target === "persistent" || a.session_target === "isolated" ? { sessionTarget: a.session_target } : {}),
      ...(a.delivery === "silent" || a.delivery === "announce" || a.delivery === "main" ? { delivery: a.delivery } : {}),
    });
    return {
      ok: true,
      shift_id: updated.id,
      enabled: updated.enabled,
      next_run_at: updated.state.nextRunAtMs ? new Date(updated.state.nextRunAtMs).toISOString() : null,
    };
  },
});

registerAgentTool({
  name: "shift_remove",
  kinds: ["org-main", "task"],
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "要删除的 Shift id" } },
    required: ["id"],
    additionalProperties: false,
  },
  description: "永久删除一条 Shift 定时任务。普通角色会话仅可删除归属于当前角色的任务。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    if (c.kind === "task") {
      const role = resolveTaskRole(c);
      const removedJob = await runTaskMutation(c, role, () => {
        const owned = requireOwnedShift(role, a.id);
        const removed = shiftService().remove(owned.id);
        if (!removed) throw new MainError(`找不到属于当前角色（${role.id}）的 Shift「${owned.id}」`);
        return owned;
      });
      emitTaskShiftNotice(role, c.mainTask.id, "删除", removedJob);
      return { ok: true, removed: true };
    }

    const removed = shiftService().remove(String(a.id || ""));
    if (!removed) throw new MainError(`找不到 Shift「${String(a.id || "")}」`);
    return { ok: true, removed: true };
  },
});

registerAgentTool({
  name: "shift_run",
  kinds: ["org-main", "task"],
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "要立即触发一次的 Shift id" } },
    required: ["id"],
    additionalProperties: false,
  },
  description: "立即手动触发一次指定的 Shift 定时任务（不影响原有计划周期）。普通角色会话仅可触发归属于当前角色的任务。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    if (c.kind === "task") {
      const role = resolveTaskRole(c);
      const job = await runTaskMutation(c, role, async () => {
        const owned = requireOwnedShift(role, a.id);
        return await shiftService().runNow(owned.id, { manual: true });
      });
      emitTaskShiftNotice(role, c.mainTask.id, "手动触发", job);
      return { ok: true, shift_id: job.id, running_task_id: job.state.runningTaskId || null };
    }

    const job = await shiftService().runNow(String(a.id || ""), { manual: true });
    return { ok: true, shift_id: job.id, running_task_id: job.state.runningTaskId || null };
  },
});

registerAgentTool({
  name: "shift_history",
  kinds: ["org-main", "topic-master", "task"],
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "shift_list 返回的 Shift id" },
      limit: { type: "number", description: "可选：最多返回最近多少条记录（1-30，默认 10）" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  description: "查询指定 Shift 定时任务的最近运行历史（含触发时间、定时/手动来源、任务 ID、状态、摘要与错误信息）。普通角色会话仅可查询归属于当前角色的任务。",
  handler: async (c, a) => {
    const id = String(a.id || "").trim();
    const job = c.kind === "task" ? requireOwnedShift(resolveTaskRole(c), id) : shiftService().get(id);
    if (!job) throw new MainError(`找不到 Shift「${id}」`);
    const limit = Math.max(1, Math.min(30, Math.floor(Number(a.limit) || 10)));
    const runs = [...job.recentRuns].reverse().slice(0, limit);
    return {
      ok: true,
      shift_id: job.id,
      name: job.name,
      enabled: job.enabled,
      role_id: job.roleId || "none",
      schedule: job.schedule,
      next_run_at: job.state.nextRunAtMs ? new Date(job.state.nextRunAtMs).toISOString() : null,
      consecutive_errors: job.state.consecutiveErrors,
      last_status: job.state.lastStatus || null,
      last_error: job.state.lastError || null,
      total_recorded: job.recentRuns.length,
      runs,
    };
  },
});
}

registerShiftTools();

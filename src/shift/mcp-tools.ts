// Shift MCP 工具集（挂入 /mcp/agent，让 TIS.ME 总管可直接通过自然语言增删改查和触发持久化定时任务）：
import { MainError } from "../agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { shiftService } from "./service.ts";
import type { ShiftSchedule } from "./types.ts";

function assertNotInsideShiftFire(c: ToolCaller): void {
  if ((c.mainTask as any)?.shiftJobId) {
    throw new MainError("当前会话正处于 Shift 定时执行轮次中，严禁递归创建或修改定时任务。");
  }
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

export function registerShiftTools(): void {
registerAgentTool({
  name: "shift_list",
  kinds: ["org-main", "topic-master"],
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  description: "列出所有持久化的 Shift 定时任务（状态、下一次触发时间、调度表达式、会话模式、投递方式及最近一次执行结果）。",
  handler: async () => ({
    shifts: shiftService().list().map((j) => ({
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
  }),
});

registerAgentTool({
  name: "shift_create",
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "可选：自定义稳定规则 ID（3–40 位字母数字、下划线或连字符，不传自动生成）" },
      name: { type: "string", description: "定时任务简短名称" },
      prompt: { type: "string", description: "到点后执行的完整提示词/指令" },
      schedule_kind: { type: "string", enum: ["at", "every", "cron", "dates"], description: "at=一次性绝对时间；every=固定毫秒间隔；cron=Cron表达式；dates=精确日期时间列表" },
      at: { type: "string", description: "schedule_kind='at' 时的 ISO 时间（含时区）" },
      every_ms: { type: "number", description: "schedule_kind='every' 时的间隔毫秒数（>=10000）" },
      cron_expr: { type: "string", description: "schedule_kind='cron' 时的 5 段或 6 段表达式（如 '0 9 * * 1-5'）" },
      dates: { type: "array", items: { type: "string" }, description: "schedule_kind='dates' 时的 ISO 时间字符串列表（如月末周日固定排期）" },
      tz: { type: "string", description: "可选：时区（默认跟随系统配置如 Asia/Shanghai）" },
      role_id: { type: "string", description: "可选：绑定角色 id，不绑传 'none'" },
      dir: { type: "string", description: "可选：执行目录绝对路径" },
      session_target: { type: "string", enum: ["isolated", "persistent"], description: "isolated=每次干净新会话（推荐默认）；persistent=跨次复用并在超150k token时自动轮转" },
      delivery: { type: "string", enum: ["silent", "announce", "main"], description: "silent=静默执行（仅连续失败告警）；announce=正常留在例行会话与通知流，仅异常或需人工介入时冒泡进主助手事项卡（推荐默认）；main=每次强制汇报进主助手事项卡" },
      delete_after_run: { type: "boolean", description: "一次性任务执行成功后是否自动清理（at 默认 true）" },
      engine: { type: "string", enum: ["agy", "claude", "codex"], description: "可选：指定执行引擎" },
      model: { type: "string", description: "可选：指定模型" },
      effort: { type: "string", description: "可选：思考深度档位" },
    },
    required: ["name", "prompt", "schedule_kind"],
    additionalProperties: false,
  },
  description: "创建持久化的 Shift 定时任务（保存在 data/shifts.json，不受当前会话退出影响，休眠唤醒自动单次补跑）。替代一切会话内临时 cron。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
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
  kinds: ["org-main"],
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
  description: "修改或启停已有的 Shift 定时任务。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    const hasSched = typeof a.schedule_kind === "string";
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
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "要删除的 Shift id" } },
    required: ["id"],
    additionalProperties: false,
  },
  description: "永久删除一条 Shift 定时任务。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    const removed = shiftService().remove(String(a.id || ""));
    if (!removed) throw new MainError(`找不到 Shift「${String(a.id || "")}」`);
    return { ok: true, removed: true };
  },
});

registerAgentTool({
  name: "shift_run",
  kinds: ["org-main"],
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "要立即触发一次的 Shift id" } },
    required: ["id"],
    additionalProperties: false,
  },
  description: "立即手动触发一次指定的 Shift 定时任务（不影响原有计划周期）。",
  handler: async (c, a) => {
    assertNotInsideShiftFire(c);
    const job = await shiftService().runNow(String(a.id || ""), { manual: true });
    return { ok: true, shift_id: job.id, running_task_id: job.state.runningTaskId || null };
  },
});

registerAgentTool({
  name: "shift_history",
  kinds: ["org-main", "topic-master"],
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
  description: "查询指定 Shift 定时任务的最近运行历史（含触发时间、定时/手动来源、任务 ID、状态、摘要与错误信息）。",
  handler: async (_c, a) => {
    const id = String(a.id || "").trim();
    const job = shiftService().get(id);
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

// 协作室（Room）与统一交付卡 MCP 工具集：
// - org-main（TIS.ME 总管）：open_room / list_rooms / upgrade_task_to_room
// - room-member（协作室成员）：room_read_board / room_post / room_handoff / room_request_decision
// - task & room-member：request_delivery（代码就绪后向请求坞推送一键交付放行卡）
import { MainError } from "../agent-mcp.ts";
import { registerAgentTool, type ToolCaller } from "../agent-tool-registry.ts";
import { openDeliveryCard } from "../delivery-actions.ts";
import { isRoomsLabEnabled, labDisabledMessage } from "../labs.ts";
import type { Scope } from "../paths.ts";
import { DATA, cfg, expandHome } from "../util.ts";
import {
  handoffRole,
  openRoom,
  postRoleUpdate,
  requestRoomDecision,
  upgradeTaskToRoom,
} from "./engine.ts";
import { findRoomByTaskId, getRoom, listRoomSummaries, readBlackboard, readTimeline } from "./store.ts";
import type { DevHandoffArtifact, QaReportArtifact } from "./types.ts";

function roomUrl(roomId: string): string {
  const port = cfg.server?.port || 4517;
  return `http://127.0.0.1:${port}/?tab=work&item=${encodeURIComponent(`room:${roomId}`)}`;
}

function resolveCallerRoomId(caller: ToolCaller, rawRoomId: unknown): string {
  const explicit = typeof rawRoomId === "string" ? rawRoomId.trim() : "";
  if (explicit) return explicit;
  if (caller.mainTask.roomId) return caller.mainTask.roomId;
  const found = findRoomByTaskId(caller.mainTask.id, DATA);
  if (found) return found.id;
  throw new MainError("当前会话未绑定协作室，请传入有效的 room_id");
}

export function registerRoomAgentTools(): void {
registerAgentTool({
  name: "open_room",
  description: "开启一个多角色协作室（替代旧 Topic），围绕一件事串联 需求/UI(spec) → 项目研发(dev) → 独立验收(qa) → 一键交付放行卡。仅在需求需要多阶段对齐、跨角色接力或独立验收时使用；简单单步任务仍用 dispatch_task。",
  kinds: ["org-main"],
  lab: "rooms",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "协作室简短标题（≤40字）" },
      goal: { type: "string", description: "完整背景、目标与约束" },
      repo_dir: { type: "string", description: "可选：目标项目仓库目录绝对路径或 ~ 路径" },
      dev_role_id: { type: "string", description: "可选：显式指定研发 Owner 角色 id（优先照抄 list_roles 返回值）" },
      include_spec: { type: "boolean", description: "是否加入产品/UI 需求席位（简单明确的需求可设为 false 直接从研发起步）" },
      include_qa: { type: "boolean", description: "是否加入独立只读 QA 验收席位（默认 true）" },
      auto_ship_after_qa: { type: "boolean", description: "房间级可选开关（默认 false）：仅对含 scripts/stage.sh 的仓库在 QA 全绿后自动跑预发布上线" },
    },
    required: ["title", "goal"],
  },
  async handler(caller, args) {
    if (caller.kind !== "org-main") throw new MainError("open_room 只给主助手使用");
    if (!isRoomsLabEnabled()) throw new MainError(labDisabledMessage("rooms"), "LAB_DISABLED");
    const title = String(args.title ?? "").trim();
    const goal = String(args.goal ?? "").trim();
    const repoDir = typeof args.repo_dir === "string" && args.repo_dir.trim() ? expandHome(args.repo_dir.trim()) : undefined;
    const devRoleId = typeof args.dev_role_id === "string" && args.dev_role_id.trim() ? args.dev_role_id.trim() : undefined;
    const room = await openRoom({
      title,
      goal,
      repoDir,
      devRoleId,
      includeSpec: args.include_spec === true,
      includeQa: args.include_qa !== false,
      autoShipAfterQa: args.auto_ship_after_qa === true,
      createdBy: "assistant",
    });
    return {
      ok: true,
      room_id: room.id,
      url: roomUrl(room.id),
      stage: room.stage,
      status: room.status,
      participants: room.participants.map((p) => ({ seat: p.seat, role_id: p.roleId, role_name: p.roleName, mode: p.mode })),
    };
  },
});

registerAgentTool({
  name: "list_rooms",
  description: "列出近期协作室（id、标题、阶段、状态、活跃席位与自动流转计数），供跟进或续推。",
  kinds: ["org-main"],
  lab: "rooms",
  inputSchema: {
    type: "object",
    properties: {
      include_archived: { type: "boolean", description: "是否包含已归档协作室（默认 false）" },
    },
  },
  async handler(caller, args) {
    if (caller.kind !== "org-main") throw new MainError("list_rooms 只给主助手使用");
    if (!isRoomsLabEnabled()) throw new MainError(labDisabledMessage("rooms"), "LAB_DISABLED");
    const rooms = listRoomSummaries({ includeArchived: args.include_archived === true, dataRoot: DATA }).slice(0, 30);
    return { rooms };
  },
});

registerAgentTool({
  name: "upgrade_task_to_room",
  description: "把一个已在进行的普通单任务无缝升级为协作室（保留原工作区与会话作为研发席位，并挂载独立 QA / 产品席位）。",
  kinds: ["org-main"],
  lab: "rooms",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", description: "现有任务 id（照抄 list_my_tasks / list_tasks）" },
      include_spec: { type: "boolean", description: "是否同时加入产品/UI 席位（默认 false）" },
      include_qa: { type: "boolean", description: "是否加入独立 QA 验收席位（默认 true）" },
    },
    required: ["task_id"],
  },
  async handler(caller, args) {
    if (caller.kind !== "org-main") throw new MainError("upgrade_task_to_room 只给主助手使用");
    if (!isRoomsLabEnabled()) throw new MainError(labDisabledMessage("rooms"), "LAB_DISABLED");
    const taskId = String(args.task_id ?? "").trim();
    if (!taskId) throw new MainError("缺少 task_id");
    const room = await upgradeTaskToRoom(taskId, {
      includeSpec: args.include_spec === true,
      includeQa: args.include_qa !== false,
    });
    return { ok: true, room_id: room.id, url: roomUrl(room.id), stage: room.stage, status: room.status };
  },
});

registerAgentTool({
  name: "room_read_board",
  description: "只读获取协作室的结构化黑板（brief.md、spec.md 验收清单、dev-handoff.json、qa-report.json）与近期时间线摘要。",
  kinds: ["room-member"],
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: "object",
    properties: {
      room_id: { type: "string", description: "可选：协作室 id（缺省自动取当前会话绑定的协作室）" },
      timeline_limit: { type: "integer", description: "可选：返回最近 N 条时间线（默认 20，最大 60）" },
    },
  },
  async handler(caller, args) {
    const roomId = resolveCallerRoomId(caller, args.room_id);
    const room = getRoom(roomId, DATA);
    if (!room) throw new MainError(`找不到协作室 ${roomId}`);
    if (!room.participants.some((p) => p.taskId === caller.mainTask.id)) {
      throw new MainError(`当前任务不是协作室 ${roomId} 的成员，禁止跨室读取`);
    }
    const limit = Math.max(1, Math.min(Number(args.timeline_limit) || 20, 60));
    return {
      room: {
        id: room.id,
        title: room.title,
        scope: room.scope as Scope,
        project: room.project,
        repoDir: room.repoDir,
        stage: room.stage,
        status: room.status,
        autoShipAfterQa: room.autoShipAfterQa,
        budget: room.budget,
        participants: room.participants.map((p) => ({
          seat: p.seat,
          roleId: p.roleId,
          roleName: p.roleName,
          mode: p.mode,
          branch: p.branch,
          commitSha: p.commitSha,
          status: p.status,
        })),
      },
      blackboard: readBlackboard(roomId, DATA),
      timeline: readTimeline(roomId, { limit, dataRoot: DATA }),
    };
  },
});

registerAgentTool({
  name: "room_post",
  description: "向协作室时间线发表简明阶段汇报，并可选原子更新对应席位有权的黑板产物（spec / dev_handoff / qa_report）。",
  kinds: ["room-member"],
  inputSchema: {
    type: "object",
    properties: {
      room_id: { type: "string", description: "可选：协作室 id（缺省自动取当前协作室）" },
      summary: { type: "string", description: "面向人与下一席位的简明汇报摘要" },
      spec_markdown: { type: "string", description: "可选（仅 spec/dev 席位）：完整 spec.md 内容（含 UI、交互逻辑与编号 AC-1/AC-2 清单）" },
      dev_handoff: {
        type: "object",
        description: "可选（仅 dev 席位）：研发交付快照",
        properties: {
          branch: { type: "string" },
          commitSha: { type: "string" },
          summary: { type: "string" },
          changedFiles: { type: "array", items: { type: "string" } },
          verifyCmd: { type: "string" },
          verifyOk: { type: "boolean" },
          verifyOutput: { type: "string" },
          knownRisks: { type: "array", items: { type: "string" } },
        },
      },
      qa_report: {
        type: "object",
        description: "可选（仅 qa 席位）：独立验收报告",
        properties: {
          verdict: { type: "string", enum: ["pass", "fail", "blocked"] },
          commitSha: { type: "string" },
          summary: { type: "string" },
          checks: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                status: { type: "string", enum: ["pass", "fail", "blocked"] },
                evidence: { type: "string" },
              },
              required: ["id", "title", "status", "evidence"],
            },
          },
          rejectReasons: { type: "array", items: { type: "string" } },
        },
        required: ["verdict", "summary"],
      },
    },
    required: ["summary"],
  },
  async handler(caller, args) {
    const roomId = resolveCallerRoomId(caller, args.room_id);
    const res = postRoleUpdate(roomId, caller.mainTask.id, {
      summary: String(args.summary ?? ""),
      ...(typeof args.spec_markdown === "string" ? { specMarkdown: args.spec_markdown } : {}),
      ...(args.dev_handoff && typeof args.dev_handoff === "object" ? { devHandoff: args.dev_handoff as Partial<DevHandoffArtifact> } : {}),
      ...(args.qa_report && typeof args.qa_report === "object" ? { qaReport: args.qa_report as Partial<QaReportArtifact> } : {}),
    });
    return { ok: true, room_id: res.room.id, updated_artifacts: res.updatedArtifacts };
  },
});

registerAgentTool({
  name: "room_handoff",
  description: "显式把协作室控制权交棒给下一席位（spec / dev / qa / deliver 或同范围协作者 role_id）。Agent 间交棒必须走此工具，自动受单写锁、QA 只读 commit 检出与熔断预算保护。",
  kinds: ["room-member"],
  lab: "rooms",
  inputSchema: {
    type: "object",
    properties: {
      room_id: { type: "string", description: "可选：协作室 id（缺省自动取当前协作室）" },
      to: { type: "string", description: "目标席位（spec / dev / qa / deliver）或同 scope 角色 id" },
      summary: { type: "string", description: "交棒说明（交付了什么 / 验收打回了什么具体问题）" },
      intent: { type: "string", description: "可选：交棒意图标签（如 implement / verify / reject_fix / release）" },
    },
    required: ["to", "summary"],
  },
  async handler(caller, args) {
    if (!isRoomsLabEnabled()) throw new MainError(labDisabledMessage("rooms"), "LAB_DISABLED");
    const roomId = resolveCallerRoomId(caller, args.room_id);
    const res = await handoffRole(roomId, caller.mainTask.id, {
      to: String(args.to ?? "").trim(),
      summary: String(args.summary ?? ""),
      intent: typeof args.intent === "string" ? args.intent : undefined,
    });
    return {
      ok: true,
      room_id: res.room.id,
      stage: res.room.stage,
      status: res.room.status,
      halted: res.halted === true,
      delivered: res.delivered === true,
      msg: res.msg,
    };
  },
});

registerAgentTool({
  name: "room_request_decision",
  description: "在协作室挂起自动流转，并向请求坞推送一张由人一键拍板的决策卡（approve_plan / ask_qa / deliver_branch / custom）。",
  kinds: ["room-member"],
  lab: "rooms",
  inputSchema: {
    type: "object",
    properties: {
      room_id: { type: "string", description: "可选：协作室 id（缺省自动取当前协作室）" },
      kind: { type: "string", enum: ["approve_plan", "ask_qa", "deliver_branch", "custom"], description: "决策卡类型" },
      summary: { type: "string", description: "为什么需要人拍板、已完成哪些关键项" },
      options: { type: "array", items: { type: "string" }, description: "仅 kind=custom 时提供 1-5 个简洁选项" },
    },
    required: ["kind", "summary"],
  },
  async handler(caller, args) {
    if (!isRoomsLabEnabled()) throw new MainError(labDisabledMessage("rooms"), "LAB_DISABLED");
    const roomId = resolveCallerRoomId(caller, args.room_id);
    const kind = String(args.kind ?? "") as "approve_plan" | "ask_qa" | "deliver_branch" | "custom";
    const options = Array.isArray(args.options) ? args.options.map((x) => String(x)) : undefined;
    const res = await requestRoomDecision(roomId, caller.mainTask.id, {
      kind,
      summary: String(args.summary ?? ""),
      options,
    });
    return { ok: true, room_id: res.room.id, action_id: res.actionId, status: res.room.status };
  },
});

registerAgentTool({
  name: "request_delivery",
  description: "当你完成了代码修改、单测/验证并已 git commit，需要用户一键执行「预发布并上线 / 仅放预发布 / 提交并开 PR」时调用。会在请求坞挂出交付放行卡，用户点一下按钮即可完成，不必再进会话敲上线。若该分支尚未开 PR 且希望由用户通过放行卡一键开 PR，不要提前手工运行 gh pr create；若同协作树关联任务已为同分支挂卡或已开 PR，会自动去重复用。",
  kinds: ["task", "room-member"],
  inputSchema: {
    type: "object",
    properties: {
      summary: { type: "string", description: "本次改动与验证结果简明摘要（≤260字）" },
      reason: { type: "string", description: "可选：给用户看的一句放行说明" },
    },
    required: ["summary"],
  },
  async handler(caller, args) {
    const room = isRoomsLabEnabled()
      ? (caller.mainTask.roomId ? getRoom(caller.mainTask.roomId, DATA) : findRoomByTaskId(caller.mainTask.id, DATA))
      : null;
    const r = await openDeliveryCard(caller.mainTask.id, {
      ...(room ? { roomId: room.id } : {}),
      summary: String(args.summary ?? ""),
      reason: typeof args.reason === "string" ? args.reason : undefined,
    });
    if (!r.ok) throw new MainError((r as { ok: false; msg: string }).msg);
    return {
      ok: true,
      action_id: r.actionId,
      options: r.options,
      has_stage_ship: r.capability.hasStageShip,
      ...(r.deduplicated ? { deduplicated: true } : {}),
      ...(r.reusedFromTaskId ? { reused_from_task_id: r.reusedFromTaskId } : {}),
      ...(r.prUrl ? { pr_url: r.prUrl } : {}),
    };
  },
});
}

registerRoomAgentTools();

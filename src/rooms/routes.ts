// 协作室与一键交付 HTTP 路由：挂载于 workbench.ts（受 server.ts Host/Origin 与远程令牌校验保护）。
// 路由清单：
//   GET  /api/rooms                       列表（支持 ?includeArchived=1）
//   POST /api/rooms                       创建协作室
//   GET  /api/rooms/presets               查询 QA/产品/Dev/冗余角色预设状态
//   POST /api/rooms/presets/setup         人工一键初始化 QA 角色 / 精修产品角色 / 归档冗余角色
//   GET  /api/rooms/:id                   协作室详情（room + timeline + blackboard + decisions + deliveryJobs + capability）
//   POST /api/rooms/:id/messages          人发送消息（支持 @角色 / targetSeat / targetRoleId）
//   POST /api/rooms/:id/handoff           人手动触发交棒（spec / dev / qa / deliver / roleId）
//   POST /api/rooms/:id/settings          更新开关（autoShipAfterQa / archived / status / addRoleId）
//   POST /api/rooms/:id/deliver           协作室内一键交付（pr / push / stage / stage-ship，严格 HUMAN_VIA）
//   POST /api/dev/deliver                 普通单任务一键交付（pr / push / stage / stage-ship，严格 HUMAN_VIA）
//   POST /api/tasks/:id/upgrade-room      普通单任务一键升级为协作室
import { listDeliveryJobs, openDeliveryCard, runDeliveryAction } from "../delivery-actions.ts";
import { noticeSource } from "../kernel/approval/notices.ts";
import { activeVault } from "../roles.ts";
import { DATA } from "../util.ts";
import {
  handoffRole,
  ingestRoomEvent,
  openRoom,
  updateRoomSettings,
  upgradeTaskToRoom,
} from "./engine.ts";
import { applyRoomRolePresetSetup, detectRepoDeliveryCapability, roomPresetsSnapshot } from "./presets.ts";
import { getRoom, isValidRoomId, listRoomSummaries, readBlackboard, readTimeline } from "./store.ts";
import type { DeliveryActionKind, RoomSeat } from "./types.ts";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

async function readBody(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = await req.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function notifyWork(reason: string): Promise<void> {
  try {
    const { notifyWorkChanged } = await import("../work-items.ts");
    notifyWorkChanged(reason);
  } catch { /* 容错 */ }
}

export async function handleRoomRoutes(req: Request, url: URL): Promise<Response | null> {
  const p = url.pathname;

  // 普通单任务一键交付（ReportCard / Bento 卡片墙直接调）
  if (req.method === "POST" && p === "/api/dev/deliver") {
    const body = await readBody(req);
    const taskId = String(body.taskId ?? body.id ?? "").trim();
    const action = String(body.action ?? "").trim() as DeliveryActionKind;
    if (!taskId) return json({ ok: false, msg: "缺少 taskId" }, 400);
    if (!["pr", "push", "stage", "stage-ship"].includes(action)) {
      return json({ ok: false, msg: "action 只能是 pr / push / stage / stage-ship" }, 400);
    }
    const via = noticeSource(body.via ?? body.source, "web");
    const res = await runDeliveryAction({
      taskId,
      action,
      via,
      commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
    });
    if (res.ok) await notifyWork("deliver");
    const status = res.ok ? 200 : ((res as { ok: false; status?: number }).status ?? 409);
    return json(res, status);
  }

  // 单任务查询交付能力与近期交付记录
  if (req.method === "GET" && p === "/api/dev/deliver") {
    const taskId = (url.searchParams.get("id") || url.searchParams.get("taskId") || "").trim();
    if (!taskId) return json({ ok: false, msg: "缺少 taskId" }, 400);
    const { loadTasks } = await import("../dispatch.ts");
    const t = loadTasks().find((x) => x.id === taskId);
    if (!t) return json({ ok: false, msg: `找不到任务 ${taskId}` }, 404);
    const capability = detectRepoDeliveryCapability(t.projectDir);
    const jobs = listDeliveryJobs({ taskId, dataRoot: DATA });
    const room = (await import("./store.ts")).findRoomByTaskId(taskId, DATA);
    return json({ ok: true, taskId, branch: t.branch || "", capability, jobs, roomId: room?.id || null });
  }

  // 普通单任务一键升级为协作室
  const upgradeMatch = p.match(/^\/api\/tasks\/([^/]+)\/upgrade-room$/);
  if (req.method === "POST" && upgradeMatch) {
    const taskId = decodeURIComponent(upgradeMatch[1]!);
    const body = await readBody(req);
    try {
      const room = await upgradeTaskToRoom(taskId, {
        includeSpec: body.includeSpec === true,
        includeQa: body.includeQa !== false,
        qaRoleId: typeof body.qaRoleId === "string" ? body.qaRoleId : undefined,
        specRoleId: typeof body.specRoleId === "string" ? body.specRoleId : undefined,
        autoShipAfterQa: body.autoShipAfterQa === true,
      });
      await notifyWork("room-upgrade");
      return json({ ok: true, room }, 201);
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  if (p !== "/api/rooms" && !p.startsWith("/api/rooms/")) return null;

  // 预设状态查询
  if (req.method === "GET" && p === "/api/rooms/presets") {
    const scopes = activeVault().scopes;
    return json({ ok: true, ...roomPresetsSnapshot(scopes) });
  }

  // 一键角色整理（建只读 QA / 精修产品角色 / 归档冗余角色）
  if (req.method === "POST" && p === "/api/rooms/presets/setup") {
    const body = await readBody(req);
    const scopes = activeVault().scopes;
    const ensureQaScopes = Array.isArray(body.ensureQaScopes)
      ? body.ensureQaScopes.map((s) => String(s)).filter((s): s is "" | "work" | "private" => scopes.includes(s as any))
      : [];
    const refineSpecRoleId = typeof body.refineSpecRoleId === "string" && body.refineSpecRoleId.trim() ? body.refineSpecRoleId.trim() : undefined;
    const archiveRoleIds = Array.isArray(body.archiveRoleIds)
      ? body.archiveRoleIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const res = applyRoomRolePresetSetup({ ensureQaScopes, refineSpecRoleId, archiveRoleIds });
    await notifyWork("room-presets");
    return json({ ok: res.errors.length === 0, ...res, presets: roomPresetsSnapshot(scopes) }, res.errors.length ? 207 : 200);
  }

  // 协作室列表
  if (req.method === "GET" && p === "/api/rooms") {
    const includeArchived = url.searchParams.get("includeArchived") === "1" || url.searchParams.get("includeArchived") === "true";
    return json({ ok: true, rooms: listRoomSummaries({ includeArchived, dataRoot: DATA }) });
  }

  // 新建协作室
  if (req.method === "POST" && p === "/api/rooms") {
    const body = await readBody(req);
    try {
      const room = await openRoom({
        title: String(body.title ?? ""),
        goal: String(body.goal ?? ""),
        repoDir: typeof body.repoDir === "string" ? body.repoDir : undefined,
        scope: typeof body.scope === "string" ? (body.scope as "" | "work" | "private") : undefined,
        devRoleId: typeof body.devRoleId === "string" ? body.devRoleId : undefined,
        specRoleId: typeof body.specRoleId === "string" ? body.specRoleId : undefined,
        qaRoleId: typeof body.qaRoleId === "string" ? body.qaRoleId : undefined,
        includeSpec: body.includeSpec === true,
        includeQa: body.includeQa !== false,
        autoShipAfterQa: body.autoShipAfterQa === true,
        startImmediately: body.startImmediately !== false,
        createdBy: "human",
      });
      await notifyWork("room-open");
      return json({ ok: true, room }, 201);
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  const sub = p.slice("/api/rooms/".length).split("/");
  const roomId = decodeURIComponent(sub[0] || "");
  const tail = sub[1] || "";
  if (!isValidRoomId(roomId)) return json({ ok: false, msg: `非法的协作室 id: ${roomId}` }, 400);

  // 协作室详情
  if (req.method === "GET" && !tail) {
    const room = getRoom(roomId, DATA);
    if (!room) return json({ ok: false, msg: `找不到协作室 ${roomId}` }, 404);
    const taskIds = new Set(room.participants.map((x) => x.taskId).filter((x): x is string => !!x));
    taskIds.add(room.id);
    const { approvalService } = await import("../kernel/approval/service.ts");
    const decisions = approvalService()
      .list({ state: "pending" })
      .filter((d) => taskIds.has(d.taskId) || d.actionId?.endsWith(`:${room.id}`));
    return json({
      ok: true,
      room,
      timeline: readTimeline(roomId, { dataRoot: DATA }),
      blackboard: readBlackboard(roomId, DATA),
      decisions,
      capability: detectRepoDeliveryCapability(room.repoDir),
      deliveryJobs: listDeliveryJobs({ roomId, dataRoot: DATA }),
    });
  }

  // 发送人类消息（支持 @角色）
  if (req.method === "POST" && tail === "messages") {
    const body = await readBody(req);
    try {
      const via = noticeSource(body.via ?? body.source, "web");
      const r = await ingestRoomEvent(roomId, {
        channel: { kind: "ownward-web" },
        actor: { kind: "human", name: "你" },
        text: String(body.text ?? ""),
        mentions: Array.isArray(body.mentions) ? body.mentions.map(String) : undefined,
        targetSeat: typeof body.targetSeat === "string" ? (body.targetSeat as RoomSeat) : undefined,
        targetRoleId: typeof body.targetRoleId === "string" ? body.targetRoleId : undefined,
        via,
      });
      await notifyWork("room-message");
      return json({ ok: true, room: r.room, event: r.event });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  // 手动交棒（人主动切到某席位或进入交付）
  if (req.method === "POST" && tail === "handoff") {
    const body = await readBody(req);
    try {
      const r = await handoffRole(roomId, null, {
        to: String(body.to ?? "").trim(),
        summary: String(body.summary ?? "人工触发交棒").trim(),
        intent: typeof body.intent === "string" ? body.intent : undefined,
        humanOverride: true,
      });
      await notifyWork("room-handoff");
      return json({ ok: true, ...r });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  // 更新房间配置/成员/归档
  if (req.method === "POST" && tail === "settings") {
    const body = await readBody(req);
    try {
      const room = updateRoomSettings(roomId, {
        ...(typeof body.autoShipAfterQa === "boolean" ? { autoShipAfterQa: body.autoShipAfterQa } : {}),
        ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
        ...(typeof body.status === "string" ? { status: body.status as any } : {}),
        ...(typeof body.addRoleId === "string" && body.addRoleId.trim() ? { addRoleId: body.addRoleId.trim() } : {}),
        ...(typeof body.addSeat === "string" ? { addSeat: body.addSeat as RoomSeat } : {}),
      });
      await notifyWork("room-settings");
      return json({ ok: true, room });
    } catch (e) {
      return json({ ok: false, msg: e instanceof Error ? e.message : String(e) }, 400);
    }
  }

  // 协作室内一键交付或主动挂交付卡
  if (req.method === "POST" && tail === "deliver") {
    const room = getRoom(roomId, DATA);
    if (!room) return json({ ok: false, msg: `找不到协作室 ${roomId}` }, 404);
    const devP = room.participants.find((x) => x.seat === "dev");
    if (!devP?.taskId) return json({ ok: false, msg: "协作室尚未产生研发分支，无法执行交付" }, 400);
    const body = await readBody(req);
    const action = String(body.action ?? "").trim();
    if (action === "card") {
      const card = await openDeliveryCard(devP.taskId, { roomId: room.id, reason: typeof body.reason === "string" ? body.reason : undefined });
      if (card.ok) await notifyWork("room-deliver-card");
      return json(card, card.ok ? 200 : 400);
    }
    if (!["pr", "push", "stage", "stage-ship"].includes(action)) {
      return json({ ok: false, msg: "action 只能是 card / pr / push / stage / stage-ship" }, 400);
    }
    const via = noticeSource(body.via ?? body.source, "web");
    const res = await runDeliveryAction({
      taskId: devP.taskId,
      action: action as DeliveryActionKind,
      via,
      roomId: room.id,
      commitMessage: typeof body.commitMessage === "string" ? body.commitMessage : undefined,
    });
    if (res.ok) await notifyWork("room-deliver");
    const status = res.ok ? 200 : ((res as { ok: false; status?: number }).status ?? 409);
    return json(res, status);
  }

  return json({ ok: false, msg: `未知的协作室接口：${req.method} ${p}` }, 404);
}

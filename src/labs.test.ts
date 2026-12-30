import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { agentToolNamesFor, disabledLabForTool, findAgentTool, loadAgentTools } from "./agent-tool-registry.ts";
import { grantAgentTools } from "./agent-mcp.ts";
import { builtinChoiceHandlers } from "./choice-handlers.ts";
import { applyConfigPatches, loadSettings } from "./config/index.ts";
import { LAB_EXPERIMENTS, isLabEnabled, isRoomsLabEnabled, labDisabledMessage, labsSignature, labsSnapshot } from "./labs.ts";
import { ensureOrgMain, orgMainInstructions, useOrgMainDepsForTest } from "./org-main.ts";
import { handleRoomRoutes } from "./rooms/routes.ts";
import { appendTimeline, foldedRoomTaskIds, getRoom, hiddenRoomTaskIds, isHiddenRoomDecision, readTimeline, saveRoom } from "./rooms/store.ts";
import type { Room } from "./rooms/types.ts";
import { ROOT, cfg, reloadConfig } from "./util.ts";
import { applyRoomsProjection, invalidateWorkItemsCache, type WorkItem } from "./work-items.ts";
import { workItemNote } from "./workbench.ts";

const tempDirs: string[] = [];
const defaultFile = join(ROOT, "config.default.json");

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("实验室（Labs）开关机制与协作室全链路门控", () => {
  test("所有实验默认关闭，缺键和旧配置同样关闭", () => {
    const defaults = JSON.parse(readFileSync(defaultFile, "utf8"));
    expect(defaults.labs).toEqual({ rooms: false, draftModelPage: false, sharedInfoPages: false });
    expect(LAB_EXPERIMENTS.some((e) => e.id === "rooms" && e.defaultEnabled === false)).toBe(true);
    expect(labsSnapshot({})).toEqual({ rooms: false, draftModelPage: false, sharedInfoPages: false });
    expect(labsSnapshot({ labs: { rooms: "yes" } })).toEqual({ rooms: false, draftModelPage: false, sharedInfoPages: false });
    expect(isLabEnabled("rooms", {})).toBe(false);
    expect(isRoomsLabEnabled({ labs: { rooms: false } })).toBe(false);
    expect(isRoomsLabEnabled({ labs: { rooms: true } })).toBe(true);
  });

  test("模型对比可独立保存和撤回，无需重启，也不更改其他实验", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-draft-lab-"));
    tempDirs.push(dir);
    const files = { defaultFile, overrideFile: join(dir, "config.json") };
    for (const value of [true, false]) {
      const { sourceDigest } = loadSettings(files).snapshot;
      const result = applyConfigPatches({
        sourceDigest,
        patches: [{ op: "set", path: "/labs/draftModelPage", value }],
      }, files);
      expect(result.restartRequired).toBe(false);
      expect(labsSnapshot(loadSettings(files).snapshot.effective)).toEqual({ rooms: false, draftModelPage: value, sharedInfoPages: false });
    }
    for (const value of [true, false]) {
      const { sourceDigest } = loadSettings(files).snapshot;
      const result = applyConfigPatches({
        sourceDigest,
        patches: [{ op: "set", path: "/labs/sharedInfoPages", value }],
      }, files);
      expect(result.restartRequired).toBe(false);
      expect(labsSnapshot(loadSettings(files).snapshot.effective)).toEqual({ rooms: false, draftModelPage: false, sharedInfoPages: value });
    }
  });

  test("开启、模拟重启重载保留选择、再次关闭持久化全闭环", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-labs-cfg-"));
    tempDirs.push(dir);
    const overrideFile = join(dir, "config.json");
    const files = { defaultFile, overrideFile };

    // 1. 初始默认关闭
    const initial = loadSettings(files);
    expect((initial.snapshot.effective as any).labs?.rooms).toBe(false);

    // 2. 开启并落盘
    const enabledRes = applyConfigPatches({
      sourceDigest: initial.snapshot.sourceDigest,
      patches: [{ op: "set", path: "/labs/rooms", value: true }],
    }, files);
    expect(enabledRes.applied).toBe(1);
    expect(enabledRes.restartRequired).toBe(false);
    expect((enabledRes.snapshot.effective as any).labs?.rooms).toBe(true);

    // 3. 模拟进程重启：重新从磁盘读 default + override，并验证 reloadConfig 同步刷新运行时 cfg
    const savedRaw = JSON.parse(readFileSync(overrideFile, "utf8"));
    expect(savedRaw.labs?.rooms).toBe(true);
    const afterRestartOn = loadSettings(files);
    expect((afterRestartOn.snapshot.effective as any).labs?.rooms).toBe(true);
    const prevLabs = cfg.labs;
    try {
      reloadConfig(defaultFile, overrideFile, null);
      expect(isRoomsLabEnabled()).toBe(true);

      // 4. 再次关闭并落盘
      const disabledRes = applyConfigPatches({
        sourceDigest: afterRestartOn.snapshot.sourceDigest,
        patches: [{ op: "set", path: "/labs/rooms", value: false }],
      }, files);
      expect((disabledRes.snapshot.effective as any).labs?.rooms).toBe(false);

      // 5. 再次模拟重启：保持关闭
      const afterRestartOff = loadSettings(files);
      expect((afterRestartOff.snapshot.effective as any).labs?.rooms).toBe(false);
      reloadConfig(defaultFile, overrideFile, null);
      expect(isRoomsLabEnabled()).toBe(false);
    } finally {
      // 完整恢复默认全局配置（含 cfg / localCfg / TZ），避免污染后续测试
      reloadConfig();
      cfg.labs = prevLabs;
    }
  });

  test("主助手指令与 MCP 工具按 labs.rooms 动态门控：关闭时不暴露且拒绝协作室工具，常规任务工具不受影响", async () => {
    await loadAgentTools();
    const prevLabs = cfg.labs;
    try {
      // 关闭态
      cfg.labs = { rooms: false };
      const orgOff = agentToolNamesFor("org-main");
      expect(orgOff).toContain("dispatch_task");
      expect(orgOff).toContain("follow_task");
      expect(orgOff).toContain("list_roles");
      expect(orgOff).not.toContain("open_room");
      expect(orgOff).not.toContain("list_rooms");
      expect(orgOff).not.toContain("upgrade_task_to_room");
      expect(findAgentTool("open_room", "org-main")).toBeUndefined();
      expect(findAgentTool("upgrade_task_to_room", "org-main")).toBeUndefined();
      expect(disabledLabForTool("open_room", "org-main")).toBe("rooms");
      expect(disabledLabForTool("upgrade_task_to_room", "org-main")).toBe("rooms");
      expect(disabledLabForTool("room_handoff", "room-member")).toBe("rooms");
      expect(disabledLabForTool("room_request_decision", "room-member")).toBe("rooms");
      expect(disabledLabForTool("dispatch_task", "org-main")).toBeNull();
      expect(labDisabledMessage("rooms")).toContain("设置 → 实验室");
      expect(labsSignature({ labs: { rooms: false } })).toBe("rooms:0,draftModelPage:0,sharedInfoPages:0");
      expect(labsSignature({ labs: { rooms: true } })).toBe("rooms:1,draftModelPage:0,sharedInfoPages:0");
      // 普通任务的交付放行卡工具保持可用
      expect(agentToolNamesFor("task")).toContain("request_delivery");

      const promptOff = orgMainInstructions("Ownward", undefined, false);
      expect(promptOff).toContain("不要新建或升级协作室");
      expect(promptOff).not.toContain("open_room");

      // 开启态
      cfg.labs = { rooms: true };
      const orgOn = agentToolNamesFor("org-main");
      expect(orgOn).toContain("open_room");
      expect(orgOn).toContain("list_rooms");
      expect(orgOn).toContain("upgrade_task_to_room");
      expect(findAgentTool("open_room", "org-main")).toBeDefined();

      const promptOn = orgMainInstructions("Ownward", undefined, true);
      expect(promptOn).toContain("open_room");
      expect(promptOn).toContain("upgrade_task_to_room");
      expect(promptOn).not.toBe(promptOff);
    } finally {
      cfg.labs = prevLabs;
    }
  });

  test("HTTP 路由门控与已有协作室记录保留/恢复闭环（独立临时目录，零污染真实数据）", async () => {
    const prevLabs = cfg.labs;
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-labs-data-"));
    tempDirs.push(dataRoot);
    const roomId = `rm-20261206-lab${Math.random().toString(16).slice(2, 5)}`;
    const now = new Date().toISOString();
    const fixtureRoom: Room = {
      id: roomId,
      title: "实验室保留记录验证",
      goal: "验证关闭隐藏且保留磁盘记录，重新开启后恢复继续",
      scope: "private",
      project: "internal",
      repoDir: ROOT,
      stage: "dev",
      status: "waiting_human",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [
        {
          seat: "dev",
          roleId: "owner-internal",
          roleName: "ownward Owner",
          mode: "rw",
          status: "done",
          taskId: `lab-dev-${roomId}`,
        },
      ],
      activeSeat: null,
      activeRoleId: "owner-internal",
      activeTaskId: `lab-dev-${roomId}`,
      budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: now,
      updatedAt: now,
      createdBy: "human",
      summary: "历史进度摘要",
    };

    saveRoom(fixtureRoom, dataRoot);
    appendTimeline(roomId, {
      type: "role_reply",
      actor: { kind: "role", roleId: "owner-internal", name: "ownward Owner", seat: "dev" },
      text: "这是关闭前保留的历史答复",
    }, dataRoot);

    const call = async (method: string, path: string, body?: unknown) => {
      const req = new Request(`http://127.0.0.1:4517${path}`, {
        method,
        ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      const res = await handleRoomRoutes(req, new URL(req.url), dataRoot);
      expect(res).not.toBeNull();
      return { status: res!.status, data: await res!.json() as any };
    };

    try {
      // 1. 关闭态：所有 /api/rooms* 与 upgrade-room 返回 403 LAB_DISABLED；磁盘记录完整保留
      cfg.labs = { rooms: false };
      invalidateWorkItemsCache();
      const listOff = await call("GET", "/api/rooms");
      expect(listOff.status).toBe(403);
      expect(listOff.data.errorCode).toBe("LAB_DISABLED");

      const detailOff = await call("GET", `/api/rooms/${roomId}`);
      expect(detailOff.status).toBe(403);
      expect(detailOff.data.errorCode).toBe("LAB_DISABLED");

      const createOff = await call("POST", "/api/rooms", { title: "禁止建房", goal: "关闭态不应允许" });
      expect(createOff.status).toBe(403);
      expect(createOff.data.errorCode).toBe("LAB_DISABLED");

      const upgradeOff = await call("POST", "/api/tasks/20261206-demo/upgrade-room", {});
      expect(upgradeOff.status).toBe(403);
      expect(upgradeOff.data.errorCode).toBe("LAB_DISABLED");

      // 磁盘记录必须完整保留
      expect(getRoom(roomId, dataRoot)?.title).toBe("实验室保留记录验证");
      expect(readTimeline(roomId, { dataRoot }).some((e) => e.text.includes("关闭前保留的历史答复"))).toBe(true);

      // 2. 开启态：恢复列表、详情与时间线
      cfg.labs = { rooms: true };
      invalidateWorkItemsCache();
      const listOn = await call("GET", "/api/rooms");
      expect(listOn.status).toBe(200);
      expect(listOn.data.rooms.some((r: any) => r.id === roomId)).toBe(true);

      const detailOn = await call("GET", `/api/rooms/${roomId}`);
      expect(detailOn.status).toBe(200);
      expect(detailOn.data.room.id).toBe(roomId);
      expect(detailOn.data.timeline.some((e: any) => e.text.includes("关闭前保留的历史答复"))).toBe(true);

      // 3. 再次关闭：再次拦截，记录依旧保留
      cfg.labs = { rooms: false };
      invalidateWorkItemsCache();
      const listOffAgain = await call("GET", "/api/rooms");
      expect(listOffAgain.status).toBe(403);
      expect(getRoom(roomId, dataRoot)?.id).toBe(roomId);

      // 4. 再次开启：记录完整恢复可继续使用
      cfg.labs = { rooms: true };
      const detailRestored = await call("GET", `/api/rooms/${roomId}`);
      expect(detailRestored.status).toBe(200);
      expect(detailRestored.data.room.title).toBe("实验室保留记录验证");
      expect(detailRestored.data.timeline.some((e: any) => e.text.includes("关闭前保留的历史答复"))).toBe(true);
    } finally {
      cfg.labs = prevLabs;
      invalidateWorkItemsCache();
    }
  });

  test("工作看板投影：关闭隐藏协作室与内部席位但保留常规任务与升级原任务，开启后恢复协作室卡", () => {
    const now = "2026-12-06T12:00:00Z";
    const mkItem = (id: string): WorkItem => ({
      id,
      kind: "task",
      title: `任务 ${id}`,
      headline: `任务 ${id}`,
      who: { roleName: "ownward Owner", project: "internal" },
      column: "done",
      reason: "",
      pending: 0,
      nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "done" }],
      conclusion: "",
      lastAt: Date.parse(now),
      startedAt: now,
      links: { sessionId: id },
      seen: false,
      fresh: true,
      acts: ["open", "seen"],
    });
    const baseItems = [mkItem("normal-1"), mkItem("room-dev-1"), mkItem("upgraded-src-1"), mkItem("upgraded-qa-1")];
    const rooms: Room[] = [
      {
        id: "rm-20261206-aaa111",
        title: "新建协作室",
        goal: "g1",
        scope: "private",
        project: "internal",
        repoDir: ROOT,
        stage: "dev",
        status: "waiting_human",
        deliveryPolicy: "gated",
        autoShipAfterQa: false,
        participants: [{ seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", status: "done", taskId: "room-dev-1" }],
        activeSeat: null,
        budget: { autoHops: 0, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
        channels: [{ kind: "ownward-web" }],
        createdAt: now,
        updatedAt: now,
        createdBy: "human",
      },
      {
        id: "rm-20261206-bbb222",
        title: "升级协作室",
        goal: "g2",
        scope: "private",
        project: "internal",
        repoDir: ROOT,
        stage: "verify",
        status: "running",
        deliveryPolicy: "gated",
        autoShipAfterQa: false,
        participants: [
          { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", status: "done", taskId: "upgraded-src-1" },
          { seat: "qa", roleId: "qa-verifier-private", roleName: "QA", mode: "ro", status: "running", taskId: "upgraded-qa-1" },
        ],
        activeSeat: "qa",
        budget: { autoHops: 1, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
        channels: [{ kind: "ownward-web" }],
        createdAt: now,
        updatedAt: now,
        createdBy: "upgrade",
        sourceTaskId: "upgraded-src-1",
      },
    ];

    // 关闭态：不显示任何 room 卡、不泄露新建协作室内部席位与追加 QA 席位；常规任务与升级前的原普通任务仍正常保留
    const offIds = applyRoomsProjection(baseItems, rooms, [], {}, false).map((it) => it.id);
    expect(offIds).toEqual(["normal-1", "upgraded-src-1"]);

    // 开启态：恢复全部协作室卡并收口所有子席位任务，常规任务照常显示
    const onIds = applyRoomsProjection(baseItems, rooms, [], {}, true).map((it) => it.id);
    expect(onIds).toEqual(["room:rm-20261206-aaa111", "room:rm-20261206-bbb222", "normal-1"]);

    // 协作室归档后：从活跃看板消失，且其底层席位子任务继续收口，绝不散落漏回常规任务列表
    const archivedRooms: Room[] = [
      { ...rooms[0]!, archived: true },
      rooms[1]!,
    ];
    const archivedOnIds = applyRoomsProjection(baseItems, archivedRooms, [], {}, true).map((it) => it.id);
    expect(archivedOnIds).toEqual(["room:rm-20261206-bbb222", "normal-1"]);

    // 再次关闭：回到关闭态
    const offAgainIds = applyRoomsProjection(baseItems, rooms, [], {}, false).map((it) => it.id);
    expect(offAgainIds).toEqual(["normal-1", "upgraded-src-1"]);
  });

  test("关闭态拦截协作室拍板与补充留言，并隐藏协作室决策与内部席位任务（不污染常规任务）", async () => {
    const prevLabs = cfg.labs;
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-labs-dec-"));
    tempDirs.push(dataRoot);
    const now = new Date().toISOString();
    saveRoom({
      id: "rm-20261206-dec001",
      title: "待拍板协作室",
      goal: "g",
      scope: "private",
      project: "internal",
      repoDir: ROOT,
      stage: "verify",
      status: "waiting_human",
      deliveryPolicy: "gated",
      autoShipAfterQa: false,
      participants: [
        { seat: "dev", roleId: "owner-internal", roleName: "ownward Owner", mode: "rw", status: "done", taskId: "src-normal-task" },
        { seat: "qa", roleId: "qa-verifier-private", roleName: "QA", mode: "ro", status: "running", taskId: "internal-qa-task" },
      ],
      activeSeat: "qa",
      budget: { autoHops: 1, maxAutoHops: 6, rejectLoops: 0, maxRejectLoops: 2 },
      channels: [{ kind: "ownward-web" }],
      createdAt: now,
      updatedAt: now,
      createdBy: "upgrade",
      sourceTaskId: "src-normal-task",
    }, dataRoot);

    try {
      cfg.labs = { rooms: false };

      // 1. hiddenRoomTaskIds：隐藏内部 QA 席位，保留由普通任务升级而来的 sourceTaskId；foldedRoomTaskIds 在开启态收口全部席位
      const hiddenOff = hiddenRoomTaskIds(dataRoot, false);
      expect(hiddenOff.has("internal-qa-task")).toBe(true);
      expect(hiddenOff.has("src-normal-task")).toBe(false);
      expect(hiddenRoomTaskIds(dataRoot, true).size).toBe(0);
      const foldedOn = foldedRoomTaskIds(dataRoot, true);
      expect(foldedOn.has("internal-qa-task")).toBe(true);
      expect(foldedOn.has("src-normal-task")).toBe(true);
      const foldedOff = foldedRoomTaskIds(dataRoot, false);
      expect(foldedOff.has("internal-qa-task")).toBe(true);
      expect(foldedOff.has("src-normal-task")).toBe(false);

      // 2. isHiddenRoomDecision：隐藏 room-* 拍板卡与内部席位审批，保留普通任务审批与交付卡
      expect(isHiddenRoomDecision({ actionId: "room-plan:rm-20261206-dec001", taskId: "src-normal-task" }, hiddenOff, false)).toBe(true);
      expect(isHiddenRoomDecision({ actionId: "room-qa:rm-20261206-dec001", taskId: "src-normal-task" }, hiddenOff, false)).toBe(true);
      expect(isHiddenRoomDecision({ actionId: "room-halt:rm-20261206-dec001", taskId: "src-normal-task" }, hiddenOff, false)).toBe(true);
      expect(isHiddenRoomDecision({ taskId: "internal-qa-task" }, hiddenOff, false)).toBe(true);
      expect(isHiddenRoomDecision({ actionId: "deliver:src-normal-task", taskId: "src-normal-task" }, hiddenOff, false)).toBe(false);
      expect(isHiddenRoomDecision({ actionId: "room-qa:rm-20261206-dec001", taskId: "src-normal-task" }, hiddenOff, true)).toBe(false);

      // 3. choice-handlers：room-decision 关闭态返回 403
      const handlers = builtinChoiceHandlers({
        task: () => undefined,
        interrupt: async () => {},
        markSeen: async () => ({ marked: [] }),
        resetBreaker: () => ({ ok: true, msg: "" }),
        recordNotice: () => {},
        clock: () => "12-06 23:40",
        log: () => {},
      });
      const roomHandler = handlers.find((h) => h.name === "room-decision")!;
      const choiceRes = await roomHandler.handle(
        { id: "room-qa:rm-20261206-dec001", source: "room" } as any,
        "交独立 QA 验收",
        { via: "web", settle: () => {} },
      );
      expect(choiceRes.ok).toBe(false);
      expect((choiceRes as { ok: false; status?: number }).status).toBe(403);

      // 4. workItemNote("room:...") 关闭态返回 403
      const noteRes = await workItemNote("room:rm-20261206-dec001", { text: "继续", source: "web" });
      expect(noteRes.status).toBe(403);
      expect(noteRes.body.ok).toBe(false);
    } finally {
      cfg.labs = prevLabs;
    }
  });

  test("热切换 labs.rooms 触发 grantAgentTools 工具清单变更并轮转空闲常驻主助手会话", async () => {
    await loadAgentTools();
    const prevLabs = cfg.labs;
    const dataRoot = mkdtempSync(join(tmpdir(), "ownward-labs-grant-"));
    tempDirs.push(dataRoot);

    try {
      // 1. grantAgentTools 首次写入返回 false，同工具集复写返回 false，开关翻转引起工具清单变化返回 true
      cfg.labs = { rooms: false };
      expect(grantAgentTools("ses-org-1", dataRoot, true, { kind: "org-main" })).toBe(false);
      expect(grantAgentTools("ses-org-1", dataRoot, true, { kind: "org-main" })).toBe(false);

      cfg.labs = { rooms: true };
      expect(grantAgentTools("ses-org-1", dataRoot, true, { kind: "org-main" })).toBe(true);
      expect(grantAgentTools("ses-org-1", dataRoot, true, { kind: "org-main" })).toBe(false);

      // 2. ensureOrgMain 检测到已有活跃空闲主会话工具变化时，标记旧主会话 retired 并建新主会话以重新握手 MCP
      const tasks: any[] = [{
        id: "20261206-org1",
        project: "vault",
        projectDir: dataRoot,
        cwd: dataRoot,
        task: "Ownward 主会话",
        title: "Ownward 主会话",
        mode: "agy-bg",
        engine: true,
        kind: "org-main",
        startedAt: new Date().toISOString(),
        status: "exited",
        exitCode: 0,
      }];
      let createdSessions = 0;
      useOrgMainDepsForTest({
        root: dataRoot,
        tasks: () => tasks,
        addTask: (t) => tasks.push(t),
        removeTask: (id) => { const idx = tasks.findIndex((x) => x.id === id); if (idx >= 0) tasks.splice(idx, 1); },
        updateTask: (id, patch) => { const found = tasks.find((x) => x.id === id); if (found) Object.assign(found, patch); },
        vaultRoot: () => dataRoot,
        sessionOf: (tid) => tid === "20261206-org1" ? { id: "ses-org-1", nativeRef: "acp-live-ref" } : null,
        createSession: async () => ({ id: `ses-new-${++createdSessions}` }),
        grant: async (sid) => sid === "ses-org-1",
        commands: () => [],
        detectedClis: () => ({
          claude: { id: "claude", installed: true, bin: "claude" },
          codex: { id: "codex", installed: false, bin: null },
          agy: { id: "agy", installed: true, bin: "agy" },
          pi: { id: "pi", installed: false, bin: null },
          installedProviders: ["agy", "claude"],
          recommendedProvider: "agy",
        }),
      });
      const nextOrg = await ensureOrgMain();
      expect(nextOrg.id).not.toBe("20261206-org1");
      expect(tasks[0].orgRetired).toBe(true);
      expect(createdSessions).toBe(1);
    } finally {
      useOrgMainDepsForTest(null);
      cfg.labs = prevLabs;
    }
  });
});
